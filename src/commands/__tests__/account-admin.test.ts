import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Keypair, Networks, TransactionBuilder } from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  horizonUrl: '',
  accountCall: vi.fn(),
  offersCall: vi.fn(),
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
            accountId: (id: string) => ({
              call: () => state.accountCall(id),
            }),
          };
        }
        offers() {
          return {
            forAccount: (id: string) => ({
              call: () => state.offersCall(id),
            }),
          };
        }
      },
    },
  };
});

import { accountCommand } from '../account.js';
import {
  accountDataEntries,
  accountFlagBitmask,
  decodeAccountDataEntries,
  parseAccountFlagName,
} from '../../handlers/account.js';

const ALICE = Keypair.random().publicKey();
const BOB = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();

function makeAccount(overrides: Record<string, unknown> = {}) {
  return {
    account_id: ALICE,
    sequence: '42',
    subentry_count: 0,
    num_sponsoring: 0,
    num_sponsored: 0,
    thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
    flags: {},
    balances: [{ asset_type: 'native', balance: '100.0000000', selling_liabilities: '0' }],
    signers: [],
    data: {},
    ...overrides,
  };
}

function mockAccounts(accounts: Record<string, unknown>): void {
  state.accountCall.mockImplementation(async (id: string) => {
    if (id in accounts) {
      const account = accounts[id];
      if (account instanceof Error) throw account;
      return account;
    }
    throw { response: { status: 404 }, message: 'not found' };
  });
}

