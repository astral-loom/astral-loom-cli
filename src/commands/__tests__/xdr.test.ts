import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  Account,
  Asset,
  Horizon,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import {
  hintForPublicKey,
  operationThresholdLevel,
  requiredThresholdLevel,
  verifyEnvelopeSignatures,
  xdrCommand,
} from '../xdr.js';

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

function paymentOperation(): xdr.Operation {
  return Operation.payment({
    destination: Keypair.random().publicKey(),
    asset: Asset.native(),
    amount: '10',
  });
}

function buildSignedXdr(options: {
  signers: Keypair[];
  source?: Keypair;
  operation?: xdr.Operation;
}): string {
  const source = options.source ?? Keypair.random();
  const transaction = new TransactionBuilder(new Account(source.publicKey(), '42'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(options.operation ?? paymentOperation())
    .setTimeout(180)
    .build();
  for (const signer of options.signers) {
    transaction.sign(signer);
  }
  return transaction.toXDR();
}

function tamperSignature(xdrString: string, index: number): string {
  const envelope = xdr.TransactionEnvelope.fromXDR(xdrString, 'base64');
  const target = envelope.value.signatures[index];
  const raw = Buffer.from(target.signature.toBytes());
  raw[0] ^= 0xff;
  envelope.value.signatures[index] = new xdr.DecoratedSignature({
    hint: target.hint,
    signature: raw,
  });
  return envelope.toXdr('base64');
}

function mockAccount(account: unknown): void {
  vi.spyOn(Horizon.Server.prototype, 'accounts').mockReturnValue({
    accountId: vi.fn().mockReturnValue({ call: vi.fn().mockResolvedValue(account) }),
  } as never);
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

describe('xdr verify-sig command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  const logText = (): string =>
    logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
  const lastJson = (): Record<string, unknown> =>
    JSON.parse(String(logSpy.mock.calls[logSpy.mock.calls.length - 1][0]));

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

  it('maps operation types to their threshold levels', () => {
    expect(operationThresholdLevel('allowTrust')).toBe('low');
    expect(operationThresholdLevel('bumpSequence')).toBe('low');
    expect(operationThresholdLevel('setTrustlineFlags')).toBe('low');
    expect(operationThresholdLevel('accountMerge')).toBe('high');
    expect(operationThresholdLevel('setOptions')).toBe('high');
    expect(operationThresholdLevel('payment')).toBe('med');
    expect(requiredThresholdLevel([])).toBe('med');
    expect(requiredThresholdLevel(['allowTrust', 'payment'])).toBe('med');
    expect(requiredThresholdLevel(['payment', 'setOptions'])).toBe('high');
  });

  it('computes a four-byte hex hint and handles empty verification input', () => {
    const signer = Keypair.random();
    expect(hintForPublicKey(signer.publicKey())).toHaveLength(8);
    expect(verifyEnvelopeSignatures([], Buffer.alloc(32), [])).toEqual({
      signatures: [],
      matchedSigners: [],
      unrecognizedHints: [],
      validCount: 0,
      invalidCount: 0,
    });
  });

  it('verifies valid signatures offline and reports matched signers', async () => {
    const alice = Keypair.random();
    const bob = Keypair.random();
    const envelope = buildSignedXdr({ signers: [alice, bob] });

    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'verify-sig',
      envelope,
      '--signer',
      alice.publicKey(),
      '--signer',
      bob.publicKey(),
      '--network',
      'testnet',
    ]);

    const text = logText();
    expect(text).toContain(alice.publicKey());
    expect(text).toContain(bob.publicKey());
    expect(text).toContain('valid');
    expect(text).toContain('Cumulative weight: 2');
    expect(text).toContain('Signature verification passed');
    expect(process.exitCode).toBeUndefined();
  });

  it('detects tampered signatures and fails', async () => {
    const alice = Keypair.random();
    const envelope = tamperSignature(buildSignedXdr({ signers: [alice] }), 0);

    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'verify-sig',
      envelope,
      '--signer',
      alice.publicKey(),
      '--network',
      'testnet',
    ]);

    const text = logText();
    expect(text).toContain('invalid');
    expect(text).toContain('Signature verification failed');
    expect(process.exitCode).toBe(1);
  });

  it('reports unmatched signature hints and fails when nothing verifies', async () => {
    const alice = Keypair.random();
    const stranger = Keypair.random();
    const envelope = buildSignedXdr({ signers: [alice] });

    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'verify-sig',
      envelope,
      '--signer',
      stranger.publicKey(),
      '--network',
      'testnet',
    ]);

    const text = logText();
    expect(text).toContain('unmatched');
    expect(text).toContain('Signature verification failed');
    expect(process.exitCode).toBe(1);
  });

  it('fails an unsigned envelope and reports no decorated signatures', async () => {
    const envelope = buildSignedXdr({ signers: [] });

    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'verify-sig',
      envelope,
      '--signer',
      Keypair.random().publicKey(),
      '--network',
      'testnet',
    ]);

    expect(logText()).toContain('No decorated signatures');
    expect(process.exitCode).toBe(1);
  });

  it('outputs offline verification as JSON with no threshold data', async () => {
    const alice = Keypair.random();
    const bob = Keypair.random();
    const envelope = buildSignedXdr({ signers: [alice, bob] });

    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'verify-sig',
      envelope,
      '--signer',
      alice.publicKey(),
      '--signer',
      bob.publicKey(),
      '--network',
      'testnet',
      '--json',
    ]);

    const json = lastJson();
    expect(json.verified).toBe(true);
    expect(json.thresholds).toBeNull();
    expect(json.cumulativeWeight).toBe(2);
    expect(json.matchedSigners).toEqual([alice.publicKey(), bob.publicKey()]);
    expect(process.exitCode).toBeUndefined();
  });

  it('checks Horizon signers and cumulative weight against the required threshold', async () => {
    const source = Keypair.random();
    const alice = Keypair.random();
    const bob = Keypair.random();
    const envelope = buildSignedXdr({ source, signers: [alice, bob] });
    mockAccount({
      signers: [
        { key: alice.publicKey() },
        { key: bob.publicKey(), weight: 2 },
        { key: 'not-a-valid-key', weight: 7 },
      ],
      thresholds: { low: 1, med: 2, high: 4 },
    });

    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'verify-sig',
      envelope,
      '--check-thresholds',
      '--network',
      'testnet',
      '--json',
    ]);

    const json = lastJson();
    expect(json.source).toBe(source.publicKey());
    expect(json.cumulativeWeight).toBe(3);
    expect(json.thresholds).toEqual({ low: 1, med: 2, high: 4, required: 'med', met: true });
    expect(json.thresholdReport).toEqual([
      { level: 'low', required: 1, met: true },
      { level: 'med', required: 2, met: true },
      { level: 'high', required: 4, met: false },
    ]);
    expect(json.verified).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });

  it('uses the highest operation threshold when checking weights', async () => {
    const alice = Keypair.random();
    const bob = Keypair.random();
    const envelope = buildSignedXdr({
      signers: [alice, bob],
      operation: Operation.setOptions({ homeDomain: 'example.com' }),
    });
    mockAccount({
      signers: [
        { key: alice.publicKey(), weight: 1 },
        { key: bob.publicKey(), weight: 2 },
      ],
      thresholds: { low: 1, med: 1, high: 3 },
    });

    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'verify-sig',
      envelope,
      '--check-thresholds',
      '--network',
      'testnet',
      '--json',
    ]);

    const json = lastJson();
    expect(json.thresholds).toMatchObject({ required: 'high', met: true });
    expect(json.verified).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });

  it('fails when cumulative weight is below the operation threshold', async () => {
    const alice = Keypair.random();
    const bob = Keypair.random();
    const envelope = buildSignedXdr({ signers: [alice] });
    mockAccount({
      signers: [
        { key: alice.publicKey(), weight: 1 },
        { key: bob.publicKey(), weight: 2 },
      ],
      thresholds: { low: 1, med: 2, high: 2 },
    });

    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'verify-sig',
      envelope,
      '--check-thresholds',
      '--network',
      'testnet',
    ]);

    const text = logText();
    expect(text).toContain('med threshold: 2 required, not met');
    expect(text).toContain('Signature verification failed');
    expect(process.exitCode).toBe(1);
  });

  it('treats missing Horizon thresholds as zero', async () => {
    const alice = Keypair.random();
    const envelope = buildSignedXdr({ signers: [alice] });
    mockAccount({ signers: [{ key: alice.publicKey() }] });

    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'verify-sig',
      envelope,
      '--check-thresholds',
      '--network',
      'testnet',
      '--json',
    ]);

    const json = lastJson();
    expect(json.thresholds).toEqual({ low: 0, med: 0, high: 0, required: 'med', met: true });
    expect(json.verified).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });

  it('verifies fee-bump envelope signatures against the fee source', async () => {
    const source = Keypair.random();
    const feeSource = Keypair.random();
    const inner = new TransactionBuilder(new Account(source.publicKey(), '42'), {
      fee: '100',
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(paymentOperation())
      .setTimeout(180)
      .build();
    inner.sign(source);
    const feeBump = TransactionBuilder.buildFeeBumpTransaction(
      feeSource,
      '100',
      inner,
      Networks.TESTNET,
    );
    feeBump.sign(feeSource);

    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'verify-sig',
      feeBump.toXDR(),
      '--signer',
      feeSource.publicKey(),
      '--network',
      'testnet',
      '--json',
    ]);

    const json = lastJson();
    expect(json.source).toBe(source.publicKey());
    expect(json.verified).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });

  it('rejects missing and invalid --signer values', async () => {
    const envelope = buildSignedXdr({ signers: [Keypair.random()] });

    await xdrCommand.parseAsync(['node', 'xdr', 'verify-sig', envelope, '--network', 'testnet']);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Signature verification error:',
      expect.stringContaining('Provide at least one --signer'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'verify-sig',
      envelope,
      '--signer',
      'not-a-public-key',
      '--network',
      'testnet',
    ]);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Signature verification error:',
      expect.stringContaining('Invalid signer public key'),
    );
    expect(process.exitCode).toBe(1);
  });

  it('reports invalid XDR and Horizon failures as JSON errors', async () => {
    const alice = Keypair.random();

    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'verify-sig',
      'not-valid-xdr!!!',
      '--signer',
      alice.publicKey(),
      '--network',
      'testnet',
    ]);
    expect(errorSpy).toHaveBeenCalledWith('❌ Signature verification error:', expect.any(String));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    const envelope = buildSignedXdr({ signers: [alice] });
    vi.spyOn(Horizon.Server.prototype, 'accounts').mockReturnValue({
      accountId: vi.fn().mockReturnValue({
        call: vi.fn().mockRejectedValue(new Error('Horizon is unavailable')),
      }),
    } as never);

    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'verify-sig',
      envelope,
      '--check-thresholds',
      '--network',
      'testnet',
      '--json',
    ]);

    expect(JSON.parse(String(errorSpy.mock.calls[0][0]))).toEqual({
      error: 'Horizon is unavailable',
    });
    expect(process.exitCode).toBe(1);
  });
});
