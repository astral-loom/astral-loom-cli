import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Address, Keypair, SorobanDataBuilder, StrKey, rpc, xdr } from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  rpcUrl: '',
  simulateMock: vi.fn(),
}));

vi.mock('../config.js', () => ({
  readConfig: () => state.config,
}));

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      Server: class MockRpcServer {
        constructor(url: string) {
          state.rpcUrl = url;
        }
        simulateTransaction(tx: unknown) {
          return state.simulateMock(tx);
        }
      },
    },
  };
});

import {
  SOROBAN_NETWORK_LIMITS,
  buildBudgetMetrics,
  buildBudgetReport,
  estimateEventBytes,
  formatBudgetReport,
  formatUtilizationBar,
  parseFailAboveFee,
  sorobanBudgetCommand,
} from '../soroban-budget.js';

const contractId = StrKey.encodeContract(Buffer.alloc(32, 2));
const account = Keypair.random().publicKey();
const contractAddress = new Address(contractId).toScAddress();

const readKey = xdr.LedgerKey.contractCode(
  new xdr.LedgerKeyContractCode({ hash: Buffer.alloc(32, 1) }),
);
const writeKey = xdr.LedgerKey.contractData(
  new xdr.LedgerKeyContractData({
    contract: contractAddress,
    key: xdr.ScVal.scvSymbol('balance'),
    durability: xdr.ContractDataDurability.persistent,
  }),
);

function makeTransactionData(
  options: {
    instructions?: number;
    diskReadBytes?: number;
    writeBytes?: number;
    resourceFee?: bigint;
  } = {},
): SorobanDataBuilder {
  const footprint = new xdr.LedgerFootprint({
    readOnly: [readKey],
    readWrite: [writeKey],
  });
  const data = new xdr.SorobanTransactionData({
    ext: xdr.SorobanTransactionDataExt.v0(),
    resources: new xdr.SorobanResources({
      footprint,
      instructions: options.instructions ?? 5_000_000,
      diskReadBytes: options.diskReadBytes ?? 10_000,
      writeBytes: options.writeBytes ?? 5_000,
    }),
    resourceFee: options.resourceFee ?? 400n,
  });
  return new SorobanDataBuilder(data.toXDR('base64'));
}

function makeSimSuccess(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sim-1',
    latestLedger: 500,
    minResourceFee: '500',
    transactionData: makeTransactionData(),
    events: [
      {
        toXDR: () => Uint8Array.from([1, 2, 3, 4]),
      },
    ],
    result: { auth: [], retval: xdr.ScVal.scvU32(42) },
    ...overrides,
  };
}

