import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StrKey, nativeToScVal, rpc, xdr } from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  rpcUrl: '',
  rpcAllowHttp: false,
  simulateMock: vi.fn(),
  getTransactionMock: vi.fn(),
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
        constructor(url: string, options?: { allowHttp?: boolean }) {
          state.rpcUrl = url;
          state.rpcAllowHttp = options?.allowHttp === true;
        }
        simulateTransaction(tx: unknown) {
          return state.simulateMock(tx);
        }
        getTransaction(hash: string) {
          return state.getTransactionMock(hash);
        }
      },
    },
  };
});

import { contractCommand } from '../contract-trace.js';
import {
  buildTraceTree,
  extractDiagnosticEventsFromMeta,
  formatJsonSafe,
  formatTraceTree,
  safeDecodeScVal,
} from '../../handlers/contract-trace.js';

const contractIdA = StrKey.encodeContract(Buffer.alloc(32, 1));
const contractIdB = StrKey.encodeContract(Buffer.alloc(32, 2));
const contractBytesA = Buffer.from(StrKey.decodeContract(contractIdA));
const contractBytesB = Buffer.from(StrKey.decodeContract(contractIdB));

function makeDiagEvent(
  eventType: xdr.ContractEventType,
  topics: xdr.ScVal[],
  data: xdr.ScVal,
  inSuccessfulContractCall = true,
  contractBytes?: Buffer,
): xdr.DiagnosticEvent {
  const body = xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics, data }));
  const contractEvent = new xdr.ContractEvent({
    ext: xdr.ExtensionPoint.v0(),
    contractId: contractBytes ? new xdr.ContractId(contractBytes) : null,
    type: eventType,
    body,
  });
  return new xdr.DiagnosticEvent({
    inSuccessfulContractCall,
    event: contractEvent,
  });
}

function makeFnCallEvent(
  contractBytes: Buffer,
  method: string,
  args: xdr.ScVal[],
  inSuccessfulContractCall = true,
): xdr.DiagnosticEvent {
  return makeDiagEvent(
    xdr.ContractEventType.diagnostic,
    [
      nativeToScVal('fn_call', { type: 'symbol' }),
      xdr.ScVal.scvBytes(contractBytes),
      nativeToScVal(method, { type: 'symbol' }),
    ],
    xdr.ScVal.scvVec(args),
    inSuccessfulContractCall,
  );
}

function makeFnReturnEvent(
  method: string,
  retval: xdr.ScVal,
  inSuccessfulContractCall = true,
): xdr.DiagnosticEvent {
  return makeDiagEvent(
    xdr.ContractEventType.diagnostic,
    [nativeToScVal('fn_return', { type: 'symbol' }), nativeToScVal(method, { type: 'symbol' })],
    retval,
    inSuccessfulContractCall,
  );
}

