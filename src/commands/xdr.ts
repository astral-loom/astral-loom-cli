import { Command } from 'commander';
import Table from 'cli-table3';
import {
  FeeBumpTransaction,
  Horizon,
  Keypair,
  StrKey,
  Transaction,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { InputError, readTextInput } from '../io/input.js';
import { readConfig } from './config.js';
import { resolveNetwork } from '../network.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { errorSafe, logSafe } from '../utils/logger.js';
import { withSpinner } from '../ui/spinner.js';
import {
  DEFAULT_XDR_TYPE,
  SUPPORTED_XDR_TYPES,
  decodeXdr,
  encodeXdr,
  resolveXdrType,
  type SupportedXdrType,
} from '../xdr/codec.js';

interface DecodeOptions {
  type: string;
  json?: boolean;
  file?: string;
  xdrFile?: string;
  stdin?: boolean;
}

interface EncodeOptions {
  type: string;
  json?: boolean;
  file?: string;
  stdin?: boolean;
}

const TYPE_OPTION_DESCRIPTION = `XDR type (${SUPPORTED_XDR_TYPES.join('|')})`;

function formatRedactedError(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error));
}

export const xdrCommand = new Command('xdr').description('Utilities for working with XDR');

export const decodeXdrCommand = xdrCommand
  .command('decode')
  .description('Decode a base64 XDR string into JSON')
  .argument('[xdrString]', 'Base64 encoded XDR string (or - to read from stdin)')
  .option('-t, --type <type>', TYPE_OPTION_DESCRIPTION, DEFAULT_XDR_TYPE)
  .option('--file <path>', 'Read XDR from a file')
  .option('--xdr-file <path>', 'Alias for --file <path>')
  .option('--stdin', 'Read XDR from stdin')
  .option('--json', 'Output compact single-line JSON for piping into tools like jq')
  .action(async (xdrArg: string | undefined, options: DecodeOptions) => {
    let xdrType: SupportedXdrType;
    try {
      xdrType = resolveXdrType(options.type);
    } catch (error: unknown) {
      errorSafe('❌ Invalid XDR type:', formatRedactedError(error));
      process.exitCode = 1;
      return;
    }

    let xdrInput: string;
    try {
      if (options.file !== undefined && options.xdrFile !== undefined) {
        throw new InputError('Provide only one of --file or --xdr-file.');
      }
      xdrInput = await readTextInput({
        positional: xdrArg,
        filePath: options.file ?? options.xdrFile,
        stdin: options.stdin,
      });
    } catch (error: unknown) {
      errorSafe('❌ Input error:', formatRedactedError(error));
      process.exitCode = 1;
      return;
    }

    try {
      const decoded = decodeXdr(xdrInput, xdrType);
      const spacing = options.json ? undefined : 2;
      logSafe(JSON.stringify(decoded.value, undefined, spacing));
    } catch (error: unknown) {
      errorSafe(`Failed to decode XDR as ${xdrType}:`, formatRedactedError(error));
      process.exitCode = 1;
    }
  });

export const encodeXdrCommand = xdrCommand
  .command('encode')
  .description('Encode JSON into a canonical base64 XDR string')
  .argument('[jsonString]', 'JSON string representing an XDR value (or - to read from stdin)')
  .option('-t, --type <type>', TYPE_OPTION_DESCRIPTION, DEFAULT_XDR_TYPE)
  .option('--file <path>', 'Read JSON input from a file')
  .option('--stdin', 'Read JSON input from stdin')
  .option('--json', 'Output { type, xdr, byteLength } as JSON')
  .action(async (jsonArg: string | undefined, options: EncodeOptions) => {
    let xdrType: SupportedXdrType;
    try {
      xdrType = resolveXdrType(options.type);
    } catch (error: unknown) {
      errorSafe('❌ Invalid XDR type:', formatRedactedError(error));
      process.exitCode = 1;
      return;
    }

    let jsonInput: string;
    try {
      jsonInput = await readTextInput({
        positional: jsonArg,
        filePath: options.file,
        stdin: options.stdin,
      });
    } catch (error: unknown) {
      errorSafe('❌ Input error:', formatRedactedError(error));
      process.exitCode = 1;
      return;
    }

    try {
      const encoded = encodeXdr(jsonInput, xdrType);
      if (options.json) {
        logSafe(JSON.stringify(encoded));
      } else {
        logSafe(encoded.xdr);
      }
    } catch (error: unknown) {
      errorSafe(`Failed to encode XDR as ${xdrType}:`, formatRedactedError(error));
      process.exitCode = 1;
    }
  });

