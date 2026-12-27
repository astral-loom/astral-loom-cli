import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Keypair, Networks, TransactionBuilder } from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  horizonUrl: '',
  callMock: vi.fn(),
}));

vi.mock('../config.js', () => ({
  readConfig: () => state.config,
}));

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  return {
    ...actual,
    Horizon: {
      ...actual.Horizon,
      Server: class MockHorizonServer {
        constructor(url: string) {
          state.horizonUrl = url;
        }
        accounts() {
          return {
            accountId: () => ({
              call: state.callMock,
            }),
          };
        }
      },
    },
  };
});

import { accountCommand } from '../account.js';

const SOURCE = Keypair.random().publicKey();
const SIGNER_A = Keypair.random().publicKey();
const SIGNER_B = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();

function sampleAccount(overrides: Record<string, unknown> = {}) {
  return {
    account_id: SOURCE,
    sequence: '123456789',
    subentry_count: 3,
    num_sponsoring: 2,
    num_sponsored: 1,
    thresholds: { low_threshold: 1, med_threshold: 2, high_threshold: 3 },
    flags: {
      auth_required: true,
      auth_revocable: false,
      auth_immutable: true,
      auth_clawback_enabled: false,
    },
    balances: [{ asset_type: 'native', balance: '100.0000000', selling_liabilities: '5.0000000' }],
    signers: [
      { key: SOURCE, weight: 1, type: 'ed25519_public_key' },
      { key: SIGNER_A, weight: 2, type: 'ed25519_public_key', sponsor: OTHER },
      { key: SIGNER_B, weight: 1, type: 'sha256_hash' },
    ],
    data: { first: 'value', second: 'value' },
    ...overrides,
  };
}