describe('contract trace command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    state.config = {};
    state.rpcUrl = '';
    state.rpcAllowHttp = false;
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  describe('helpers', () => {
    it('safely formats BigInt and Uint8Array values as JSON', () => {
      const json = formatJsonSafe({
        amount: 1234567890123456789n,
        raw: new Uint8Array([0xab, 0xcd]),
      });
      expect(json).toContain('"1234567890123456789"');
      expect(json).toContain('"abcd"');
    });

    it('decodes ScError variants via scValToNative', () => {
      const contractErr = xdr.ScVal.scvError(xdr.ScError.sceContract(42));
      expect(safeDecodeScVal(contractErr)).toEqual({ type: 'contract', code: 42 });

      const hostErr = xdr.ScVal.scvError(xdr.ScError.sceWasmVm(xdr.ScErrorCode.scecInvalidAction));
      expect(safeDecodeScVal(hostErr)).toEqual({
        type: 'system',
        errorType: 'sceWasmVm',
        code: 6,
        value: 'scecInvalidAction',
      });
    });

    it('extracts diagnostic events from TransactionMeta v3, v4, and handles empty/other versions', () => {
      expect(extractDiagnosticEventsFromMeta(undefined)).toEqual([]);

      const v0Meta = xdr.TransactionMeta.operations([]);
      expect(extractDiagnosticEventsFromMeta(v0Meta)).toEqual([]);

      const ev = makeFnCallEvent(contractBytesA, 'ping', []);
      const v3Meta = xdr.TransactionMeta.v3(
        new xdr.TransactionMetaV3({
          ext: xdr.ExtensionPoint.v0(),
          txChangesBefore: [],
          operations: [],
          txChangesAfter: [],
          sorobanMeta: new xdr.SorobanTransactionMeta({
            ext: xdr.SorobanTransactionMetaExt.v0(),
            events: [],
            returnValue: xdr.ScVal.scvVoid(),
            diagnosticEvents: [ev],
          }),
        }),
      );
      expect(extractDiagnosticEventsFromMeta(v3Meta)).toHaveLength(1);
      expect(extractDiagnosticEventsFromMeta(v3Meta.toXDR('base64'))).toHaveLength(1);

      const v4Meta = xdr.TransactionMeta.v4(
        new xdr.TransactionMetaV4({
          ext: xdr.ExtensionPoint.v0(),
          txChangesBefore: [],
          operations: [],
          txChangesAfter: [],
          sorobanMeta: null,
          events: [],
          diagnosticEvents: [ev],
        }),
      );
      expect(extractDiagnosticEventsFromMeta(v4Meta)).toHaveLength(1);
    });

    it('reconstructs nested cross-contract call trees from base64 and XDR events', () => {
      const events = [
        makeFnCallEvent(contractBytesA, 'swap', [nativeToScVal(100n, { type: 'i128' })]).toXDR(
          'base64',
        ),
        makeDiagEvent(
          xdr.ContractEventType.contract,
          [nativeToScVal('transfer', { type: 'symbol' })],
          nativeToScVal(100n, { type: 'i128' }),
          true,
          contractBytesA,
        ),
        makeFnCallEvent(contractBytesB, 'mint', [nativeToScVal(50, { type: 'u32' })]),
        makeFnReturnEvent('mint', nativeToScVal(true, { type: 'bool' })),
        makeFnReturnEvent('swap', nativeToScVal(50n, { type: 'i128' })),
      ];

      const { frames, rootEvents } = buildTraceTree(events);
      expect(rootEvents).toEqual([]);
      expect(frames).toHaveLength(1);
      expect(frames[0].contractId).toBe(contractIdA);
      expect(frames[0].method).toBe('swap');
      expect(frames[0].args).toEqual([100n]);
      expect(frames[0].returnValue).toBe(50n);
      expect(frames[0].events).toHaveLength(1);
      expect(frames[0].children).toHaveLength(1);
      expect(frames[0].children[0].contractId).toBe(contractIdB);
      expect(frames[0].children[0].method).toBe('mint');
      expect(frames[0].children[0].returnValue).toBe(true);

      const rendered = formatTraceTree({
        source: 'simulation',
        network: 'testnet',
        status: 'success',
        frames,
        rootEvents,
      });
      expect(rendered).toContain(`▸ ${contractIdA}.swap(100)`);
      expect(rendered).toContain(`• [CONTRACT] [${contractIdA}] ("transfer") => 100`);
      expect(rendered).toContain(`  ▸ ${contractIdB}.mint(50)`);
      expect(rendered).toContain('    ↩ true');
      expect(rendered).toContain('  ↩ 50');
    });

    it('handles orphan fn_return, root events, string contract IDs, and Uint8Array args', () => {
      const orphanReturn = makeFnReturnEvent('ghost', xdr.ScVal.scvVoid());
      const rootLog = makeDiagEvent(
        xdr.ContractEventType.diagnostic,
        [nativeToScVal('log', { type: 'symbol' })],
        xdr.ScVal.scvBytes(Buffer.from([0xde, 0xad])),
      );
      const stringIdCall = makeDiagEvent(
        xdr.ContractEventType.diagnostic,
        [
          nativeToScVal('fn_call', { type: 'symbol' }),
          nativeToScVal(contractIdA, { type: 'string' }),
          nativeToScVal('echo', { type: 'symbol' }),
        ],
        xdr.ScVal.scvBytes(Buffer.from([0x01, 0x02])),
      );
      const failedReturn = makeFnReturnEvent('echo', xdr.ScVal.scvVoid(), false);

      const { frames, rootEvents } = buildTraceTree([
        orphanReturn,
        rootLog,
        stringIdCall,
        failedReturn,
      ]);
      expect(frames).toHaveLength(1);
      expect(frames[0].contractId).toBe(contractIdA);
      expect(frames[0].failed).toBe(true);
      expect(rootEvents).toHaveLength(2);

      const rendered = formatTraceTree({
        source: 'simulation',
        network: 'testnet',
        status: 'error',
        frames,
        rootEvents,
      });
      expect(rendered).toContain('0x0102');
      expect(rendered).toContain('0xdead');
    });
  });

  describe('CLI action', () => {
    it('validates mutually exclusive and required arguments', async () => {
      await contractCommand.parseAsync(['node', 'contract', 'trace']);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Provide either --tx-hash'));
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      await contractCommand.parseAsync([
        'node',
        'contract',
        'trace',
        contractIdA,
        'ping',
        '--tx-hash',
        'abc123',
      ]);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('not both'));
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      await contractCommand.parseAsync(['node', 'contract', 'trace', 'INVALID_ID', 'ping']);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid Soroban contract ID'));
      expect(process.exitCode).toBe(1);
    });

    it('traces a live simulation and supports --json export', async () => {
      const events = [
        makeFnCallEvent(contractBytesA, 'hello', [nativeToScVal('world', { type: 'string' })]),
        makeFnReturnEvent('hello', nativeToScVal('hi world', { type: 'string' })),
      ];

      state.simulateMock.mockResolvedValueOnce({
        id: '1',
        latestLedger: 100,
        minResourceFee: '500',
        events,
      });

      await contractCommand.parseAsync([
        'node',
        'contract',
        'trace',
        contractIdA,
        'hello',
        'string:world',
      ]);

      expect(state.rpcUrl).toBe('https://soroban-testnet.stellar.org');
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining(`▸ ${contractIdA}.hello("world")`),
      );
      expect(process.exitCode).toBeUndefined();

      state.simulateMock.mockResolvedValueOnce({
        id: '2',
        latestLedger: 100,
        minResourceFee: '500',
        events,
      });

      await contractCommand.parseAsync([
        'node',
        'contract',
        'trace',
        contractIdA,
        'hello',
        'string:world',
        '--json',
      ]);

      const lastOutput = logSpy.mock.calls[logSpy.mock.calls.length - 1][0] as string;
      const parsed = JSON.parse(lastOutput) as {
        status: string;
        frames: Array<{ method: string }>;
      };
      expect(parsed.status).toBe('success');
      expect(parsed.frames[0].method).toBe('hello');
    });

    it('highlights error frames when a live simulation fails with HostError', async () => {
      const events = [
        makeFnCallEvent(contractBytesA, 'outer', [], false),
        makeFnCallEvent(contractBytesB, 'inner', [], false),
        makeDiagEvent(
          xdr.ContractEventType.diagnostic,
          [
            nativeToScVal('error', { type: 'symbol' }),
            xdr.ScVal.scvError(xdr.ScError.sceContract(7)),
          ],
          nativeToScVal('insufficient balance', { type: 'string' }),
          false,
        ),
      ];

      state.simulateMock.mockResolvedValueOnce({
        id: 'err-1',
        latestLedger: 100,
        error: 'HostError: Error(Contract, #7)',
        events,
      });

      await contractCommand.parseAsync(['node', 'contract', 'trace', contractIdA, 'outer']);

      const output = logSpy.mock.calls[0][0] as string;
      expect(output).toContain('❌ Trace for simulation (testnet)');
      expect(output).toContain('❌ Error: HostError: Error(Contract, #7)');
      expect(output).toContain(`❌ [ERROR] ${contractIdA}.outer()`);
      expect(output).toContain(`  ❌ [ERROR] ${contractIdB}.inner()`);
      expect(output).toContain('💥 Frame aborted without return');
      expect(process.exitCode).toBe(1);
    });

    it('handles empty diagnostic event arrays cleanly', async () => {
      state.simulateMock.mockResolvedValueOnce({
        id: 'empty-1',
        latestLedger: 100,
        minResourceFee: '100',
        events: [],
      });

      await contractCommand.parseAsync(['node', 'contract', 'trace', contractIdA, 'noop']);

      const output = logSpy.mock.calls[0][0] as string;
      expect(output).toContain('No diagnostic or contract events found.');
      expect(process.exitCode).toBeUndefined();
    });

    it('validates custom RPC URLs and allows loopback only with --allow-http', async () => {
      await contractCommand.parseAsync([
        'node',
        'contract',
        'trace',
        contractIdA,
        'hello',
        '--rpc-url',
        'http://rpc.example.com',
      ]);
      expect(errorSpy).toHaveBeenCalledWith('❌ Error:', expect.stringContaining('http://'));
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      state.simulateMock.mockResolvedValueOnce({
        id: 'allow-http',
        latestLedger: 100,
        minResourceFee: '100',
        events: [],
      });
      await contractCommand.parseAsync([
        'node',
        'contract',
        'trace',
        contractIdA,
        'hello',
        '--rpc-url',
        'http://127.0.0.1:8545',
        '--allow-http',
      ]);
      expect(state.rpcUrl).toBe('http://127.0.0.1:8545');
      expect(state.rpcAllowHttp).toBe(true);
      expect(process.exitCode).toBeUndefined();
    });

    it('traces a confirmed transaction via --tx-hash and handles NOT_FOUND / FAILED / RPC errors', async () => {
      const evCall = makeFnCallEvent(contractBytesA, 'transfer', []);
      const evRet = makeFnReturnEvent('transfer', xdr.ScVal.scvVoid());
      const meta = xdr.TransactionMeta.v3(
        new xdr.TransactionMetaV3({
          ext: xdr.ExtensionPoint.v0(),
          txChangesBefore: [],
          operations: [],
          txChangesAfter: [],
          sorobanMeta: new xdr.SorobanTransactionMeta({
            ext: xdr.SorobanTransactionMetaExt.v0(),
            events: [],
            returnValue: xdr.ScVal.scvVoid(),
            diagnosticEvents: [evCall, evRet],
          }),
        }),
      );

      state.config = { network: 'mainnet' };
      state.getTransactionMock.mockResolvedValueOnce({
        status: rpc.Api.GetTransactionStatus.SUCCESS,
        resultMetaXdr: meta,
      });

      await contractCommand.parseAsync(['node', 'contract', 'trace', '--tx-hash', 'deadbeef']);

      expect(state.rpcUrl).toBe('https://mainnet.sorobanrpc.com');
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining('✅ Trace for transaction deadbeef (mainnet)'),
      );
      expect(process.exitCode).toBeUndefined();

      state.getTransactionMock.mockResolvedValueOnce({
        status: rpc.Api.GetTransactionStatus.NOT_FOUND,
      });
      await contractCommand.parseAsync([
        'node',
        'contract',
        'trace',
        '--tx-hash',
        'missing',
        '--rpc-url',
        'https://custom.rpc.example',
      ]);
      expect(state.rpcUrl).toBe('https://custom.rpc.example');
      expect(errorSpy).toHaveBeenCalledWith('❌ Transaction not found: missing');
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      state.getTransactionMock.mockResolvedValueOnce({
        status: rpc.Api.GetTransactionStatus.FAILED,
        resultMetaXdr: undefined,
      });
      await contractCommand.parseAsync(['node', 'contract', 'trace', '--tx-hash', 'failedtx']);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Transaction failed on-chain'));
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      state.getTransactionMock.mockRejectedValueOnce(new Error('Network down'));
      await contractCommand.parseAsync(['node', 'contract', 'trace', '--tx-hash', 'errtx']);
      expect(errorSpy).toHaveBeenCalledWith('❌ Error:', 'Network down');
      expect(process.exitCode).toBe(1);
    });
  });
});