/** Operation threshold levels, ordered from lowest to highest. */
export type ThresholdLevel = 'low' | 'med' | 'high';

const THRESHOLD_ORDER: readonly ThresholdLevel[] = ['low', 'med', 'high'];

// Mirrors stellar-core's Operation::getThreshold(): trustline and sequence
// operations are low, account-level configuration is high, everything else med.
const LOW_THRESHOLD_OPERATIONS = new Set(['allowTrust', 'bumpSequence', 'setTrustlineFlags']);
const HIGH_THRESHOLD_OPERATIONS = new Set(['accountMerge', 'setOptions']);

/** Threshold level a Stellar operation requires. Unknown types are medium. */
export function operationThresholdLevel(operationType: string): ThresholdLevel {
  if (HIGH_THRESHOLD_OPERATIONS.has(operationType)) return 'high';
  if (LOW_THRESHOLD_OPERATIONS.has(operationType)) return 'low';
  return 'med';
}

/** Highest threshold level across the given operations. Empty input is medium. */
export function requiredThresholdLevel(operationTypes: readonly string[]): ThresholdLevel {
  let required: ThresholdLevel = 'med';
  for (const operationType of operationTypes) {
    const level = operationThresholdLevel(operationType);
    if (THRESHOLD_ORDER.indexOf(level) > THRESHOLD_ORDER.indexOf(required)) {
      required = level;
    }
  }
  return required;
}

export type SignatureStatus = 'valid' | 'invalid' | 'unmatched';

export interface SignatureCheck {
  index: number;
  hint: string;
  status: SignatureStatus;
  signer: string | null;
}

export interface SignatureVerification {
  signatures: SignatureCheck[];
  matchedSigners: string[];
  unrecognizedHints: string[];
  validCount: number;
  invalidCount: number;
}

export interface AccountThresholds {
  low: number;
  med: number;
  high: number;
}

export interface ThresholdReport {
  level: ThresholdLevel;
  required: number;
  met: boolean;
}

/** Four-byte signature hint for an Ed25519 public key, as lowercase hex. */
export function hintForPublicKey(publicKey: string): string {
  const raw = Buffer.from(StrKey.decodeEd25519PublicKey(publicKey));
  return raw.subarray(raw.length - 4).toString('hex');
}

/**
 * Check every decorated signature against the transaction hash. A signature is
 * `valid` when a provided signer key verifies it, `invalid` when the hint names
 * a provided signer but the signature does not verify (tampered or re-hashed),
 * and `unmatched` when no provided signer hint matches.
 */
export function verifyEnvelopeSignatures(
  signatures: readonly xdr.DecoratedSignature[],
  hash: Uint8Array,
  signers: readonly string[],
): SignatureVerification {
  const candidates = signers.map((key) => ({
    hint: hintForPublicKey(key),
    keypair: Keypair.fromPublicKey(key),
  }));

  const checks: SignatureCheck[] = signatures.map((signature, index) => {
    const hint = Buffer.from(signature.hint.toBytes()).toString('hex');
    const signatureBytes = Buffer.from(signature.signature.toBytes());
    const matched = candidates.find((candidate) => candidate.keypair.verify(hash, signatureBytes));
    if (matched) {
      return { index, hint, status: 'valid', signer: matched.keypair.publicKey() };
    }
    const hintMatches = candidates.some((candidate) => candidate.hint === hint);
    return { index, hint, status: hintMatches ? 'invalid' : 'unmatched', signer: null };
  });

  const matchedSigners = [
    ...new Set(
      checks.filter((check) => check.signer !== null).map((check) => check.signer as string),
    ),
  ];

  return {
    signatures: checks,
    matchedSigners,
    unrecognizedHints: checks
      .filter((check) => check.status === 'unmatched')
      .map((check) => check.hint),
    validCount: checks.filter((check) => check.status === 'valid').length,
    invalidCount: checks.filter((check) => check.status === 'invalid').length,
  };
}

/** Weight status for each account threshold level. */
export function summarizeThresholds(
  thresholds: AccountThresholds,
  cumulativeWeight: number,
): ThresholdReport[] {
  return THRESHOLD_ORDER.map((level) => ({
    level,
    required: thresholds[level],
    met: cumulativeWeight >= thresholds[level],
  }));
}

function collectSigner(value: string, previous: string[]): string[] {
  return [...previous, value];
}

