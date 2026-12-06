import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
} from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  horizonUrl: '',
  submitMock: vi.fn(),
}));

vi.mock('../config.js', () => ({
  readConfig: () => state.config,
}));

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  return {
    ...actual,
    Horizon: {
      ...actual.Horizon,
      Server: class MockHorizonServer {
        constructor(url: string) {
          state.horizonUrl = url;
        }
        submitTransaction(tx: unknown) {
          return state.submitMock(tx);
        }
      },
    },
  };
});

import { submitCommand } from '../submit.js';

function makeSignedXdr(passphrase: string): string {
  const kp = Keypair.random();
  const tx = new TransactionBuilder(new Account(kp.publicKey(), '1'), {
    fee: '100',
    networkPassphrase: passphrase,
  })
    .addOperation(
      Operation.payment({
        destination: Keypair.random().publicKey(),
        asset: Asset.native(),
        amount: '1',
      }),
    )
    .setTimeout(180)
    .build();
  tx.sign(kp);
  return tx.toXDR();
}

describe('submit command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    state.config = {};
    state.horizonUrl = '';
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('submits a real XDR envelope and prints matching explorer URL for config-resolved mainnet', async () => {
    state.config = { network: 'mainnet' };
    state.submitMock.mockResolvedValueOnce({ hash: 'txhash123', ledger: 555 });
    const xdrStr = makeSignedXdr(Networks.PUBLIC);

    await submitCommand.parseAsync(['node', 'submit', xdrStr]);

    expect(state.horizonUrl).toBe('https://horizon.stellar.org');
    expect(logSpy).toHaveBeenCalledWith('Hash: txhash123');
    expect(logSpy).toHaveBeenCalledWith('Ledger: 555');
    expect(logSpy).toHaveBeenCalledWith(
      'Explorer: https://stellar.expert/explorer/public/tx/txhash123',
    );
    expect(process.exitCode).toBeUndefined();
  });

  it('supports futurenet via -n flag', async () => {
    state.submitMock.mockResolvedValueOnce({ hash: 'fhash' });
    const xdrStr = makeSignedXdr(Networks.FUTURENET);

    await submitCommand.parseAsync(['node', 'submit', xdrStr, '-n', 'futurenet']);
    expect(state.horizonUrl).toBe('https://horizon-futurenet.stellar.org');
    expect(logSpy).toHaveBeenCalledWith(
      'Explorer: https://stellar.expert/explorer/futurenet/tx/fhash',
    );
  });

  it('sets exitCode 1 and logs result_codes for Horizon & SDK v17 errors', async () => {
    const xdrStr = makeSignedXdr(Networks.TESTNET);

    state.submitMock.mockRejectedValueOnce({
      response: { data: { extras: { result_codes: { transaction: 'tx_bad_seq' } } } },
    });
    await submitCommand.parseAsync(['node', 'submit', xdrStr, '-n', 'testnet']);
    expect(errorSpy).toHaveBeenCalledWith('Result Codes:', { transaction: 'tx_bad_seq' });
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    state.submitMock.mockRejectedValueOnce({
      message: 'Failed',
      getResultCodes: () => ({ transaction: 'tx_failed', operations: ['op_underfunded'] }),
    });
    await submitCommand.parseAsync(['node', 'submit', xdrStr, '-n', 'testnet']);
    expect(errorSpy).toHaveBeenCalledWith('Result Codes:', {
      transaction: 'tx_failed',
      operations: ['op_underfunded'],
    });
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    state.submitMock.mockRejectedValueOnce(new Error('Network offline'));
    await submitCommand.parseAsync(['node', 'submit', xdrStr, '-n', 'testnet']);
    expect(errorSpy).toHaveBeenCalledWith('Network offline');
    expect(process.exitCode).toBe(1);
  });
});
