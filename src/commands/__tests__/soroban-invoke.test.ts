import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Keypair, StrKey, nativeToScVal, xdr } from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  rpcUrl: '',
  rpcAllowHttp: false,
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
        constructor(url: string, options?: { allowHttp?: boolean }) {
          state.rpcUrl = url;
          state.rpcAllowHttp = options?.allowHttp === true;
        }
        simulateTransaction(tx: unknown) {
          return state.simulateMock(tx);
        }
      },
    },
  };
});

import { parseCliScValArg, sorobanInvokeCommand } from '../soroban-invoke.js';

const validContractId = StrKey.encodeContract(Buffer.alloc(32, 3));
const validAccount = Keypair.random().publicKey();

describe('soroban-invoke command', () => {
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

  describe('parseCliScValArg', () => {
    it('parses explicit prefixes, auto-detected addresses, JSON, and raw strings', () => {
      expect(parseCliScValArg(`address:${validAccount}`).type).toBe('scvAddress');
      expect(parseCliScValArg(validAccount).type).toBe('scvAddress');
      expect(parseCliScValArg(JSON.stringify(validContractId)).type).toBe('scvAddress');
      expect(parseCliScValArg('symbol:transfer').type).toBe('scvSymbol');
      expect(parseCliScValArg('string:hello').type).toBe('scvString');
      expect(parseCliScValArg('u32:42').type).toBe('scvU32');
      expect(parseCliScValArg('i128:1000').type).toBe('scvI128');
      expect(parseCliScValArg('bool:true').type).toBe('scvBool');
      expect(parseCliScValArg('void:').type).toBe('scvVoid');
      expect(parseCliScValArg('42').type).toBe('scvU64');
      expect(parseCliScValArg('plain-text').type).toBe('scvString');
    });
  });

  it('rejects invalid contract IDs with validation exit code 2', async () => {
    await sorobanInvokeCommand.parseAsync(['node', 'soroban-invoke', 'BAD_ID', 'hello']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid Soroban contract ID'));
    expect(process.exitCode).toBe(2);
  });

  it('simulates successfully, prints minResourceFee and decoded BigInt-safe retval', async () => {
    state.simulateMock.mockResolvedValueOnce({
      id: '1',
      latestLedger: 500,
      minResourceFee: '12345',
      transactionData: {},
      result: {
        retval: nativeToScVal(999999999999n, { type: 'i128' }),
        auth: [],
      },
    });

    await sorobanInvokeCommand.parseAsync([
      'node',
      'soroban-invoke',
      validContractId,
      'balance',
      `address:${validAccount}`,
    ]);

    expect(state.rpcUrl).toBe('https://soroban-testnet.stellar.org');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('(testnet)'));
    expect(logSpy).toHaveBeenCalledWith('✅ Simulation Success!');
    expect(logSpy).toHaveBeenCalledWith('Min Resource Fee:', '12345 stroops');
    expect(logSpy).toHaveBeenCalledWith('Return Value:', '"999999999999"');
    expect(process.exitCode).toBeUndefined();
  });

  it('uses config-resolved mainnet network in both RPC URL and log output, and supports --rpc-url', async () => {
    state.config = { network: 'mainnet' };
    state.simulateMock.mockResolvedValueOnce({
      id: '2',
      latestLedger: 500,
      minResourceFee: '500',
      transactionData: {},
      result: { retval: xdr.ScVal.scvU32(1), auth: [] },
    });

    await sorobanInvokeCommand.parseAsync(['node', 'soroban-invoke', validContractId, 'ping']);
    expect(state.rpcUrl).toBe('https://mainnet.sorobanrpc.com');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('(mainnet)'));

    state.simulateMock.mockResolvedValueOnce({
      id: '3',
      latestLedger: 500,
      minResourceFee: '500',
      transactionData: {},
      result: { retval: xdr.ScVal.scvU32(2), auth: [] },
    });

    await sorobanInvokeCommand.parseAsync([
      'node',
      'soroban-invoke',
      validContractId,
      'ping',
      '--rpc-url',
      'https://custom.rpc.example',
    ]);
    expect(state.rpcUrl).toBe('https://custom.rpc.example');
  });

  it('maps simulation error, restore required, incomplete response, and exceptions to semantic codes', async () => {
    state.simulateMock.mockResolvedValueOnce({
      id: 'e1',
      latestLedger: 500,
      error: 'HostError: Error(Contract, #1)',
    });
    await sorobanInvokeCommand.parseAsync(['node', 'soroban-invoke', validContractId, 'fail']);
    expect(errorSpy).toHaveBeenCalledWith('❌ Simulation Error:', 'HostError: Error(Contract, #1)');
    expect(process.exitCode).toBe(4);

    process.exitCode = undefined;
    state.simulateMock.mockResolvedValueOnce({
      id: 'r1',
      latestLedger: 500,
      minResourceFee: '100',
      transactionData: {},
      restorePreamble: { minResourceFee: '777', transactionData: {} },
    });
    await sorobanInvokeCommand.parseAsync(['node', 'soroban-invoke', validContractId, 'archived']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('state restoration'));
    expect(process.exitCode).toBe(5);

    process.exitCode = undefined;
    state.simulateMock.mockResolvedValueOnce({ id: 'inc' });
    await sorobanInvokeCommand.parseAsync(['node', 'soroban-invoke', validContractId, 'weird']);
    expect(errorSpy).toHaveBeenCalledWith('❌ Simulation failed or incomplete');
    expect(process.exitCode).toBe(4);

    process.exitCode = undefined;
    state.simulateMock.mockRejectedValueOnce(new Error('RPC timeout'));
    await sorobanInvokeCommand.parseAsync(['node', 'soroban-invoke', validContractId, 'timeout']);
    expect(errorSpy).toHaveBeenCalledWith('❌ Error:', 'RPC timeout');
    expect(process.exitCode).toBe(7);
  });

  it('prints restore and contract hints and embeds hints in --json mode', async () => {
    state.simulateMock.mockResolvedValueOnce({
      id: 'r2',
      latestLedger: 500,
      minResourceFee: '100',
      transactionData: {},
      restorePreamble: { minResourceFee: '777', transactionData: {} },
    });
    await sorobanInvokeCommand.parseAsync(['node', 'soroban-invoke', validContractId, 'archived']);
    let printed = errorSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
    expect(printed).toContain('Hint (RESTORE_REQUIRED)');
    expect(process.exitCode).toBe(5);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.simulateMock.mockResolvedValueOnce({
      id: 'e2',
      latestLedger: 500,
      error: 'HostError: Error(Contract, #3)',
    });
    await sorobanInvokeCommand.parseAsync([
      'node',
      'soroban-invoke',
      validContractId,
      'fail',
      '--json',
    ]);
    const payload = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(payload.error).toContain('Error(Contract, #3)');
    expect(payload.hint[0].code).toBe('soroban_contract_error');
    expect(process.exitCode).toBe(4);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.simulateMock.mockResolvedValueOnce({
      id: 'r3',
      latestLedger: 500,
      minResourceFee: '100',
      transactionData: {},
      restorePreamble: { minResourceFee: '888', transactionData: {} },
    });
    await sorobanInvokeCommand.parseAsync([
      'node',
      'soroban-invoke',
      validContractId,
      'archived',
      '--json',
    ]);
    const restore = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(restore.error).toBe('RESTORE_REQUIRED');
    expect(restore.hint[0].code).toBe('RESTORE_REQUIRED');
    expect(process.exitCode).toBe(5);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await sorobanInvokeCommand.parseAsync(['node', 'soroban-invoke', 'BAD_ID', 'hello', '--json']);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0])).hint).toEqual([]);
    expect(process.exitCode).toBe(2);

    process.exitCode = undefined;
    state.simulateMock.mockResolvedValueOnce({
      id: 'ok',
      latestLedger: 500,
      minResourceFee: '321',
      transactionData: {},
      result: { retval: nativeToScVal(42n, { type: 'i128' }), auth: [] },
    });
    await sorobanInvokeCommand.parseAsync([
      'node',
      'soroban-invoke',
      validContractId,
      'balance',
      '--json',
    ]);
    const ok = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(ok.minResourceFee).toBe('321');
    expect(ok.returnValue).toBe('42');
    expect(process.exitCode).toBeUndefined();

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.simulateMock.mockRejectedValueOnce({ status: 504, message: 'gateway timeout' });
    await sorobanInvokeCommand.parseAsync([
      'node',
      'soroban-invoke',
      validContractId,
      'slow',
      '--json',
    ]);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0])).hint[0].code).toBe('http_504');
    expect(process.exitCode).toBe(7);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.simulateMock.mockResolvedValueOnce({ id: 'inc2' });
    await sorobanInvokeCommand.parseAsync([
      'node',
      'soroban-invoke',
      validContractId,
      'weird',
      '--json',
    ]);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0])).hint[0].code).toBe('simulation_failed');
    expect(process.exitCode).toBe(4);
    printed = '';
    expect(printed).toBe('');
  });

  it('prints unsigned base64 transaction XDR cleanly with --print-xdr in human and --json modes without calling RPC', async () => {
    await sorobanInvokeCommand.parseAsync([
      'node',
      'soroban-invoke',
      validContractId,
      'balance',
      `address:${validAccount}`,
      '--print-xdr',
    ]);

    expect(state.rpcUrl).toBe('');
    expect(state.simulateMock).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledTimes(1);
    const printedXdr = String(logSpy.mock.calls[0][0]);
    expect(() => xdr.TransactionEnvelope.fromXDR(printedXdr, 'base64')).not.toThrow();
    expect(process.exitCode).toBeUndefined();

    logSpy.mockClear();
    await sorobanInvokeCommand.parseAsync([
      'node',
      'soroban-invoke',
      validContractId,
      'balance',
      `address:${validAccount}`,
      '--print-xdr',
      '--json',
    ]);

    expect(state.rpcUrl).toBe('');
    expect(state.simulateMock).not.toHaveBeenCalled();
    const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(payload.contractId).toBe(validContractId);
    expect(payload.method).toBe('balance');
    expect(payload.network).toBe('testnet');
    expect(() => xdr.TransactionEnvelope.fromXDR(payload.xdr, 'base64')).not.toThrow();
    expect(process.exitCode).toBeUndefined();
  });

  it('maps auth, network, invalid-argument, and --allow-http endpoint cases', async () => {
    state.simulateMock.mockResolvedValueOnce({
      id: 'auth',
      latestLedger: 500,
      error: 'HostError: Error(Auth, InvalidAction)',
    });
    await sorobanInvokeCommand.parseAsync(['node', 'soroban-invoke', validContractId, 'gated']);
    expect(process.exitCode).toBe(6);

    process.exitCode = undefined;
    state.simulateMock.mockRejectedValueOnce({ status: 503, message: 'service unavailable' });
    await sorobanInvokeCommand.parseAsync(['node', 'soroban-invoke', validContractId, 'down']);
    expect(process.exitCode).toBe(3);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await sorobanInvokeCommand.parseAsync([
      'node',
      'soroban-invoke',
      validContractId,
      'ping',
      '--rpc-url',
      'http://rpc.example.com',
    ]);
    expect(process.exitCode).toBe(2);
    expect(errorSpy).toHaveBeenCalledWith('❌ Error:', expect.stringContaining('http://'));

    process.exitCode = undefined;
    state.simulateMock.mockResolvedValueOnce({
      id: 'allow-http',
      latestLedger: 500,
      minResourceFee: '100',
      transactionData: {},
      result: { retval: xdr.ScVal.scvU32(1), auth: [] },
    });
    await sorobanInvokeCommand.parseAsync([
      'node',
      'soroban-invoke',
      validContractId,
      'ping',
      '--rpc-url',
      'http://127.0.0.1:8545',
      '--allow-http',
    ]);
    expect(state.rpcUrl).toBe('http://127.0.0.1:8545');
    expect(state.rpcAllowHttp).toBe(true);
    expect(process.exitCode).toBeUndefined();

    process.exitCode = undefined;
    errorSpy.mockClear();
    await sorobanInvokeCommand.parseAsync([
      'node',
      'soroban-invoke',
      validContractId,
      'badarg',
      'address:not-an-address',
    ]);
    expect(process.exitCode).toBe(2);
    expect(errorSpy).toHaveBeenCalledWith('❌ Error:', expect.stringContaining('Invalid argument'));
  });
});