describe('account multisig-setup command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    state.config = {};
    state.horizonUrl = '';
    process.exitCode = undefined;
    delete process.env.LOOM_SECRET_KEY;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.LOOM_SECRET_KEY;
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  const output = () => logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');

  it('validates keys, signer syntax, weights, conflicts and empty plans', async () => {
    const cases: Array<[string[], RegExp]> = [
      [['NOT_A_KEY', '--low', '1'], /Invalid Stellar public key/],
      [[SOURCE, '--add-signer', 'badformat', '--low', '1'], /Invalid --add-signer/],
      [
        [SOURCE, '--add-signer', `${SIGNER_A}:300`, '--low', '1'],
        /Signer weight must be an integer/,
      ],
      [[SOURCE, '--add-signer', `NOT_A_KEY:1`], /Invalid signer public key/],
      [[SOURCE, '--remove-signer', 'NOT_A_KEY'], /Invalid signer public key/],
      [
        [SOURCE, '--add-signer', `${SIGNER_A}:1`, '--remove-signer', SIGNER_A],
        /Cannot both add and remove/,
      ],
      [[SOURCE, '--low', '256'], /--low must be an integer between 0 and 255/],
      [[SOURCE, '--med', '-1'], /--med must be an integer between 0 and 255/],
      [[SOURCE, '--high', 'abc'], /--high must be an integer between 0 and 255/],
      [[SOURCE, '--master-weight', '1.5'], /--master-weight must be an integer between 0 and 255/],
      [[SOURCE], /Provide at least one of/],
      [
        [SOURCE, '--low', '1', '--source', 'S1', '--secret', 'S2'],
        /Provide only one of --source or --secret/,
      ],
      [[SOURCE, '--low', '1', '--source', 'not-a-secret'], /Invalid source secret key/],
    ];
    for (const [args, pattern] of cases) {
      process.exitCode = undefined;
      errorSpy.mockClear();
      await accountCommand.parseAsync(['node', 'account', 'multisig-setup', ...args]);
      expect(errorSpy).toHaveBeenCalledWith(expect.anything(), expect.stringMatching(pattern));
      expect(process.exitCode).toBe(1);
    }
    expect(state.callMock).not.toHaveBeenCalled();

    process.exitCode = undefined;
    errorSpy.mockClear();
    await accountCommand.parseAsync([
      'node',
      'account',
      'multisig-setup',
      SOURCE,
      '--low',
      '999',
      '--json',
    ]);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0])).error).toMatch(/--low must be/);
    expect(process.exitCode).toBe(1);
  });

  it('builds one atomic transaction and prints the before/after table', async () => {
    state.callMock.mockResolvedValueOnce(sampleAccount());

    await accountCommand.parseAsync([
      'node',
      'account',
      'multisig-setup',
      SOURCE,
      '--add-signer',
      `${SIGNER_A}:3`,
      '--add-signer',
      `${OTHER}:1`,
      '--remove-signer',
      SIGNER_B,
      '--master-weight',
      '2',
      '--low',
      '1',
      '--med',
      '2',
      '--high',
      '4',
    ]);

    const text = output();
    expect(text).toContain('Thresholds (before -> after)');
    expect(text).toContain('master weight: 1 -> 2');
    expect(text).toContain('high: 3 -> 4');
    expect(text).toContain('Signers (before -> after)');
    expect(text).toContain('added');
    expect(text).toContain('removed');
    expect(text).toContain('Transaction XDR (unsigned):');
    expect(process.exitCode).toBeUndefined();

    const xdrLine = text.split('\n').at(-1) ?? '';
    const tx = TransactionBuilder.fromXDR(xdrLine, Networks.TESTNET);
    expect(tx.operations).toHaveLength(4); // thresholds + 2 adds + 1 remove
    expect(tx.operations.every((op) => op.type === 'setOptions')).toBe(true);
    expect(tx.signatures).toHaveLength(0);
  });

  it('outputs structured JSON with signer changes and thresholds', async () => {
    state.callMock.mockResolvedValueOnce(sampleAccount());

    await accountCommand.parseAsync([
      'node',
      'account',
      'multisig-setup',
      SOURCE,
      '--add-signer',
      `${SIGNER_A}:3`,
      '--remove-signer',
      SIGNER_B,
      '--high',
      '4',
      '--json',
    ]);

    const payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.source).toBe(SOURCE);
    expect(payload.network).toBe('testnet');
    expect(payload.signed).toBe(false);
    expect(payload.dryRun).toBe(false);
    expect(payload.xdr).toBe(payload.transactionXdr);
    expect(payload.lockout).toEqual({
      detected: false,
      allowed: false,
      totalSignerWeight: 4,
      highThreshold: 4,
    });
    expect(payload.thresholds.before.high).toBe(3);
    expect(payload.thresholds.after.high).toBe(4);
    expect(payload.signers.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: SIGNER_A,
          beforeWeight: 2,
          afterWeight: 3,
          change: 'updated',
        }),
        expect.objectContaining({
          key: SIGNER_B,
          beforeWeight: 1,
          afterWeight: 0,
          change: 'removed',
        }),
      ]),
    );
  });

  it('signs when a source secret is supplied, and respects --dry-run', async () => {
    const sourceKeypair = Keypair.random();
    state.callMock.mockResolvedValue(
      sampleAccount({
        account_id: sourceKeypair.publicKey(),
        signers: [{ key: sourceKeypair.publicKey(), weight: 1, type: 'ed25519_public_key' }],
        thresholds: { low_threshold: 1, med_threshold: 1, high_threshold: 1 },
      }),
    );

    await accountCommand.parseAsync([
      'node',
      'account',
      'multisig-setup',
      sourceKeypair.publicKey(),
      '--add-signer',
      `${SIGNER_A}:1`,
      '--source',
      sourceKeypair.secret(),
      '--json',
    ]);
    let payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.signed).toBe(true);
    let tx = TransactionBuilder.fromXDR(payload.xdr, Networks.TESTNET);
    expect(tx.signatures).toHaveLength(1);
    expect((tx as { source?: string }).source).toBe(sourceKeypair.publicKey());

    logSpy.mockClear();
    await accountCommand.parseAsync([
      'node',
      'account',
      'multisig-setup',
      sourceKeypair.publicKey(),
      '--add-signer',
      `${SIGNER_A}:1`,
      '--secret',
      sourceKeypair.secret(),
      '--dry-run',
      '--json',
    ]);
    payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.signed).toBe(false);
    expect(payload.dryRun).toBe(true);
    tx = TransactionBuilder.fromXDR(payload.xdr, Networks.TESTNET);
    expect(tx.signatures).toHaveLength(0);
  });

  it('uses LOOM_SECRET_KEY when no --source is passed', async () => {
    const sourceKeypair = Keypair.random();
    process.env.LOOM_SECRET_KEY = sourceKeypair.secret();
    state.callMock.mockResolvedValueOnce(
      sampleAccount({
        account_id: sourceKeypair.publicKey(),
        signers: [{ key: sourceKeypair.publicKey(), weight: 1, type: 'ed25519_public_key' }],
        thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
      }),
    );

    await accountCommand.parseAsync([
      'node',
      'account',
      'multisig-setup',
      sourceKeypair.publicKey(),
      '--add-signer',
      `${SIGNER_A}:1`,
      '--json',
    ]);

    const payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.signed).toBe(true);
  });

  it('treats add/remove of the source key as a master-weight change', async () => {
    state.callMock.mockResolvedValue(sampleAccount());

    await accountCommand.parseAsync([
      'node',
      'account',
      'multisig-setup',
      SOURCE,
      '--add-signer',
      `${SOURCE}:3`,
      '--high',
      '3',
      '--json',
    ]);
    let payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.thresholds.after.masterWeight).toBe(3);

    logSpy.mockClear();
    state.callMock.mockResolvedValueOnce(
      sampleAccount({
        signers: [{ key: SOURCE, weight: 1, type: 'ed25519_public_key' }],
      }),
    );
    await accountCommand.parseAsync([
      'node',
      'account',
      'multisig-setup',
      SOURCE,
      '--remove-signer',
      SOURCE,
      '--allow-lockout',
      '--json',
    ]);
    payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.thresholds.after.masterWeight).toBe(0);
    expect(payload.lockout.detected).toBe(true);
    expect(payload.lockout.allowed).toBe(true);
  });

  it('aborts on lockout unless --allow-lockout is passed', async () => {
    state.callMock.mockResolvedValue(
      sampleAccount({
        signers: [{ key: SOURCE, weight: 1, type: 'ed25519_public_key' }],
        thresholds: { low_threshold: 1, med_threshold: 2, high_threshold: 3 },
      }),
    );

    await accountCommand.parseAsync([
      'node',
      'account',
      'multisig-setup',
      SOURCE,
      '--master-weight',
      '1',
      '--high',
      '2',
    ]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Lockout warning'));
    expect(process.exitCode).toBe(1);
    expect(logSpy).not.toHaveBeenCalled();

    process.exitCode = undefined;
    errorSpy.mockClear();
    await accountCommand.parseAsync([
      'node',
      'account',
      'multisig-setup',
      SOURCE,
      '--master-weight',
      '1',
      '--high',
      '2',
      '--json',
    ]);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0])).error).toContain('Lockout warning');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await accountCommand.parseAsync([
      'node',
      'account',
      'multisig-setup',
      SOURCE,
      '--master-weight',
      '1',
      '--high',
      '2',
      '--allow-lockout',
    ]);
    expect(output()).toContain('Lockout warning');
    expect(output()).toContain('Transaction XDR (unsigned):');
    expect(process.exitCode).toBeUndefined();
  });

  it('reports Horizon and network errors in text and JSON', async () => {
    state.callMock.mockRejectedValueOnce({ response: { status: 404 }, message: 'not found' });
    await accountCommand.parseAsync(['node', 'account', 'multisig-setup', SOURCE, '--low', '1']);
    expect(errorSpy).toHaveBeenCalledWith(
      'Error building multisig setup:',
      expect.stringContaining('not found'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.callMock.mockRejectedValueOnce('raw failure');
    await accountCommand.parseAsync([
      'node',
      'account',
      'multisig-setup',
      SOURCE,
      '--low',
      '1',
      '--json',
    ]);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0])).error).toBe('raw failure');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await accountCommand.parseAsync([
      'node',
      'account',
      'multisig-setup',
      SOURCE,
      '--low',
      '1',
      '-n',
      'bogus',
    ]);
    expect(errorSpy).toHaveBeenCalledWith(
      'Error building multisig setup:',
      expect.stringContaining('Unknown network'),
    );
    expect(process.exitCode).toBe(1);
  });
});
