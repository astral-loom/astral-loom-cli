import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  horizonUrl: '',
  feeStatsMock: vi.fn(),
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
        feeStats() {
          return state.feeStatsMock();
        }
      },
    },
  };
});

import { feeStatsCommand } from '../fee-stats.js';

const sampleFeeStats = {
  last_ledger: '51234567',
  last_ledger_base_fee: '100',
  ledger_capacity_usage: '0.42',
  fee_charged: {
    max: '5000',
    min: '100',
    mode: '100',
    p10: '100',
    p20: '100',
    p30: '100',
    p40: '100',
    p50: '150',
    p60: '200',
    p70: '250',
    p80: '300',
    p90: '500',
    p95: '1000',
    p99: '2500',
  },
  max_fee: {
    max: '100000',
    min: '100',
    mode: '1000',
    p10: '100',
    p20: '100',
    p30: '200',
    p40: '500',
    p50: '1000',
    p60: '1500',
    p70: '2000',
    p80: '3000',
    p90: '5000',
    p95: '10000',
    p99: '50000',
  },
};

describe('fee-stats command', () => {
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

  it('renders fee percentiles table for testnet by default and respects saved config', async () => {
    state.feeStatsMock.mockResolvedValueOnce(sampleFeeStats);

    await feeStatsCommand.parseAsync(['node', 'fee-stats']);
    expect(state.horizonUrl).toBe('https://horizon-testnet.stellar.org');
    const output = logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
    expect(output).toContain('Ledger #51234567');
    expect(output).toContain('42.0%');
    expect(output).toContain('Min');
    expect(output).toContain('Mode');
    expect(output).toContain('p50');
    expect(output).toContain('p90');
    expect(output).toContain('p99');
    expect(output).toContain('2500');
    expect(process.exitCode).toBeUndefined();

    state.config = { network: 'mainnet' };
    state.feeStatsMock.mockResolvedValueOnce(sampleFeeStats);
    await feeStatsCommand.parseAsync(['node', 'fee-stats']);
    expect(state.horizonUrl).toBe('https://horizon.stellar.org');
  });

  it('supports futurenet and --json output', async () => {
    state.feeStatsMock.mockResolvedValueOnce(sampleFeeStats);

    await feeStatsCommand.parseAsync(['node', 'fee-stats', '-n', 'futurenet', '--json']);
    expect(state.horizonUrl).toBe('https://horizon-futurenet.stellar.org');
    const parsed = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(parsed.network).toBe('futurenet');
    expect(parsed.last_ledger).toBe('51234567');
    expect(parsed.fee_charged.p99).toBe('2500');
    expect(process.exitCode).toBeUndefined();
  });

  it('sets exitCode 1 on unknown network or Horizon errors', async () => {
    await feeStatsCommand.parseAsync(['node', 'fee-stats', '-n', 'invalid-net']);
    expect(errorSpy).toHaveBeenCalledWith(
      'Error fetching fee stats:',
      expect.stringContaining('Unknown network'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    state.feeStatsMock.mockRejectedValueOnce(new Error('Horizon unreachable'));
    await feeStatsCommand.parseAsync(['node', 'fee-stats', '-n', 'testnet']);
    expect(errorSpy).toHaveBeenCalledWith('Error fetching fee stats:', 'Horizon unreachable');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    state.feeStatsMock.mockRejectedValueOnce('raw network failure');
    await feeStatsCommand.parseAsync(['node', 'fee-stats', '-n', 'testnet']);
    expect(errorSpy).toHaveBeenCalledWith('Error fetching fee stats:', 'raw network failure');
    expect(process.exitCode).toBe(1);
  });
});
