import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Account, Keypair, xdr } from '@stellar/stellar-sdk';

const mockGetAccount = vi.fn();
const mockSimulateTransaction = vi.fn();
const mockSendTransaction = vi.fn();
const mockGetTransaction = vi.fn();
const mockAssembleBuild = vi.fn();
const mockAssembleSign = vi.fn();

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      Server: vi.fn().mockImplementation(function () {
        return {
          getAccount: mockGetAccount,
          simulateTransaction: mockSimulateTransaction,
          sendTransaction: mockSendTransaction,
          getTransaction: mockGetTransaction,
        };
      }),
      assembleTransaction: vi.fn().mockImplementation(() => ({
        build: mockAssembleBuild,
      })),
      Api: {
        ...actual.rpc.Api,
        isSimulationRestore: (sim: { _restore?: boolean }) => Boolean(sim._restore),
        isSimulationError: (sim: { error?: string }) => Boolean(sim.error),
      },
    },
  };
});

import { sorobanSendCommand } from '../commands/soroban-send.js';

const MOCK_CONTRACT_ID = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';
const MOCK_SECRET = Keypair.random().secret();

describe('sorobanSendCommand', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const pub = Keypair.fromSecret(MOCK_SECRET).publicKey();
    mockGetAccount.mockResolvedValue(new Account(pub, '10'));
    mockAssembleSign.mockImplementation(() => {});
    mockAssembleBuild.mockReturnValue({ sign: mockAssembleSign });
  });

  afterEach(() => {
    logSpy.mockRestore();
    errSpy.mockRestore();
    process.exitCode = undefined;
  });

  it('executes full simulate, assemble, sign, submit, and poll lifecycle', async () => {
    mockSimulateTransaction.mockResolvedValue({
      minResourceFee: '1234',
      result: { retval: xdr.ScVal.scvU32(42) },
    });
    mockSendTransaction.mockResolvedValue({ status: 'PENDING', hash: 'tx-hash-1' });
    mockGetTransaction.mockResolvedValueOnce({ status: 'NOT_FOUND' }).mockResolvedValueOnce({
      status: 'SUCCESS',
      ledger: 999,
      returnValue: xdr.ScVal.scvU32(42),
    });

    await sorobanSendCommand.parseAsync([
      'node',
      'soroban-send',
      MOCK_CONTRACT_ID,
      'increment',
      'u32:1',
      '--secret',
      MOCK_SECRET,
      '--poll-interval',
      '1',
      '--max-attempts',
      '3',
    ]);

    expect(process.exitCode).toBeUndefined();
    expect(mockAssembleSign).toHaveBeenCalledTimes(1);
    expect(mockSendTransaction).toHaveBeenCalledTimes(1);
    expect(mockGetTransaction).toHaveBeenCalledTimes(2);
    expect(logSpy).toHaveBeenCalledWith('Transaction hash: tx-hash-1');
    expect(logSpy).toHaveBeenCalledWith('Confirmed ledger: 999');
    expect(logSpy).toHaveBeenCalledWith('Fee charged: 1234');
    expect(logSpy).toHaveBeenCalledWith('Return value: 42');
  });

  it('outputs BigInt-safe JSON with --json', async () => {
    mockSimulateTransaction.mockResolvedValue({
      minResourceFee: '500',
      result: { retval: xdr.ScVal.scvU64(xdr.Uint64.fromString('9007199254740993')) },
    });
    mockSendTransaction.mockResolvedValue({ status: 'PENDING', hash: 'tx-hash-json' });
    mockGetTransaction.mockResolvedValue({
      status: 'SUCCESS',
      ledger: 1001,
      returnValue: xdr.ScVal.scvU64(xdr.Uint64.fromString('9007199254740993')),
    });

    await sorobanSendCommand.parseAsync([
      'node',
      'soroban-send',
      MOCK_CONTRACT_ID,
      'get_big',
      '--secret',
      MOCK_SECRET,
      '--json',
    ]);

    expect(process.exitCode).toBeUndefined();
    const out = JSON.parse(String(logSpy.mock.calls[0]?.[0]));
    expect(out).toEqual({
      hash: 'tx-hash-json',
      status: 'SUCCESS',
      ledger: 1001,
      feeCharged: '500',
      result: '9007199254740993',
    });
  });

  it('stops after simulation on --dry-run without signing or submitting', async () => {
    mockSimulateTransaction.mockResolvedValue({
      minResourceFee: '100',
      result: { retval: xdr.ScVal.scvBool(true) },
    });

    await sorobanSendCommand.parseAsync([
      'node',
      'soroban-send',
      MOCK_CONTRACT_ID,
      'ping',
      '--secret',
      MOCK_SECRET,
      '--dry-run',
    ]);

    expect(process.exitCode).toBeUndefined();
    expect(mockAssembleSign).not.toHaveBeenCalled();
    expect(mockSendTransaction).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith('Dry run succeeded. Simulated result: true');
  });

  it('aborts with exitCode 1 on isSimulationRestore', async () => {
    mockSimulateTransaction.mockResolvedValue({
      _restore: true,
      restorePreamble: { minResourceFee: '200' },
    });

    await sorobanSendCommand.parseAsync([
      'node',
      'soroban-send',
      MOCK_CONTRACT_ID,
      'ping',
      '--secret',
      MOCK_SECRET,
    ]);

    expect(process.exitCode).toBe(1);
    expect(mockSendTransaction).not.toHaveBeenCalled();
  });

  it('aborts with exitCode 1 on isSimulationError', async () => {
    mockSimulateTransaction.mockResolvedValue({
      error: 'HostError: TrapUnreachable',
    });

    await sorobanSendCommand.parseAsync([
      'node',
      'soroban-send',
      MOCK_CONTRACT_ID,
      'ping',
      '--secret',
      MOCK_SECRET,
      '--json',
    ]);

    expect(process.exitCode).toBe(1);
    expect(mockSendTransaction).not.toHaveBeenCalled();
  });

  it('aborts with exitCode 1 when sendTransaction returns ERROR or getTransaction returns FAILED', async () => {
    mockSimulateTransaction.mockResolvedValue({ minResourceFee: '100' });
    mockSendTransaction.mockResolvedValueOnce({ status: 'ERROR', hash: 'tx-err' });

    await sorobanSendCommand.parseAsync([
      'node',
      'soroban-send',
      MOCK_CONTRACT_ID,
      'ping',
      '--secret',
      MOCK_SECRET,
    ]);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    mockSendTransaction.mockResolvedValueOnce({ status: 'PENDING', hash: 'tx-fail' });
    mockGetTransaction.mockResolvedValueOnce({ status: 'FAILED', resultXdr: 'AAAA' });

    await sorobanSendCommand.parseAsync([
      'node',
      'soroban-send',
      MOCK_CONTRACT_ID,
      'ping',
      '--secret',
      MOCK_SECRET,
      '--json',
    ]);
    expect(process.exitCode).toBe(1);
  });

  it('rejects invalid contract ID', async () => {
    await sorobanSendCommand.parseAsync([
      'node',
      'soroban-send',
      'INVALID',
      'ping',
      '--secret',
      MOCK_SECRET,
    ]);
    expect(process.exitCode).toBe(1);
  });
});
