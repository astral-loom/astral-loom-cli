import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  type Transaction,
} from '@stellar/stellar-sdk';
import { xdrCommand } from '../xdr.js';

const CUSTOM_PASSPHRASE = 'A custom Stellar network passphrase';

function makeStandardXdr(networkPassphrase: string = Networks.TESTNET): string {
  const source = Keypair.random();
  return new TransactionBuilder(new Account(source.publicKey(), '42'), {
    fee: '100',
    networkPassphrase,
  })
    .addOperation(
      Operation.payment({
        destination: Keypair.random().publicKey(),
        asset: Asset.native(),
        amount: '10',
      }),
    )
    .setTimeout(180)
    .build()
    .toXdr();
}

function makeFeeBumpXdr(): string {
  const innerTransaction = TransactionBuilder.fromXdr(makeStandardXdr(), Networks.TESTNET);
  const feeBump = TransactionBuilder.buildFeeBumpTransaction(
    Keypair.random(),
    '200',
    innerTransaction as Transaction,
    Networks.TESTNET,
  );
  return feeBump.toXdr();
}

function expectedHash(xdrString: string, networkPassphrase: string) {
  const transaction = TransactionBuilder.fromXdr(xdrString, networkPassphrase);
  const hash = transaction.hash();
  return {
    hashHex: Buffer.from(hash).toString('hex'),
    preAuthTxSigner: StrKey.encodePreAuthTx(hash),
    signatureBaseHex: Buffer.from(transaction.signatureBase()).toString('hex'),
    hashBytes: Buffer.from(hash),
  };
}

describe('xdr hash command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('computes a standard transaction hash and a valid pre-auth signer in JSON', async () => {
    const xdr = makeStandardXdr();
    const expected = expectedHash(xdr, Networks.TESTNET);

    await xdrCommand.parseAsync(['node', 'xdr', 'hash', xdr, '--json']);

    expect(process.exitCode).toBeUndefined();
    const output = JSON.parse(String(logSpy.mock.calls[0][0])) as {
      hash: string;
      preAuthTxSigner: string;
      signatureBase?: string;
    };
    expect(output).toEqual({
      hash: expected.hashHex,
      preAuthTxSigner: expected.preAuthTxSigner,
    });
    expect(output.preAuthTxSigner.startsWith('T')).toBe(true);
    expect(Buffer.from(StrKey.decodePreAuthTx(output.preAuthTxSigner))).toEqual(expected.hashBytes);
  });

  it('hashes fee-bump envelopes and optionally includes signature-base hex', async () => {
    const xdr = makeFeeBumpXdr();
    const expected = expectedHash(xdr, Networks.TESTNET);

    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'hash',
      xdr,
      '--signature-base',
      '--json',
    ]);

    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual({
      hash: expected.hashHex,
      preAuthTxSigner: expected.preAuthTxSigner,
      signatureBase: expected.signatureBaseHex,
    });
  });

  it('resolves each supported network preset', async () => {
    const xdr = makeStandardXdr();
    const networks = [
      ['testnet', Networks.TESTNET],
      ['mainnet', Networks.PUBLIC],
      ['futurenet', Networks.FUTURENET],
    ] as const;

    for (const [name, passphrase] of networks) {
      logSpy.mockClear();
      await xdrCommand.parseAsync(['node', 'xdr', 'hash', xdr, '--network', name, '--json']);
      expect(process.exitCode).toBeUndefined();
      expect(JSON.parse(String(logSpy.mock.calls[0][0])).hash).toBe(
        expectedHash(xdr, passphrase).hashHex,
      );
    }
  });

  it('allows a custom passphrase to override a selected preset', async () => {
    const xdr = makeStandardXdr();
    const mainnetExpected = expectedHash(xdr, Networks.PUBLIC);
    const customExpected = expectedHash(xdr, CUSTOM_PASSPHRASE);

    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'hash',
      xdr,
      '-n',
      'mainnet',
      '--network-passphrase',
      CUSTOM_PASSPHRASE,
      '--json',
    ]);

    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(String(logSpy.mock.calls[0][0])).hash).toBe(customExpected.hashHex);
    expect(customExpected.hashHex).not.toBe(mainnetExpected.hashHex);
  });

  it('prints the transaction hash and pre-auth signer without JSON', async () => {
    const xdr = makeStandardXdr();
    const expected = expectedHash(xdr, Networks.TESTNET);

    await xdrCommand.parseAsync(['node', 'xdr', 'hash', xdr]);

    expect(logSpy).toHaveBeenCalledTimes(2);
    expect(String(logSpy.mock.calls[0][0])).toBe('Transaction hash: ' + expected.hashHex);
    expect(String(logSpy.mock.calls[1][0])).toBe(
      'Pre-auth transaction signer: ' + expected.preAuthTxSigner,
    );
  });

  it('prints signature-base hex in human-readable output when requested', async () => {
    const xdr = makeStandardXdr();
    const expected = expectedHash(xdr, Networks.TESTNET);

    await xdrCommand.parseAsync(['node', 'xdr', 'hash', xdr, '--signature-base']);

    expect(logSpy).toHaveBeenCalledTimes(3);
    expect(String(logSpy.mock.calls[2][0])).toBe('Signature base: ' + expected.signatureBaseHex);
  });

  it('rejects unknown networks even when a custom passphrase is provided', async () => {
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'hash',
      makeStandardXdr(),
      '--network',
      'unknown',
      '--network-passphrase',
      CUSTOM_PASSPHRASE,
    ]);

    expect(errorSpy).toHaveBeenCalledWith(
      'Failed to compute transaction hash:',
      expect.stringContaining('Unknown network "unknown"'),
    );
    expect(process.exitCode).toBe(1);
  });

  it('rejects invalid transaction XDR', async () => {
    await xdrCommand.parseAsync(['node', 'xdr', 'hash', 'not-valid-xdr!!!']);

    expect(errorSpy).toHaveBeenCalledWith(
      'Failed to compute transaction hash:',
      expect.any(String),
    );
    expect(process.exitCode).toBe(1);
  });

  it('rejects an empty custom network passphrase', async () => {
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'hash',
      makeStandardXdr(),
      '--network-passphrase',
      '',
    ]);

    expect(errorSpy).toHaveBeenCalledWith(
      'Failed to compute transaction hash:',
      'Network passphrase must not be empty.',
    );
    expect(process.exitCode).toBe(1);
  });

  it('reports missing input and sets exitCode 1', async () => {
    await xdrCommand.parseAsync(['node', 'xdr', 'hash']);

    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Input error:',
      expect.stringContaining('No input provided'),
    );
    expect(process.exitCode).toBe(1);
  });
});
