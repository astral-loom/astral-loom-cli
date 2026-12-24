import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  Account,
  Asset,
  Keypair,
  Networks,
  SorobanDataBuilder,
  StrKey,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  rpcUrl: '',
  simulateMock: vi.fn(),
  sendMock: vi.fn(),
  getAccountMock: vi.fn(),
  getTransactionMock: vi.fn(),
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
        simulateTransaction(tx: unknown) {
          return state.simulateMock(tx);
        }
        sendTransaction(tx: unknown) {
          return state.sendMock(tx);
        }
        getAccount(address: string) {
          return state.getAccountMock(address);
        }
        getTransaction(hash: string) {
          return state.getTransactionMock(hash);
        }
        getLatestLedger() {
          return state.getLatestLedgerMock();
        }
      },
    },
  };
});

import {
  computeExpirationLedger,
  formatScaledAmount,
  parseDecimalsOption,
  parseScaledAmount,
  parseTtlLedgers,
  renderSacTable,
  resolveLatestLedger,
  resolveSacTarget,
  sacCommand,
} from '../sac.js';

const validContractId = StrKey.encodeContract(Buffer.alloc(32, 7));
const validOwnerKeypair = Keypair.random();
const validAccount = validOwnerKeypair.publicKey();
const validSecret = validOwnerKeypair.secret();
const validSpender = Keypair.random().publicKey();
const validIssuer = Keypair.random().publicKey();

function makeSimSuccess(val: unknown, type?: 'string' | 'u32' | 'i128') {
  return {
    id: '1',
    latestLedger: 100,
    minResourceFee: '1000',
    transactionData: {},
    result: {
      retval: type ? nativeToScVal(val, { type }) : nativeToScVal(val),
      auth: [],
    },
  };
}

function makeSimError(error: string) {
  return {
    id: '1',
    latestLedger: 100,
    error,
  };
}

function makeSimRestore() {
  return {
    id: '1',
    latestLedger: 100,
    minResourceFee: '1000',
    transactionData: {},
    restorePreamble: {
      minResourceFee: '5000',
      transactionData: {},
    },
  };
}

function makeRichSimSuccess(retval: xdr.ScVal = xdr.ScVal.scvVoid()) {
  return {
    id: 'sim-write',
    latestLedger: 500,
    minResourceFee: '25000',
    transactionData: new SorobanDataBuilder().setResourceFee(25000).build().toXDR('base64'),
    result: { auth: [], retval },
    results: [{ auth: [], xdr: retval.toXDR('base64') }],
    events: [],
  };
}

function getInvokedCall(tx: unknown): {
  functionName: { toString(): string };
  args: xdr.ScVal[];
} {
  const operations = (
    tx as {
      operations: Array<{
        func: { invokeContract: { functionName: { toString(): string }; args: xdr.ScVal[] } };
      }>;
    }
  ).operations;
  return operations[0].func.invokeContract;
}