interface VerifySigOptions {
  signer: string[];
  checkThresholds?: boolean;
  network: string;
  json?: boolean;
}

interface HorizonSignerEntry {
  key: string;
  weight?: number;
}

interface HorizonAccountSigners {
  signers?: HorizonSignerEntry[];
  thresholds?: Partial<AccountThresholds>;
}

export const verifySigCommand = xdrCommand
  .command('verify-sig')
  .description('Verify which public keys signed an envelope and whether weights meet thresholds')
  .argument('<xdrString>', 'Base64 encoded TransactionEnvelope XDR string')
  .option('--signer <G...>', 'Signer public key to check (repeatable)', collectSigner, [])
  .option(
    '--check-thresholds',
    'Fetch source account signers and thresholds from Horizon and check operation weights',
  )
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--json', 'Output verification result as JSON')
  .action(async (xdrString: string, options: VerifySigOptions, command: Command) => {
    try {
      const explicitSigners = options.signer;
      if (explicitSigners.length === 0 && !options.checkThresholds) {
        throw new InputError('Provide at least one --signer <G...> or use --check-thresholds.');
      }
      const invalidSigner = explicitSigners.find((key) => !StrKey.isValidEd25519PublicKey(key));
      if (invalidSigner !== undefined) {
        throw new InputError(`Invalid signer public key: "${invalidSigner}"`);
      }

      const isCliOption = command.getOptionValueSource('network') === 'cli';
      const targetNetwork = isCliOption
        ? options.network
        : readConfig().network || options.network || 'testnet';
      const netConfig = resolveNetwork(targetNetwork);

      const envelope = xdr.TransactionEnvelope.fromXDR(xdrString, 'base64');
      const transaction = TransactionBuilder.fromXDR(xdrString, netConfig.networkPassphrase);
      const inner = 'innerTransaction' in transaction ? transaction.innerTransaction : transaction;
      const source = inner.source;
      const hash = transaction.hash();
      const decorated = envelope.value.signatures;

      const candidateKeys = new Set(explicitSigners);
      const weights = new Map<string, number>();
      for (const key of explicitSigners) {
        weights.set(key, 1);
      }

      let thresholds: AccountThresholds | null = null;
      if (options.checkThresholds) {
        if (!StrKey.isValidEd25519PublicKey(source)) {
          throw new InputError(`Source account is not an Ed25519 public key: "${source}"`);
        }
        const server = new Horizon.Server(netConfig.horizonUrl);
        const account = (await withSpinner(
          `Fetching signers for ${source} on ${netConfig.name}...`,
          () => server.accounts().accountId(source).call(),
          { json: options.json },
        )) as unknown as HorizonAccountSigners;

        for (const entry of account.signers ?? []) {
          if (!StrKey.isValidEd25519PublicKey(entry.key)) continue;
          candidateKeys.add(entry.key);
          weights.set(entry.key, entry.weight ?? 1);
        }
        thresholds = {
          low: account.thresholds?.low ?? 0,
          med: account.thresholds?.med ?? 0,
          high: account.thresholds?.high ?? 0,
        };
      }

      const verification = verifyEnvelopeSignatures(decorated, hash, [...candidateKeys]);
      let cumulativeWeight = 0;
      for (const key of verification.matchedSigners) {
        cumulativeWeight += weights.get(key) ?? 1;
      }

      const requiredLevel = requiredThresholdLevel(inner.operations.map((op) => op.type));
      const thresholdReport = thresholds ? summarizeThresholds(thresholds, cumulativeWeight) : [];
      const requiredReport = thresholdReport.find((entry) => entry.level === requiredLevel);
      const thresholdMet = requiredReport !== undefined && requiredReport.met;
      const verified =
        verification.validCount > 0 &&
        verification.invalidCount === 0 &&
        (!options.checkThresholds || thresholdMet);

      const result = {
        source,
        network: netConfig.name,
        signatures: verification.signatures,
        matchedSigners: verification.matchedSigners,
        unrecognizedHints: verification.unrecognizedHints,
        validCount: verification.validCount,
        invalidCount: verification.invalidCount,
        cumulativeWeight,
        thresholds: thresholds
          ? { ...thresholds, required: requiredLevel, met: thresholdMet }
          : null,
        thresholdReport,
        verified,
      };

      if (options.json) {
        logSafe(JSON.stringify(result));
      } else {
        console.log(`Source account: ${source}`);
        console.log(`Network: ${netConfig.name}\n`);
        const table = new Table({
          head: ['#', 'Hint', 'Status', 'Signer'],
          style: { head: ['cyan'] },
        });
        if (verification.signatures.length === 0) {
          table.push([{ colSpan: 4, content: 'No decorated signatures in this envelope.' }]);
        }
        for (const entry of verification.signatures) {
          table.push([String(entry.index), entry.hint, entry.status, entry.signer ?? '-']);
        }
        console.log(table.toString());

        logSafe(
          `\nMatched signers: ${
            verification.matchedSigners.length > 0 ? verification.matchedSigners.join(', ') : 'none'
          }`,
        );
        logSafe(
          `Unrecognized signature hints: ${
            verification.unrecognizedHints.length > 0
              ? verification.unrecognizedHints.join(', ')
              : 'none'
          }`,
        );
        logSafe(
          `Cumulative weight: ${cumulativeWeight}${
            options.checkThresholds ? '' : ' (each --signer counts as weight 1 offline)'
          }`,
        );
        for (const entry of thresholdReport) {
          logSafe(
            `${entry.level} threshold: ${entry.required} required, ${
              entry.met ? 'met' : 'not met'
            } (weight ${cumulativeWeight})`,
          );
        }
        if (thresholds) {
          logSafe(`Required operation threshold: ${requiredLevel}`);
        }
        logSafe(
          verified ? '\n✅ Signature verification passed.' : '\n❌ Signature verification failed.',
        );
      }

      if (!verified) {
        process.exitCode = 1;
      }
    } catch (error: unknown) {
      process.exitCode = 1;
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      if (options.json) {
        errorSafe(JSON.stringify(sanitizeError({ error: message })));
      } else {
        errorSafe('❌ Signature verification error:', message);
      }
    }
  });

