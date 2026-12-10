import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Contract, StrKey, nativeToScVal, xdr } from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  rpcUrl: '',
  getEventsMock: vi.fn(),
  getLatestLedgerMock: vi.fn(),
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
        getEvents(req: unknown) {
          return state.getEventsMock(req);
        }
        getLatestLedger() {
          return state.getLatestLedgerMock();
        }
      },
    },
  };
});

import { formatBigIntSafe, safeDecodeScVal, sorobanEventsCommand } from '../soroban-events.js';

const validContractId = StrKey.encodeContract(Buffer.alloc(32, 7));

describe('soroban-events command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    state.config = {};
    state.rpcUrl = '';
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('formats BigInt values safely and falls back to base64 on undecodable ScVal', () => {
    expect(formatBigIntSafe({ amount: 1000000000000n })).toBe('{"amount":"1000000000000"}');
    const unsupportedScVal = xdr.ScVal.scvLedgerKeyContractInstance();
    expect(safeDecodeScVal(unsupportedScVal)).toBe(unsupportedScVal.toXDR('base64'));
  });

  it('rejects invalid contract ID with exitCode 1', async () => {
    await sorobanEventsCommand.parseAsync([
      'node',
      'soroban-events',
      '--contract',
      'NOT_A_CONTRACT',
    ]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid Soroban contract ID'));
    expect(process.exitCode).toBe(1);
  });

  it('rejects invalid start ledger and invalid limit with exitCode 1', async () => {
    await sorobanEventsCommand.parseAsync(['node', 'soroban-events', '--start-ledger', 'abc']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid start ledger'));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await sorobanEventsCommand.parseAsync(['node', 'soroban-events', '--limit', '0']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid limit'));
    expect(process.exitCode).toBe(1);
  });

  it('queries events with auto start ledger and renders formatted table', async () => {
    state.getLatestLedgerMock.mockResolvedValueOnce({ sequence: 500 });
    state.getEventsMock.mockResolvedValueOnce({
      latestLedger: 500,
      events: [
        {
          id: 'ev-1',
          type: 'contract',
          ledger: 495,
          ledgerClosedAt: '2026-12-10T00:00:00Z',
          contractId: new Contract(validContractId),
          topic: [nativeToScVal('transfer', { type: 'symbol' })],
          value: nativeToScVal(5000000n, { type: 'i128' }),
          txHash: 'abc123',
        },
        {
          id: 'ev-2',
          type: 'system',
          ledger: 496,
          ledgerClosedAt: '2026-12-10T00:00:05Z',
          contractId: undefined,
          topic: [nativeToScVal('bump', { type: 'symbol' })],
          value: nativeToScVal('ok', { type: 'string' }),
          txHash: 'def456',
        },
      ],
    });

    await sorobanEventsCommand.parseAsync([
      'node',
      'soroban-events',
      '--contract',
      validContractId,
      '--limit',
      '10',
      '-n',
      'testnet',
    ]);

    expect(state.getLatestLedgerMock).toHaveBeenCalledOnce();
    expect(state.getEventsMock).toHaveBeenCalledWith({
      startLedger: 400,
      filters: [{ type: 'contract', contractIds: [validContractId] }],
      limit: 10,
    });
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('495'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('5000000'));
    expect(process.exitCode).toBeUndefined();
  });

  it('outputs BigInt-safe JSON when --json is passed with explicit --start-ledger and --rpc-url', async () => {
    state.getEventsMock.mockResolvedValueOnce({
      latestLedger: 1200,
      events: [
        {
          id: 'ev-9',
          type: 'contract',
          ledger: 1150,
          ledgerClosedAt: '2026-12-10T01:00:00Z',
          contractId: new Contract(validContractId),
          topic: [nativeToScVal('mint', { type: 'symbol' })],
          value: nativeToScVal(12345678901234567890n, { type: 'u128' }),
          txHash: 'hash9',
        },
      ],
    });

    await sorobanEventsCommand.parseAsync([
      'node',
      'soroban-events',
      '--start-ledger',
      '1100',
      '--rpc-url',
      'https://custom.rpc.local',
      '--json',
    ]);

    expect(state.rpcUrl).toBe('https://custom.rpc.local');
    expect(state.getEventsMock).toHaveBeenCalledWith({
      startLedger: 1100,
      filters: [],
      limit: 20,
    });
    const output = String(logSpy.mock.calls[0]?.[0]);
    const parsed = JSON.parse(output) as {
      network: string;
      startLedger: number;
      latestLedger: number;
      events: Array<{ value: string }>;
    };
    expect(parsed.network).toBe('testnet');
    expect(parsed.startLedger).toBe(1100);
    expect(parsed.latestLedger).toBe(1200);
    expect(parsed.events[0]?.value).toBe('12345678901234567890');
  });

  it('prints empty message when no events are returned and honors saved config', async () => {
    state.config = { network: 'mainnet', rpcUrl: 'https://saved.rpc.local' };
    state.getEventsMock.mockResolvedValueOnce({
      latestLedger: 999,
      events: [],
    });

    await sorobanEventsCommand.parseAsync(['node', 'soroban-events', '--start-ledger', '900']);

    expect(state.rpcUrl).toBe('https://saved.rpc.local');
    expect(logSpy).toHaveBeenCalledWith('No events found.');
  });

  it('handles RPC Error and non-Error throws with exitCode 1', async () => {
    state.getEventsMock.mockRejectedValueOnce(new Error('RPC timeout'));
    await sorobanEventsCommand.parseAsync(['node', 'soroban-events', '--start-ledger', '100']);
    expect(errorSpy).toHaveBeenCalledWith('❌ Error fetching Soroban events:', 'RPC timeout');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    state.getEventsMock.mockRejectedValueOnce('raw string failure');
    await sorobanEventsCommand.parseAsync(['node', 'soroban-events', '--start-ledger', '100']);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error fetching Soroban events:',
      'raw string failure',
    );
    expect(process.exitCode).toBe(1);
  });
});
