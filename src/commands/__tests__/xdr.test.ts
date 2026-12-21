import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  Account,
  Asset,
  FeeBumpTransaction,
  Keypair,
  Networks,
  Operation,
  Transaction,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import * as configModule from '../config.js';
import { signTransactionEnvelope, xdrCommand } from '../xdr.js';

function makeValidXdr(networkPassphrase: string = Networks.TESTNET): string {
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
    .toXDR();
}

function makeFeeBumpXdr(networkPassphrase: string = Networks.TESTNET): string {
  const innerSource = Keypair.random();
  const feeSource = Keypair.random();
  const inner = new TransactionBuilder(new Account(innerSource.publicKey(), '10'), {
    fee: '100',
    networkPassphrase,
  })
    .addOperation(
      Operation.payment({
        destination: Keypair.random().publicKey(),
        asset: Asset.native(),
        amount: '5',
      }),
    )
    .setTimeout(180)
    .build();
  inner.sign(innerSource);

  return TransactionBuilder.buildFeeBumpTransaction(
    feeSource.publicKey(),
    '200',
    inner,
    networkPassphrase,
  ).toXDR();
}

describe('xdr decode command', () => {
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

  it('pretty-prints a valid TransactionEnvelope XDR by default', async () => {
    const validXdr = makeValidXdr();
    await xdrCommand.parseAsync(['node', 'xdr', 'decode', validXdr]);

    expect(logSpy).toHaveBeenCalledTimes(1);
    const out = String(logSpy.mock.calls[0][0]);
    expect(out).toContain('\n');
    expect(() => JSON.parse(out)).not.toThrow();
    expect(process.exitCode).toBeUndefined();
  });

  it('outputs compact single-line JSON when --json is passed', async () => {
    const validXdr = makeValidXdr();
    await xdrCommand.parseAsync(['node', 'xdr', 'decode', validXdr, '--json']);

    const out = String(logSpy.mock.calls[0][0]);
    expect(out).not.toContain('\n');
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it('logs an error and sets exitCode 1 for invalid XDR input', async () => {
    await xdrCommand.parseAsync(['node', 'xdr', 'decode', 'not-valid-base64-xdr!!!']);

    expect(errorSpy).toHaveBeenCalledWith(
      'Failed to decode XDR as TransactionEnvelope:',
      expect.any(String),
    );
    expect(process.exitCode).toBe(1);
  });

  it('reads XDR from files and stdin while preserving positional support', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'loom-xdr-'));
    try {
      const validXdr = makeValidXdr();
      const path = join(directory, 'tx.xdr');
      await writeFile(path, `  ${validXdr}\n`);

      await xdrCommand.parseAsync(['node', 'xdr', 'decode', '--file', path]);
      expect(() => JSON.parse(String(logSpy.mock.calls[0][0]))).not.toThrow();

      logSpy.mockClear();
      await xdrCommand.parseAsync(['node', 'xdr', 'decode', '--xdr-file', path]);
      expect(() => JSON.parse(String(logSpy.mock.calls[0][0]))).not.toThrow();

      logSpy.mockClear();
      vi.spyOn(process, 'stdin', 'get').mockReturnValue(
        Readable.from([validXdr]) as unknown as typeof process.stdin,
      );
      await xdrCommand.parseAsync(['node', 'xdr', 'decode', '-']);
      expect(() => JSON.parse(String(logSpy.mock.calls[0][0]))).not.toThrow();

      logSpy.mockClear();
      vi.spyOn(process, 'stdin', 'get').mockReturnValue(
        Readable.from([validXdr]) as unknown as typeof process.stdin,
      );
      await xdrCommand.parseAsync(['node', 'xdr', 'decode', '--stdin']);
      expect(() => JSON.parse(String(logSpy.mock.calls[0][0]))).not.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('reports missing, conflicting, empty, and unreadable input with exitCode 1', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'loom-xdr-'));
    try {
      const path = join(directory, 'tx.xdr');
      await writeFile(path, makeValidXdr());

      await xdrCommand.parseAsync(['node', 'xdr', 'decode']);
      expect(errorSpy).toHaveBeenCalledWith(
        '❌ Input error:',
        expect.stringContaining('No input provided'),
      );
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      errorSpy.mockClear();
      await xdrCommand.parseAsync(['node', 'xdr', 'decode', '--file', path, '--xdr-file', path]);
      expect(errorSpy).toHaveBeenCalledWith(
        '❌ Input error:',
        'Provide only one of --file or --xdr-file.',
      );
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      errorSpy.mockClear();
      await xdrCommand.parseAsync([
        'node',
        'xdr',
        'decode',
        '--file',
        join(directory, 'missing.xdr'),
      ]);
      expect(errorSpy).toHaveBeenCalledWith(
        '❌ Input error:',
        expect.stringContaining('Unable to read input file'),
      );
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      errorSpy.mockClear();
      vi.spyOn(process, 'stdin', 'get').mockReturnValue(
        Readable.from([]) as unknown as typeof process.stdin,
      );
      await xdrCommand.parseAsync(['node', 'xdr', 'decode', '-']);
      expect(errorSpy).toHaveBeenCalledWith(
        '❌ Input error:',
        expect.stringContaining('Input is empty'),
      );
      expect(process.exitCode).toBe(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('xdr sign command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  const envVarName = 'LOOM_TEST_SIGNER_SECRET';

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    delete process.env[envVarName];
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(configModule, 'readConfig').mockReturnValue({});
  });

  afterEach(() => {
    process.exitCode = undefined;
    delete process.env[envVarName];
    vi.restoreAllMocks();
  });

  it('signs a standard Transaction envelope via --secret-env and outputs --json', async () => {
    const signer = Keypair.random();
    process.env[envVarName] = signer.secret();
    const unsignedXdr = makeValidXdr(Networks.TESTNET);

    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'sign',
      unsignedXdr,
      '--secret-env',
      envVarName,
      '--json',
    ]);

    expect(process.exitCode).toBeUndefined();
    const output = JSON.parse(String(logSpy.mock.calls[0][0])) as {
      hash: string;
      signedXdr: string;
      signatureCount: number;
      signerPublicKey: string;
    };
    expect(output.signerPublicKey).toBe(signer.publicKey());
    expect(output.signatureCount).toBe(1);

    const parsed = TransactionBuilder.fromXDR(output.signedXdr, Networks.TESTNET) as Transaction;
    expect(output.hash).toBe(Buffer.from(parsed.hash()).toString('hex'));
    expect(parsed.signatures).toHaveLength(1);
    expect(signer.verify(parsed.hash(), parsed.signatures[0].signature)).toBe(true);
    expect(JSON.stringify(logSpy.mock.calls)).not.toContain(signer.secret());
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(signer.secret());
  });

  it('signs a FeeBumpTransaction envelope for the target network passphrase', async () => {
    const feeSigner = Keypair.random();
    process.env[envVarName] = feeSigner.secret();
    const feeBumpXdr = makeFeeBumpXdr(Networks.PUBLIC);

    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'sign',
      feeBumpXdr,
      '-n',
      'mainnet',
      '--secret-env',
      envVarName,
      '--json',
    ]);

    expect(process.exitCode).toBeUndefined();
    const output = JSON.parse(String(logSpy.mock.calls[0][0])) as {
      hash: string;
      signedXdr: string;
      signatureCount: number;
      signerPublicKey: string;
    };
    const parsed = TransactionBuilder.fromXDR(
      output.signedXdr,
      Networks.PUBLIC,
    ) as FeeBumpTransaction;
    expect(parsed).toBeInstanceOf(FeeBumpTransaction);
    expect(output.hash).toBe(Buffer.from(parsed.hash()).toString('hex'));
    expect(output.signatureCount).toBe(1);
    expect(feeSigner.verify(parsed.hash(), parsed.signatures[0].signature)).toBe(true);
  });

  it('preserves prior signatures when co-signing and deduplicates identical signatures', () => {
    const signerA = Keypair.random();
    const signerB = Keypair.random();
    const unsignedXdr = makeValidXdr(Networks.TESTNET);

    const first = signTransactionEnvelope(unsignedXdr, signerA.secret(), Networks.TESTNET);
    expect(first.signatureCount).toBe(1);

    // Re-signing with the same key must deduplicate
    const duplicate = signTransactionEnvelope(first.signedXdr, signerA.secret(), Networks.TESTNET);
    expect(duplicate.signatureCount).toBe(1);

    // Co-signing with a second key must append without overwriting
    const second = signTransactionEnvelope(duplicate.signedXdr, signerB.secret(), Networks.TESTNET);
    expect(second.signatureCount).toBe(2);
    expect(second.signerPublicKey).toBe(signerB.publicKey());

    const parsed = TransactionBuilder.fromXDR(second.signedXdr, Networks.TESTNET) as Transaction;
    expect(parsed.signatures).toHaveLength(2);
    expect(signerA.verify(parsed.hash(), parsed.signatures[0].signature)).toBe(true);
    expect(signerB.verify(parsed.hash(), parsed.signatures[1].signature)).toBe(true);
  });

  it('supports --secret-stdin, --keystore, and warns on --secret without echoing the secret', async () => {
    const signer = Keypair.random();
    const unsignedXdr = makeValidXdr(Networks.TESTNET);

    // --secret-stdin
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(
      Readable.from([`${signer.secret()}\n`]) as unknown as typeof process.stdin,
    );
    await xdrCommand.parseAsync(['node', 'xdr', 'sign', unsignedXdr, '--secret-stdin']);
    expect(process.exitCode).toBeUndefined();
    const signedFromStdin = String(logSpy.mock.calls[0][0]);
    expect(signedFromStdin).not.toContain(signer.secret());
    expect(
      (TransactionBuilder.fromXDR(signedFromStdin, Networks.TESTNET) as Transaction).signatures,
    ).toHaveLength(1);

    // --keystore alias
    logSpy.mockClear();
    vi.spyOn(configModule, 'readConfig').mockReturnValue({
      'keystore.alice': signer.secret(),
    });
    await xdrCommand.parseAsync(['node', 'xdr', 'sign', unsignedXdr, '--keystore', 'alice']);
    expect(process.exitCode).toBeUndefined();
    expect(logSpy).toHaveBeenCalledTimes(1);

    // --secret emits warning and never echoes the secret
    logSpy.mockClear();
    errorSpy.mockClear();
    await xdrCommand.parseAsync(['node', 'xdr', 'sign', unsignedXdr, '--secret', signer.secret()]);
    expect(process.exitCode).toBeUndefined();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Warning: Passing --secret'));
    expect(JSON.stringify(logSpy.mock.calls)).not.toContain(signer.secret());
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(signer.secret());
  });

  it('writes signed XDR to --out file and supports --file input', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'loom-xdr-sign-'));
    try {
      const signer = Keypair.random();
      process.env[envVarName] = signer.secret();
      const inPath = join(directory, 'unsigned.xdr');
      const outPath = join(directory, 'signed.xdr');
      await writeFile(inPath, makeValidXdr(Networks.TESTNET));

      await xdrCommand.parseAsync([
        'node',
        'xdr',
        'sign',
        '--file',
        inPath,
        '--secret-env',
        envVarName,
        '--out',
        outPath,
      ]);

      expect(process.exitCode).toBeUndefined();
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining(`written to ${outPath}`));
      const written = (await readFile(outPath, 'utf8')).trim();
      const parsed = TransactionBuilder.fromXDR(written, Networks.TESTNET) as Transaction;
      expect(parsed.signatures).toHaveLength(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('handles input, secret, network, and XDR errors safely with exitCode 1', async () => {
    const unsignedXdr = makeValidXdr(Networks.TESTNET);

    // Missing secret source
    await xdrCommand.parseAsync(['node', 'xdr', 'sign', unsignedXdr]);
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Input error:',
      expect.stringContaining('No signing secret provided'),
    );

    // Multiple secret sources
    process.exitCode = undefined;
    errorSpy.mockClear();
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'sign',
      unsignedXdr,
      '--secret-env',
      envVarName,
      '--keystore',
      'alice',
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Input error:',
      expect.stringContaining('Provide only one signing secret source'),
    );

    // Unset env var
    process.exitCode = undefined;
    errorSpy.mockClear();
    await xdrCommand.parseAsync(['node', 'xdr', 'sign', unsignedXdr, '--secret-env', envVarName]);
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Input error:',
      expect.stringContaining('is not set or empty'),
    );

    // Missing keystore alias
    process.exitCode = undefined;
    errorSpy.mockClear();
    await xdrCommand.parseAsync(['node', 'xdr', 'sign', unsignedXdr, '--keystore', 'missing']);
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Input error:',
      expect.stringContaining('was not found in configuration'),
    );

    // Conflicting --file and --xdr-file
    process.exitCode = undefined;
    errorSpy.mockClear();
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'sign',
      '--file',
      'a.xdr',
      '--xdr-file',
      'b.xdr',
      '--secret-env',
      envVarName,
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Input error:',
      'Provide only one of --file or --xdr-file.',
    );

    // Conflicting stdin for both XDR and secret
    process.exitCode = undefined;
    errorSpy.mockClear();
    await xdrCommand.parseAsync(['node', 'xdr', 'sign', '-', '--secret-stdin']);
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Input error:',
      'Cannot read both XDR and secret key from stdin.',
    );

    // Invalid secret key
    process.exitCode = undefined;
    errorSpy.mockClear();
    process.env[envVarName] = 'NOT_A_VALID_SECRET';
    await xdrCommand.parseAsync(['node', 'xdr', 'sign', unsignedXdr, '--secret-env', envVarName]);
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      'Failed to sign XDR:',
      'Invalid Stellar Ed25519 secret key.',
    );
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('NOT_A_VALID_SECRET');

    // Invalid network
    process.exitCode = undefined;
    errorSpy.mockClear();
    process.env[envVarName] = Keypair.random().secret();
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'sign',
      unsignedXdr,
      '-n',
      'invalidnet',
      '--secret-env',
      envVarName,
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      'Failed to sign XDR:',
      expect.stringContaining('Unknown network'),
    );
  });
});
