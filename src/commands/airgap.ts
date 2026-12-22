import { Command } from 'commander';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import {
  FeeBumpTransaction,
  Keypair,
  StrKey,
  TransactionBuilder,
  xdr,
  type Transaction,
} from '@stellar/stellar-sdk';
import { CLI_NETWORKS, createHorizonServer, resolveNetwork } from '../network.js';
import { InputError, readTextInput } from '../io/input.js';
import { confirmMainnetAction, isMainnetPassphrase } from '../security/mainnet-guard.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe, logSafe } from '../utils/logger.js';
import { readConfig } from './config.js';

/** Value of the `format` field in every air-gap bundle. */
export const AIRGAP_BUNDLE_FORMAT = 'loom-airgap-bundle';
/** Current air-gap bundle format version. */
export const AIRGAP_BUNDLE_VERSION = 1;
/** Environment variable that can carry the offline signing secret. */
export const AIRGAP_SECRET_ENV = 'LOOM_AIRGAP_SECRET';

const BUNDLE_FIELDS = [
  'format',
  'version',
  'networkPassphrase',
  'unsignedXdr',
  'summary',
  'signatures',
  'checksum',
] as const;

export interface AirgapSignature {
  /** Ed25519 public key (`G...`) that produced the signature. */
  publicKey: string;
  /** Base64-encoded 64-byte Ed25519 signature over the transaction hash. */
  signature: string;
}

/**
 * Versioned JSON bundle carried between an online machine and an air-gapped
 * signer. `checksum` is the SHA-256 of the canonical payload (every field
 * except `networkPassphrase`, which is not a password and must not be
 * password-hashed; it stays bound because the checksummed summary carries
 * the transaction hash, which is derived from the passphrase, and the
 * summary is regenerated on every read). Verification also regenerates
 * `summary` from the XDR and checks
 * every signature cryptographically, so a tampered bundle is rejected even
 * if its checksum was recomputed.
 */
export interface AirgapBundle {
  format: typeof AIRGAP_BUNDLE_FORMAT;
  version: typeof AIRGAP_BUNDLE_VERSION;
  networkPassphrase: string;
  unsignedXdr: string;
  summary: string[];
  signatures: AirgapSignature[];
  checksum: string;
}

export class AirgapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AirgapError';
  }
}

type ParsedTransaction = Transaction | FeeBumpTransaction;

function parseEnvelope(unsignedXdr: string, networkPassphrase: string): ParsedTransaction {
  let transaction: ParsedTransaction;
  try {
    transaction = TransactionBuilder.fromXDR(unsignedXdr, networkPassphrase);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new AirgapError(`unsignedXdr is not a valid transaction envelope: ${message}`);
  }
  if (transaction.signatures.length > 0) {
    throw new AirgapError(
      'unsignedXdr already carries signatures; export an unsigned envelope ' +
        '(for fee-bump transactions the inner transaction may be signed, the outer envelope must not be).',
    );
  }
  return transaction;
}

function formatAsset(asset: { code: string; issuer?: string }): string {
  return asset.issuer ? `${asset.code}:${asset.issuer}` : asset.code;
}

function summarizeOperation(operation: Transaction['operations'][number], index: number): string {
  const source = operation.source ? ` (source ${operation.source})` : '';
  const prefix = `${index + 1}. ${operation.type}${source}:`;
  if (operation.type === 'payment') {
    return `${prefix} send ${operation.amount} ${formatAsset(operation.asset)} to ${operation.destination}`;
  }
  if (operation.type === 'createAccount') {
    return `${prefix} create ${operation.destination} with ${operation.startingBalance} XLM`;
  }
  const {
    type: _type,
    source: _source,
    ...details
  } = operation as unknown as Record<string, unknown>;
  const rendered = JSON.stringify(details, (_key, value: unknown) =>
    typeof value === 'bigint' ? value.toString() : value,
  );
  return `${prefix} ${rendered}`;
}

function summarizeMemo(transaction: Transaction): string {
  const { type, value } = transaction.memo;
  if (type === 'none') return 'none';
  if (value instanceof Uint8Array) {
    const bytes = Buffer.from(value);
    return type === 'text' ? `text ${bytes.toString('utf8')}` : `${type} ${bytes.toString('hex')}`;
  }
  return `${type} ${String(value)}`;
}

