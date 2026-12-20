import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Asset, Keypair, Networks, StrKey, nativeToScVal } from '@stellar/stellar-sdk';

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

import { formatScaledAmount, renderSacTable, resolveSacTarget, sacCommand } from '../sac.js';

const validContractId = StrKey.encodeContract(Buffer.alloc(32, 7));
const validAccount = Keypair.random().publicKey();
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

describe('sac command', () => {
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
});
