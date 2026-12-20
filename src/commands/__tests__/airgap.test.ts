import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  Account,
  Asset,
  Keypair,
  Memo,
  Networks,
  Operation,
  TransactionBuilder,
  xdr,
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

import {
  airgapCommand,
  airgapExportCommand,
  airgapImportCommand,
  airgapInspectCommand,
  airgapSignCommand,
} from '../airgap.js';
import {
  AIRGAP_BUNDLE_FORMAT,
  AIRGAP_BUNDLE_VERSION,
  AIRGAP_SECRET_ENV,
  AirgapError,
  buildSignedXdr,
  createAirgapBundle,
  parseAirgapBundle,
  serializeAirgapBundle,
  signAirgapBundle,
  type AirgapBundle,
} from '../../handlers/airgap.js';

const source = Keypair.random();
const destination = Keypair.random();

function makeUnsignedXdr(passphrase: string = Networks.TESTNET): string {
  return new TransactionBuilder(new Account(source.publicKey(), '42'), {
    fee: '100',
    networkPassphrase: passphrase,
    memo: Memo.text('airgap test'),
  })
    .addOperation(
      Operation.payment({
        destination: destination.publicKey(),
        asset: Asset.native(),
        amount: '10',
      }),
    )
    .addOperation(
      Operation.createAccount({
        destination: Keypair.random().publicKey(),
        startingBalance: '5',
      }),
    )
    .addOperation(Operation.bumpSequence({ bumpTo: '99' }))
    .setTimeout(180)
    .build()
    .toXDR();
}

function makeBundle(passphrase: string = Networks.TESTNET): AirgapBundle {
  return createAirgapBundle(makeUnsignedXdr(passphrase), passphrase);
}

/** Recompute a bundle checksum the way an attacker with the format spec could. */
function recomputeChecksum(bundle: AirgapBundle): AirgapBundle {
  const canonical = JSON.stringify({
    format: bundle.format,
    version: bundle.version,
    unsignedXdr: bundle.unsignedXdr,
    summary: bundle.summary,
    signatures: bundle.signatures.map((entry) => ({
      publicKey: entry.publicKey,
      signature: entry.signature,
    })),
  });
  return {
    ...bundle,
    checksum: createHash('sha256').update(canonical, 'utf8').digest('hex'),
  };
}