/**
 * Display label for a network passphrase that never reveals the passphrase
 * itself: the known network name, or `custom` for anything else.
 */
function networkLabel(networkPassphrase: string): string {
  const known = Object.values(CLI_NETWORKS).find(
    (config) => config.networkPassphrase === networkPassphrase,
  );
  return known ? known.name : 'custom';
}

/**
 * Build the human-readable summary stored in the bundle. The summary is
 * regenerated and compared on every read, so it cannot be edited to make a
 * signer approve a different transaction than the XDR describes.
 */
export function summarizeTransaction(
  transaction: ParsedTransaction,
  networkPassphrase: string,
): string[] {
  const inner =
    transaction instanceof FeeBumpTransaction ? transaction.innerTransaction : transaction;
  const lines = [
    `Network: ${networkLabel(networkPassphrase)}`,
    `Transaction hash: ${Buffer.from(transaction.hash()).toString('hex')}`,
  ];
  if (transaction instanceof FeeBumpTransaction) {
    lines.push(`Fee-bump fee source: ${transaction.feeSource}`);
    lines.push(`Inner transaction signatures: ${inner.signatures.length}`);
  }
  lines.push(
    `Source account: ${inner.source}`,
    `Fee: ${transaction.fee} stroops`,
    `Sequence number: ${inner.sequence}`,
    `Memo: ${summarizeMemo(inner)}`,
  );
  if (inner.timeBounds) {
    lines.push(
      `Time bounds: ${inner.timeBounds.minTime} to ${inner.timeBounds.maxTime} (unix seconds)`,
    );
  }
  lines.push(`Operations (${inner.operations.length}):`);
  inner.operations.forEach((operation, index) => {
    lines.push(`  ${summarizeOperation(operation, index)}`);
  });
  return lines;
}