/** Smallest per-operation fee the network accepts, in stroops. */
export const MIN_BASE_FEE_STROOPS = 100n;

export class FeeBumpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FeeBumpError';
  }
}

/**
 * Per-operation inclusion fee the inner transaction pays, in stroops. A Soroban
 * resource fee is excluded, the same way `buildFeeBumpTransaction()` counts it.
 */
export function innerPerOperationFee(inner: Transaction): bigint {
  const operationCount = BigInt(Math.max(inner.operations.length, 1));
  let resourceFee = 0n;
  const envelope = inner.toEnvelope();
  if (envelope.type === 'envelopeTypeTx' && envelope.value.tx.ext.type === 'sorobanData') {
    resourceFee = BigInt(envelope.value.tx.ext.value.resourceFee.toString());
  }
  const inclusionFee = BigInt(inner.fee) - resourceFee;
  // Round up so a fractional per-op fee is never under-counted.
  return (inclusionFee + operationCount - 1n) / operationCount;
}

/** Parses `--max-fee` as a positive whole number of stroops. */
export function parseMaxFee(value: string): bigint {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new FeeBumpError(`--max-fee must be a whole number of stroops, got "${value}".`);
  }
  return BigInt(trimmed);
}

export interface FeeBumpInput {
  innerXdr: string;
  feeSource: string;
  maxFee: bigint;
  networkPassphrase: string;
  signer?: Keypair;
}

export interface FeeBumpResult {
  xdr: string;
  signed: boolean;
  feeSource: string;
  maxFee: string;
  totalFee: string;
  innerFee: string;
  innerPerOperationFee: string;
  operationCount: number;
  innerHash: string;
  outerHash: string;
}

/**
 * Wrap a signed inner transaction in a FeeBumpTransaction paid by `feeSource`.
 * `maxFee` is the per-operation fee the sponsor is willing to pay; it must be
 * at least the inner per-operation fee and the network minimum. No network
 * access.
 */