describe('soroban-budget helpers', () => {
  it('extracts resources, footprint bytes, events, and fee totals from a simulation', () => {
    const report = buildBudgetReport(makeSimSuccess() as never, {
      contractId,
      method: 'transfer',
      network: 'testnet',
    });
    expect(report.contractId).toBe(contractId);
    expect(report.resources.cpuInstructions).toBe(5_000_000);
    expect(report.resources.memoryBytes).toBe(0);
    expect(report.resources.readLedgerBytes).toBe(10_000);
    expect(report.resources.writeLedgerBytes).toBe(5_000);
    expect(report.resources.readEntries).toBe(1);
    expect(report.resources.writeEntries).toBe(1);
    expect(report.resources.footprintReadBytes).toBe(readKey.toXDR().length);
    expect(report.resources.footprintWriteBytes).toBe(writeKey.toXDR().length);
    expect(report.resources.footprintTotalBytes).toBe(
      readKey.toXDR().length + writeKey.toXDR().length,
    );
    expect(report.resources.eventCount).toBe(1);
    expect(report.resources.eventBytes).toBe(4);
    expect(report.fees).toEqual({
      total: '500',
      minResourceFee: '500',
      resourceFee: '400',
      inclusionFee: '100',
      refundable: '400',
      nonRefundable: '100',
    });
    expect(report.metrics.find((m) => m.key === 'cpu')?.percent).toBe(5);
    expect(report.warnings).toEqual([]);
    expect(report.feeThresholdExceeded).toBe(false);
    expect(report.restoreRequired).toBe(false);
  });

  it('uses legacy cost data and computes warnings above 80% and over limits', () => {
    const sim = makeSimSuccess({
      minResourceFee: '100',
      transactionData: makeTransactionData({ instructions: 0, resourceFee: 150n }),
      cost: { cpuInsns: '90000000', memBytes: '35000000' },
    });
    const report = buildBudgetReport(sim as never, {
      contractId,
      method: 'heavy',
      network: 'testnet',
      restoreRequired: true,
    });
    expect(report.resources.cpuInstructions).toBe(90_000_000);
    expect(report.resources.memoryBytes).toBe(35_000_000);
    expect(report.fees.inclusionFee).toBe('0');
    expect(report.warnings.some((w) => w.includes('CPU instructions at 90%'))).toBe(true);
    expect(report.warnings.some((w) => w.includes('Memory bytes at 83%'))).toBe(true);
    expect(report.restoreRequired).toBe(true);

    const over = buildBudgetReport(
      makeSimSuccess({
        minResourceFee: '900',
        transactionData: makeTransactionData({
          instructions: 200_000_000,
          diskReadBytes: 300_000,
          writeBytes: 200_000,
          resourceFee: 900n,
        }),
        events: [],
      }) as never,
      { contractId, method: 'over', network: 'testnet' },
    );
    expect(over.warnings.some((w) => w.includes('(exceeds limit)'))).toBe(true);
    const formatted = formatBudgetReport(over);
    expect(formatted).toContain('❌ OVER');
    expect(formatted).toContain('Footprint byte estimates:');
  });

  it('handles zero limits, threshold comparisons, and threshold validation', () => {
    const metrics = buildBudgetMetrics(
      {
        cpuInstructions: 10,
        memoryBytes: 10,
        readLedgerBytes: 10,
        writeLedgerBytes: 10,
        readEntries: 10,
        writeEntries: 10,
        footprintReadBytes: 0,
        footprintWriteBytes: 0,
        footprintTotalBytes: 0,
        eventCount: 0,
        eventBytes: 0,
      },
      {
        cpuInstructions: 0,
        memoryBytes: 0,
        readLedgerBytes: 0,
        writeLedgerBytes: 0,
        readEntries: 0,
        writeEntries: 0,
      },
    );
    expect(metrics.every((metric) => metric.ratio === 0 && !metric.warning)).toBe(true);

    expect(parseFailAboveFee(undefined)).toBeUndefined();
    expect(parseFailAboveFee('500')).toBe(500n);
    expect(() => parseFailAboveFee('-1')).toThrow(/non-negative integer/);
    expect(() => parseFailAboveFee('abc')).toThrow(/non-negative integer/);

    const exceeded = buildBudgetReport(makeSimSuccess() as never, {
      contractId,
      method: 'transfer',
      network: 'testnet',
      failAboveFee: 400n,
    });
    expect(exceeded.feeThresholdExceeded).toBe(true);
    expect(exceeded.failAboveFee).toBe('400');
    expect(exceeded.warnings.some((w) => w.includes('exceeds threshold'))).toBe(true);
    const text = formatBudgetReport(exceeded);
    expect(text).toContain('Fee threshold exceeded');

    const notExceeded = buildBudgetReport(makeSimSuccess() as never, {
      contractId,
      method: 'transfer',
      network: 'testnet',
      failAboveFee: 1000n,
    });
    expect(notExceeded.feeThresholdExceeded).toBe(false);
    expect(formatBudgetReport(notExceeded)).toContain('Fee threshold OK');
  });

  it('estimates event bytes defensively and formats bars and reports', () => {
    expect(
      estimateEventBytes([
        { toXDR: () => Uint8Array.from([1, 2]) },
        {
          toXDR: () => {
            throw new Error('cannot encode');
          },
        },
        { noXdr: true },
        null,
      ]),
    ).toBe(2);

    expect(formatUtilizationBar(-1)).toContain('0%');
    expect(formatUtilizationBar(0.5)).toContain('50%');
    expect(formatUtilizationBar(1.5)).toContain('150%');
    expect(formatUtilizationBar(0.25, 4)).toContain('█');

    const report = buildBudgetReport(makeSimSuccess() as never, {
      contractId,
      method: 'transfer',
      network: 'testnet',
      restoreRequired: true,
    });
    const text = formatBudgetReport(report);
    expect(text).toContain(`Soroban budget for ${contractId}.transfer (testnet)`);
    expect(text).toContain('CPU instructions');
    expect(text).toContain('Memory bytes');
    expect(text).toContain('Read entries');
    expect(text).toContain('restore min resource fee: unknown');
    expect(text).toContain('✅ All resources are within safe limits.');
    expect(SOROBAN_NETWORK_LIMITS.cpuInstructions).toBeGreaterThan(0);
  });
});