function bundleChecksum(payload: Omit<AirgapBundle, 'checksum'>): string {
  // networkPassphrase is deliberately excluded: it is a public network
  // identifier, not a password, so it must not be fed to a plain hash as
  // one. It remains integrity-bound — the checksummed summary contains the
  // transaction hash (derived from the passphrase) and verification
  // regenerates that summary from the XDR under the bundle's passphrase,
  // so swapping the passphrase alone fails summary verification (and any
  // existing signatures stop verifying against the changed hash).
  const canonical = JSON.stringify({
    format: payload.format,
    version: payload.version,
    unsignedXdr: payload.unsignedXdr,
    summary: payload.summary,
    signatures: payload.signatures.map((entry) => ({
      publicKey: entry.publicKey,
      signature: entry.signature,
    })),
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function withChecksum(payload: Omit<AirgapBundle, 'checksum'>): AirgapBundle {
  return { ...payload, checksum: bundleChecksum(payload) };
}

/** Create a bundle from an unsigned transaction envelope. No network access. */
export function createAirgapBundle(unsignedXdr: string, networkPassphrase: string): AirgapBundle {
  if (!networkPassphrase) {
    throw new AirgapError('networkPassphrase must not be empty.');
  }
  const transaction = parseEnvelope(unsignedXdr, networkPassphrase);
  return withChecksum({
    format: AIRGAP_BUNDLE_FORMAT,
    version: AIRGAP_BUNDLE_VERSION,
    networkPassphrase,
    unsignedXdr,
    summary: summarizeTransaction(transaction, networkPassphrase),
    signatures: [],
  });
}

/** Serialize a bundle as pretty-printed JSON with a trailing newline. */
export function serializeAirgapBundle(bundle: AirgapBundle): string {
  return `${JSON.stringify(bundle, null, 2)}\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  if (typeof value !== 'string' || value.length === 0) {
    throw new AirgapError(`Bundle field "${field}" must be a non-empty string.`);
  }
  return value;
}

function parseSignatureEntry(value: unknown, index: number): AirgapSignature {
  if (!isRecord(value)) {
    throw new AirgapError(`Bundle signatures[${index}] must be an object.`);
  }
  const publicKey = requireString(value, 'publicKey');
  const signature = requireString(value, 'signature');
  if (!StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new AirgapError(`Bundle signatures[${index}].publicKey is not a valid public key.`);
  }
  if (Buffer.from(signature, 'base64').length !== 64) {
    throw new AirgapError(
      `Bundle signatures[${index}].signature must be a base64-encoded 64-byte signature.`,
    );
  }
  return { publicKey, signature };
}

/**
 * Verify a bundle end to end: SHA-256 checksum, summary regenerated from the
 * XDR, and every signature checked against the transaction hash. Throws
 * {@link AirgapError} on any mismatch. No network access.
 */
export function verifyAirgapBundle(bundle: AirgapBundle): ParsedTransaction {
  const expected = Buffer.from(bundleChecksum(bundle), 'hex');
  const actual = Buffer.from(bundle.checksum, 'hex');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new AirgapError(
      'Bundle checksum mismatch: the bundle has been tampered with or corrupted.',
    );
  }
  const transaction = parseEnvelope(bundle.unsignedXdr, bundle.networkPassphrase);
  const regenerated = summarizeTransaction(transaction, bundle.networkPassphrase);
  if (JSON.stringify(regenerated) !== JSON.stringify(bundle.summary)) {
    throw new AirgapError(
      'Bundle summary does not match the transaction in unsignedXdr; refusing to trust it.',
    );
  }
  const seen = new Set<string>();
  for (const entry of bundle.signatures) {
    if (seen.has(entry.publicKey)) {
      throw new AirgapError(`Bundle contains duplicate signatures from ${entry.publicKey}.`);
    }
    seen.add(entry.publicKey);
    const valid = Keypair.fromPublicKey(entry.publicKey).verify(
      transaction.hash(),
      Buffer.from(entry.signature, 'base64'),
    );
    if (!valid) {
      throw new AirgapError(`Signature from ${entry.publicKey} does not verify for this bundle.`);
    }
  }
  return transaction;
}

/** Parse and fully verify bundle JSON text. No network access. */
export function parseAirgapBundle(text: string): AirgapBundle {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new AirgapError('Bundle is not valid JSON.');
  }
  if (!isRecord(parsed)) {
    throw new AirgapError('Bundle must be a JSON object.');
  }
  for (const field of Object.keys(parsed)) {
    if (!(BUNDLE_FIELDS as readonly string[]).includes(field)) {
      throw new AirgapError(`Bundle contains unknown field "${field}".`);
    }
  }
  if (parsed.format !== AIRGAP_BUNDLE_FORMAT) {
    throw new AirgapError(`Bundle format must be "${AIRGAP_BUNDLE_FORMAT}".`);
  }
  if (parsed.version !== AIRGAP_BUNDLE_VERSION) {
    throw new AirgapError(
      `Unsupported bundle version ${JSON.stringify(parsed.version)}; expected ${AIRGAP_BUNDLE_VERSION}.`,
    );
  }
  const summary = parsed.summary;
  if (!Array.isArray(summary) || summary.some((line) => typeof line !== 'string')) {
    throw new AirgapError('Bundle field "summary" must be an array of strings.');
  }
  if (!Array.isArray(parsed.signatures)) {
    throw new AirgapError('Bundle field "signatures" must be an array.');
  }
  const bundle: AirgapBundle = {
    format: AIRGAP_BUNDLE_FORMAT,
    version: AIRGAP_BUNDLE_VERSION,
    networkPassphrase: requireString(parsed, 'networkPassphrase'),
    unsignedXdr: requireString(parsed, 'unsignedXdr'),
    summary: summary as string[],
    signatures: parsed.signatures.map(parseSignatureEntry),
    checksum: requireString(parsed, 'checksum'),
  };
  verifyAirgapBundle(bundle);
  return bundle;
}

/**
 * Sign a verified bundle with an offline secret seed and return the updated
 * bundle (new checksum, signature appended) for the next signer or import.
 * No network access.
 */
export function signAirgapBundle(bundle: AirgapBundle, secret: string): AirgapBundle {
  const transaction = verifyAirgapBundle(bundle);
  let keypair: Keypair;
  try {
    keypair = Keypair.fromSecret(secret.trim());
  } catch {
    throw new AirgapError('The provided secret is not a valid Stellar secret seed (S...).');
  }
  if (bundle.signatures.some((entry) => entry.publicKey === keypair.publicKey())) {
    throw new AirgapError(`Bundle is already signed by ${keypair.publicKey()}.`);
  }
  const signature = Buffer.from(keypair.sign(transaction.hash())).toString('base64');
  return withChecksum({
    format: bundle.format,
    version: bundle.version,
    networkPassphrase: bundle.networkPassphrase,
    unsignedXdr: bundle.unsignedXdr,
    summary: bundle.summary,
    signatures: [...bundle.signatures, { publicKey: keypair.publicKey(), signature }],
  });
}

/**
 * Attach the bundle's verified signatures to the envelope and return the
 * ready-to-submit signed XDR. No network access.
 */
export function buildSignedXdr(bundle: AirgapBundle): string {
  verifyAirgapBundle(bundle);
  if (bundle.signatures.length === 0) {
    throw new AirgapError('Bundle has no signatures yet; sign it before importing.');
  }
  const decorated = bundle.signatures.map(
    (entry) =>
      new xdr.DecoratedSignature({
        hint: Keypair.fromPublicKey(entry.publicKey).signatureHint(),
        signature: Buffer.from(entry.signature, 'base64'),
      }),
  );
  const envelope = xdr.TransactionEnvelope.fromXDR(bundle.unsignedXdr, 'base64');
  if (envelope.type === 'envelopeTypeTxFeeBump') {
    return xdr.TransactionEnvelope.envelopeTypeTxFeeBump(
      new xdr.FeeBumpTransactionEnvelope({ tx: envelope.feeBump.tx, signatures: decorated }),
    ).toXDR('base64');
  }
  if (envelope.type === 'envelopeTypeTxV0') {
    return xdr.TransactionEnvelope.envelopeTypeTxV0(
      new xdr.TransactionV0Envelope({ tx: envelope.v0.tx, signatures: decorated }),
    ).toXDR('base64');
  }
  return xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({ tx: envelope.v1.tx, signatures: decorated }),
  ).toXDR('base64');
}

interface BundleInputOptions {
  file?: string;
  stdin?: boolean;
}

async function readBundleText(
  positional: string | undefined,
  options: BundleInputOptions,
): Promise<string> {
  if (options.stdin || positional === '-') {
    if (
      options.file !== undefined ||
      (options.stdin && positional !== undefined && positional !== '-')
    ) {
      throw new InputError('Provide only one bundle source: a file path or - for stdin.');
    }
    return readTextInput({ stdin: true });
  }
  const path = options.file ?? positional;
  if (path === undefined) {
    throw new InputError('No bundle provided. Pass a bundle file path or - for stdin.');
  }
  if (options.file !== undefined && positional !== undefined) {
    throw new InputError('Provide only one bundle source: a file path or - for stdin.');
  }
  try {
    return await readFile(path, 'utf8');
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new InputError(`Unable to read bundle file "${path}": ${message}`);
  }
}

async function loadBundle(
  positional: string | undefined,
  options: BundleInputOptions,
): Promise<AirgapBundle> {
  return parseAirgapBundle(await readBundleText(positional, options));
}

function reportError(error: unknown): void {
  const message = redactSecrets(error instanceof Error ? error.message : String(error));
  errorSafe('❌ Error:', message);
  process.exitCode = 1;
}

async function writeOutput(path: string | undefined, content: string): Promise<boolean> {
  if (path === undefined) {
    process.stdout.write(content);
    return false;
  }
  await writeFile(path, content, 'utf8');
  return true;
}

interface ExportOptions {
  network: string;
  passphrase?: string;
  file?: string;
  xdrFile?: string;
  stdin?: boolean;
  out?: string;
}

interface InspectOptions extends BundleInputOptions {
  json?: boolean;
}

interface SignOptions extends BundleInputOptions {
  secret?: string;
  secretFile?: string;
  out?: string;
}

interface ImportOptions extends BundleInputOptions {
  out?: string;
  submit?: boolean;
  horizonUrl?: string;
  yes?: boolean;
  json?: boolean;
}

export const airgapCommand = new Command('airgap').description(
  'Air-gapped offline signing bundles (export, inspect, sign, import)',
);

export const airgapExportCommand = airgapCommand
  .command('export')
  .description('Export an unsigned transaction envelope as a checksummed signing bundle')
  .argument('[xdr]', 'Base64 encoded unsigned transaction XDR (or - to read from stdin)')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--passphrase <passphrase>', 'Custom network passphrase (overrides --network)')
  .option('--file <path>', 'Read unsigned transaction XDR from a file')
  .option('--xdr-file <path>', 'Alias for --file <path>')
  .option('--stdin', 'Read unsigned transaction XDR from stdin')
  .option('--out <path>', 'Write the bundle to a file instead of stdout')
  .action(async (xdrArg: string | undefined, options: ExportOptions, command: Command) => {
    try {
      if (options.file !== undefined && options.xdrFile !== undefined) {
        throw new InputError('Provide only one of --file or --xdr-file.');
      }
      const unsignedXdr = await readTextInput({
        positional: xdrArg,
        filePath: options.file ?? options.xdrFile,
        stdin: options.stdin,
      });
      let passphrase = options.passphrase;
      if (passphrase === undefined) {
        const isCliOption = command.getOptionValueSource('network') === 'cli';
        const targetNetwork = isCliOption
          ? options.network
          : readConfig().network || options.network || 'testnet';
        passphrase = resolveNetwork(targetNetwork).networkPassphrase;
      }
      const bundle = createAirgapBundle(unsignedXdr, passphrase);
      if (await writeOutput(options.out, serializeAirgapBundle(bundle))) {
        logSafe(`✅ Air-gap bundle written to ${options.out}`);
        bundle.summary.forEach((line) => logSafe(line));
      }
    } catch (error: unknown) {
      reportError(error);
    }
  });

export const airgapInspectCommand = airgapCommand
  .command('inspect')
  .description('Verify a bundle offline and show what would be signed')
  .argument('[bundle]', 'Path to a bundle file (or - to read from stdin)')
  .option('--file <path>', 'Read the bundle from a file')
  .option('--stdin', 'Read the bundle from stdin')
  .option('--json', 'Output the verified bundle details as JSON')
  .action(async (bundleArg: string | undefined, options: InspectOptions) => {
    try {
      const bundle = await loadBundle(bundleArg, options);
      if (options.json) {
        logSafe(
          JSON.stringify({
            format: bundle.format,
            version: bundle.version,
            network: networkLabel(bundle.networkPassphrase),
            summary: bundle.summary,
            signers: bundle.signatures.map((entry) => entry.publicKey),
            checksum: bundle.checksum,
            verified: true,
          }),
        );
        return;
      }
      logSafe('✅ Bundle checksum, summary, and signatures verified (offline).');
      bundle.summary.forEach((line) => logSafe(line));
      if (bundle.signatures.length === 0) {
        logSafe('Signatures: none yet');
      } else {
        logSafe(`Signatures (${bundle.signatures.length}):`);
        bundle.signatures.forEach((entry) => logSafe(`  ${entry.publicKey}`));
      }
    } catch (error: unknown) {
      reportError(error);
    }
  });

async function resolveSecret(options: SignOptions): Promise<string> {
  if (options.secret !== undefined && options.secretFile !== undefined) {
    throw new InputError('Provide only one of --secret or --secret-file.');
  }
  if (options.secret !== undefined) return options.secret;
  if (options.secretFile !== undefined) {
    try {
      return (await readFile(options.secretFile, 'utf8')).trim();
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      throw new InputError(`Unable to read secret file "${options.secretFile}": ${message}`);
    }
  }
  const fromEnv = process.env[AIRGAP_SECRET_ENV];
  if (fromEnv) return fromEnv;
  throw new InputError(
    `No signing secret provided. Pass --secret-file <path>, --secret <seed>, or set ${AIRGAP_SECRET_ENV}.`,
  );
}

export const airgapSignCommand = airgapCommand
  .command('sign')
  .description('Verify a bundle offline, show its summary, and sign it with an offline key')
  .argument('[bundle]', 'Path to a bundle file (or - to read from stdin)')
  .option('--file <path>', 'Read the bundle from a file')
  .option('--stdin', 'Read the bundle from stdin')
  .option('--secret <seed>', 'Secret seed (S...); visible in shell history, prefer --secret-file')
  .option('--secret-file <path>', 'Read the secret seed from a file')
  .option('--out <path>', 'Write the signed bundle to a file instead of stdout')
  .action(async (bundleArg: string | undefined, options: SignOptions) => {
    try {
      const bundle = await loadBundle(bundleArg, options);
      const secret = await resolveSecret(options);
      // Show the full summary before signing. When the signed bundle goes to
      // stdout the summary goes to stderr so stdout stays pipeable JSON.
      const show = options.out === undefined ? errorSafe : logSafe;
      show('Signing the following transaction (verified offline):');
      bundle.summary.forEach((line) => show(line));
      const signed = signAirgapBundle(bundle, secret);
      const signer = signed.signatures[signed.signatures.length - 1].publicKey;
      if (await writeOutput(options.out, serializeAirgapBundle(signed))) {
        logSafe(`✅ Signed by ${signer}; signed bundle written to ${options.out}`);
      } else {
        errorSafe(`✅ Signed by ${signer}`);
      }
    } catch (error: unknown) {
      reportError(error);
    }
  });

export const airgapImportCommand = airgapCommand
  .command('import')
  .description('Verify a signed bundle and print the ready XDR, or submit it with --submit')
  .argument('[bundle]', 'Path to a bundle file (or - to read from stdin)')
  .option('--file <path>', 'Read the bundle from a file')
  .option('--stdin', 'Read the bundle from stdin')
  .option('--out <path>', 'Write the signed XDR to a file instead of stdout')
  .option('--submit', 'Submit the signed transaction to Horizon after verification')
  .option('--horizon-url <url>', 'Horizon URL for --submit (defaults to the bundle network)')
  .option('--yes', 'Confirm state-mutating actions on mainnet')
  .option('--json', 'Output the import result as JSON')
  .action(async (bundleArg: string | undefined, options: ImportOptions) => {
    try {
      const bundle = await loadBundle(bundleArg, options);
      const signedXdr = buildSignedXdr(bundle);

      if (!options.submit) {
        if (options.json) {
          logSafe(
            JSON.stringify({
              signedXdr,
              signers: bundle.signatures.map((entry) => entry.publicKey),
              network: networkLabel(bundle.networkPassphrase),
            }),
          );
          return;
        }
        if (await writeOutput(options.out, `${signedXdr}\n`)) {
          logSafe(`✅ Signed XDR written to ${options.out}`);
        }
        return;
      }

      const knownNetwork = Object.values(CLI_NETWORKS).find(
        (config) => config.networkPassphrase === bundle.networkPassphrase,
      );
      const horizonUrl = options.horizonUrl ?? knownNetwork?.horizonUrl;
      if (horizonUrl === undefined) {
        throw new AirgapError(
          'Bundle network passphrase is not a known network; pass --horizon-url to submit.',
        );
      }
      if (isMainnetPassphrase(bundle.networkPassphrase)) {
        const confirmed = await confirmMainnetAction({
          action: 'submit a transaction',
          details: 'airgap import',
          yes: options.yes,
          interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
        });
        if (!confirmed) {
          process.exitCode = 1;
          return;
        }
      }
      const server = createHorizonServer(horizonUrl);
      const transaction = TransactionBuilder.fromXDR(signedXdr, bundle.networkPassphrase);
      const response = await server.submitTransaction(transaction);
      const explorer = knownNetwork ? `${knownNetwork.explorerBase}/tx/${response.hash}` : null;
      if (options.json) {
        logSafe(JSON.stringify({ hash: response.hash, ledger: response.ledger ?? null, explorer }));
        return;
      }
      logSafe('✅ Transaction submitted successfully!');
      logSafe(`Hash: ${response.hash}`);
      if (response.ledger) {
        logSafe(`Ledger: ${response.ledger}`);
      }
      if (explorer) {
        logSafe(`Explorer: ${explorer}`);
      }
    } catch (error: unknown) {
      reportError(error);
    }
  });
