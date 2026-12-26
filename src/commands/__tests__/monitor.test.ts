import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  account: {} as Record<string, unknown>,
  ledger: [{ base_reserve_in_stroops: 5_000_000 }] as unknown[],
  accountCall: vi.fn(),
  horizonUrl: '',
}));

vi.mock('../config.js', () => ({ readConfig: () => state.config }));
vi.mock('../../config/aliases.js', () => ({
  resolveAddressOrAlias: (value: string) => value,
}));

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  return {
    ...actual,
    Horizon: {
      ...actual.Horizon,
      Server: class MockHorizon {
        constructor(url: string) {
          state.horizonUrl = url;
        }
        accounts() {
          return {
            accountId: () => ({
              call: async () => {
                state.accountCall();
                return state.account;
              },
            }),
          };
        }
        ledgers() {
          return {
            order: () => ({ limit: () => ({ call: async () => ({ records: state.ledger }) }) }),
          };
        }
      },
    },
  };
});

import { Command } from 'commander';
import { monitorCommand } from '../monitor.js';
import { buildPlan, fetchSnapshot, MIN_WATCH_INTERVAL_MS } from '../../handlers/monitor.js';

const ACCOUNT = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();

function account(over: Record<string, unknown> = {}) {
  return {
    subentry_count: 1,
    num_sponsoring: 0,
    num_sponsored: 0,
    balances: [
      { asset_type: 'native', balance: '100.0000000', selling_liabilities: '10.0000000' },
      {
        asset_type: 'credit_alphanum4',
        asset_code: 'USDC',
        asset_issuer: ISSUER,
        balance: '25.5000000',
      },
    ],
    ...over,
  };
}

