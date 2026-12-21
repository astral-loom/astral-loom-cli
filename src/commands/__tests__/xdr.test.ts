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
import { xdrCommand } from '../xdr.js';

function makeValidXdr(): string {
  const source = Keypair.random();
  return new TransactionBuilder(new Account(source.publicKey(), '42'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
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
    const validXdr = createSignedTransactionEnvelopeXdr();
    await xdrCommand.parseAsync(['node', 'xdr', 'decode', validXdr]);

    expect(logSpy).toHaveBeenCalledTimes(1);
    const out = String(logSpy.mock.calls[0][0]);
    expect(out).toContain('\n');
    expect(() => JSON.parse(out)).not.toThrow();
    expect(process.exitCode).toBeUndefined();
  });

  it('outputs compact single-line JSON when --json is passed', async () => {
    const validXdr = createSignedTransactionEnvelopeXdr();
    await xdrCommand.parseAsync(['node', 'xdr', 'decode', validXdr, '--json']);

    const out = String(logSpy.mock.calls[0][0]);
    expect(out).not.toContain('\n');
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it('logs an error and sets validation exit code 2 for invalid XDR input', async () => {
    await xdrCommand.parseAsync(['node', 'xdr', 'decode', 'not-valid-base64-xdr!!!']);

    expect(errorSpy).toHaveBeenCalledWith(
      'Failed to decode XDR as TransactionEnvelope:',
      expect.any(String),
    );
    expect(process.exitCode).toBe(2);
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