function lastJson(spy: ReturnType<typeof vi.spyOn>): Record<string, unknown> {
  return JSON.parse(String(spy.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
}

function lastErrorJson(): Record<string, unknown> {
  return JSON.parse(String(errorSpy.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
}

let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  state.config = {};
  state.horizonUrl = '';
  state.accountCall.mockReset();
  state.offersCall.mockReset();
  state.offersCall.mockResolvedValue({ records: [] });
  process.exitCode = undefined;
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe('account helper exports', () => {
  it('parses flag aliases and rejects unknown targets', () => {
    expect(parseAccountFlagName('Auth Required')).toBe(1);
    expect(parseAccountFlagName('auth___required')).toBe(1);
    expect(parseAccountFlagName('clawback-enabled')).toBe(8);
    expect(parseAccountFlagName('unknown')).toBeNull();
  });

  it('reads data entries and computes flag bitmasks', () => {
    expect(accountDataEntries(makeAccount({ data_attr: { a: 'YQ==' } }) as never)).toEqual({
      a: 'YQ==',
    });
    expect(accountDataEntries(makeAccount({ data: { b: 'Yg==' } }) as never)).toEqual({
      b: 'Yg==',
    });
    expect(
      accountFlagBitmask({
        auth_required: true,
        auth_revocable: true,
        auth_immutable: true,
        auth_clawback_enabled: true,
      }),
    ).toBe(15);
    expect(decodeAccountDataEntries({ text: 'd29ybGQ=', binary: '//4=' })).toEqual([
      { key: 'text', base64: 'd29ybGQ=', utf8: 'world' },
      { key: 'binary', base64: '//4=', utf8: null },
    ]);
  });
});

describe('account merge command', () => {
  it('builds an unsigned merge transaction in text mode', async () => {
    mockAccounts({ [ALICE]: makeAccount(), [BOB]: makeAccount() });
    state.offersCall.mockRejectedValueOnce(new Error('offers unavailable'));

    await accountCommand.parseAsync(['node', 'account', 'merge', ALICE, BOB]);

    expect(state.accountCall).toHaveBeenNthCalledWith(1, BOB);
    expect(state.accountCall).toHaveBeenNthCalledWith(2, ALICE);
    expect(state.offersCall).toHaveBeenCalledWith(ALICE);
    expect(process.exitCode).toBeUndefined();
    const xdrOutput = String(logSpy.mock.calls.at(-1)?.[0]);
    const transaction = TransactionBuilder.fromXDR(xdrOutput, Networks.TESTNET);
    expect(transaction.operations[0].type).toBe('accountMerge');
    expect((transaction.operations[0] as unknown as { destination: string }).destination).toBe(BOB);
  });

  it('supports JSON output, config network fallback, memos, and array offers', async () => {
    state.config = { network: 'futurenet' };
    mockAccounts({
      [ALICE]: makeAccount({ sequence: '7' }),
      [BOB]: makeAccount({ balances: [] }),
    });
    state.offersCall.mockResolvedValueOnce([]);

    await accountCommand.parseAsync([
      'node',
      'account',
      'merge',
      ALICE,
      BOB,
      '--fee',
      '250',
      '--timeout',
      '60',
      '--memo',
      'hello',
      '--json',
    ]);

    const payload = lastJson(logSpy);
    expect(payload).toMatchObject({
      source: ALICE,
      destination: BOB,
      network: 'futurenet',
    });
    expect(payload.xdr).toBe(payload.transactionXdr);
    expect(payload.xdr).toBe(payload.unsignedXdr);
    const transaction = TransactionBuilder.fromXDR(String(payload.xdr), Networks.FUTURENET);
    const memo = 'memo' in transaction ? transaction.memo.value : null;
    expect(Buffer.from(memo as Buffer).toString('utf8')).toBe('hello');
    expect(transaction.fee).toBe('250');
  });

  it('rejects invalid and identical accounts in text and JSON modes', async () => {
    await accountCommand.parseAsync(['node', 'account', 'merge', 'BAD', BOB]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid Stellar public key'));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await accountCommand.parseAsync(['node', 'account', 'merge', ALICE, 'BAD', '--json']);
    expect(lastErrorJson().error).toContain('Invalid Stellar public key');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await accountCommand.parseAsync(['node', 'account', 'merge', ALICE, ALICE, '--json']);
    expect(lastErrorJson().error).toContain('Cannot merge an account into itself');
    expect(process.exitCode).toBe(1);
    expect(state.accountCall).not.toHaveBeenCalled();
  });

  it('reports preflight blockers in JSON and text modes', async () => {
    mockAccounts({
      [ALICE]: makeAccount({
        subentry_count: 2,
        num_sponsoring: 1,
        flags: { auth_immutable: true },
        balances: [
          { asset_type: 'native', balance: '10' },
          { asset_type: 'credit_alphanum4', balance: '5' },
        ],
        data: { one: 'YQ==', two: 'Yg==' },
      }),
      [BOB]: makeAccount(),
    });
    state.offersCall.mockResolvedValueOnce({ records: [{ id: '1' }, { id: '2' }, { id: '3' }] });

    await accountCommand.parseAsync(['node', 'account', 'merge', ALICE, BOB, '--json']);
    const payload = lastErrorJson();
    expect(payload.error).toBe('Preflight failed');
    expect(payload.blockers).toEqual([
      'subentry_count is 2 (must be 0)',
      'active sponsorships: num_sponsoring=1',
      'AUTH_IMMUTABLE flag is set',
      'non-zero trustlines: 1',
      'data entries: 2',
      'open offers: 3',
    ]);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.offersCall.mockReset();
    state.offersCall.mockResolvedValueOnce({ records: [{ id: '1' }] });
    mockAccounts({
      [ALICE]: makeAccount({
        balances: [{ asset_type: 'credit_alphanum4', balance: '5' }],
      }),
      [BOB]: makeAccount(),
    });
    await accountCommand.parseAsync(['node', 'account', 'merge', ALICE, BOB]);
    expect(errorSpy).toHaveBeenCalledWith('Preflight blockers:');
    expect(errorSpy).toHaveBeenCalledWith('- non-zero trustlines: 1');
    expect(errorSpy).toHaveBeenCalledWith('- open offers: 1');
    expect(process.exitCode).toBe(1);
  });

  it('reports missing accounts as preflight blockers', async () => {
    mockAccounts({});
    state.offersCall.mockResolvedValueOnce({ records: [] });
    await accountCommand.parseAsync(['node', 'account', 'merge', ALICE, BOB, '--json']);
    expect(lastErrorJson().blockers).toEqual([
      'destination account does not exist',
      'source account does not exist',
    ]);
    expect(process.exitCode).toBe(1);
  });

  it('handles invalid networks and overlong memos', async () => {
    mockAccounts({ [ALICE]: makeAccount(), [BOB]: makeAccount() });
    await accountCommand.parseAsync(['node', 'account', 'merge', ALICE, BOB, '-n', 'bogus']);
    expect(errorSpy).toHaveBeenCalledWith(
      'Error merging account:',
      expect.stringContaining('Unknown network'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await accountCommand.parseAsync([
      'node',
      'account',
      'merge',
      ALICE,
      BOB,
      '--memo',
      'x'.repeat(29),
      '--json',
    ]);
    expect(lastErrorJson().error).toContain('max 28 bytes');
    expect(process.exitCode).toBe(1);
  });
});

describe('account sponsor command', () => {
  it('builds a create-account sponsorship transaction in text mode', async () => {
    mockAccounts({ [ALICE]: makeAccount({ sequence: '10' }) });

    await accountCommand.parseAsync([
      'node',
      'account',
      'sponsor',
      '--sponsor',
      ALICE,
      '--sponsored',
      BOB,
      '--create-account',
    ]);

    expect(logSpy).toHaveBeenCalledWith('Multi-signature required:');
    expect(logSpy).toHaveBeenCalledWith(`  - ${ALICE}`);
    const xdrOutput = String(logSpy.mock.calls.at(-1)?.[0]);
    const transaction = TransactionBuilder.fromXDR(xdrOutput, Networks.TESTNET);
    expect(transaction.operations.map((op) => op.type)).toEqual([
      'beginSponsoringFutureReserves',
      'createAccount',
      'endSponsoringFutureReserves',
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it('builds a trustline sponsorship transaction in JSON mode', async () => {
    mockAccounts({ [ALICE]: makeAccount({ sequence: '11' }) });

    await accountCommand.parseAsync([
      'node',
      'account',
      'sponsor',
      '--sponsor',
      ALICE,
      '--sponsored',
      BOB,
      '--trustline',
      `USD:${ISSUER}`,
      '--limit',
      '500',
      '--memo',
      'memo',
      '--json',
    ]);

    const payload = lastJson(logSpy);
    expect(payload).toMatchObject({
      sponsor: ALICE,
      sponsored: BOB,
      signers: [ALICE, BOB],
      signingInstructions: [ALICE, BOB],
      network: 'testnet',
    });
    const transaction = TransactionBuilder.fromXDR(String(payload.xdr), Networks.TESTNET);
    expect(transaction.operations.map((op) => op.type)).toEqual([
      'beginSponsoringFutureReserves',
      'changeTrust',
      'endSponsoringFutureReserves',
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it('validates sponsor arguments in text and JSON modes', async () => {
    const cases: Array<[string[], RegExp]> = [
      [['--sponsored', BOB], /Both --sponsor and --sponsored are required/],
      [['--sponsor', ALICE], /Both --sponsor and --sponsored are required/],
      [['--sponsor', 'BAD', '--sponsored', BOB, '--create-account'], /Invalid sponsor public key/],
      [
        ['--sponsor', ALICE, '--sponsored', 'BAD', '--create-account'],
        /Invalid sponsored public key/,
      ],
      [
        ['--sponsor', ALICE, '--sponsored', ALICE, '--create-account'],
        /Sponsor and sponsored accounts must be different/,
      ],
      [['--sponsor', ALICE, '--sponsored', BOB], /Specify --create-account or --trustline/],
    ];
    for (const [args, pattern] of cases) {
      process.exitCode = undefined;
      errorSpy.mockClear();
      await accountCommand.parseAsync(['node', 'account', 'sponsor', ...args]);
      expect(String(errorSpy.mock.calls.at(-1)?.[0])).toMatch(pattern);
      expect(process.exitCode).toBe(1);
    }

    process.exitCode = undefined;
    errorSpy.mockClear();
    mockAccounts({ [ALICE]: makeAccount() });
    await accountCommand.parseAsync([
      'node',
      'account',
      'sponsor',
      '--sponsor',
      ALICE,
      '--sponsored',
      BOB,
      '--trustline',
      'NOCOLON',
    ]);
    expect(String(errorSpy.mock.calls.at(-1)?.[0])).toContain('Trustline must be in CODE:ISSUER');

    process.exitCode = undefined;
    errorSpy.mockClear();
    await accountCommand.parseAsync([
      'node',
      'account',
      'sponsor',
      '--sponsor',
      ALICE,
      '--sponsored',
      BOB,
      '--trustline',
      'USD:NOTAKEY',
      '--json',
    ]);
    expect(lastErrorJson().error).toContain('Invalid trustline issuer');
    expect(state.accountCall).toHaveBeenCalledWith(ALICE);
  });

  it('reports a missing sponsor account', async () => {
    mockAccounts({});
    await accountCommand.parseAsync([
      'node',
      'account',
      'sponsor',
      '--sponsor',
      ALICE,
      '--sponsored',
      BOB,
      '--create-account',
      '--json',
    ]);
    expect(lastErrorJson().error).toBe('Sponsor account does not exist on network.');
    expect(process.exitCode).toBe(1);
  });

  it('handles network and transaction build errors', async () => {
    mockAccounts({ [ALICE]: makeAccount() });
    await accountCommand.parseAsync([
      'node',
      'account',
      'sponsor',
      '--sponsor',
      ALICE,
      '--sponsored',
      BOB,
      '--create-account',
      '-n',
      'bogus',
    ]);
    expect(errorSpy).toHaveBeenCalledWith(
      'Error building sponsored transaction:',
      expect.stringContaining('Unknown network'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await accountCommand.parseAsync([
      'node',
      'account',
      'sponsor',
      '--sponsor',
      ALICE,
      '--sponsored',
      BOB,
      '--create-account',
      '--memo',
      'x'.repeat(29),
      '--json',
    ]);
    expect(lastErrorJson().error).toContain('max 28 bytes');
    expect(process.exitCode).toBe(1);
  });
});

describe('account flags command', () => {
  it('inspects account flags in text and JSON modes', async () => {
    mockAccounts({
      [ALICE]: makeAccount({
        flags: { auth_required: true, auth_clawback_enabled: true },
      }),
    });

    await accountCommand.parseAsync(['node', 'account', 'flags', ALICE]);
    expect(logSpy).toHaveBeenCalledWith(`Account: ${ALICE}`);
    expect(logSpy).toHaveBeenCalledWith('Flags bitmask: 9');
    expect(logSpy).toHaveBeenCalledWith('AUTH_REQUIRED: true');
    expect(logSpy).toHaveBeenCalledWith('AUTH_REVOCABLE: false');
    expect(logSpy).toHaveBeenCalledWith('AUTH_CLAWBACK_ENABLED: true');

    logSpy.mockClear();
    await accountCommand.parseAsync(['node', 'account', 'flags', ALICE, '--json']);
    expect(lastJson(logSpy)).toMatchObject({
      publicKey: ALICE,
      network: 'testnet',
      flags: { auth_required: true, auth_clawback_enabled: true },
      bitmask: 9,
    });
  });

  it('builds set and clear flag transactions', async () => {
    mockAccounts({
      [ALICE]: makeAccount({
        flags: { auth_revocable: true },
        sequence: '15',
      }),
    });

    await accountCommand.parseAsync([
      'node',
      'account',
      'flags',
      ALICE,
      '--set',
      'auth_required',
      'auth_revocable',
      'auth_clawback_enabled',
      '--clear',
      'auth_immutable',
      '--json',
    ]);
    const payload = lastJson(logSpy);
    expect(payload).toMatchObject({
      publicKey: ALICE,
      network: 'testnet',
      setFlags: 11,
      clearFlags: 4,
      bitmask: 2,
    });
    const transaction = TransactionBuilder.fromXDR(String(payload.xdr), Networks.TESTNET);
    expect(transaction.operations[0].type).toBe('setOptions');
    expect(process.exitCode).toBeUndefined();

    logSpy.mockClear();
    await accountCommand.parseAsync([
      'node',
      'account',
      'flags',
      ALICE,
      '--clear',
      'auth_revocable',
    ]);
    expect(typeof logSpy.mock.calls.at(-1)?.[0]).toBe('string');
    expect(process.exitCode).toBeUndefined();
  });

  it('requires confirmation for immutable and revocation for clawback', async () => {
    mockAccounts({ [ALICE]: makeAccount() });

    await accountCommand.parseAsync(['node', 'account', 'flags', ALICE, '--set', 'auth_immutable']);
    expect(errorSpy).toHaveBeenCalledWith('Setting AUTH_IMMUTABLE requires --confirm-immutable.');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await accountCommand.parseAsync([
      'node',
      'account',
      'flags',
      ALICE,
      '--set',
      'auth_immutable',
      '--confirm-immutable',
      '--json',
    ]);
    expect(lastJson(logSpy).setFlags).toBe(4);
    expect(process.exitCode).toBeUndefined();

    process.exitCode = undefined;
    errorSpy.mockClear();
    await accountCommand.parseAsync([
      'node',
      'account',
      'flags',
      ALICE,
      '--set',
      'auth_clawback_enabled',
      '--json',
    ]);
    expect(lastErrorJson().error).toContain('requires AUTH_REVOCABLE');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    mockAccounts({
      [ALICE]: makeAccount({ flags: { auth_revocable: true } }),
    });
    await accountCommand.parseAsync([
      'node',
      'account',
      'flags',
      ALICE,
      '--set',
      'auth_clawback_enabled',
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it('rejects invalid keys, unknown flags, and missing accounts', async () => {
    await accountCommand.parseAsync(['node', 'account', 'flags', 'BAD']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid Stellar public key'));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    mockAccounts({ [ALICE]: makeAccount() });
    await accountCommand.parseAsync(['node', 'account', 'flags', ALICE, '--set', 'nope']);
    expect(errorSpy).toHaveBeenCalledWith('Unknown flag: nope');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await accountCommand.parseAsync([
      'node',
      'account',
      'flags',
      ALICE,
      '--clear',
      'nope',
      '--json',
    ]);
    expect(lastErrorJson().error).toBe('Unknown flag: nope');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    mockAccounts({});
    await accountCommand.parseAsync(['node', 'account', 'flags', ALICE]);
    expect(errorSpy).toHaveBeenCalledWith('Account does not exist on network.');
    expect(process.exitCode).toBe(1);
  });

  it('handles network errors', async () => {
    mockAccounts({ [ALICE]: makeAccount() });
    await accountCommand.parseAsync(['node', 'account', 'flags', ALICE, '-n', 'bogus']);
    expect(errorSpy).toHaveBeenCalledWith(
      'Error configuring flags:',
      expect.stringContaining('Unknown network'),
    );
    expect(process.exitCode).toBe(1);
  });
});

describe('account data command', () => {
  it('lists account data entries in text and JSON modes', async () => {
    const world = Buffer.from('world').toString('base64');
    const binary = Buffer.from([0xff, 0xfe]).toString('base64');
    mockAccounts({
      [ALICE]: makeAccount({
        data: { greeting: world, blob: binary },
      }),
    });

    await accountCommand.parseAsync(['node', 'account', 'data', ALICE]);
    const rendered = String(logSpy.mock.calls.at(-1)?.[0]);
    expect(rendered).toContain('greeting');
    expect(rendered).toContain('world');
    expect(rendered).toContain('(binary)');

    logSpy.mockClear();
    mockAccounts({
      [ALICE]: makeAccount({ data_attr: { key: Buffer.from('value').toString('base64') } }),
    });
    await accountCommand.parseAsync(['node', 'account', 'data', ALICE, '--json']);
    expect(lastJson(logSpy)).toEqual({
      publicKey: ALICE,
      network: 'testnet',
      data: [
        {
          key: 'key',
          base64: Buffer.from('value').toString('base64'),
          utf8: 'value',
        },
      ],
    });
  });

  it('builds set and delete ManageData transactions', async () => {
    mockAccounts({ [ALICE]: makeAccount({ sequence: '20' }) });

    await accountCommand.parseAsync([
      'node',
      'account',
      'data',
      ALICE,
      '--set',
      'name=loom',
      '--delete',
      'old',
      '--json',
    ]);
    const payload = lastJson(logSpy);
    expect(payload).toMatchObject({ publicKey: ALICE, network: 'testnet' });
    const transaction = TransactionBuilder.fromXDR(String(payload.xdr), Networks.TESTNET);
    expect(transaction.operations.map((op) => op.type)).toEqual(['manageData', 'manageData']);
    expect(process.exitCode).toBeUndefined();

    logSpy.mockClear();
    await accountCommand.parseAsync([
      'node',
      'account',
      'data',
      ALICE,
      '--set',
      'encoded=aGVsbG8=',
      '--base64',
    ]);
    expect(typeof logSpy.mock.calls.at(-1)?.[0]).toBe('string');
    expect(process.exitCode).toBeUndefined();
  });

  it('validates data entries and keys', async () => {
    await accountCommand.parseAsync(['node', 'account', 'data', 'BAD']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid Stellar public key'));
    expect(process.exitCode).toBe(1);

    mockAccounts({ [ALICE]: makeAccount() });
    const invalidSetCases: Array<[string[], RegExp]> = [
      [['--set', 'missing_equals'], /Invalid --set entry/],
      [['--set', '=value'], /Data key must be 1-64 bytes, got 0/],
      [['--set', `${'k'.repeat(65)}=value`], /Data key must be 1-64 bytes, got 65/],
      [['--set', `key=${'v'.repeat(65)}`], /Data value must be at most 64 bytes, got 65/],
      [['--delete', `${'d'.repeat(65)}`], /Data key must be 1-64 bytes, got 65/],
    ];
    for (const [args, pattern] of invalidSetCases) {
      process.exitCode = undefined;
      errorSpy.mockClear();
      await accountCommand.parseAsync(['node', 'account', 'data', ALICE, ...args]);
      expect(String(errorSpy.mock.calls.at(-1)?.[0])).toMatch(pattern);
      expect(process.exitCode).toBe(1);
    }

    process.exitCode = undefined;
    errorSpy.mockClear();
    mockAccounts({});
    await accountCommand.parseAsync(['node', 'account', 'data', ALICE, '--json']);
    expect(lastErrorJson().error).toBe('Account does not exist on network.');
    expect(process.exitCode).toBe(1);
  });

  it('handles network errors', async () => {
    mockAccounts({ [ALICE]: makeAccount() });
    await accountCommand.parseAsync(['node', 'account', 'data', ALICE, '-n', 'bogus']);
    expect(errorSpy).toHaveBeenCalledWith(
      'Error managing data:',
      expect.stringContaining('Unknown network'),
    );
    expect(process.exitCode).toBe(1);
  });
});
