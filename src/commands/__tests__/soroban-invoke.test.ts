import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Keypair, StrKey, nativeToScVal, xdr } from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  rpcUrl: '',
  rpcAllowHttp: false,
  simulateMock: vi.fn(),
  wasmMock: vi.fn(),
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
        getContractWasmByContractId(contractId: string) {
          return state.wasmMock(contractId);
        }
      },
    },
  };
});

import { PassThrough } from 'node:stream';
import { sorobanInvokeCommand } from '../soroban-invoke.js';
import { interactiveTerminal, parseCliScValArg } from '../../handlers/soroban-invoke.js';
import { specEntries, wasmWithSpec } from '../../soroban/__tests__/spec-fixture.js';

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

describe('soroban-invoke --interactive', () => {
  const contractId = StrKey.encodeContract(Buffer.alloc(32, 3));
  const from = Keypair.random().publicKey();
  const to = Keypair.random().publicKey();
  const original = { ...interactiveTerminal };
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let written = '';

  function answer(lines: string[], { tty = true } = {}) {
    const input = new PassThrough();
    const output = new PassThrough();
    written = '';
    output.on('data', (chunk) => {
      written += String(chunk);
    });
    input.end(lines.map((line) => `${line}\n`).join(''));
    interactiveTerminal.input = input;
    interactiveTerminal.output = output;
    interactiveTerminal.isInteractive = () => tty;
  }

  function simulatedCall() {
    const tx = state.simulateMock.mock.calls[0][0] as {
      operations: { func: { invokeContract: { functionName: unknown; args: xdr.ScVal[] } } }[];
    };
    const call = tx.operations[0].func.invokeContract;
    return { method: String(call.functionName), args: call.args };
  }

  function success() {
    return {
      id: 'i1',
      latestLedger: 600,
      minResourceFee: '77',
      transactionData: {},
      result: { retval: xdr.ScVal.scvU32(1), auth: [] },
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    state.config = {};
    state.wasmMock.mockResolvedValue(wasmWithSpec(specEntries));
    state.simulateMock.mockResolvedValue(success());
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    Object.assign(interactiveTerminal, original);
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('lists methods, prompts for typed arguments, prints the equivalent command and simulates', async () => {
    answer(['1', from, to, '250']);
    await sorobanInvokeCommand.parseAsync(['node', 'soroban-invoke', contractId, '--interactive']);

    expect(state.wasmMock).toHaveBeenCalledWith(contractId);
    expect(simulatedCall().method).toBe('transfer');
    expect(simulatedCall().args.map((arg) => arg.type)).toEqual([
      'scvAddress',
      'scvAddress',
      'scvI128',
    ]);
    expect(written).toContain('1) transfer(from: Address, to: Address, amount: i128) -> ()');
    expect(written).toContain(
      `Equivalent command:\n  loom soroban-invoke ${contractId} transfer address:${from} ` +
        `address:${to} i128:250 -n testnet\n`,
    );
    expect(written).not.toContain('⚠️');
    expect(logSpy).toHaveBeenCalledWith('✅ Simulation Success!');
    expect(process.exitCode).toBeUndefined();
  });

  it('runs the printed command to the same invocation without --interactive', async () => {
    answer(['transfer', from, to, '250']);
    await sorobanInvokeCommand.parseAsync(['node', 'soroban-invoke', contractId, '--interactive']);
    const interactive = simulatedCall();
    const printed = written.split('Equivalent command:\n  ')[1].split('\n')[0].split(' ');

    state.simulateMock.mockClear();
    await sorobanInvokeCommand.parseAsync(['node', ...printed.slice(1)]);
    const direct = simulatedCall();
    expect(direct.method).toBe(interactive.method);
    expect(direct.args.map((arg) => arg.toXDR('base64'))).toEqual(
      interactive.args.map((arg) => arg.toXDR('base64')),
    );
  });

  it('prompts only for the arguments when the method is given, and keeps stdout JSON-only', async () => {
    answer([]);
    await sorobanInvokeCommand.parseAsync([
      'node',
      'soroban-invoke',
      contractId,
      'ping',
      '--interactive',
      '--json',
      '--rpc-url',
      'https://rpc.example',
      '--source',
      from,
    ]);
    expect(written).not.toContain('Methods:');
    expect(written).toContain(
      `loom soroban-invoke ${contractId} ping -n testnet --rpc-url https://rpc.example ` +
        `--source ${from} --json`,
    );
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({
      contractId,
      method: 'ping',
      minResourceFee: '77',
    });
  });

  it('warns when an argument has no exact form in the CLI syntax', async () => {
    answer(['{"x":"5","blob":"ff"}', '["a"]', '{"w":1}', '3']);
    await sorobanInvokeCommand.parseAsync([
      'node',
      'soroban-invoke',
      contractId,
      'place',
      '--interactive',
    ]);
    expect(written).toContain("⚠️  big (U256): loom's argument syntax has no exact form");
    expect(simulatedCall().args.map((arg) => arg.type)).toEqual([
      'scvMap',
      'scvVec',
      'scvMap',
      'scvU256',
    ]);
  });

  it('prints the XDR of the prompted call with --print-xdr', async () => {
    answer([]);
    await sorobanInvokeCommand.parseAsync([
      'node',
      'soroban-invoke',
      contractId,
      'ping',
      '--interactive',
      '--print-xdr',
      '--json',
    ]);
    expect(state.simulateMock).not.toHaveBeenCalled();
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({ method: 'ping' });
    expect(written).toContain('--json --print-xdr');
  });

  it('rejects a non-TTY at once, without fetching the spec or waiting for input', async () => {
    answer([], { tty: false });
    await sorobanInvokeCommand.parseAsync(['node', 'soroban-invoke', contractId, '--interactive']);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('--interactive needs an interactive terminal (TTY)'),
    );
    expect(state.wasmMock).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await sorobanInvokeCommand.parseAsync([
      'node',
      'soroban-invoke',
      contractId,
      '--interactive',
      '--json',
    ]);
    expect(JSON.parse(String(errorSpy.mock.calls.at(-1)?.[0])).error).toContain(
      'needs an interactive terminal',
    );
    expect(process.exitCode).toBe(1);
  });

  it('rejects arguments given together with --interactive', async () => {
    answer([]);
    await sorobanInvokeCommand.parseAsync([
      'node',
      'soroban-invoke',
      contractId,
      'transfer',
      'u32:1',
      '--interactive',
    ]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('do not pass arguments with it'));
    expect(process.exitCode).toBe(1);
  });

  it('checks the real stdin and stderr by default', () => {
    expect(original.isInteractive()).toBe(
      process.stdin.isTTY === true && process.stderr.isTTY === true,
    );
  });

  it('requires the method without --interactive', async () => {
    await sorobanInvokeCommand.parseAsync(['node', 'soroban-invoke', contractId]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Missing <method>'));
    expect(process.exitCode).toBe(1);
    expect(state.simulateMock).not.toHaveBeenCalled();
  });

  it('explains a contract whose spec cannot be read, and input that ends early', async () => {
    answer([]);
    state.wasmMock.mockRejectedValueOnce(new Error('contract code not found'));
    await sorobanInvokeCommand.parseAsync(['node', 'soroban-invoke', contractId, '--interactive']);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining(
        'Could not read the contract spec of ' + contractId + ': contract code not found',
      ),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    state.wasmMock.mockRejectedValueOnce('boom');
    await sorobanInvokeCommand.parseAsync(['node', 'soroban-invoke', contractId, '--interactive']);
    expect(errorSpy).toHaveBeenCalledWith('❌ Error:', expect.stringContaining(': boom.'));

    process.exitCode = undefined;
    answer(['1', from]);
    await sorobanInvokeCommand.parseAsync(['node', 'soroban-invoke', contractId, '--interactive']);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      'Input ended before every value was entered',
    );
    expect(state.simulateMock).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });
});
