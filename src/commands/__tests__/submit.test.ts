import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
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
    state.horizonAllowHttp = false;
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.LOOM_CONFIRM_MAINNET;
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('submits a real XDR envelope and prints matching explorer URL for config-resolved mainnet', async () => {
    state.config = { network: 'mainnet' };
    state.submitMock.mockResolvedValueOnce({ hash: 'txhash123', ledger: 555 });
    const xdrStr = createSignedTransactionEnvelopeXdr({ networkPassphrase: Networks.PUBLIC });

    await submitCommand.parseAsync(['node', 'submit', xdrStr, '--yes']);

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

  it('blocks mainnet without --yes non-interactively, supports JSON errors and env override', async () => {
    state.config = { network: 'mainnet' };
    const xdrStr = makeSignedXdr(Networks.PUBLIC);

    await submitCommand.parseAsync(['node', 'submit', xdrStr]);
    expect(state.submitMock).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    const printed = errorSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(printed).toContain('Refusing to submit a transaction (network mainnet)');
    expect(printed).toContain('--yes');

    process.exitCode = undefined;
    errorSpy.mockClear();
    await submitCommand.parseAsync(['node', 'submit', xdrStr, '--json']);
    expect(state.submitMock).not.toHaveBeenCalled();
    const blocked = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(blocked.error).toContain('Refusing to submit a transaction');
    expect(blocked.hint).toEqual([]);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    process.env.LOOM_CONFIRM_MAINNET = 'true';
    state.submitMock.mockResolvedValueOnce({ hash: 'envhash' });
    await submitCommand.parseAsync(['node', 'submit', xdrStr]);
    expect(state.submitMock).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBeUndefined();
  });

  it('reads XDR from files and stdin while reporting input errors', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'loom-submit-'));
    try {
      const xdrStr = makeSignedXdr(Networks.TESTNET);
      const path = join(directory, 'tx.xdr');
      await writeFile(path, `  ${xdrStr}\n`);

      state.submitMock.mockResolvedValue({ hash: 'filehash' });
      await submitCommand.parseAsync(['node', 'submit', '--file', path]);
      expect(state.submitMock).toHaveBeenCalledTimes(1);
      expect(logSpy).toHaveBeenCalledWith('Hash: filehash');

      state.submitMock.mockClear();
      await submitCommand.parseAsync(['node', 'submit', '--xdr-file', path]);
      expect(state.submitMock).toHaveBeenCalledTimes(1);

      state.submitMock.mockClear();
      vi.spyOn(process, 'stdin', 'get').mockReturnValue(
        Readable.from([xdrStr]) as unknown as typeof process.stdin,
      );
      await submitCommand.parseAsync(['node', 'submit', '-']);
      expect(state.submitMock).toHaveBeenCalledTimes(1);

      state.submitMock.mockClear();
      vi.spyOn(process, 'stdin', 'get').mockReturnValue(
        Readable.from([xdrStr]) as unknown as typeof process.stdin,
      );
      await submitCommand.parseAsync(['node', 'submit', '--stdin']);
      expect(state.submitMock).toHaveBeenCalledTimes(1);

      process.exitCode = undefined;
      errorSpy.mockClear();
      await submitCommand.parseAsync(['node', 'submit', '--file', join(directory, 'missing.xdr')]);
      expect(errorSpy).toHaveBeenCalledWith(
        '❌ Input error:',
        expect.stringContaining('Unable to read input file'),
      );
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      errorSpy.mockClear();
      await submitCommand.parseAsync(['node', 'submit', '--file', path, '--xdr-file', path]);
      expect(errorSpy).toHaveBeenCalledWith(
        '❌ Input error:',
        'Provide only one of --file or --xdr-file.',
      );
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      errorSpy.mockClear();
      await submitCommand.parseAsync(['node', 'submit', '--file', path, '--json']);
      expect(process.exitCode).toBeUndefined();

      process.exitCode = undefined;
      errorSpy.mockClear();
      await submitCommand.parseAsync(['node', 'submit', '--json']);
      const missing = JSON.parse(String(errorSpy.mock.calls[0][0]));
      expect(missing.error).toContain('No input provided');
      expect(missing.hint).toEqual([]);
      expect(process.exitCode).toBe(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('redacts Stellar secret seeds from error output', async () => {
    const secret = Keypair.random().secret();
    state.submitMock.mockRejectedValueOnce(new Error(`network failed with ${secret}`));
    const xdrStr = makeSignedXdr(Networks.TESTNET);

    await submitCommand.parseAsync(['node', 'submit', xdrStr, '-n', 'testnet']);
    const printed = errorSpy.mock.calls
      .map((call: unknown[]) => call.map((arg) => String(arg)).join(' '))
      .join('\n');
    expect(printed).not.toContain(secret);
    expect(printed).toContain('[REDACTED_SECRET]');
    expect(process.exitCode).toBe(3);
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
