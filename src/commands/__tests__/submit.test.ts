import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Networks } from '@stellar/stellar-sdk';
import { createSignedTransactionEnvelopeXdr } from '../../testing/fixtures.js';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  horizonUrl: '',
  horizonAllowHttp: false,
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
        constructor(url: string, options?: { allowHttp?: boolean }) {
          state.horizonUrl = url;
          state.horizonAllowHttp = options?.allowHttp === true;
        }
        submitTransaction(tx: unknown) {
          return state.submitMock(tx);
        }
      },
    },
  };
});

import { submitCommand } from '../submit.js';

describe('submit command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    state.config = {};
    state.horizonUrl = '';
    state.horizonAllowHttp = false;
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
    const xdrStr = createSignedTransactionEnvelopeXdr({ networkPassphrase: Networks.PUBLIC });

    await submitCommand.parseAsync(['node', 'submit', xdrStr]);

    expect(state.horizonUrl).toBe('https://horizon.stellar.org');
    expect(state.horizonAllowHttp).toBe(false);
    expect(logSpy).toHaveBeenCalledWith('Hash: txhash123');
    expect(logSpy).toHaveBeenCalledWith('Ledger: 555');
    expect(logSpy).toHaveBeenCalledWith(
      'Explorer: https://stellar.expert/explorer/public/tx/txhash123',
    );
    expect(process.exitCode).toBeUndefined();
  });

  it('supports futurenet via -n flag', async () => {
    state.submitMock.mockResolvedValueOnce({ hash: 'fhash' });
    const xdrStr = createSignedTransactionEnvelopeXdr({ networkPassphrase: Networks.FUTURENET });

    await submitCommand.parseAsync(['node', 'submit', xdrStr, '-n', 'futurenet']);
    expect(state.horizonUrl).toBe('https://horizon-futurenet.stellar.org');
    expect(logSpy).toHaveBeenCalledWith(
      'Explorer: https://stellar.expert/explorer/futurenet/tx/fhash',
    );
  });

  it('maps validation, auth, timeout, network, and general errors to semantic exit codes', async () => {
    const xdrStr = createSignedTransactionEnvelopeXdr({ networkPassphrase: Networks.TESTNET });

    await submitCommand.parseAsync(['node', 'submit', 'not-valid-xdr']);
    expect(errorSpy).toHaveBeenCalledWith('❌ Error submitting transaction:');
    expect(process.exitCode).toBe(2);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.submitMock.mockRejectedValueOnce({
      response: {
        status: 400,
        data: { extras: { result_codes: { transaction: 'tx_bad_auth' } } },
      },
    });
    await submitCommand.parseAsync(['node', 'submit', xdrStr, '-n', 'testnet']);
    expect(process.exitCode).toBe(6);

    process.exitCode = undefined;
    state.submitMock.mockRejectedValueOnce({ response: { status: 504 } });
    await submitCommand.parseAsync(['node', 'submit', xdrStr, '-n', 'testnet']);
    expect(process.exitCode).toBe(7);

    process.exitCode = undefined;
    state.submitMock.mockRejectedValueOnce({ response: { status: 503 } });
    await submitCommand.parseAsync(['node', 'submit', xdrStr, '-n', 'testnet']);
    expect(process.exitCode).toBe(3);
  });

  it('sets semantic exit codes and logs result_codes for Horizon & SDK v17 errors', async () => {
    const xdrStr = createSignedTransactionEnvelopeXdr({ networkPassphrase: Networks.TESTNET });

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
    expect(process.exitCode).toBe(3);
  });

  it('prints a hint under the raw result codes and embeds hints in --json mode', async () => {
    const xdrStr = createSignedTransactionEnvelopeXdr({ networkPassphrase: Networks.TESTNET });
    const failure = {
      response: {
        status: 400,
        data: {
          detail: 'tx failed',
          extras: { result_codes: { transaction: 'tx_failed', operations: ['op_no_trust'] } },
        },
      },
    };

    state.submitMock.mockRejectedValueOnce(failure);
    await submitCommand.parseAsync(['node', 'submit', xdrStr, '-n', 'testnet']);
    expect(errorSpy).toHaveBeenCalledWith('Result Codes:', {
      transaction: 'tx_failed',
      operations: ['op_no_trust'],
    });
    const printed = errorSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
    expect(printed).toContain('Hint (op_no_trust)');
    expect(printed).toContain('loom balance');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.submitMock.mockRejectedValueOnce(failure);
    await submitCommand.parseAsync(['node', 'submit', xdrStr, '--json']);
    const payload = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(payload.resultCodes.operations).toEqual(['op_no_trust']);
    expect(payload.hint[0].code).toBe('op_no_trust');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    state.submitMock.mockResolvedValueOnce({ hash: 'jsonhash', ledger: 9 });
    await submitCommand.parseAsync(['node', 'submit', xdrStr, '--json']);
    expect(logSpy).toHaveBeenCalledWith(
      JSON.stringify({
        hash: 'jsonhash',
        ledger: 9,
        explorer: 'https://stellar.expert/explorer/testnet/tx/jsonhash',
      }),
    );
    expect(process.exitCode).toBeUndefined();
  });

  it('validates custom --horizon-url and passes --allow-http for loopback endpoints', async () => {
    const xdrStr = createSignedTransactionEnvelopeXdr({ networkPassphrase: Networks.TESTNET });

    await submitCommand.parseAsync([
      'node',
      'submit',
      xdrStr,
      '--horizon-url',
      'http://horizon.example.com',
    ]);
    expect(process.exitCode).toBe(2);

    process.exitCode = undefined;
    await submitCommand.parseAsync([
      'node',
      'submit',
      xdrStr,
      '--horizon-url',
      'http://127.0.0.1:3000',
    ]);
    expect(process.exitCode).toBe(2);

    process.exitCode = undefined;
    state.submitMock.mockResolvedValueOnce({ hash: 'localhost-hash', ledger: 7 });
    await submitCommand.parseAsync([
      'node',
      'submit',
      xdrStr,
      '--horizon-url',
      'http://127.0.0.1:3000',
      '--allow-http',
    ]);
    expect(state.horizonUrl).toBe('http://127.0.0.1:3000');
    expect(state.horizonAllowHttp).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });
});