describe('airgap bundle format', () => {
  it('creates a versioned checksummed bundle with a readable summary', () => {
    const bundle = makeBundle();
    expect(bundle.format).toBe(AIRGAP_BUNDLE_FORMAT);
    expect(bundle.version).toBe(AIRGAP_BUNDLE_VERSION);
    expect(bundle.networkPassphrase).toBe(Networks.TESTNET);
    expect(bundle.signatures).toEqual([]);
    expect(bundle.checksum).toMatch(/^[0-9a-f]{64}$/);
    const summary = bundle.summary.join('\n');
    expect(summary).toContain('Network: testnet');
    expect(summary).not.toContain(Networks.TESTNET);
    expect(summary).toContain('Transaction hash: ');
    expect(summary).toContain(`Source account: ${source.publicKey()}`);
    expect(summary).toContain('Fee: 300 stroops');
    expect(summary).toContain('Memo: text airgap test');
    expect(summary).toContain('Time bounds:');
    expect(summary).toContain(`1. payment: send 10.0000000 XLM to ${destination.publicKey()}`);
    expect(summary).toContain('2. createAccount: create ');
    expect(summary).toContain('with 5.0000000 XLM');
    expect(summary).toContain('3. bumpSequence: {"bumpTo":"99"}');
    expect(parseAirgapBundle(serializeAirgapBundle(bundle))).toEqual(bundle);
  });

  it('summarizes issued assets, operation sources, and memo variants', () => {
    const issuer = Keypair.random();
    const opSource = Keypair.random();
    const xdrText = new TransactionBuilder(new Account(source.publicKey(), '7'), {
      fee: '200',
      networkPassphrase: Networks.TESTNET,
      memo: Memo.hash(Buffer.alloc(32, 1)),
    })
      .addOperation(
        Operation.payment({
          destination: destination.publicKey(),
          asset: new Asset('USD', issuer.publicKey()),
          amount: '3',
          source: opSource.publicKey(),
        }),
      )
      .setTimeout(60)
      .build()
      .toXDR();
    const summary = createAirgapBundle(xdrText, Networks.TESTNET).summary.join('\n');
    expect(summary).toContain(`Memo: hash ${'01'.repeat(32)}`);
    expect(summary).toContain(
      `1. payment (source ${opSource.publicKey()}): send 3.0000000 USD:${issuer.publicKey()}`,
    );

    for (const [memo, expected] of [
      [Memo.none(), 'Memo: none'],
      [Memo.id('42'), 'Memo: id 42'],
      [Memo.return(Buffer.alloc(32, 2)), `Memo: return ${'02'.repeat(32)}`],
    ] as const) {
      const tx = new TransactionBuilder(new Account(source.publicKey(), '7'), {
        fee: '100',
        networkPassphrase: Networks.TESTNET,
        memo,
      })
        .addOperation(Operation.bumpSequence({ bumpTo: '8' }))
        .setTimeout(60)
        .build();
      expect(createAirgapBundle(tx.toXDR(), Networks.TESTNET).summary).toContain(expected);
    }
  });

  it('supports fee-bump envelopes with a signed inner transaction', () => {
    const inner = new TransactionBuilder(new Account(source.publicKey(), '42'), {
      fee: '100',
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.payment({
          destination: destination.publicKey(),
          asset: Asset.native(),
          amount: '1',
        }),
      )
      .setTimeout(180)
      .build();
    inner.sign(source);
    const feePayer = Keypair.random();
    const feeBump = TransactionBuilder.buildFeeBumpTransaction(
      feePayer,
      '200',
      inner,
      Networks.TESTNET,
    );
    const bundle = createAirgapBundle(feeBump.toXDR(), Networks.TESTNET);
    const summary = bundle.summary.join('\n');
    expect(summary).toContain(`Fee-bump fee source: ${feePayer.publicKey()}`);
    expect(summary).toContain('Inner transaction signatures: 1');

    const signed = signAirgapBundle(bundle, feePayer.secret());
    const signedXdr = buildSignedXdr(signed);
    const parsed = TransactionBuilder.fromXDR(signedXdr, Networks.TESTNET);
    expect(parsed.signatures).toHaveLength(1);
    expect(feePayer.verify(parsed.hash(), parsed.signatures[0].signature.value)).toBe(true);
  });

  it('supports legacy v0 envelopes', () => {
    const v1 = xdr.TransactionEnvelope.fromXDR(makeUnsignedXdr(), 'base64');
    if (v1.type !== 'envelopeTypeTx') throw new Error('expected v1 envelope');
    const v0 = new xdr.TransactionV0({
      sourceAccountEd25519: source.rawPublicKey(),
      fee: 300,
      seqNum: 43n,
      timeBounds: null,
      memo: xdr.Memo.memoNone(),
      operations: v1.v1.tx.operations,
      ext: xdr.TransactionV0Ext.v0(),
    });
    const v0Xdr = xdr.TransactionEnvelope.envelopeTypeTxV0(
      new xdr.TransactionV0Envelope({ tx: v0, signatures: [] }),
    ).toXDR('base64');
    const signed = signAirgapBundle(createAirgapBundle(v0Xdr, Networks.TESTNET), source.secret());
    const parsed = TransactionBuilder.fromXDR(buildSignedXdr(signed), Networks.TESTNET);
    expect(parsed.signatures).toHaveLength(1);
    expect(source.verify(parsed.hash(), parsed.signatures[0].signature.value)).toBe(true);
  });

  it('rejects empty passphrases, invalid XDR, and already-signed envelopes', () => {
    expect(() => createAirgapBundle(makeUnsignedXdr(), '')).toThrow(AirgapError);
    expect(() => createAirgapBundle('not-xdr!!!', Networks.TESTNET)).toThrow(
      'not a valid transaction envelope',
    );
    const tx = TransactionBuilder.fromXDR(makeUnsignedXdr(), Networks.TESTNET);
    tx.sign(source);
    expect(() => createAirgapBundle(tx.toXDR(), Networks.TESTNET)).toThrow(
      'already carries signatures',
    );
  });

  it('detects tampering with any bundle field via the checksum', () => {
    const signed = signAirgapBundle(makeBundle(), source.secret());
    const tampered: Array<[string, AirgapBundle]> = [
      [
        'xdr',
        {
          ...signed,
          unsignedXdr: signed.unsignedXdr.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')),
        },
      ],
      ['summary', { ...signed, summary: [...signed.summary, 'extra line'] }],
      [
        'signature',
        {
          ...signed,
          signatures: [{ ...signed.signatures[0], publicKey: destination.publicKey() }],
        },
      ],
      ['checksum', { ...signed, checksum: '0'.repeat(64) }],
    ];
    for (const [field, bundle] of tampered) {
      expect(() => parseAirgapBundle(serializeAirgapBundle(bundle)), field).toThrow(
        'checksum mismatch',
      );
    }
  });

  it('rejects passphrase-only tampering even though it is outside the checksum', () => {
    // networkPassphrase is excluded from the checksum input (it is a public
    // identifier, not a password), but the checksummed summary carries the
    // transaction hash derived from it, so swapping it alone — signed or
    // unsigned, checksum recomputed or not — fails summary regeneration.
    const unsigned = makeBundle();
    const swappedUnsigned = { ...unsigned, networkPassphrase: Networks.PUBLIC };
    expect(() => parseAirgapBundle(serializeAirgapBundle(swappedUnsigned))).toThrow(
      'summary does not match',
    );
    expect(() =>
      parseAirgapBundle(serializeAirgapBundle(recomputeChecksum(swappedUnsigned))),
    ).toThrow('summary does not match');

    const signed = signAirgapBundle(makeBundle(), source.secret());
    const swappedSigned = { ...signed, networkPassphrase: 'Custom Network ; 2026' };
    expect(() => parseAirgapBundle(serializeAirgapBundle(swappedSigned))).toThrow(
      'summary does not match',
    );
  });

  it('still rejects tampering when the checksum is recomputed', () => {
    const signed = signAirgapBundle(makeBundle(), source.secret());

    const editedSummary = recomputeChecksum({
      ...signed,
      summary: signed.summary.map((line) =>
        line.includes('send 10') ? line.replace('send 10', 'send 9999') : line,
      ),
    });
    expect(() => parseAirgapBundle(serializeAirgapBundle(editedSummary))).toThrow(
      'summary does not match',
    );

    const forgedSignature = recomputeChecksum({
      ...signed,
      signatures: [
        {
          publicKey: source.publicKey(),
          signature: Buffer.alloc(64, 7).toString('base64'),
        },
      ],
    });
    expect(() => parseAirgapBundle(serializeAirgapBundle(forgedSignature))).toThrow(
      'does not verify',
    );

    const swappedNetwork = recomputeChecksum({
      ...signed,
      networkPassphrase: Networks.PUBLIC,
    });
    expect(() => parseAirgapBundle(serializeAirgapBundle(swappedNetwork))).toThrow(
      'summary does not match',
    );

    const duplicated = recomputeChecksum({
      ...signed,
      signatures: [signed.signatures[0], signed.signatures[0]],
    });
    expect(() => parseAirgapBundle(serializeAirgapBundle(duplicated))).toThrow(
      'duplicate signatures',
    );
  });

  it('rejects structurally invalid bundles', () => {
    const bundle = makeBundle();
    const asText = (value: unknown) => JSON.stringify(value);
    expect(() => parseAirgapBundle('not json')).toThrow('not valid JSON');
    expect(() => parseAirgapBundle('[]')).toThrow('must be a JSON object');
    expect(() => parseAirgapBundle(asText({ ...bundle, extra: 1 }))).toThrow('unknown field');
    expect(() => parseAirgapBundle(asText({ ...bundle, format: 'other' }))).toThrow(
      'format must be',
    );
    expect(() => parseAirgapBundle(asText({ ...bundle, version: 2 }))).toThrow(
      'Unsupported bundle version',
    );
    expect(() => parseAirgapBundle(asText({ ...bundle, summary: 'x' }))).toThrow(
      '"summary" must be an array of strings',
    );
    expect(() => parseAirgapBundle(asText({ ...bundle, summary: [1] }))).toThrow(
      '"summary" must be an array of strings',
    );
    expect(() => parseAirgapBundle(asText({ ...bundle, signatures: {} }))).toThrow(
      '"signatures" must be an array',
    );
    expect(() => parseAirgapBundle(asText({ ...bundle, networkPassphrase: '' }))).toThrow(
      '"networkPassphrase" must be a non-empty string',
    );
    expect(() => parseAirgapBundle(asText({ ...bundle, signatures: ['x'] }))).toThrow(
      'signatures[0] must be an object',
    );
    expect(() =>
      parseAirgapBundle(
        asText({
          ...bundle,
          signatures: [{ publicKey: 'nope', signature: Buffer.alloc(64).toString('base64') }],
        }),
      ),
    ).toThrow('not a valid public key');
    expect(() =>
      parseAirgapBundle(
        asText({
          ...bundle,
          signatures: [{ publicKey: source.publicKey(), signature: 'AAAA' }],
        }),
      ),
    ).toThrow('64-byte signature');
  });

  it('supports multi-signer round-trips and builds the signed envelope', () => {
    const second = Keypair.random();
    const once = signAirgapBundle(makeBundle(), source.secret());
    expect(once.signatures.map((entry) => entry.publicKey)).toEqual([source.publicKey()]);
    // The intermediate bundle survives serialization for the next machine.
    const carried = parseAirgapBundle(serializeAirgapBundle(once));
    const twice = signAirgapBundle(carried, second.secret());
    expect(twice.signatures).toHaveLength(2);

    const signedXdr = buildSignedXdr(twice);
    const parsed = TransactionBuilder.fromXDR(signedXdr, Networks.TESTNET);
    expect(parsed.signatures).toHaveLength(2);
    expect(source.verify(parsed.hash(), parsed.signatures[0].signature.value)).toBe(true);
    expect(second.verify(parsed.hash(), parsed.signatures[1].signature.value)).toBe(true);
    expect(Buffer.from(parsed.signatures[0].hint.value)).toEqual(
      Buffer.from(source.signatureHint()),
    );
  });

  it('rejects invalid secrets, repeat signers, and unsigned imports', () => {
    const bundle = makeBundle();
    expect(() => signAirgapBundle(bundle, 'not-a-secret')).toThrow('not a valid Stellar secret');
    const signed = signAirgapBundle(bundle, source.secret());
    expect(() => signAirgapBundle(signed, source.secret())).toThrow('already signed by');
    expect(() => buildSignedXdr(bundle)).toThrow('no signatures yet');
  });
});

describe('airgap commands', () => {
  let logSpy: MockInstance<typeof console.log>;
  let errorSpy: MockInstance<typeof console.error>;
  let writeSpy: MockInstance<typeof process.stdout.write>;
  let directory: string;

  const stdoutText = () => writeSpy.mock.calls.map((call) => String(call[0])).join('');
  const logText = () => logSpy.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
  const errorText = () => errorSpy.mock.calls.map((call) => call.map(String).join(' ')).join('\n');

  beforeEach(async () => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    state.config = {};
    state.horizonUrl = '';
    delete process.env[AIRGAP_SECRET_ENV];
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    directory = await mkdtemp(join(tmpdir(), 'loom-airgap-'));
    // Commander keeps option values between parseAsync calls on the shared
    // command singletons; reset them so tests stay independent.
    for (const command of [
      airgapExportCommand,
      airgapInspectCommand,
      airgapSignCommand,
      airgapImportCommand,
    ]) {
      for (const option of command.options) {
        command.setOptionValueWithSource(option.attributeName(), undefined, 'default');
      }
    }
    airgapExportCommand.setOptionValueWithSource('network', 'testnet', 'default');
  });

  afterEach(async () => {
    process.exitCode = undefined;
    delete process.env[AIRGAP_SECRET_ENV];
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  async function writeBundle(bundle: AirgapBundle, name = 'bundle.json'): Promise<string> {
    const path = join(directory, name);
    await writeFile(path, serializeAirgapBundle(bundle));
    return path;
  }

  it('exports a bundle to stdout and to a file', async () => {
    await airgapCommand.parseAsync(['node', 'airgap', 'export', makeUnsignedXdr()]);
    const bundle = parseAirgapBundle(stdoutText());
    expect(bundle.networkPassphrase).toBe(Networks.TESTNET);
    expect(process.exitCode).toBeUndefined();

    writeSpy.mockClear();
    const xdrPath = join(directory, 'tx.xdr');
    await writeFile(xdrPath, makeUnsignedXdr(Networks.PUBLIC));
    const outPath = join(directory, 'bundle.json');
    await airgapCommand.parseAsync([
      'node',
      'airgap',
      'export',
      '--file',
      xdrPath,
      '--network',
      'mainnet',
      '--out',
      outPath,
    ]);
    expect(parseAirgapBundle(await readFile(outPath, 'utf8')).networkPassphrase).toBe(
      Networks.PUBLIC,
    );
    expect(logText()).toContain('Air-gap bundle written to');
    expect(logText()).toContain('Operations (3):');
  });

  it('exports with a custom passphrase and the configured network', async () => {
    await airgapCommand.parseAsync([
      'node',
      'airgap',
      'export',
      makeUnsignedXdr('Custom Network ; 2026'),
      '--passphrase',
      'Custom Network ; 2026',
    ]);
    const customBundle = parseAirgapBundle(stdoutText());
    expect(customBundle.networkPassphrase).toBe('Custom Network ; 2026');
    expect(customBundle.summary).toContain('Network: custom');
    expect(customBundle.summary.join('\n')).not.toContain('Custom Network ; 2026');

    writeSpy.mockClear();
    state.config = { network: 'futurenet' };
    await airgapCommand.parseAsync([
      'node',
      'airgap',
      'export',
      makeUnsignedXdr(Networks.FUTURENET),
    ]);
    expect(parseAirgapBundle(stdoutText()).networkPassphrase).toBe(Networks.FUTURENET);
  });

  it('reports export input and network errors with exitCode 1', async () => {
    await airgapCommand.parseAsync(['node', 'airgap', 'export']);
    expect(errorText()).toContain('No input provided');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    const xdrPath = join(directory, 'tx.xdr');
    await writeFile(xdrPath, makeUnsignedXdr());
    await airgapCommand.parseAsync([
      'node',
      'airgap',
      'export',
      '--file',
      xdrPath,
      '--xdr-file',
      xdrPath,
    ]);
    expect(errorText()).toContain('Provide only one of --file or --xdr-file.');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await airgapCommand.parseAsync([
      'node',
      'airgap',
      'export',
      makeUnsignedXdr(),
      '--network',
      'bogus',
    ]);
    expect(errorText()).toContain('Unknown network "bogus"');
    expect(process.exitCode).toBe(1);
  });

  it('inspects bundles from a file, --file, stdin, and as JSON', async () => {
    const signed = signAirgapBundle(makeBundle(), source.secret());
    const path = await writeBundle(signed);

    await airgapCommand.parseAsync(['node', 'airgap', 'inspect', path]);
    expect(logText()).toContain('verified (offline)');
    expect(logText()).toContain(`Signatures (1):\n  ${source.publicKey()}`);

    logSpy.mockClear();
    await airgapCommand.parseAsync(['node', 'airgap', 'inspect', '--file', path, '--json']);
    const json = JSON.parse(logText()) as Record<string, unknown>;
    expect(json.verified).toBe(true);
    expect(json.network).toBe('testnet');
    expect(json).not.toHaveProperty('networkPassphrase');
    expect(logText()).not.toContain(Networks.TESTNET);
    expect(json.signers).toEqual([source.publicKey()]);

    logSpy.mockClear();
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(
      Readable.from([serializeAirgapBundle(makeBundle())]) as unknown as typeof process.stdin,
    );
    await airgapCommand.parseAsync(['node', 'airgap', 'inspect', '-']);
    expect(logText()).toContain('Signatures: none yet');
  });

  it('reports inspect source errors and tampered bundles', async () => {
    const path = await writeBundle(makeBundle());

    await airgapCommand.parseAsync(['node', 'airgap', 'inspect']);
    expect(errorText()).toContain('No bundle provided');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await airgapCommand.parseAsync(['node', 'airgap', 'inspect', path, '--file', path]);
    expect(errorText()).toContain('Provide only one bundle source');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await airgapCommand.parseAsync(['node', 'airgap', 'inspect', path, '--stdin']);
    expect(errorText()).toContain('Provide only one bundle source');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await airgapCommand.parseAsync(['node', 'airgap', 'inspect', join(directory, 'missing.json')]);
    expect(errorText()).toContain('Unable to read bundle file');
    expect(process.exitCode).toBe(1);

    const tampered = { ...makeBundle(), summary: ['send everything to an attacker'] };
    const tamperedPath = await writeBundle(tampered, 'tampered.json');
    process.exitCode = undefined;
    errorSpy.mockClear();
    await airgapCommand.parseAsync(['node', 'airgap', 'inspect', tamperedPath]);
    expect(errorText()).toContain('checksum mismatch');
    expect(process.exitCode).toBe(1);
  });

  it('signs offline via secret file, flag, and environment without network calls', async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error('network access attempted');
    });
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const path = await writeBundle(makeBundle());
      const secretPath = join(directory, 'secret.txt');
      await writeFile(secretPath, `${source.secret()}\n`);
      const outPath = join(directory, 'signed.json');

      await airgapCommand.parseAsync(['node', 'airgap', 'inspect', path]);
      await airgapCommand.parseAsync([
        'node',
        'airgap',
        'sign',
        path,
        '--secret-file',
        secretPath,
        '--out',
        outPath,
      ]);
      expect(logText()).toContain('Signing the following transaction (verified offline):');
      expect(logText()).toContain('Operations (3):');
      expect(logText()).toContain(`Signed by ${source.publicKey()}`);
      const signed = parseAirgapBundle(await readFile(outPath, 'utf8'));
      expect(signed.signatures).toHaveLength(1);

      // Second signer via --secret, bundle JSON on stdout, summary on stderr.
      const second = Keypair.random();
      logSpy.mockClear();
      errorSpy.mockClear();
      writeSpy.mockClear();
      await airgapCommand.parseAsync([
        'node',
        'airgap',
        'sign',
        outPath,
        '--secret',
        second.secret(),
      ]);
      expect(parseAirgapBundle(stdoutText()).signatures).toHaveLength(2);
      expect(errorText()).toContain('Signing the following transaction');
      expect(errorText()).not.toContain(second.secret());

      // Environment secret.
      process.env[AIRGAP_SECRET_ENV] = Keypair.random().secret();
      writeSpy.mockClear();
      await airgapCommand.parseAsync(['node', 'airgap', 'sign', path]);
      expect(parseAirgapBundle(stdoutText()).signatures).toHaveLength(1);

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(state.horizonUrl).toBe('');
      expect(process.exitCode).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reports sign secret errors without leaking the secret', async () => {
    const path = await writeBundle(makeBundle());

    await airgapCommand.parseAsync(['node', 'airgap', 'sign', path]);
    expect(errorText()).toContain('No signing secret provided');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await airgapCommand.parseAsync([
      'node',
      'airgap',
      'sign',
      path,
      '--secret',
      source.secret(),
      '--secret-file',
      join(directory, 'secret.txt'),
    ]);
    expect(errorText()).toContain('Provide only one of --secret or --secret-file.');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await airgapCommand.parseAsync([
      'node',
      'airgap',
      'sign',
      path,
      '--secret-file',
      join(directory, 'missing-secret.txt'),
    ]);
    expect(errorText()).toContain('Unable to read secret file');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await airgapCommand.parseAsync(['node', 'airgap', 'sign', path, '--secret', 'bogus']);
    expect(errorText()).toContain('not a valid Stellar secret');
    expect(process.exitCode).toBe(1);
  });

  it('imports a signed bundle to stdout, a file, and JSON', async () => {
    const signed = signAirgapBundle(makeBundle(), source.secret());
    const path = await writeBundle(signed);

    await airgapCommand.parseAsync(['node', 'airgap', 'import', path]);
    const parsed = TransactionBuilder.fromXDR(stdoutText().trim(), Networks.TESTNET);
    expect(parsed.signatures).toHaveLength(1);

    writeSpy.mockClear();
    const outPath = join(directory, 'signed.xdr');
    await airgapCommand.parseAsync(['node', 'airgap', 'import', path, '--out', outPath]);
    expect((await readFile(outPath, 'utf8')).trim()).toBe(buildSignedXdr(signed));
    expect(logText()).toContain('Signed XDR written to');

    logSpy.mockClear();
    await airgapCommand.parseAsync(['node', 'airgap', 'import', path, '--json']);
    const json = JSON.parse(logText()) as Record<string, unknown>;
    expect(json.signedXdr).toBe(buildSignedXdr(signed));
    expect(json.network).toBe('testnet');
    expect(json).not.toHaveProperty('networkPassphrase');
    expect(logText()).not.toContain(Networks.TESTNET);
    expect(json.signers).toEqual([source.publicKey()]);

    const unsignedPath = await writeBundle(makeBundle(), 'unsigned.json');
    errorSpy.mockClear();
    await airgapCommand.parseAsync(['node', 'airgap', 'import', unsignedPath]);
    expect(errorText()).toContain('no signatures yet');
    expect(process.exitCode).toBe(1);
  });

  it('submits on import, guards mainnet, and handles unknown networks', async () => {
    const signed = signAirgapBundle(makeBundle(), source.secret());
    const path = await writeBundle(signed);
    state.submitMock.mockResolvedValue({ hash: 'abc123', ledger: 12345 });

    await airgapCommand.parseAsync(['node', 'airgap', 'import', path, '--submit']);
    expect(state.horizonUrl).toBe('https://horizon-testnet.stellar.org');
    expect(logText()).toContain('Transaction submitted successfully!');
    expect(logText()).toContain('Hash: abc123');
    expect(logText()).toContain('Ledger: 12345');
    expect(logText()).toContain('https://stellar.expert/explorer/testnet/tx/abc123');

    logSpy.mockClear();
    state.submitMock.mockResolvedValue({ hash: 'def456' });
    await airgapCommand.parseAsync(['node', 'airgap', 'import', path, '--submit', '--json']);
    expect(JSON.parse(logText())).toEqual({
      hash: 'def456',
      ledger: null,
      explorer: 'https://stellar.expert/explorer/testnet/tx/def456',
    });

    // Custom passphrase: needs an explicit Horizon URL.
    const custom = signAirgapBundle(makeBundle('Custom Network ; 2026'), source.secret());
    const customPath = await writeBundle(custom, 'custom.json');
    errorSpy.mockClear();
    await airgapCommand.parseAsync(['node', 'airgap', 'import', customPath, '--submit']);
    expect(errorText()).toContain('pass --horizon-url');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    logSpy.mockClear();
    state.submitMock.mockResolvedValue({ hash: 'custom1' });
    await airgapCommand.parseAsync([
      'node',
      'airgap',
      'import',
      customPath,
      '--submit',
      '--horizon-url',
      'https://horizon.example.com',
    ]);
    expect(state.horizonUrl).toBe('https://horizon.example.com');
    expect(logText()).toContain('Hash: custom1');
    expect(logText()).not.toContain('Explorer:');

    // Mainnet requires confirmation; --yes confirms.
    const mainnet = signAirgapBundle(makeBundle(Networks.PUBLIC), source.secret());
    const mainnetPath = await writeBundle(mainnet, 'mainnet.json');
    errorSpy.mockClear();
    await airgapCommand.parseAsync(['node', 'airgap', 'import', mainnetPath, '--submit']);
    expect(errorText()).toContain('Refusing to submit a transaction');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    logSpy.mockClear();
    state.submitMock.mockResolvedValue({ hash: 'main1', ledger: 999 });
    await airgapCommand.parseAsync(['node', 'airgap', 'import', mainnetPath, '--submit', '--yes']);
    expect(logText()).toContain('Hash: main1');
    expect(process.exitCode).toBeUndefined();

    // Horizon rejection surfaces as an error.
    state.submitMock.mockRejectedValue(new Error('tx_bad_seq'));
    errorSpy.mockClear();
    await airgapCommand.parseAsync(['node', 'airgap', 'import', path, '--submit']);
    expect(errorText()).toContain('tx_bad_seq');
    expect(process.exitCode).toBe(1);
  });
});
