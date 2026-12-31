import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { Account, Keypair, SorobanDataBuilder, StrKey, rpc, xdr } from '@stellar/stellar-sdk';
import { runSorobanRestore } from '../soroban-restore.js';

const mockSimulateTransaction = vi.fn();
const mockGetAccount = vi.fn();
const mockSendTransaction = vi.fn();
const mockGetTransaction = vi.fn();

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      Server: class MockRpcServer {
        simulateTransaction = mockSimulateTransaction;
        getAccount = mockGetAccount;
        sendTransaction = mockSendTransaction;
        getTransaction = mockGetTransaction;
      },
    },
  };
});

function sampleLedgerKeyBase64(): string {
  const key = xdr.LedgerKey.contractCode(
    new xdr.LedgerKeyContractCode({ hash: Buffer.alloc(32, 1) }),
  );
  return key.toXDR('base64');
}

describe('runSorobanRestore', () => {
  const keypair = Keypair.random();
  const contractId = StrKey.encodeContract(Buffer.alloc(32, 7));

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    delete process.env.LOOM_SECRET_KEY;
  });

  it('rejects missing inputs and invalid option combinations', async () => {
    await expect(
      runSorobanRestore({ network: 'testnet', dryRun: true }, 'testnet'),
    ).rejects.toThrow('Provide --contract and --method, or at least one --ledger-key.');

    await expect(
      runSorobanRestore({ network: 'testnet', contract: contractId, dryRun: true }, 'testnet'),
    ).rejects.toThrow('--contract and --method must be provided together.');

    await expect(
      runSorobanRestore(
        {
          network: 'testnet',
          contract: contractId,
          method: 'balance',
          ledgerKey: [sampleLedgerKeyBase64()],
          dryRun: true,
        },
        'testnet',
      ),
    ).rejects.toThrow('Choose either --contract/--method or --ledger-key, not both.');

    await expect(
      runSorobanRestore(
        { network: 'testnet', ledgerKey: ['not-base64-xdr!!!'], dryRun: true },
        'testnet',
      ),
    ).rejects.toThrow('Invalid --ledger-key value');

    await expect(
      runSorobanRestore({ network: 'testnet', ledgerKey: [sampleLedgerKeyBase64()] }, 'testnet'),
    ).rejects.toThrow('A signing secret is required unless --dry-run is set');
  });

  it('returns restoreRequired=false when contract invocation simulation needs no restore', async () => {
    const dataBuilder = new SorobanDataBuilder();
    mockSimulateTransaction.mockResolvedValue({
      id: 'sim-1',
      latestLedger: 100,
      minResourceFee: '25000',
      transactionData: dataBuilder,
      result: { retval: xdr.ScVal.scvVoid(), auth: [] },
    });

    const result = await runSorobanRestore(
      {
        network: 'testnet',
        contract: contractId,
        method: 'hello',
        dryRun: true,
      },
      'testnet',
    );

    expect(result.restoreRequired).toBe(false);
    expect(result.ledgerKeys).toBe(0);
    expect(result.estimatedFee).toBe('25000');
    expect(result.dryRun).toBe(true);
    expect(mockSendTransaction).not.toHaveBeenCalled();
  });

  it('simulates explicit --ledger-key in dry-run mode without submitting', async () => {
    const key = xdr.LedgerKey.contractCode(
      new xdr.LedgerKeyContractCode({ hash: Buffer.alloc(32, 2) }),
    );
    const dataBuilder = new SorobanDataBuilder().setReadWrite([key]);
    mockSimulateTransaction.mockResolvedValue({
      id: 'sim-2',
      latestLedger: 101,
      minResourceFee: '50000',
      transactionData: dataBuilder,
      restorePreamble: {
        minResourceFee: '60000',
        transactionData: dataBuilder,
      },
    });

    const result = await runSorobanRestore(
      {
        network: 'testnet',
        ledgerKey: [key.toXDR('base64')],
        dryRun: true,
      },
      'testnet',
    );

    expect(result.restoreRequired).toBe(true);
    expect(result.ledgerKeys).toBe(1);
    expect(result.estimatedFee).toBe('60000');
    expect(result.dryRun).toBe(true);
    expect(mockSendTransaction).not.toHaveBeenCalled();
  });

  it('submits and confirms restore transaction when signed', async () => {
    const key = xdr.LedgerKey.contractCode(
      new xdr.LedgerKeyContractCode({ hash: Buffer.alloc(32, 3) }),
    );
    const dataBuilder = new SorobanDataBuilder().setReadWrite([key]);
    mockSimulateTransaction.mockResolvedValue({
      id: 'sim-3',
      latestLedger: 102,
      minResourceFee: '40000',
      transactionData: dataBuilder,
      restorePreamble: {
        minResourceFee: '45000',
        transactionData: dataBuilder,
      },
    });
    mockGetAccount.mockResolvedValue(new Account(keypair.publicKey(), '10'));
    mockSendTransaction.mockResolvedValue({ status: 'PENDING', hash: 'tx-restore-hash' });
    mockGetTransaction.mockResolvedValue({ status: rpc.Api.GetTransactionStatus.SUCCESS });

    const result = await runSorobanRestore(
      {
        network: 'testnet',
        contract: contractId,
        method: 'balance',
        secret: keypair.secret(),
      },
      'testnet',
    );

    expect(result.restoreRequired).toBe(true);
    expect(result.ledgerKeys).toBe(1);
    expect(result.estimatedFee).toBe('45000');
    expect(result.dryRun).toBe(false);
    expect(result.hash).toBe('tx-restore-hash');
    expect(result.status).toBe(rpc.Api.GetTransactionStatus.SUCCESS);
    expect(mockSendTransaction).toHaveBeenCalledTimes(1);
    expect(mockGetTransaction).toHaveBeenCalledWith('tx-restore-hash');
  });
});