describe('sac command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    state.config = {};
    state.rpcUrl = '';
    state.simulateMock.mockReset();
    state.sendMock.mockReset();
    state.getAccountMock.mockReset();
    state.getTransactionMock.mockReset();
    state.getLatestLedgerMock.mockReset();
    state.getAccountMock.mockImplementation(async (address: string) => new Account(address, '1'));
    state.getLatestLedgerMock.mockResolvedValue({ sequence: 500 });
    delete process.env.LOOM_SECRET_KEY;
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.LOOM_SECRET_KEY;
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  describe('resolveSacTarget', () => {
    it('accepts a valid C... contract ID directly', () => {
      const target = resolveSacTarget(validContractId, Networks.TESTNET);
      expect(target).toEqual({ contractId: validContractId });
    });

    it('derives the SAC contract ID for native XLM', () => {
      const expected = Asset.native().contractId(Networks.TESTNET);
      const target = resolveSacTarget('XLM', Networks.TESTNET);
      expect(target).toEqual({ contractId: expected, asset: 'XLM' });
    });

    it('derives the SAC contract ID for CODE:ISSUER', () => {
      const expected = new Asset('USDC', validIssuer).contractId(Networks.TESTNET);
      const target = resolveSacTarget(`USDC:${validIssuer}`, Networks.TESTNET);
      expect(target).toEqual({ contractId: expected, asset: `USDC:${validIssuer}` });
    });

    it('throws on empty or invalid input', () => {
      expect(() => resolveSacTarget('   ', Networks.TESTNET)).toThrow(/cannot be empty/i);
      expect(() => resolveSacTarget('NOT_VALID', Networks.TESTNET)).toThrow(
        /Invalid SAC contract ID or asset/i,
      );
    });
  });

  describe('formatScaledAmount', () => {
    it('scales positive, zero, negative, and zero-decimal amounts cleanly', () => {
      expect(formatScaledAmount(123456789n, 7)).toBe('12.3456789');
      expect(formatScaledAmount(100000000n, 7)).toBe('10');
      expect(formatScaledAmount(105000000n, 7)).toBe('10.5');
      expect(formatScaledAmount(0n, 7)).toBe('0');
      expect(formatScaledAmount(-5000000n, 7)).toBe('-0.5');
      expect(formatScaledAmount(42n, 0)).toBe('42');
    });
  });

  describe('renderSacTable', () => {
    it('renders metadata, balance, allowance, and error fields cleanly', () => {
      const output = renderSacTable({
        contractId: validContractId,
        asset: `USDC:${validIssuer}`,
        network: 'testnet',
        metadata: { name: 'USD Coin', symbol: 'USDC', decimals: 7 },
        balance: { address: validAccount, raw: '150000000', formatted: '15' },
        allowance: {
          from: validAccount,
          spender: validSpender,
          raw: '25000000',
          formatted: '2.5',
        },
        errors: {},
      });

      expect(output).toContain(validContractId);
      expect(output).toContain(`USDC:${validIssuer}`);
      expect(output).toContain('USD Coin');
      expect(output).toContain('15 USDC (150000000 stroops)');
      expect(output).toContain('2.5 USDC (25000000 stroops)');
    });

    it('renders raw stroops when decimals are unavailable and error strings on failure', () => {
      const output = renderSacTable({
        contractId: validContractId,
        asset: null,
        network: 'testnet',
        metadata: { name: null, symbol: null, decimals: null },
        balance: { address: validAccount, raw: '500', formatted: null },
        allowance: {
          from: validAccount,
          spender: validSpender,
          raw: null,
          formatted: null,
          error: 'host error',
        },
        errors: {
          name: 'name failed',
          symbol: 'symbol failed',
          decimals: 'decimals failed',
          allowance: 'host error',
        },
      });

      expect(output).toContain('Error: name failed');
      expect(output).toContain('Error: symbol failed');
      expect(output).toContain('Error: decimals failed');
      expect(output).toContain('500 stroops');
      expect(output).toContain('Error: host error');
    });
  });

  it('inspects metadata, balance, and allowance in parallel and prints table', async () => {
    state.simulateMock
      .mockResolvedValueOnce(makeSimSuccess('USD Coin', 'string'))
      .mockResolvedValueOnce(makeSimSuccess('USDC', 'string'))
      .mockResolvedValueOnce(makeSimSuccess(7, 'u32'))
      .mockResolvedValueOnce(makeSimSuccess(123450000n, 'i128'))
      .mockResolvedValueOnce(makeSimSuccess(50000000n, 'i128'));

    await sacCommand.parseAsync([
      'node',
      'sac',
      'inspect',
      validContractId,
      '--balance',
      validAccount,
      '--from',
      validAccount,
      '--spender',
      validSpender,
    ]);

    expect(state.simulateMock).toHaveBeenCalledTimes(5);
    expect(state.rpcUrl).toBe('https://soroban-testnet.stellar.org');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('12.345 USDC (123450000 stroops)'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('5 USDC (50000000 stroops)'));
    expect(process.exitCode).toBeUndefined();
  });

  it('accepts classic CODE:ISSUER shorthand and outputs JSON with --json', async () => {
    state.simulateMock
      .mockResolvedValueOnce(makeSimSuccess('Test Token', 'string'))
      .mockResolvedValueOnce(makeSimSuccess('TST', 'string'))
      .mockResolvedValueOnce(makeSimSuccess(7, 'u32'));

    await sacCommand.parseAsync([
      'node',
      'sac',
      'inspect',
      `TST:${validIssuer}`,
      '--network',
      'mainnet',
      '--json',
    ]);

    const expectedId = new Asset('TST', validIssuer).contractId(Networks.PUBLIC);
    const parsed = JSON.parse(logSpy.mock.calls[0][0] as string);
    expect(parsed).toEqual({
      contractId: expectedId,
      asset: `TST:${validIssuer}`,
      network: 'mainnet',
      metadata: {
        name: 'Test Token',
        symbol: 'TST',
        decimals: 7,
      },
      errors: {},
    });
  });

  it('handles partial method failures cleanly without discarding successful metadata', async () => {
    state.simulateMock
      .mockResolvedValueOnce(makeSimSuccess('Native XLM', 'string'))
      .mockResolvedValueOnce(makeSimError('symbol trapped'))
      .mockResolvedValueOnce(makeSimRestore())
      .mockRejectedValueOnce(new Error('rpc timeout'))
      .mockResolvedValueOnce({ id: '1', latestLedger: 100 });

    await sacCommand.parseAsync([
      'node',
      'sac',
      'inspect',
      'XLM',
      '--balance',
      validAccount,
      '--from',
      validAccount,
      '--spender',
      validSpender,
      '--json',
    ]);

    const parsed = JSON.parse(logSpy.mock.calls[0][0] as string);
    expect(parsed.metadata).toEqual({
      name: 'Native XLM',
      symbol: null,
      decimals: null,
    });
    expect(parsed.errors).toEqual({
      symbol: 'symbol trapped',
      decimals: 'RESTORE_REQUIRED',
      balance: 'rpc timeout',
      allowance: 'Simulation failed or incomplete',
    });
    expect(process.exitCode).toBeUndefined();
  });

  it('sets exitCode 1 when all simulated methods fail', async () => {
    state.simulateMock
      .mockResolvedValueOnce(makeSimError('err1'))
      .mockResolvedValueOnce(makeSimError('err2'))
      .mockResolvedValueOnce(makeSimError('err3'));

    await sacCommand.parseAsync(['node', 'sac', 'inspect', validContractId, '--json']);

    expect(process.exitCode).toBe(1);
  });

  it('validates --from/--spender pairing and invalid addresses', async () => {
    await sacCommand.parseAsync([
      'node',
      'sac',
      'inspect',
      validContractId,
      '--from',
      validAccount,
    ]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Both --from and --spender'));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await sacCommand.parseAsync([
      'node',
      'sac',
      'inspect',
      validContractId,
      '--from',
      validAccount,
      '--json',
    ]);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await sacCommand.parseAsync(['node', 'sac', 'inspect', validContractId, '--balance', 'BAD']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid --balance address'));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await sacCommand.parseAsync([
      'node',
      'sac',
      'inspect',
      validContractId,
      '--balance',
      'BAD',
      '--json',
    ]);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await sacCommand.parseAsync([
      'node',
      'sac',
      'inspect',
      validContractId,
      '--from',
      'BAD',
      '--spender',
      validSpender,
    ]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid --from address'));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await sacCommand.parseAsync([
      'node',
      'sac',
      'inspect',
      validContractId,
      '--from',
      'BAD',
      '--spender',
      validSpender,
      '--json',
    ]);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await sacCommand.parseAsync([
      'node',
      'sac',
      'inspect',
      validContractId,
      '--from',
      validAccount,
      '--spender',
      'BAD',
    ]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid --spender address'));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await sacCommand.parseAsync([
      'node',
      'sac',
      'inspect',
      validContractId,
      '--from',
      validAccount,
      '--spender',
      'BAD',
      '--json',
    ]);
    expect(process.exitCode).toBe(1);
  });

  it('handles invalid contract/asset errors in both text and json modes', async () => {
    await sacCommand.parseAsync(['node', 'sac', 'inspect', 'BAD_TARGET']);
    expect(errorSpy).toHaveBeenCalledWith('❌ Error:', expect.stringContaining('Invalid SAC'));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await sacCommand.parseAsync(['node', 'sac', 'inspect', 'BAD_TARGET', '--json']);
    const errPayload = JSON.parse(errorSpy.mock.calls.at(-1)?.[0] as string);
    expect(errPayload.error).toContain('Invalid SAC');
    expect(process.exitCode).toBe(1);
  });

  describe('sac transfer and approve', () => {
    it('converts decimal strings to exact bigint units and rejects excess precision', () => {
      expect(parseScaledAmount('12.5', 7)).toBe(125000000n);
      expect(parseScaledAmount('0.0000001', 7)).toBe(1n);
      expect(parseScaledAmount('42', 0)).toBe(42n);
      expect(parseScaledAmount('170141183460469231731687303715884105727', 0)).toBe(
        170141183460469231731687303715884105727n,
      );
      expect(() => parseScaledAmount('12.50000001', 7)).toThrow(
        /exceeds maximum of 7 decimal places/,
      );
      expect(() => parseScaledAmount('-1', 7)).toThrow(/Negative amount/);
      expect(() => parseScaledAmount('abc', 7)).toThrow(/Invalid amount/);
      expect(() => parseScaledAmount('170141183460469231731687303715884105728', 0)).toThrow(
        /outside the signed 128-bit/,
      );
    });

    it('validates decimals and ttl option values', () => {
      expect(parseDecimalsOption('7')).toBe(7);
      expect(parseDecimalsOption(' 0 ')).toBe(0);
      expect(() => parseDecimalsOption('-1')).toThrow(/Invalid --decimals/);
      expect(() => parseDecimalsOption('1.5')).toThrow(/Invalid --decimals/);
      expect(() => parseDecimalsOption('999')).toThrow(/between 0 and 255/);
      expect(parseTtlLedgers('25')).toBe(25);
      expect(() => parseTtlLedgers('0')).toThrow(/Invalid --ttl-ledgers/);
      expect(() => parseTtlLedgers('abc')).toThrow(/Invalid --ttl-ledgers/);
      expect(() => parseTtlLedgers('4294967296')).toThrow(/between 1 and 4294967295/);
    });

    it('computes approve expiration ledgers and validates bounds', () => {
      expect(computeExpirationLedger(500, 200)).toBe(700);
      expect(() => computeExpirationLedger(-1, 10)).toThrow(/Invalid latest ledger/);
      expect(() => computeExpirationLedger(1.5, 10)).toThrow(/Invalid latest ledger/);
      expect(() => computeExpirationLedger(10, 0)).toThrow(/Invalid ttlLedgers/);
      expect(() => computeExpirationLedger(10, 1.5)).toThrow(/Invalid ttlLedgers/);
      expect(() => computeExpirationLedger(4_294_967_290, 10)).toThrow(/exceeds the u32 limit/);
    });

    it('resolves the latest ledger from RPC, a cached simulation ledger, or errors', async () => {
      expect(await resolveLatestLedger({ getLatestLedger: async () => ({ sequence: 777 }) })).toBe(
        777,
      );
      expect(await resolveLatestLedger({ getLatestLedger: async () => ({}) }, 123)).toBe(123);
      expect(await resolveLatestLedger({}, 123)).toBe(123);
      expect(
        await resolveLatestLedger(
          {
            getLatestLedger: async () => {
              throw new Error('unsupported');
            },
          },
          321,
        ),
      ).toBe(321);
      await expect(resolveLatestLedger({})).rejects.toThrow(
        /Unable to determine the latest ledger/,
      );
    });

    it('simulates a transfer with exact i128 amount and offline --decimals', async () => {
      state.simulateMock.mockResolvedValueOnce(makeRichSimSuccess());

      await sacCommand.parseAsync([
        'node',
        'sac',
        'transfer',
        validContractId,
        validAccount,
        validSpender,
        '12.5',
        '--decimals',
        '7',
        '--dry-run',
        '--json',
      ]);

      const payload = JSON.parse(logSpy.mock.calls[0][0] as string);
      expect(payload).toMatchObject({
        command: 'transfer',
        method: 'transfer',
        contractId: validContractId,
        asset: null,
        network: 'testnet',
        from: validAccount,
        to: validSpender,
        amount: '12.5',
        decimals: 7,
        rawAmount: '125000000',
        dryRun: true,
        status: 'simulated',
        minResourceFee: '25000',
      });
      expect(payload.xdr).toBeTypeOf('string');
      expect(payload.hash).toBeUndefined();
      expect(state.simulateMock).toHaveBeenCalledTimes(1);
      const call = getInvokedCall(state.simulateMock.mock.calls[0][0]);
      expect(call.functionName.toString()).toBe('transfer');
      expect(call.args).toHaveLength(3);
      expect(scValToNative(call.args[2])).toBe(125000000n);
      expect(process.exitCode).toBeUndefined();
    });

    it('queries decimals() and renders a human dry-run for classic asset shorthand', async () => {
      state.simulateMock
        .mockResolvedValueOnce(makeSimSuccess(7, 'u32'))
        .mockResolvedValueOnce(makeRichSimSuccess(nativeToScVal('ok', { type: 'string' })));

      await sacCommand.parseAsync([
        'node',
        'sac',
        'transfer',
        `TST:${validIssuer}`,
        '--from',
        validAccount,
        '--to',
        validSpender,
        '--amount',
        '1.25',
        '--dry-run',
      ]);

      const expectedId = new Asset('TST', validIssuer).contractId(Networks.TESTNET);
      const output = logSpy.mock.calls[0][0] as string;
      expect(state.simulateMock).toHaveBeenCalledTimes(2);
      expect(output).toContain('Dry Run: SAC transfer simulated on testnet');
      expect(output).toContain(`Contract ID: ${expectedId}`);
      expect(output).toContain(`Asset: TST:${validIssuer}`);
      expect(output).toContain('Raw Amount: 12500000');
      expect(output).toContain('Return Value: "ok"');
      expect(output).toContain('XDR:');
      expect(process.exitCode).toBeUndefined();
    });

    it('computes approve expiration from latestLedger + ttl and encodes approve args', async () => {
      state.getLatestLedgerMock.mockResolvedValueOnce({ sequence: 500 });
      state.simulateMock.mockResolvedValueOnce(makeRichSimSuccess());

      await sacCommand.parseAsync([
        'node',
        'sac',
        'approve',
        validContractId,
        validAccount,
        validSpender,
        '12.5',
        '--decimals',
        '7',
        '--ttl-ledgers',
        '25',
        '--dry-run',
        '--json',
      ]);

      const payload = JSON.parse(logSpy.mock.calls[0][0] as string);
      expect(payload).toMatchObject({
        command: 'approve',
        method: 'approve',
        contractId: validContractId,
        from: validAccount,
        spender: validSpender,
        amount: '12.5',
        decimals: 7,
        rawAmount: '125000000',
        ttlLedgers: 25,
        latestLedger: 500,
        expirationLedger: 525,
        dryRun: true,
        status: 'simulated',
      });
      expect(payload.to).toBeUndefined();
      expect(state.getLatestLedgerMock).toHaveBeenCalledTimes(1);
      const call = getInvokedCall(state.simulateMock.mock.calls[0][0]);
      expect(call.functionName.toString()).toBe('approve');
      expect(call.args).toHaveLength(4);
      expect(scValToNative(call.args[2])).toBe(125000000n);
      expect(scValToNative(call.args[3])).toBe(525);
      expect(process.exitCode).toBeUndefined();
    });

    it('uses the decimals() simulation ledger when getLatestLedger is unavailable', async () => {
      state.getLatestLedgerMock.mockRejectedValueOnce(new Error('unsupported'));
      state.simulateMock
        .mockResolvedValueOnce({ ...makeSimSuccess(7, 'u32'), latestLedger: 800 })
        .mockResolvedValueOnce(makeRichSimSuccess());

      await sacCommand.parseAsync([
        'node',
        'sac',
        'approve',
        validContractId,
        validAccount,
        validSpender,
        '2',
        '--ttl-ledgers',
        '50',
        '--dry-run',
        '--json',
      ]);

      const payload = JSON.parse(logSpy.mock.calls[0][0] as string);
      expect(payload).toMatchObject({
        decimals: 7,
        rawAmount: '20000000',
        latestLedger: 800,
        ttlLedgers: 50,
        expirationLedger: 850,
      });
      expect(state.simulateMock).toHaveBeenCalledTimes(2);
      expect(process.exitCode).toBeUndefined();
    });

    it('sends a signed transfer and reports the confirmed hash and ledger', async () => {
      state.simulateMock.mockResolvedValueOnce(makeRichSimSuccess());
      state.sendMock.mockResolvedValueOnce({ status: 'PENDING', hash: 'transferhash' });
      state.getTransactionMock.mockResolvedValueOnce({
        status: rpc.Api.GetTransactionStatus.SUCCESS,
        ledger: 999,
      });

      await sacCommand.parseAsync([
        'node',
        'sac',
        'transfer',
        validContractId,
        validAccount,
        validSpender,
        '12.5',
        '--decimals',
        '7',
        '--send',
        '--source',
        validSecret,
        '--json',
      ]);

      const payload = JSON.parse(logSpy.mock.calls[0][0] as string);
      expect(payload).toMatchObject({
        dryRun: false,
        status: 'submitted',
        rawAmount: '125000000',
        hash: 'transferhash',
        txHash: 'transferhash',
        ledger: 999,
        network: 'testnet',
      });
      expect(payload.explorer).toContain('/tx/transferhash');
      expect(state.getAccountMock).toHaveBeenCalledWith(validAccount);
      expect(state.sendMock).toHaveBeenCalledTimes(1);
      const sentTx = state.sendMock.mock.calls[0][0] as { signatures: unknown[] };
      expect(sentTx.signatures).toHaveLength(1);
      expect(state.getTransactionMock).toHaveBeenCalledWith('transferhash');
      expect(process.exitCode).toBeUndefined();
    });

    it('sends approve with LOOM_SECRET_KEY and prints a human summary', async () => {
      process.env.LOOM_SECRET_KEY = validSecret;
      state.getLatestLedgerMock.mockResolvedValueOnce({ sequence: 1000 });
      state.simulateMock.mockResolvedValueOnce(
        makeRichSimSuccess(nativeToScVal('done', { type: 'string' })),
      );
      state.sendMock.mockResolvedValueOnce({ status: 'PENDING', hash: 'approvehash' });
      state.getTransactionMock.mockResolvedValueOnce({
        status: rpc.Api.GetTransactionStatus.SUCCESS,
        ledger: 1234,
      });

      await sacCommand.parseAsync([
        'node',
        'sac',
        'approve',
        'XLM',
        '--from',
        validAccount,
        '--spender',
        validSpender,
        '--amount',
        '1',
        '--decimals',
        '7',
        '--ttl-ledgers',
        '10',
        '--send',
      ]);

      const output = logSpy.mock.calls[0][0] as string;
      expect(output).toContain('SAC approve submitted on testnet.');
      expect(output).toContain('Asset: XLM');
      expect(output).toContain(`Spender: ${validSpender}`);
      expect(output).toContain('Amount: 1 (decimals: 7)');
      expect(output).toContain('Raw Amount: 10000000');
      expect(output).toContain('TTL Ledgers: 10');
      expect(output).toContain('Latest Ledger: 1000');
      expect(output).toContain('Expiration Ledger: 1010');
      expect(output).toContain('Min Resource Fee: 25000 stroops');
      expect(output).toContain('Return Value: "done"');
      expect(output).toContain('Transaction Hash: approvehash');
      expect(output).toContain('Ledger: 1234');
      expect(output).toContain('Explorer:');
      expect(output).not.toContain('XDR:');
      expect(process.exitCode).toBeUndefined();
    });

    it('rejects invalid addresses, amounts, options, and missing arguments upfront', async () => {
      const cases: Array<{ args: string[]; pattern: RegExp }> = [
        {
          args: ['transfer', validContractId, '--decimals', '7'],
          pattern: /Missing from address/,
        },
        {
          args: ['transfer', validContractId, validAccount, '--decimals', '7'],
          pattern: /Missing to address/,
        },
        {
          args: ['transfer', validContractId, validAccount, validSpender, '--decimals', '7'],
          pattern: /Missing amount/,
        },
        {
          args: ['transfer', '   ', validAccount, validSpender, '1', '--decimals', '7'],
          pattern: /Missing SAC contract ID or asset/,
        },
        {
          args: ['approve', validContractId, validAccount, '--decimals', '7'],
          pattern: /Missing spender address/,
        },
        {
          args: [
            'transfer',
            validContractId,
            validAccount,
            validSpender,
            '1',
            '--decimals',
            '7',
            '--dry-run',
            '--send',
            '--source',
            validSecret,
          ],
          pattern: /Provide only one of --dry-run or --send/,
        },
        {
          args: ['transfer', validContractId, validAccount, validSpender, 'abc', '--decimals', '7'],
          pattern: /Invalid amount/,
        },
        {
          args: ['transfer', validContractId, 'BAD', validSpender, '1', '--decimals', '7'],
          pattern: /Invalid from address/,
        },
        {
          args: ['transfer', validContractId, validAccount, 'BAD', '1', '--decimals', '7'],
          pattern: /Invalid to address/,
        },
        {
          args: ['approve', validContractId, validAccount, 'BAD', '1', '--decimals', '7'],
          pattern: /Invalid spender address/,
        },
        {
          args: ['transfer', 'BAD_TARGET', validAccount, validSpender, '1', '--decimals', '7'],
          pattern: /Invalid SAC contract ID or asset/,
        },
        {
          args: ['transfer', validContractId, validAccount, validSpender, '1', '--decimals', 'abc'],
          pattern: /Invalid --decimals/,
        },
        {
          args: [
            'transfer',
            validContractId,
            validAccount,
            validSpender,
            '12.12345678',
            '--decimals',
            '7',
          ],
          pattern: /exceeds maximum of 7 decimal places/,
        },
        {
          args: [
            'approve',
            validContractId,
            validAccount,
            validSpender,
            '1',
            '--decimals',
            '7',
            '--ttl-ledgers',
            '0',
          ],
          pattern: /Invalid --ttl-ledgers/,
        },
        {
          args: [
            'transfer',
            validContractId,
            validAccount,
            validSpender,
            '1',
            '--decimals',
            '7',
            '--source',
            'BAD',
          ],
          pattern: /Invalid --source address/,
        },
        {
          args: [
            'transfer',
            validContractId,
            validAccount,
            validSpender,
            '1',
            '--decimals',
            '7',
            '--send',
            '--secret',
            'BAD',
          ],
          pattern: /Invalid source secret key/,
        },
        {
          args: [
            'transfer',
            validContractId,
            validAccount,
            validSpender,
            '1',
            '--decimals',
            '7',
            '--send',
          ],
          pattern: /Missing source secret key/,
        },
      ];

      for (const testCase of cases) {
        process.exitCode = undefined;
        errorSpy.mockClear();
        await sacCommand.parseAsync(['node', 'sac', ...testCase.args]);
        expect(process.exitCode).toBe(1);
        const text = errorSpy.mock.calls
          .map((call: unknown[]) => call.map(String).join(' '))
          .join('\n');
        expect(text).toMatch(testCase.pattern);
      }

      expect(state.simulateMock).not.toHaveBeenCalled();
      expect(state.sendMock).not.toHaveBeenCalled();

      process.exitCode = undefined;
      errorSpy.mockClear();
      await sacCommand.parseAsync([
        'node',
        'sac',
        'transfer',
        validContractId,
        validAccount,
        validSpender,
        '1',
        '--decimals',
        '7',
        '--source',
        'BAD',
        '--json',
      ]);
      const jsonError = JSON.parse(errorSpy.mock.calls.at(-1)?.[0] as string);
      expect(jsonError.error).toContain('Invalid --source address');
      expect(Array.isArray(jsonError.hint)).toBe(true);
      expect(process.exitCode).toBe(1);
    });

    it('handles decimals query failure, out-of-range decimals, and missing latest ledger', async () => {
      state.simulateMock.mockResolvedValueOnce(makeSimError('decimals trapped'));
      await sacCommand.parseAsync([
        'node',
        'sac',
        'transfer',
        validContractId,
        validAccount,
        validSpender,
        '1',
        '--dry-run',
        '--json',
      ]);
      const decimalsError = JSON.parse(errorSpy.mock.calls.at(-1)?.[0] as string);
      expect(decimalsError.error).toContain('Failed to query SAC decimals(): decimals trapped');
      expect(decimalsError.error).toContain('Pass --decimals <n>');
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      errorSpy.mockClear();
      state.simulateMock.mockReset().mockResolvedValueOnce(makeSimSuccess(300, 'u32'));
      await sacCommand.parseAsync([
        'node',
        'sac',
        'transfer',
        validContractId,
        validAccount,
        validSpender,
        '1',
        '--dry-run',
        '--json',
      ]);
      const rangeError = JSON.parse(errorSpy.mock.calls.at(-1)?.[0] as string);
      expect(rangeError.error).toContain('out-of-range value 300');
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      errorSpy.mockClear();
      state.getLatestLedgerMock.mockRejectedValueOnce(new Error('unsupported'));
      state.simulateMock.mockReset().mockResolvedValueOnce(makeRichSimSuccess());
      await sacCommand.parseAsync([
        'node',
        'sac',
        'approve',
        validContractId,
        validAccount,
        validSpender,
        '1',
        '--decimals',
        '7',
        '--ttl-ledgers',
        '10',
        '--dry-run',
        '--json',
      ]);
      const ledgerError = JSON.parse(errorSpy.mock.calls.at(-1)?.[0] as string);
      expect(ledgerError.error).toContain('Unable to determine the latest ledger');
      expect(process.exitCode).toBe(1);
    });

    it('handles simulation errors, restore requirements, incomplete simulations, submission errors, and failed transactions', async () => {
      state.simulateMock.mockResolvedValueOnce(makeSimError('HostError: Error(Contract, #1)'));
      await sacCommand.parseAsync([
        'node',
        'sac',
        'transfer',
        validContractId,
        validAccount,
        validSpender,
        '1',
        '--decimals',
        '7',
        '--send',
        '--source',
        validSecret,
        '--json',
      ]);
      let payload = JSON.parse(errorSpy.mock.calls.at(-1)?.[0] as string);
      expect(payload.error).toContain('HostError');
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      errorSpy.mockClear();
      state.simulateMock.mockReset().mockResolvedValueOnce(makeSimRestore());
      await sacCommand.parseAsync([
        'node',
        'sac',
        'transfer',
        validContractId,
        validAccount,
        validSpender,
        '1',
        '--decimals',
        '7',
        '--send',
        '--source',
        validSecret,
        '--json',
      ]);
      payload = JSON.parse(errorSpy.mock.calls.at(-1)?.[0] as string);
      expect(payload.error).toContain('RESTORE_REQUIRED');
      expect(payload.error).toContain('5000 stroops');
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      errorSpy.mockClear();
      state.simulateMock.mockReset().mockResolvedValueOnce({ id: '1', latestLedger: 100 });
      await sacCommand.parseAsync([
        'node',
        'sac',
        'transfer',
        validContractId,
        validAccount,
        validSpender,
        '1',
        '--decimals',
        '7',
        '--send',
        '--source',
        validSecret,
        '--json',
      ]);
      payload = JSON.parse(errorSpy.mock.calls.at(-1)?.[0] as string);
      expect(payload.error).toContain('Simulation failed or incomplete');
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      errorSpy.mockClear();
      state.simulateMock.mockReset().mockResolvedValueOnce(makeRichSimSuccess());
      state.sendMock.mockResolvedValueOnce({ status: 'ERROR', hash: 'badhash' });
      await sacCommand.parseAsync([
        'node',
        'sac',
        'transfer',
        validContractId,
        validAccount,
        validSpender,
        '1',
        '--decimals',
        '7',
        '--send',
        '--source',
        validSecret,
        '--json',
      ]);
      payload = JSON.parse(errorSpy.mock.calls.at(-1)?.[0] as string);
      expect(payload.error).toContain('Transaction submission failed for hash badhash');
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      errorSpy.mockClear();
      state.simulateMock.mockReset().mockResolvedValueOnce(makeRichSimSuccess());
      state.sendMock.mockResolvedValueOnce({ status: 'PENDING', hash: 'failedhash' });
      state.getTransactionMock.mockResolvedValueOnce({
        status: rpc.Api.GetTransactionStatus.FAILED,
      });
      await sacCommand.parseAsync([
        'node',
        'sac',
        'transfer',
        validContractId,
        validAccount,
        validSpender,
        '1',
        '--decimals',
        '7',
        '--send',
        '--source',
        validSecret,
        '--json',
      ]);
      payload = JSON.parse(errorSpy.mock.calls.at(-1)?.[0] as string);
      expect(payload.error).toContain('failed on-chain');
      expect(process.exitCode).toBe(1);
    });
  });
});
