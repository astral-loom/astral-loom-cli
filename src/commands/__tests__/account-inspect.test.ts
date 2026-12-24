import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';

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
import {
  BASE_RESERVE_STROOPS,
  buildAccountInspectionReport,
  formatStroopsAsXlm,
  parseStroopsFromDecimal,
} from '../../handlers/account.js';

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

describe('account inspection helpers', () => {
  it('parses and formats XLM/stroop values exactly', () => {
    expect(parseStroopsFromDecimal('1.2345678')).toBe(12_345_678n);
    expect(parseStroopsFromDecimal('-0.0000001')).toBe(-1n);
    expect(parseStroopsFromDecimal('1.23456789')).toBe(12_345_678n);
    expect(parseStroopsFromDecimal('not-a-number')).toBe(0n);
    expect(formatStroopsAsXlm(12_345_678n)).toBe('1.2345678');
    expect(formatStroopsAsXlm(-1n)).toBe('-0.0000001');
    expect(BASE_RESERVE_STROOPS).toBe(5_000_000n);
  });

  it('builds an inspection report with reserve, liabilities and sorted signers', () => {
    const report = buildAccountInspectionReport(sampleAccount(), 'testnet', SOURCE);

    // (2 + 3 + 2 - 1) * 0.5 XLM = 3 XLM; plus 5 XLM selling liabilities.
    expect(report.minimumReserveXlm).toBe('3.0000000');
    expect(report.sellingLiabilitiesXlm).toBe('5.0000000');
    expect(report.spendableXlm).toBe('92.0000000');
    expect(report.signers.map((signer) => signer.weight)).toEqual([2, 1, 1]);
    expect(new Set(report.signers.map((signer) => signer.key))).toEqual(
      new Set([SOURCE, SIGNER_A, SIGNER_B]),
    );
    expect(report.signers[0].key).toBe(SIGNER_A);
    expect(report.signers[0].sponsor).toBe(OTHER);
    expect(report.thresholds).toEqual({ masterWeight: 1, low: 1, med: 2, high: 3 });
    expect(report.dataEntryCount).toBe(2);
    expect(report.flags).toEqual({
      authRequired: true,
      authRevocable: false,
      authImmutable: true,
      authClawbackEnabled: false,
    });
  });

  it('falls back safely when optional Horizon fields are missing', () => {
    const report = buildAccountInspectionReport(
      {
        account_id: OTHER,
        sequence: '1',
        subentry_count: 0,
        num_sponsoring: 0,
        num_sponsored: 0,
        balances: [],
      },
      'testnet',
      OTHER,
    );
    expect(report.minimumReserveXlm).toBe('1.0000000');
    expect(report.spendableXlm).toBe('-1.0000000');
    expect(report.thresholds).toEqual({ masterWeight: 0, low: 0, med: 0, high: 0 });
    expect(report.signers).toEqual([]);
    expect(report.dataEntryCount).toBe(0);
    expect(report.flags.authRequired).toBe(false);
  });
});

describe('account inspect command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    state.config = {};
    state.horizonUrl = '';
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  const output = () => logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');

  it('rejects invalid public keys in text and JSON modes', async () => {
    await accountCommand.parseAsync(['node', 'account', 'inspect', 'NOT_A_KEY']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid Stellar public key'));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await accountCommand.parseAsync(['node', 'account', 'inspect', 'NOT_A_KEY', '--json']);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0])).hint).toEqual([]);
    expect(process.exitCode).toBe(1);
    expect(state.callMock).not.toHaveBeenCalled();
  });

  it('renders every inspection section and respects config network', async () => {
    state.config = { network: 'mainnet' };
    state.callMock.mockResolvedValueOnce(sampleAccount());

    await accountCommand.parseAsync(['node', 'account', 'inspect', SOURCE]);

    expect(state.horizonUrl).toBe('https://horizon.stellar.org');
    const text = output();
    expect(text).toContain('Account Overview');
    expect(text).toContain('Sequence: 123456789');
    expect(text).toContain('Minimum reserve: 3.0000000 XLM');
    expect(text).toContain('Spendable XLM: 92.0000000 XLM');
    expect(text).toContain('Flags');
    expect(text).toContain('Auth clawback enabled: false');
    expect(text).toContain('Thresholds');
    expect(text).toContain('High: 3');
    expect(text).toContain('Signers (sorted by weight)');
    expect(text.indexOf(SIGNER_A)).toBeLessThan(text.indexOf(SIGNER_B));
    expect(text).toContain('Data Entry count: 2');
    expect(process.exitCode).toBeUndefined();
  });

  it('uses a CLI network over config and outputs clean JSON', async () => {
    state.config = { network: 'mainnet' };
    state.callMock.mockResolvedValueOnce(sampleAccount());

    await accountCommand.parseAsync([
      'node',
      'account',
      'inspect',
      SOURCE,
      '-n',
      'testnet',
      '--json',
    ]);

    expect(state.horizonUrl).toBe('https://horizon-testnet.stellar.org');
    const payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.account).toBe(SOURCE);
    expect(payload.network).toBe('testnet');
    expect(payload.minimumReserveStroops).toBe('30000000');
    expect(payload.sellingLiabilitiesStroops).toBe('50000000');
    expect(payload.spendableStroops).toBe('920000000');
    expect(payload.signers).toHaveLength(3);
    expect(process.exitCode).toBeUndefined();
  });

  it('reports 404 unfunded accounts clearly in text and JSON', async () => {
    const notFound = { response: { status: 404 }, message: 'Request failed with status code 404' };
    state.callMock.mockRejectedValueOnce(notFound);
    await accountCommand.parseAsync(['node', 'account', 'inspect', SOURCE]);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('is not funded on testnet (404)'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.callMock.mockRejectedValueOnce(notFound);
    await accountCommand.parseAsync(['node', 'account', 'inspect', SOURCE, '--json']);
    const payload = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(payload.error).toContain('is not funded');
    expect(payload.hint[0].code).toBe('http_404');
    expect(process.exitCode).toBe(1);
  });

  it('reports other Horizon and network failures in text and JSON', async () => {
    state.callMock.mockRejectedValueOnce(new Error('boom'));
    await accountCommand.parseAsync(['node', 'account', 'inspect', SOURCE]);
    expect(errorSpy).toHaveBeenCalledWith('Error inspecting account:', 'boom');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.callMock.mockRejectedValueOnce('raw failure');
    await accountCommand.parseAsync(['node', 'account', 'inspect', SOURCE, '--json']);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0])).error).toBe('raw failure');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await accountCommand.parseAsync(['node', 'account', 'inspect', SOURCE, '-n', 'bogus']);
    expect(errorSpy).toHaveBeenCalledWith(
      'Error inspecting account:',
      expect.stringContaining('Unknown network'),
    );
    expect(process.exitCode).toBe(1);
  });
});