describe('soroban-budget command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    state.config = {};
    state.rpcUrl = '';
    process.exitCode = undefined;
    for (const name of ['rpcUrl', 'source', 'json', 'failAboveFee']) {
      sorobanBudgetCommand.setOptionValue(name, undefined);
    }
    sorobanBudgetCommand.setOptionValue('network', 'testnet');
    sorobanBudgetCommand.setOptionValueWithSource('network', 'testnet', 'default');
    sorobanBudgetCommand.setOptionValue('source', account);
    sorobanBudgetCommand.setOptionValueWithSource('source', account, 'default');
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('profiles a successful simulation and prints the breakdown', async () => {
    state.simulateMock.mockResolvedValueOnce(makeSimSuccess());
    await sorobanBudgetCommand.parseAsync([
      'node',
      'soroban-budget',
      contractId,
      'transfer',
      `address:${account}`,
      'i128:100',
    ]);
    expect(state.rpcUrl).toBe('https://soroban-testnet.stellar.org');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Soroban budget for'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('CPU instructions'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Fees: total=500 stroops'));
    expect(process.exitCode).toBeUndefined();
  });

  it('supports --json, saved config, custom rpc url, and --fail-above-fee gates', async () => {
    state.config = { network: 'mainnet', rpcUrl: 'https://saved.rpc.example' };
    state.simulateMock.mockResolvedValueOnce(makeSimSuccess());
    await sorobanBudgetCommand.parseAsync([
      'node',
      'soroban-budget',
      contractId,
      'transfer',
      '--json',
    ]);
    expect(state.rpcUrl).toBe('https://saved.rpc.example');
    const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(payload.network).toBe('mainnet');
    expect(payload.resources.cpuInstructions).toBe(5_000_000);
    expect(payload.fees.total).toBe('500');
    expect(process.exitCode).toBeUndefined();

    logSpy.mockClear();
    state.simulateMock.mockResolvedValueOnce(makeSimSuccess());
    await sorobanBudgetCommand.parseAsync([
      'node',
      'soroban-budget',
      contractId,
      'transfer',
      '--fail-above-fee',
      '400',
      '--json',
      '--rpc-url',
      'https://custom.rpc.example',
      '-n',
      'futurenet',
    ]);
    expect(state.rpcUrl).toBe('https://custom.rpc.example');
    const gated = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(gated.network).toBe('futurenet');
    expect(gated.feeThresholdExceeded).toBe(true);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    logSpy.mockClear();
    state.simulateMock.mockResolvedValueOnce(makeSimSuccess());
    await sorobanBudgetCommand.parseAsync([
      'node',
      'soroban-budget',
      contractId,
      'transfer',
      '--fail-above-fee',
      '1000',
    ]);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Fee threshold OK'));
    expect(process.exitCode).toBeUndefined();
  });

  it('handles restore-required simulations and exits 1', async () => {
    const sim = makeSimSuccess({
      restorePreamble: {
        minResourceFee: '777',
        transactionData: makeTransactionData(),
      },
    });
    state.simulateMock.mockResolvedValueOnce(sim);
    await sorobanBudgetCommand.parseAsync(['node', 'soroban-budget', contractId, 'archived']);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('State restoration required before invocation'),
    );
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('777 stroops'));
    expect(process.exitCode).toBe(1);
  });

  it('handles simulation errors, incomplete results, validation errors, and RPC failures', async () => {
    state.simulateMock.mockResolvedValueOnce({
      id: 'e',
      latestLedger: 10,
      error: 'HostError: Error(Contract, #1)',
      events: [],
    });
    await sorobanBudgetCommand.parseAsync(['node', 'soroban-budget', contractId, 'fail']);
    expect(errorSpy).toHaveBeenCalledWith('❌ Simulation Error:', 'HostError: Error(Contract, #1)');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.simulateMock.mockResolvedValueOnce({
      id: 'e2',
      latestLedger: 10,
      error: 'boom',
      events: [],
    });
    await sorobanBudgetCommand.parseAsync(['node', 'soroban-budget', contractId, 'fail', '--json']);
    const jsonSimError = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(jsonSimError.error).toContain('boom');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.simulateMock.mockResolvedValueOnce({ id: 'inc', latestLedger: 10 });
    await sorobanBudgetCommand.parseAsync(['node', 'soroban-budget', contractId, 'weird']);
    expect(errorSpy).toHaveBeenCalledWith('❌ Simulation failed or incomplete');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.simulateMock.mockResolvedValueOnce({ id: 'inc2', latestLedger: 10 });
    await sorobanBudgetCommand.parseAsync([
      'node',
      'soroban-budget',
      contractId,
      'weird',
      '--json',
    ]);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0])).error).toContain('failed');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await sorobanBudgetCommand.parseAsync(['node', 'soroban-budget', 'BAD_ID', 'transfer']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid Soroban contract ID'));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await sorobanBudgetCommand.parseAsync([
      'node',
      'soroban-budget',
      'BAD_ID',
      'transfer',
      '--json',
    ]);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0])).hint).toEqual([]);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await sorobanBudgetCommand.parseAsync([
      'node',
      'soroban-budget',
      contractId,
      'transfer',
      '--fail-above-fee',
      'abc',
    ]);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('--fail-above-fee must be a non-negative integer'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.simulateMock.mockRejectedValueOnce(new Error('RPC down'));
    await sorobanBudgetCommand.parseAsync(['node', 'soroban-budget', contractId, 'transfer']);
    expect(errorSpy).toHaveBeenCalledWith('❌ Error:', 'RPC down');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.simulateMock.mockRejectedValueOnce(new Error('RPC down'));
    await sorobanBudgetCommand.parseAsync([
      'node',
      'soroban-budget',
      contractId,
      'transfer',
      '--json',
    ]);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0])).error).toContain('RPC down');
    expect(process.exitCode).toBe(1);
  });

  it('keeps rpc.Api simulation type guards available for real responses', () => {
    expect(rpc.Api.isSimulationError).toBeTypeOf('function');
    expect(rpc.Api.isSimulationSuccess).toBeTypeOf('function');
    expect(rpc.Api.isSimulationRestore).toBeTypeOf('function');
  });
});
