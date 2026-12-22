import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Address, Contract, Keypair, StrKey, nativeToScVal, xdr } from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  rpcUrl: '',
  getEventsMock: vi.fn(),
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
        getEvents(request: unknown) {
          return state.getEventsMock(request);
        }
      },
    },
  };
});

import {
  DEFAULT_EVENTS_START_LEDGER,
  MAX_EVENTS_LIMIT,
  decodeEventScVal,
  formatEventsTable,
  normalizeEvent,
  parsePositiveIntegerOption,
  serializeJsonValue,
  sorobanEventsCommand,
} from '../soroban-events.js';

const contractId = StrKey.encodeContract(Buffer.alloc(32, 1));
const account = Keypair.random().publicKey();

describe('soroban-events command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    state.config = {};
    state.rpcUrl = '';
    process.exitCode = undefined;
    for (const name of ['rpcUrl', 'contract', 'startLedger', 'limit', 'json']) {
      sorobanEventsCommand.setOptionValue(name, undefined);
    }
    sorobanEventsCommand.setOptionValue('network', 'testnet');
    sorobanEventsCommand.setOptionValueWithSource('network', 'testnet', 'default');
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('decodes ScVals safely, serializes BigInt and bytes, and normalizes event variants', () => {
    expect(DEFAULT_EVENTS_START_LEDGER).toBe(1);
    expect(MAX_EVENTS_LIMIT).toBe(10000);
    expect(decodeEventScVal(undefined)).toBeNull();
    expect(decodeEventScVal(xdr.ScVal.scvSymbol('transfer'))).toBe('transfer');
    expect(
      decodeEventScVal({
        get type(): string {
          throw new Error('unsupported ScVal');
        },
        toXDR: () => 'AAAA',
      } as unknown as xdr.ScVal),
    ).toBe('AAAA');

    expect(
      serializeJsonValue({ big: 12345678901234567890n, bytes: Uint8Array.from([0xde, 0xad]) }),
    ).toContain('"big": "12345678901234567890"');
    expect(serializeJsonValue({ bytes: Uint8Array.from([0xde, 0xad]) })).toContain('"dead"');

    const raw = {
      id: 'evt-1',
      type: 'contract',
      ledger: 42,
      ledgerClosedAt: '2026-12-21T00:00:00Z',
      transactionIndex: 1,
      operationIndex: 2,
      txHash: 'txhash',
      contractId: new Contract(contractId),
      topic: [
        xdr.ScVal.scvSymbol('transfer'),
        new Address(account).toScVal(),
        nativeToScVal(999n, { type: 'i128' }),
        xdr.ScVal.scvBytes(Uint8Array.from([0xca, 0xfe])),
        xdr.ScVal.scvVec([xdr.ScVal.scvU32(7)]),
      ],
      value: nativeToScVal(1000n, { type: 'i128' }),
    };
    const normalized = normalizeEvent(raw as never);
    expect(normalized.contractId).toBe(contractId);
    expect(normalized.topics[0]).toBe('transfer');
    expect(normalized.topics[2]).toBe(999n);
    expect(normalized.value).toBe(1000n);

    const stringContract = normalizeEvent({ ...raw, contractId: contractId, topic: [] } as never);
    expect(stringContract.contractId).toBe(contractId);
    const nullContract = normalizeEvent({ ...raw, contractId: null } as never);
    expect(nullContract.contractId).toBeNull();
    const unknownContract = normalizeEvent({ ...raw, contractId: {} } as never);
    expect(unknownContract.contractId).toBeNull();

    const table = formatEventsTable({
      network: 'testnet',
      startLedger: 1,
      latestLedger: 10,
      cursor: 'c',
      count: 1,
      events: [normalized],
    });
    expect(table).toContain('transfer');
    expect(table).toContain('0xcafe');
  });

  it('parses positive integer options with bounds', () => {
    expect(parsePositiveIntegerOption('5', '--limit')).toBe(5);
    expect(() => parsePositiveIntegerOption('0', '--limit')).toThrow(/positive integer/);
    expect(() => parsePositiveIntegerOption('abc', '--limit')).toThrow(/positive integer/);
    expect(() => parsePositiveIntegerOption('10001', '--limit', 10000)).toThrow(/cannot exceed/);
  });

  it('queries filtered events and renders a table with saved config defaults', async () => {
    state.config = { network: 'mainnet', rpcUrl: 'https://saved.rpc.example' };
    state.getEventsMock.mockResolvedValueOnce({
      latestLedger: 500,
      cursor: 'cursor-1',
      events: [
        {
          id: 'evt-1',
          type: 'contract',
          ledger: 499,
          ledgerClosedAt: '2026-12-21T00:00:00Z',
          transactionIndex: 0,
          operationIndex: 0,
          txHash: 'tx-1',
          contractId: new Contract(contractId),
          topic: [xdr.ScVal.scvSymbol('mint'), new Address(account).toScVal()],
          value: nativeToScVal(1000n, { type: 'i128' }),
        },
      ],
    });

    await sorobanEventsCommand.parseAsync([
      'node',
      'soroban-events',
      '--contract',
      contractId,
      '--start-ledger',
      '499',
      '--limit',
      '5',
    ]);

    expect(state.rpcUrl).toBe('https://saved.rpc.example');
    expect(state.getEventsMock).toHaveBeenCalledWith({
      filters: [{ type: 'contract', contractIds: [contractId] }],
      startLedger: 499,
      limit: 5,
    });
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('mint'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Found 1 event(s)'));
    expect(process.exitCode).toBeUndefined();
  });

  it('supports --json, no contract filter, default start ledger, and --rpc-url', async () => {
    state.getEventsMock.mockResolvedValueOnce({
      latestLedger: 100,
      cursor: 'c',
      events: [
        {
          id: 'evt-2',
          type: 'contract',
          ledger: 99,
          ledgerClosedAt: '2026-12-21T00:00:00Z',
          transactionIndex: 0,
          operationIndex: 0,
          txHash: 'tx-2',
          contractId: null,
          topic: [xdr.ScVal.scvBytes(Uint8Array.from([1, 2]))],
          value: xdr.ScVal.scvBytes(Uint8Array.from([3, 4])),
        },
      ],
    });

    await sorobanEventsCommand.parseAsync([
      'node',
      'soroban-events',
      '--json',
      '--rpc-url',
      'https://custom.rpc.example',
      '-n',
      'futurenet',
    ]);

    expect(state.rpcUrl).toBe('https://custom.rpc.example');
    expect(state.getEventsMock).toHaveBeenCalledWith({
      filters: [{ type: 'contract' }],
      startLedger: 1,
    });
    const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(payload.network).toBe('futurenet');
    expect(payload.startLedger).toBe(1);
    expect(payload.count).toBe(1);
    expect(payload.events[0].topics).toEqual(['0102']);
    expect(payload.events[0].value).toBe('0304');
    expect(process.exitCode).toBeUndefined();
  });

  it('handles empty event responses', async () => {
    state.getEventsMock.mockResolvedValueOnce({ latestLedger: 10, cursor: 'c' });
    await sorobanEventsCommand.parseAsync(['node', 'soroban-events']);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Found 0 event(s)'));
    expect(process.exitCode).toBeUndefined();
  });

  it('exits 1 on validation and RPC errors in human and JSON modes', async () => {
    await sorobanEventsCommand.parseAsync(['node', 'soroban-events', '--contract', 'BAD_ID']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid Soroban contract ID'));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await sorobanEventsCommand.parseAsync([
      'node',
      'soroban-events',
      '--contract',
      'BAD_ID',
      '--json',
    ]);
    const badContract = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(badContract.hint).toEqual([]);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await sorobanEventsCommand.parseAsync(['node', 'soroban-events', '--start-ledger', '0']);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('--start-ledger must be a positive integer'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.getEventsMock.mockRejectedValueOnce(new Error('RPC down'));
    await sorobanEventsCommand.parseAsync(['node', 'soroban-events', '--json']);
    const rpcError = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(rpcError.error).toContain('RPC down');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await sorobanEventsCommand.parseAsync(['node', 'soroban-events', '-n', 'marsnet']);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('Unknown network "marsnet"'),
    );
    expect(process.exitCode).toBe(1);
  });
});