export function buildFeeBump(input: FeeBumpInput): FeeBumpResult {
  if (!StrKey.isValidEd25519PublicKey(input.feeSource)) {
    throw new FeeBumpError(`Invalid --fee-source public key: "${input.feeSource}"`);
  }
  if (input.signer && input.signer.publicKey() !== input.feeSource) {
    throw new FeeBumpError(
      `The signing key (${input.signer.publicKey()}) does not match --fee-source (${input.feeSource}).`,
    );
  }

  let parsed: Transaction | FeeBumpTransaction;
  try {
    parsed = TransactionBuilder.fromXDR(input.innerXdr.trim(), input.networkPassphrase);
  } catch (error: unknown) {
    throw new FeeBumpError(
      `Inner XDR is not a valid transaction envelope: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (parsed instanceof FeeBumpTransaction) {
    throw new FeeBumpError(
      'Inner XDR is already a FeeBumpTransaction. Pass the original inner transaction instead.',
    );
  }
  const inner = parsed;
  if (inner.signatures.length === 0) {
    throw new FeeBumpError('Inner transaction has no signatures. Sign it before fee-bumping.');
  }

  const perOperationFee = innerPerOperationFee(inner);
  if (input.maxFee < perOperationFee) {
    throw new FeeBumpError(
      `--max-fee ${input.maxFee} is below the inner transaction's per-operation fee of ${perOperationFee} stroops.`,
    );
  }
  if (input.maxFee < MIN_BASE_FEE_STROOPS) {
    throw new FeeBumpError(
      `--max-fee ${input.maxFee} is below the network minimum of ${MIN_BASE_FEE_STROOPS} stroops.`,
    );
  }

  const feeBump = TransactionBuilder.buildFeeBumpTransaction(
    input.feeSource,
    input.maxFee.toString(),
    inner,
    input.networkPassphrase,
  );
  if (input.signer) {
    feeBump.sign(input.signer);
  }

  return {
    xdr: feeBump.toXDR(),
    signed: input.signer !== undefined,
    feeSource: input.feeSource,
    maxFee: input.maxFee.toString(),
    totalFee: feeBump.fee,
    innerFee: inner.fee,
    innerPerOperationFee: perOperationFee.toString(),
    operationCount: inner.operations.length,
    innerHash: Buffer.from(inner.hash()).toString('hex'),
    outerHash: Buffer.from(feeBump.hash()).toString('hex'),
  };
}

/** Reads a secret seed from the named environment variable. */
export function signerFromEnv(envVar: string): Keypair {
  const secret = process.env[envVar];
  if (secret === undefined || secret.trim() === '') {
    throw new FeeBumpError(`Environment variable ${envVar} is not set or empty.`);
  }
  try {
    return Keypair.fromSecret(secret.trim());
  } catch {
    throw new FeeBumpError(`Environment variable ${envVar} does not hold a valid secret seed.`);
  }
}

interface FeeBumpOptions {
  feeSource: string;
  maxFee: string;
  network: string;
  signEnv?: string;
  json?: boolean;
}

export const feeBumpCommand = xdrCommand
  .command('fee-bump')
  .description('Wrap a signed transaction envelope in a FeeBumpTransaction paid by a fee source')
  .argument('<innerXdr>', 'Base64 encoded signed TransactionEnvelope XDR to wrap')
  .requiredOption('--fee-source <publicKey>', 'Public key (G...) of the account that pays the fee')
  .requiredOption(
    '--max-fee <stroops>',
    'Per-operation fee in stroops the fee source will pay (at least the inner per-operation fee)',
  )
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option(
    '--sign-env <ENV_VAR>',
    'Sign the fee-bump envelope with the secret seed in this environment variable',
  )
  .option('--json', 'Output the fee-bump envelope and hashes as JSON')
  .action((innerXdr: string, options: FeeBumpOptions, command: Command) => {
    try {
      const isCliOption = command.getOptionValueSource('network') === 'cli';
      const targetNetwork = isCliOption
        ? options.network
        : readConfig().network || options.network || 'testnet';
      const netConfig = resolveNetwork(targetNetwork);

      const result = buildFeeBump({
        innerXdr,
        feeSource: options.feeSource,
        maxFee: parseMaxFee(options.maxFee),
        networkPassphrase: netConfig.networkPassphrase,
        signer: options.signEnv !== undefined ? signerFromEnv(options.signEnv) : undefined,
      });

      if (options.json) {
        logSafe(JSON.stringify({ network: netConfig.name, ...result }));
        return;
      }
      logSafe(result.xdr);
      errorSafe(`Network: ${netConfig.name}`);
      errorSafe(`Fee source: ${result.feeSource}`);
      errorSafe(
        `Fee: ${result.maxFee} stroops per operation, ${result.totalFee} total (inner paid ${result.innerFee})`,
      );
      errorSafe(`Inner hash: ${result.innerHash}`);
      errorSafe(`Outer hash: ${result.outerHash}`);
      errorSafe(
        result.signed
          ? 'Signed by the fee source.'
          : 'Unsigned: the fee source must sign before submitting.',
      );
    } catch (error: unknown) {
      process.exitCode = 1;
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      if (options.json) {
        errorSafe(JSON.stringify(sanitizeError({ error: message })));
      } else {
        errorSafe('❌ Fee-bump error:', message);
      }
    }
  });