describe('loom monitor address', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  const out = () => logSpy.mock.calls.map((c: unknown[]) => c.map(String).join(' ')).join('\n');
  const err = () => errorSpy.mock.calls.map((c: unknown[]) => c.map(String).join(' ')).join('\n');
  const run = (...args: string[]) =>
    monitorCommand.parseAsync(['node', 'loom', 'address', ACCOUNT, ...args]);

  beforeEach(() => {
    const address = monitorCommand.commands[0];
    for (const option of address.options) {
      address.setOptionValueWithSource(option.attributeName(), undefined, 'default');
    }
    address.setOptionValueWithSource('network', 'testnet', 'default');
    address.setOptionValueWithSource('interval', '30000', 'default');
    state.config = {};
    state.account = account();
    state.ledger = [{ base_reserve_in_stroops: 5_000_000 }];
    state.accountCall.mockReset();
    state.horizonUrl = '';
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('exits 0 and prints a table when everything is healthy', async () => {
    await run('--min-xlm', '50', '--min-spendable-xlm', '80');
    expect(process.exitCode).toBe(0);
    expect(out()).toContain('min-xlm');
    expect(out()).toContain('ok');
  });

  it('exits 1 when total XLM is below the minimum', async () => {
    await run('--min-xlm', '100.0000001');
    expect(process.exitCode).toBe(1);
    expect(out()).toContain('ALERT');
  });

  it('computes spendable from reserve and selling liabilities with exact stroops', async () => {
    // 100 - (2+1)*0.5 - 10 = 88.5 spendable.
    await run('--min-spendable-xlm', '88.5000000', '--json');
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(out())).toMatchObject({
      spendable: '88.5000000',
      reserve: '1.5000000',
      healthy: true,
    });
    logSpy.mockClear();
    await run('--min-spendable-xlm', '88.5000001', '--json');
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(out()).alerts[0]).toMatchObject({
      check: 'min-spendable-xlm',
      breached: true,
    });
  });

  it('prints machine-readable alert status under --json', async () => {
    await run('--min-xlm', '500', '--json');
    const report = JSON.parse(out());
    expect(report).toMatchObject({
      account: ACCOUNT,
      network: 'testnet',
      healthy: false,
      balance: '100.0000000',
      alerts: [
        { check: 'min-xlm', breached: true, actual: '100.0000000', threshold: '500.0000000' },
      ],
    });
    expect(typeof report.checkedAt).toBe('string');
    expect(out()).not.toContain('\n');
  });

  it('checks an issued asset balance and treats a missing trustline as zero', async () => {
    await run('--asset', `USDC:${ISSUER}`, '--min-asset', '25.5', '--json');
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(out()).assetBalance).toBe('25.5000000');
    logSpy.mockClear();
    await run('--asset', `EURC:${ISSUER}`, '--min-asset', '1', '--json');
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(out()).assetBalance).toBe('0.0000000');
  });

  it('supports csv and ndjson formats, and a healthy row when no thresholds are set', async () => {
    await run('--min-xlm', '1', '--format', 'csv');
    expect(out()).toContain('account,actual,check,network,status,threshold');
    logSpy.mockClear();
    await run('--format', 'ndjson');
    expect(JSON.parse(out())).toMatchObject({ check: 'none', status: 'ok' });
  });

  it('falls back to the default base reserve when the ledger does not report one', async () => {
    state.ledger = [];
    await run('--min-spendable-xlm', '88.5', '--json');
    expect(JSON.parse(out()).reserve).toBe('1.5000000');
  });

  it('handles accounts with no native line, sponsorship fields or missing counters', async () => {
    state.account = { subentry_count: 0, balances: [] };
    await run('--min-xlm', '1', '--json');
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(out()).balance).toBe('0.0000000');
  });

  it('uses the configured network and horizon url when flags are absent', async () => {
    state.config = { network: 'mainnet', horizonUrl: 'https://horizon.example' };
    await run('--json');
    expect(state.horizonUrl).toBe('https://horizon.example');
    expect(JSON.parse(out()).network).toBe('mainnet');
  });

  it('lets --network and --horizon-url override the config', async () => {
    state.config = { network: 'mainnet' };
    await run('-n', 'futurenet', '--horizon-url', 'https://custom.example', '--json');
    expect(JSON.parse(out()).network).toBe('futurenet');
    expect(state.horizonUrl).toBe('https://custom.example');
  });

  it('allows a local http horizon only with --allow-http', async () => {
    await run('--horizon-url', 'http://localhost:8000', '--allow-http', '--json');
    expect(process.exitCode).toBe(0);
    process.exitCode = undefined;
    await run('--horizon-url', 'http://localhost:8000', '--json');
    expect(process.exitCode).not.toBe(0);
  });

  describe('validation (no network call)', () => {
    it.each([
      [['--min-xlm', 'abc'], '--min-xlm'],
      [['--min-spendable-xlm', '-1'], '--min-spendable-xlm'],
      [['--asset', `USDC:${ISSUER}`], '--asset and --min-asset'],
      [['--min-asset', '5'], '--asset and --min-asset'],
      [['--asset', 'native', '--min-asset', '1'], 'issued asset'],
      [['--min-xlm', '1', '--format', 'xml'], 'Unsupported --format'],
      [['--watch', '--interval', '10'], '--interval'],
      [['--watch', '--interval', 'x'], '--interval'],
    ])('rejects %j', async (args, message) => {
      await run(...(args as string[]));
      expect(process.exitCode).not.toBe(0);
      expect(err()).toContain(message);
      expect(state.accountCall).not.toHaveBeenCalled();
    });

    it('rejects an invalid public key', async () => {
      await monitorCommand.parseAsync(['node', 'loom', 'address', 'GNOTAKEY']);
      expect(process.exitCode).not.toBe(0);
      expect(err()).toContain('Invalid Stellar public key');
    });

    it('reports errors as JSON with --json', async () => {
      await run('--min-xlm', 'abc', '--json');
      expect(JSON.parse(err()).error).toContain('--min-xlm');
    });

    it('reports a Horizon failure as an error', async () => {
      state.accountCall.mockImplementation(() => {
        throw new Error('horizon down');
      });
      await run('--min-xlm', '1');
      expect(process.exitCode).not.toBe(0);
      expect(err()).toContain('horizon down');
    });
  });

  describe('--watch', () => {
    it('keeps checking until SIGINT, then exits cleanly with the last status', async () => {
      const done = run(
        '--min-xlm',
        '500',
        '--watch',
        '--interval',
        String(MIN_WATCH_INTERVAL_MS),
        '--json',
      );
      await vi.waitFor(() => expect(state.accountCall).toHaveBeenCalledTimes(1));
      const listenersBefore = process.listenerCount('SIGINT');
      process.emit('SIGINT');
      await done;
      expect(process.exitCode).toBe(1);
      expect(process.listenerCount('SIGINT')).toBeLessThan(listenersBefore);
    });

    it('checks again after the interval and exits 0 when healthy', async () => {
      vi.useFakeTimers();
      try {
        const done = run('--min-xlm', '1', '--watch', '--interval', '1000', '--json');
        await vi.advanceTimersByTimeAsync(2500);
        expect(state.accountCall.mock.calls.length).toBeGreaterThanOrEqual(2);
        process.emit('SIGINT');
        await vi.advanceTimersByTimeAsync(10);
        await done;
        expect(process.exitCode).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe('buildPlan', () => {
  it('returns empty thresholds when none are given', () => {
    expect(buildPlan({ network: 'testnet' })).toEqual({ thresholds: {}, asset: undefined });
  });

  it('parses thresholds into stroops', () => {
    expect(
      buildPlan({ network: 'testnet', minXlm: '1', minSpendableXlm: '0.5' }).thresholds,
    ).toEqual({
      minXlm: 10_000_000n,
      minSpendableXlm: 5_000_000n,
    });
  });
});

describe('fetchSnapshot', () => {
  it('reads balances and ledger reserve through Horizon', async () => {
    state.account = account({ num_sponsoring: 2, num_sponsored: 1 });
    const server = new (await import('@stellar/stellar-sdk')).Horizon.Server('https://x');
    const snap = await fetchSnapshot(server, ACCOUNT, { code: 'USDC', issuer: ISSUER });
    expect(snap).toMatchObject({
      balance: 1_000_000_000n,
      sellingLiabilities: 100_000_000n,
      numSponsoring: 2,
      numSponsored: 1,
      assetBalance: 255_000_000n,
    });
    expect(new Command('x')).toBeTruthy();
  });
});
