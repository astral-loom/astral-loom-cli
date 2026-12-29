import { readFile } from 'node:fs/promises';
import type { Command } from 'commander';
import { writeFileSync } from 'node:fs';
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
import { CliError, ExitCode, errorMessage, handleCommandError } from '../exit-codes.js';
import { formatJsonSafe, safeDecodeScVal } from './contract-trace.js';
import { readConfig } from '../commands/config.js';
import { resolveNetwork } from '../network.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { errorSafe, logSafe } from '../utils/logger.js';
import { withSpinner } from '../ui/spinner.js';
import { sanitizeEnvelope, type SanitizeOptions } from '../xdr/sanitize.js';
import { decodeXdr, encodeXdr, resolveXdrType, type SupportedXdrType } from '../xdr/codec.js';
import { diffEnvelopes, type DiffEntry, type DiffResult, type JsonValue } from '../xdr/diff.js';
import { buildSep7TransactionUri, parseSep7Uri } from '../xdr/sep7.js';
import { streamDecodeXdr } from '../xdr/stream.js';

export interface DecodeOptions {
  type: string;
  json?: boolean;
  file?: string;
  xdrFile?: string;
  stdin?: boolean;
}

export interface EncodeOptions {
  type: string;
  json?: boolean;
  file?: string;
  stdin?: boolean;
}

export interface StreamOptions {
  type: string;
  continueOnError?: boolean;
  select?: string;
}

function formatRedactedError(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error));
}

export async function runDecodeXdr(
  xdrArg: string | undefined,
  options: DecodeOptions,
): Promise<void> {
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
    handleCommandError(
      new CliError(
        `Failed to decode XDR as ${xdrType}: ${errorMessage(error)}`,
        ExitCode.VALIDATION_ERROR,
        { cause: error },
      ),
    );
  }
}

export async function runEncodeXdr(
  jsonArg: string | undefined,
  options: EncodeOptions,
): Promise<void> {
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
}

export async function runStreamXdr(options: StreamOptions): Promise<void> {
  try {
    const result = await streamDecodeXdr({
      input: process.stdin,
      output: process.stdout,
      errorOutput: process.stderr,
      type: options.type,
      continueOnError: options.continueOnError,
      select: options.select,
    });
    if (result.failedLines > 0) process.exitCode = 1;
  } catch (error: unknown) {
    errorSafe('❌ XDR stream error:', formatRedactedError(error));
    process.exitCode = 1;
  }
}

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

export interface VerifySigOptions {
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

export async function runVerifySig(
  xdrString: string,
  options: VerifySigOptions,
  command: Command,
): Promise<void> {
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
      thresholds: thresholds ? { ...thresholds, required: requiredLevel, met: thresholdMet } : null,
      thresholdReport,
      verified,
    };

    if (options.json) {
      logSafe(JSON.stringify(result));
    } else {
      console.log(`Source account: ${source}`);
      console.log(`Network: ${netConfig.name}\n`);
      // Loaded here so `xdr decode`, `encode` and `fee-bump` never load cli-table3.
      const { default: Table } = await import('cli-table3');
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
}

/** Smallest per-operation fee the network accepts, in stroops. */
export const MIN_BASE_FEE_STROOPS = 100n;

/** Maximum number of operations the Stellar protocol allows in one transaction. */
export const MAX_TRANSACTION_OPERATIONS = 100;

const MAX_MEMO_TEXT_BYTES = 28;
const UINT64_MAX = 18446744073709551615n;

export type ValidationStatus = 'pass' | 'warn' | 'fail';

export interface ValidationCheck {
  id: string;
  label: string;
  status: ValidationStatus;
  message: string;
}

export interface ValidationSummary {
  pass: number;
  warn: number;
  fail: number;
}

export interface FeeReport {
  totalStroops: string;
  perOperationStroops: string;
  operationCount: number;
}

export interface TimeBoundsReport {
  minTime: string | null;
  maxTime: string | null;
  validFrom: string | null;
  expiresAt: string | null;
  infinite: boolean;
  expired: boolean;
  notYetValid: boolean;
  remainingSeconds: number | null;
}

export interface MemoLike {
  type: string;
  value: string | Uint8Array | null;
}

export interface MemoReport {
  type: string;
  value: string | null;
  valid: boolean;
  reason: string;
}

export interface SignatureHintMatch {
  index: number;
  hint: string;
  matchedAccounts: string[];
  matched: boolean;
  valid: boolean;
}

export interface InnerTransactionReport {
  source: string;
  sequence: string;
  operationCount: number;
  operationTypes: string[];
  fee: FeeReport;
  timeBounds: TimeBoundsReport;
  memo: MemoReport;
  signatures: SignatureHintMatch[];
}

export interface FeeBumpReport {
  feeSource: string;
  inner: InnerTransactionReport;
}

export interface EnvelopeValidation {
  envelopeType: 'tx' | 'feeBump';
  source: string;
  operationCount: number;
  operationTypes: string[];
  fee: FeeReport;
  timeBounds: TimeBoundsReport;
  memo: MemoReport;
  signatures: SignatureHintMatch[];
  feeBump: FeeBumpReport | null;
  checks: ValidationCheck[];
  summary: ValidationSummary;
  valid: boolean;
}

export interface ValidateReport {
  /** Network name only; the passphrase is a public identifier and is not echoed. */
  network: string;
  strict: boolean;
  valid: boolean;
  passed: boolean;
  envelopeType: 'tx' | 'feeBump' | null;
  source: string | null;
  operationCount: number | null;
  operationTypes: string[];
  fee: FeeReport | null;
  timeBounds: TimeBoundsReport | null;
  memo: MemoReport | null;
  signatures: SignatureHintMatch[];
  feeBump: FeeBumpReport | null;
  checks: ValidationCheck[];
  summary: ValidationSummary;
}

/** Validate a memo value and report it in a BigInt-safe form. */
export function describeMemo(memo: MemoLike): MemoReport {
  if (memo.type === 'none') {
    return { type: 'none', value: null, valid: true, reason: '' };
  }
  if (memo.type === 'text') {
    const raw = memo.value;
    if (typeof raw !== 'string' && !(raw instanceof Uint8Array)) {
      return { type: 'text', value: null, valid: false, reason: 'text memo has no value' };
    }
    const bytes = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : Buffer.from(raw);
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return { type: 'text', value: null, valid: false, reason: 'text memo is not valid UTF-8' };
    }
    if (bytes.length > MAX_MEMO_TEXT_BYTES) {
      return {
        type: 'text',
        value: text,
        valid: false,
        reason: `text memo is ${bytes.length} bytes, above the ${MAX_MEMO_TEXT_BYTES}-byte limit`,
      };
    }
    return { type: 'text', value: text, valid: true, reason: '' };
  }
  if (memo.type === 'id') {
    const raw = typeof memo.value === 'string' ? memo.value : '';
    if (!/^\d+$/.test(raw)) {
      return {
        type: 'id',
        value: raw,
        valid: false,
        reason: 'id memo must be a non-negative integer',
      };
    }
    if (BigInt(raw) > UINT64_MAX) {
      return { type: 'id', value: raw, valid: false, reason: 'id memo exceeds the uint64 maximum' };
    }
    return { type: 'id', value: raw, valid: true, reason: '' };
  }
  if (memo.type === 'hash' || memo.type === 'return') {
    const raw = memo.value;
    if (!(raw instanceof Uint8Array) || raw.length !== 32) {
      const size = raw instanceof Uint8Array ? raw.length : 0;
      const label = memo.type === 'hash' ? 'Hash' : 'Return';
      return {
        type: memo.type,
        value: null,
        valid: false,
        reason: `${label} memo must be 32 bytes, got ${size}`,
      };
    }
    return {
      type: memo.type,
      value: Buffer.from(raw).toString('hex'),
      valid: true,
      reason: '',
    };
  }
  return { type: memo.type, value: null, valid: false, reason: `unknown memo type "${memo.type}"` };
}

/** Describe transaction timebounds relative to `nowSeconds` (UTC). */
export function describeTimeBounds(
  timeBounds: { minTime: string; maxTime: string } | undefined,
  nowSeconds: number,
): TimeBoundsReport {
  const min = timeBounds?.minTime ?? '0';
  const max = timeBounds?.maxTime ?? '0';
  const minBig = BigInt(min);
  const maxBig = BigInt(max);
  const nowBig = BigInt(nowSeconds);
  const infinite = maxBig === 0n;
  const expired = !infinite && maxBig <= nowBig;
  const notYetValid = minBig > nowBig;
  return {
    minTime: timeBounds?.minTime ?? null,
    maxTime: timeBounds?.maxTime ?? null,
    validFrom: minBig > 0n ? new Date(Number(minBig) * 1000).toISOString() : null,
    expiresAt: infinite ? null : new Date(Number(maxBig) * 1000).toISOString(),
    infinite,
    expired,
    notYetValid,
    remainingSeconds: infinite || expired ? null : Number(maxBig - nowBig),
  };
}

/** Fee totals and the rounded-up per-operation fee in stroops. */
export function describeFee(feeStroops: string, operationCount: number): FeeReport {
  const total = BigInt(feeStroops);
  const divisor = BigInt(Math.max(operationCount, 1));
  const perOperation = (total + divisor - 1n) / divisor;
  return {
    totalStroops: total.toString(),
    perOperationStroops: perOperation.toString(),
    operationCount,
  };
}

function collectTransactionAccounts(transaction: Transaction): string[] {
  const accounts = new Set<string>();
  if (StrKey.isValidEd25519PublicKey(transaction.source)) {
    accounts.add(transaction.source);
  }
  for (const operation of transaction.operations) {
    if (operation.source !== undefined && StrKey.isValidEd25519PublicKey(operation.source)) {
      accounts.add(operation.source);
    }
  }
  return [...accounts];
}

function collectEnvelopeAccounts(transaction: Transaction | FeeBumpTransaction): string[] {
  if (transaction instanceof FeeBumpTransaction) {
    return [
      ...new Set([
        transaction.feeSource,
        ...collectTransactionAccounts(transaction.innerTransaction),
      ]),
    ];
  }
  return collectTransactionAccounts(transaction);
}

/** Match each decorated signature hint to known accounts and verify matched signatures. */
export function matchSignatureHints(
  signatures: readonly xdr.DecoratedSignature[],
  accountIds: readonly string[],
  hash: Uint8Array,
): SignatureHintMatch[] {
  const candidates = accountIds.map((account) => ({
    account,
    hint: hintForPublicKey(account),
    keypair: Keypair.fromPublicKey(account),
  }));
  return signatures.map((signature, index) => {
    const hint = Buffer.from(signature.hint.toBytes()).toString('hex');
    const signatureBytes = Buffer.from(signature.signature.toBytes());
    const hintMatches = candidates.filter((candidate) => candidate.hint === hint);
    return {
      index,
      hint,
      matchedAccounts: hintMatches.map((candidate) => candidate.account),
      matched: hintMatches.length > 0,
      valid: hintMatches.some((candidate) => candidate.keypair.verify(hash, signatureBytes)),
    };
  });
}

function timeBoundsCheck(report: TimeBoundsReport, nowSeconds: number): ValidationCheck {
  if (report.infinite) {
    return {
      id: 'timebounds',
      label: 'Timebounds',
      status: 'warn',
      message: 'Infinite timeout: no maximum time bound is set.',
    };
  }
  if (report.expired) {
    const elapsed = nowSeconds - Number(report.maxTime);
    return {
      id: 'timebounds',
      label: 'Timebounds',
      status: 'fail',
      message: `Expired at ${report.expiresAt} (UTC); expired ${elapsed}s ago.`,
    };
  }
  if (report.notYetValid) {
    return {
      id: 'timebounds',
      label: 'Timebounds',
      status: 'warn',
      message: `Not valid until ${report.validFrom} (UTC); expires at ${report.expiresAt} (UTC).`,
    };
  }
  return {
    id: 'timebounds',
    label: 'Timebounds',
    status: 'pass',
    message: `Valid now; expires at ${report.expiresAt} (UTC) in ${report.remainingSeconds}s.`,
  };
}

function signatureCheck(
  id: string,
  label: string,
  matches: readonly SignatureHintMatch[],
  unsignedMessage: string,
  scope: string,
): ValidationCheck {
  if (matches.length === 0) {
    return { id, label, status: 'warn', message: unsignedMessage };
  }
  const invalid = matches.filter((entry) => entry.matched && !entry.valid);
  const unmatched = matches.filter((entry) => !entry.matched);
  if (invalid.length > 0) {
    return {
      id,
      label,
      status: 'fail',
      message: `${invalid.length} of ${matches.length} ${scope} signature(s) match an account hint but fail verification (wrong network or tampered).`,
    };
  }
  if (unmatched.length > 0) {
    return {
      id,
      label,
      status: 'warn',
      message: `${unmatched.length} of ${matches.length} ${scope} signature hint(s) do not match any transaction account: ${unmatched.map((entry) => entry.hint).join(', ')}.`,
    };
  }
  return {
    id,
    label,
    status: 'pass',
    message: `${matches.length} ${scope} signature(s) match account hints and verify.`,
  };
}

/** Run all offline checks for a parsed transaction or fee-bump envelope. */
export function validateEnvelope(
  transaction: Transaction | FeeBumpTransaction,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): EnvelopeValidation {
  const feeBumpTx = transaction instanceof FeeBumpTransaction ? transaction : null;
  const inner: Transaction = feeBumpTx ? feeBumpTx.innerTransaction : (transaction as Transaction);
  const operationTypes = inner.operations.map((operation) => operation.type);
  const operationCount = operationTypes.length;
  const hash = transaction.hash();
  const signatures = matchSignatureHints(
    transaction.signatures,
    collectEnvelopeAccounts(transaction),
    hash,
  );
  const timeBounds = describeTimeBounds(inner.timeBounds, nowSeconds);
  const memo = describeMemo(inner.memo);
  const fee = describeFee(transaction.fee, feeBumpTx ? operationCount + 1 : operationCount);

  const feeBump: FeeBumpReport | null = feeBumpTx
    ? {
        feeSource: feeBumpTx.feeSource,
        inner: {
          source: inner.source,
          sequence: inner.sequence,
          operationCount,
          operationTypes: [...operationTypes],
          fee: describeFee(inner.fee, operationCount),
          timeBounds,
          memo,
          signatures: matchSignatureHints(
            inner.signatures,
            collectTransactionAccounts(inner),
            inner.hash(),
          ),
        },
      }
    : null;

  const checks: ValidationCheck[] = [];
  checks.push({
    id: 'envelope_type',
    label: 'Envelope type',
    status: 'pass',
    message: feeBumpTx
      ? `Fee-bump envelope: fee source ${feeBumpTx.feeSource} pays for inner tx ${inner.source} (${operationCount} operation(s)).`
      : 'Regular transaction envelope (tx).',
  });
  if (operationCount === 0) {
    checks.push({
      id: 'operations',
      label: 'Operation count',
      status: 'warn',
      message: 'Transaction has no operations.',
    });
  } else if (operationCount > MAX_TRANSACTION_OPERATIONS) {
    checks.push({
      id: 'operations',
      label: 'Operation count',
      status: 'fail',
      message: `Transaction has ${operationCount} operations, exceeding the maximum of ${MAX_TRANSACTION_OPERATIONS}.`,
    });
  } else {
    checks.push({
      id: 'operations',
      label: 'Operation count',
      status: 'pass',
      message: `${operationCount} operation(s) (maximum ${MAX_TRANSACTION_OPERATIONS}).`,
    });
  }
  if (BigInt(fee.perOperationStroops) < MIN_BASE_FEE_STROOPS) {
    checks.push({
      id: 'fee',
      label: 'Fee per operation',
      status: 'warn',
      message: `Fee is ${fee.totalStroops} stroops total, ${fee.perOperationStroops} stroops per operation, below the ${MIN_BASE_FEE_STROOPS}-stroop network minimum.`,
    });
  } else {
    checks.push({
      id: 'fee',
      label: 'Fee per operation',
      status: 'pass',
      message: `Fee is ${fee.totalStroops} stroops total, ${fee.perOperationStroops} stroops per operation.`,
    });
  }
  checks.push(timeBoundsCheck(timeBounds, nowSeconds));
  checks.push({
    id: 'memo',
    label: 'Memo',
    status: memo.valid ? 'pass' : 'fail',
    message: memo.valid
      ? `Memo type "${memo.type}" is valid${memo.value !== null ? `: ${memo.value}` : ''}.`
      : `Invalid memo: ${memo.reason}.`,
  });
  checks.push(
    signatureCheck(
      'signatures',
      'Signatures',
      signatures,
      'No decorated signatures; the envelope is unsigned.',
      'envelope',
    ),
  );
  if (feeBump) {
    checks.push(
      signatureCheck(
        'inner_signatures',
        'Inner signatures',
        feeBump.inner.signatures,
        'Inner transaction has no decorated signatures.',
        'inner',
      ),
    );
  }

  const summary: ValidationSummary = { pass: 0, warn: 0, fail: 0 };
  for (const check of checks) {
    summary[check.status] += 1;
  }

  return {
    envelopeType: feeBumpTx ? 'feeBump' : 'tx',
    source: inner.source,
    operationCount,
    operationTypes,
    fee,
    timeBounds,
    memo,
    signatures,
    feeBump,
    checks,
    summary,
    valid: summary.fail === 0,
  };
}

export interface ValidateOptions {
  network: string;
  strict?: boolean;
  json?: boolean;
}

export async function runValidateXdr(
  xdrString: string,
  options: ValidateOptions,
  command: Command,
): Promise<void> {
  try {
    const isCliOption = command.getOptionValueSource('network') === 'cli';
    const targetNetwork = isCliOption
      ? options.network
      : readConfig().network || options.network || 'testnet';
    const netConfig = resolveNetwork(targetNetwork);

    let report: ValidateReport;
    try {
      const transaction = TransactionBuilder.fromXDR(xdrString.trim(), netConfig.networkPassphrase);
      const validation = validateEnvelope(transaction);
      report = {
        network: netConfig.name,
        strict: Boolean(options.strict),
        ...validation,
        passed: validation.valid && (!options.strict || validation.summary.warn === 0),
      };
    } catch (error: unknown) {
      report = {
        network: netConfig.name,
        strict: Boolean(options.strict),
        valid: false,
        passed: false,
        envelopeType: null,
        source: null,
        operationCount: null,
        operationTypes: [],
        fee: null,
        timeBounds: null,
        memo: null,
        signatures: [],
        feeBump: null,
        checks: [
          {
            id: 'xdr_parse',
            label: 'XDR parsing',
            status: 'fail',
            message: `Malformed XDR: ${formatRedactedError(error)}`,
          },
        ],
        summary: { pass: 0, warn: 0, fail: 1 },
      };
    }

    if (options.json) {
      logSafe(JSON.stringify(report));
    } else {
      // Loaded here so `xdr decode`, `encode`, `fee-bump` and `verify-sig` never load cli-table3.
      const { renderTable } = await import('../ui/table.js');
      console.log(`Network: ${report.network}`);
      console.log(`Envelope type: ${report.envelopeType ?? 'unknown'}`);
      console.log(`Source: ${report.source ?? '-'}`);
      if (report.feeBump) {
        console.log(`Fee source: ${report.feeBump.feeSource}`);
      }
      console.log('');
      console.log(
        renderTable(
          ['Check', 'Status', 'Details'],
          report.checks.map((check) => [check.label, check.status.toUpperCase(), check.message]),
        ),
      );
      if (report.feeBump) {
        const { inner } = report.feeBump;
        console.log('\nInner transaction:');
        console.log(`  Source: ${inner.source}`);
        console.log(
          `  Fee: ${inner.fee.totalStroops} stroops total, ${inner.fee.perOperationStroops} stroops per operation`,
        );
        console.log(`  Operations: ${inner.operationCount} (${inner.operationTypes.join(', ')})`);
        console.log(
          `  Memo: ${inner.memo.type}${inner.memo.value !== null ? ` (${inner.memo.value})` : ''}`,
        );
        console.log(`  Signatures: ${inner.signatures.length}`);
      }
      const { pass, warn, fail } = report.summary;
      if (fail > 0) {
        console.log(`\n❌ Validation failed: ${fail} failed, ${warn} warning(s).`);
      } else if (warn > 0) {
        console.log(
          report.strict
            ? `\n❌ Validation failed in strict mode: ${warn} warning(s).`
            : `\n⚠️ Validation passed with ${warn} warning(s).`,
        );
      } else {
        console.log(`\n✅ Validation passed (${pass} checks).`);
      }
    }

    if (!report.passed) {
      process.exitCode = 1;
    }
  } catch (error: unknown) {
    process.exitCode = 1;
    const message = formatRedactedError(error);
    if (options.json) {
      errorSafe(JSON.stringify(sanitizeError({ error: message })));
    } else {
      errorSafe('❌ XDR validation error:', message);
    }
  }
}

export type LedgerChangeKind = 'created' | 'updated' | 'removed' | 'state' | 'restored';

export interface LedgerChangeReport {
  scope: string;
  operationIndex: number | null;
  type: LedgerChangeKind;
  entryType: string;
  key: string;
  lastModifiedLedgerSeq: number | null;
  data: unknown;
}

export interface MetaChangesSummary {
  total: number;
  created: number;
  updated: number;
  removed: number;
  state: number;
  restored: number;
}

export interface MetaChangesSection {
  summary: MetaChangesSummary;
  created: LedgerChangeReport[];
  updated: LedgerChangeReport[];
  removed: LedgerChangeReport[];
  state: LedgerChangeReport[];
  restored: LedgerChangeReport[];
}

export interface ContractEventReport {
  scope: string;
  stage: string | null;
  type: string;
  contractId: string | null;
  topics: unknown[];
  data: unknown;
}

export interface DiagnosticEventReport extends ContractEventReport {
  inSuccessfulContractCall: boolean;
}

export interface MetaOperationReport {
  index: number;
  changes: LedgerChangeReport[];
  events: ContractEventReport[];
}

export interface MetaReport {
  metaVersion: string;
  operationCount: number;
  changes: MetaChangesSection;
  operations: MetaOperationReport[];
  returnValue: unknown;
  returnValueXdr: string | null;
  events: ContractEventReport[];
  diagnosticEvents: DiagnosticEventReport[];
}

export interface OperationResultReport {
  index: number;
  code: string;
  operationType: string | null;
  resultCode: string;
  success: boolean;
  details: unknown;
}

export interface InnerTransactionResultReport {
  transactionHash: string;
  feeChargedStroops: string;
  transactionCode: string;
  operationResults: OperationResultReport[];
}

export interface TransactionResultReport {
  feeChargedStroops: string;
  transactionCode: string;
  success: boolean;
  operationResults: OperationResultReport[];
  inner: InnerTransactionResultReport | null;
}

export interface InspectMetaReport {
  meta: MetaReport | null;
  result: TransactionResultReport | null;
}

const LEDGER_CHANGE_NAMES: Record<xdr.LedgerEntryChange['type'], LedgerChangeKind> = {
  ledgerEntryCreated: 'created',
  ledgerEntryUpdated: 'updated',
  ledgerEntryRemoved: 'removed',
  ledgerEntryState: 'state',
  ledgerEntryRestored: 'restored',
};

const OPERATION_RESULT_FIELDS: Record<string, string> = {
  bumpSequence: 'bumpSeqResult',
};

function describeLedgerChange(
  change: xdr.LedgerEntryChange,
  scope: string,
  operationIndex: number | null,
): LedgerChangeReport {
  const type = LEDGER_CHANGE_NAMES[change.type];
  if (change.type === 'ledgerEntryRemoved') {
    const key = change.removed;
    return {
      scope,
      operationIndex,
      type,
      entryType: key.type,
      key: JSON.stringify(key.toJson()),
      lastModifiedLedgerSeq: null,
      data: key.toJson(),
    };
  }
  const entry = change.value;
  return {
    scope,
    operationIndex,
    type,
    entryType: entry.data.type,
    key: JSON.stringify(entry.data.toJson()),
    lastModifiedLedgerSeq: entry.lastModifiedLedgerSeq,
    data: entry.toJson(),
  };
}

function describeContractEvent(
  event: xdr.ContractEvent,
  scope: string,
  stage: string | null,
): ContractEventReport {
  const rawContractId = event.contractId?.value;
  const body = event.body.v0;
  return {
    scope,
    stage,
    type: event.type.name,
    contractId:
      rawContractId && rawContractId.length === 32
        ? StrKey.encodeContract(Buffer.from(rawContractId))
        : null,
    topics: body.topics.map((topic) => safeDecodeScVal(topic)),
    data: safeDecodeScVal(body.data),
  };
}

function describeDiagnosticEvent(event: xdr.DiagnosticEvent): DiagnosticEventReport {
  return {
    ...describeContractEvent(event.event, 'diagnostic', null),
    inSuccessfulContractCall: event.inSuccessfulContractCall,
  };
}

/** Decode a TransactionMeta XDR into ledger changes, Soroban values, and events. */
export function decodeTransactionMeta(meta: xdr.TransactionMeta): MetaReport {
  const changes: LedgerChangeReport[] = [];
  const operations: MetaOperationReport[] = [];
  const events: ContractEventReport[] = [];
  let diagnosticEvents: DiagnosticEventReport[] = [];
  let returnValue: unknown = null;
  let returnValueXdr: string | null = null;

  const addScopeChanges = (
    list: readonly xdr.LedgerEntryChange[],
    scope: string,
    operationIndex: number | null = null,
  ): LedgerChangeReport[] => {
    const reports = list.map((change) => describeLedgerChange(change, scope, operationIndex));
    changes.push(...reports);
    return reports;
  };

  const addOperation = (
    index: number,
    opChanges: readonly xdr.LedgerEntryChange[],
    opEvents: readonly xdr.ContractEvent[] = [],
  ): void => {
    const scope = `operation ${index}`;
    const changeReports = addScopeChanges(opChanges, scope, index);
    const eventReports = opEvents.map((event) => describeContractEvent(event, scope, null));
    events.push(...eventReports);
    operations.push({ index, changes: changeReports, events: eventReports });
  };

  switch (meta.type) {
    case 'operations':
      meta.operations.forEach((operation, index) => addOperation(index, operation.changes));
      break;
    case 'v1':
      addScopeChanges(meta.v1.txChanges, 'txChanges');
      meta.v1.operations.forEach((operation, index) => addOperation(index, operation.changes));
      break;
    case 'v2':
      addScopeChanges(meta.v2.txChangesBefore, 'txChangesBefore');
      meta.v2.operations.forEach((operation, index) => addOperation(index, operation.changes));
      addScopeChanges(meta.v2.txChangesAfter, 'txChangesAfter');
      break;
    case 'v3': {
      addScopeChanges(meta.v3.txChangesBefore, 'txChangesBefore');
      meta.v3.operations.forEach((operation, index) => addOperation(index, operation.changes));
      addScopeChanges(meta.v3.txChangesAfter, 'txChangesAfter');
      const soroban = meta.v3.sorobanMeta;
      if (soroban) {
        returnValue = safeDecodeScVal(soroban.returnValue);
        returnValueXdr = soroban.returnValue.toXDR('base64');
        events.push(
          ...soroban.events.map((event) => describeContractEvent(event, 'sorobanMeta', null)),
        );
        diagnosticEvents = soroban.diagnosticEvents.map((event) => describeDiagnosticEvent(event));
      }
      break;
    }
    case 'v4': {
      addScopeChanges(meta.v4.txChangesBefore, 'txChangesBefore');
      meta.v4.operations.forEach((operation, index) =>
        addOperation(index, operation.changes, operation.events),
      );
      addScopeChanges(meta.v4.txChangesAfter, 'txChangesAfter');
      const soroban = meta.v4.sorobanMeta;
      if (soroban?.returnValue) {
        returnValue = safeDecodeScVal(soroban.returnValue);
        returnValueXdr = soroban.returnValue.toXDR('base64');
      }
      events.push(
        ...meta.v4.events.map((txEvent) =>
          describeContractEvent(txEvent.event, 'transaction', txEvent.stage.name),
        ),
      );
      diagnosticEvents = meta.v4.diagnosticEvents.map((event) => describeDiagnosticEvent(event));
      break;
    }
  }

  const grouped: Record<LedgerChangeKind, LedgerChangeReport[]> = {
    created: [],
    updated: [],
    removed: [],
    state: [],
    restored: [],
  };
  for (const change of changes) {
    grouped[change.type].push(change);
  }
  const summary: MetaChangesSummary = {
    total: changes.length,
    created: grouped.created.length,
    updated: grouped.updated.length,
    removed: grouped.removed.length,
    state: grouped.state.length,
    restored: grouped.restored.length,
  };

  return {
    metaVersion: meta.type,
    operationCount: operations.length,
    changes: { summary, ...grouped },
    operations,
    returnValue,
    returnValueXdr,
    events,
    diagnosticEvents,
  };
}

function operationResultCode(tr: xdr.OperationResultTr): string {
  const field = OPERATION_RESULT_FIELDS[tr.type] ?? `${tr.type}Result`;
  const result = (tr as unknown as Record<string, { type: string }>)[field];
  return result.type;
}

function describeOperationResult(
  result: xdr.OperationResult,
  index: number,
): OperationResultReport {
  if (result.type !== 'opInner') {
    return {
      index,
      code: result.type,
      operationType: null,
      resultCode: result.type,
      success: false,
      details: null,
    };
  }
  const tr = result.tr;
  const resultCode = operationResultCode(tr);
  return {
    index,
    code: result.type,
    operationType: tr.type,
    resultCode,
    success: resultCode.endsWith('Success'),
    details: tr.toJson(),
  };
}

function describeOperationResults(
  results: readonly xdr.OperationResult[],
): OperationResultReport[] {
  return results.map((result, index) => describeOperationResult(result, index));
}

function resultOperations(result: unknown): readonly xdr.OperationResult[] {
  const container = result as { results?: readonly xdr.OperationResult[] };
  return container.results ?? [];
}

function decodeInnerResult(pair: xdr.InnerTransactionResultPair): InnerTransactionResultReport {
  const result = pair.result.result;
  return {
    transactionHash: pair.transactionHash.toXDR('hex'),
    feeChargedStroops: pair.result.feeCharged.toString(),
    transactionCode: result.type,
    operationResults: describeOperationResults(resultOperations(result)),
  };
}

/** Decode a TransactionResult XDR into fee, status, and per-operation result codes. */
export function decodeTransactionResult(
  transactionResult: xdr.TransactionResult,
): TransactionResultReport {
  const result = transactionResult.result;
  const isFeeBump =
    result.type === 'txFeeBumpInnerSuccess' || result.type === 'txFeeBumpInnerFailed';
  const inner = isFeeBump ? decodeInnerResult(result.innerResultPair) : null;
  return {
    feeChargedStroops: transactionResult.feeCharged.toString(),
    transactionCode: result.type,
    success: result.type === 'txSuccess' || result.type === 'txFeeBumpInnerSuccess',
    operationResults: describeOperationResults(resultOperations(result)),
    inner,
  };
}

function formatInlineValue(value: unknown): string {
  if (value === undefined || value === null) return 'void';
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return `0x${Buffer.from(value).toString('hex')}`;
  }
  if (typeof value === 'string') return value;
  return formatJsonSafe(value, 0);
}

type RenderTable = (head: string[], rows: string[][]) => string;

function renderOperationResultsTable(
  results: readonly OperationResultReport[],
  renderTable: RenderTable,
): string {
  return renderTable(
    ['#', 'Operation', 'Result', 'Success'],
    results.map((entry) => [
      String(entry.index),
      entry.operationType ?? '-',
      entry.resultCode,
      entry.success ? 'yes' : 'no',
    ]),
  );
}

function formatMetaReport(meta: MetaReport, renderTable: RenderTable): string {
  const lines: string[] = [
    `TransactionMeta (${meta.metaVersion})`,
    `Operations: ${meta.operationCount}`,
  ];
  const summary = meta.changes.summary;
  lines.push(
    `Ledger changes: ${summary.total} total (created ${summary.created}, updated ${summary.updated}, removed ${summary.removed}, state ${summary.state}, restored ${summary.restored})`,
  );
  const changeRows: string[][] = [];
  for (const entry of [
    ...meta.changes.created,
    ...meta.changes.updated,
    ...meta.changes.removed,
    ...meta.changes.state,
    ...meta.changes.restored,
  ]) {
    changeRows.push([
      entry.scope,
      entry.type,
      entry.entryType,
      entry.lastModifiedLedgerSeq === null ? '-' : String(entry.lastModifiedLedgerSeq),
    ]);
  }
  if (changeRows.length > 0) {
    lines.push('');
    lines.push(renderTable(['Scope', 'Change', 'Entry type', 'Ledger'], changeRows));
  }
  if (meta.returnValueXdr !== null) {
    lines.push('');
    lines.push(`Return value: ${formatInlineValue(meta.returnValue)}`);
    lines.push(`Return value XDR: ${meta.returnValueXdr}`);
  }
  lines.push(`Contract events: ${meta.events.length}`);
  if (meta.events.length > 0) {
    lines.push(
      renderTable(
        ['Scope', 'Stage', 'Type', 'Contract', 'Topics', 'Data'],
        meta.events.map((event) => [
          event.scope,
          event.stage ?? '-',
          event.type,
          event.contractId ?? '-',
          event.topics.map((topic) => formatInlineValue(topic)).join(', '),
          formatInlineValue(event.data),
        ]),
      ),
    );
  }
  lines.push(`Diagnostic events: ${meta.diagnosticEvents.length}`);
  if (meta.diagnosticEvents.length > 0) {
    lines.push(
      renderTable(
        ['Type', 'Contract', 'Successful call', 'Topics', 'Data'],
        meta.diagnosticEvents.map((event) => [
          event.type,
          event.contractId ?? '-',
          event.inSuccessfulContractCall ? 'yes' : 'no',
          event.topics.map((topic) => formatInlineValue(topic)).join(', '),
          formatInlineValue(event.data),
        ]),
      ),
    );
  }
  return lines.join('\n');
}

function formatResultReport(result: TransactionResultReport, renderTable: RenderTable): string {
  const lines: string[] = [
    'TransactionResult',
    `Transaction code: ${result.transactionCode} (${result.success ? 'success' : 'failed'})`,
    `Fee charged: ${result.feeChargedStroops} stroops`,
    `Operation results: ${result.operationResults.length}`,
  ];
  if (result.operationResults.length > 0) {
    lines.push(renderOperationResultsTable(result.operationResults, renderTable));
  }
  if (result.inner) {
    lines.push('');
    lines.push('Inner transaction result:');
    lines.push(`  Transaction hash: ${result.inner.transactionHash}`);
    lines.push(`  Transaction code: ${result.inner.transactionCode}`);
    lines.push(`  Fee charged: ${result.inner.feeChargedStroops} stroops`);
    lines.push(`  Operation results: ${result.inner.operationResults.length}`);
    if (result.inner.operationResults.length > 0) {
      lines.push(renderOperationResultsTable(result.inner.operationResults, renderTable));
    }
  }
  return lines.join('\n');
}

export interface InspectMetaOptions {
  result?: string;
  json?: boolean;
}

export async function runInspectMeta(
  xdrArg: string | undefined,
  options: InspectMetaOptions,
): Promise<void> {
  try {
    if (xdrArg === undefined && options.result === undefined) {
      throw new InputError('Provide a TransactionMeta XDR string or --result <resultXdr>.');
    }
    const report: InspectMetaReport = { meta: null, result: null };
    if (xdrArg !== undefined) {
      const meta = xdr.TransactionMeta.fromXDR(xdrArg.trim(), 'base64');
      report.meta = decodeTransactionMeta(meta);
    }
    if (options.result !== undefined) {
      const result = xdr.TransactionResult.fromXDR(options.result.trim(), 'base64');
      report.result = decodeTransactionResult(result);
    }

    if (options.json) {
      logSafe(formatJsonSafe(report));
    } else {
      // Loaded here so the other `xdr` subcommands never load cli-table3.
      const { renderTable } = await import('../ui/table.js');
      if (report.meta) {
        console.log(formatMetaReport(report.meta, renderTable));
      }
      if (report.result) {
        console.log(formatResultReport(report.result, renderTable));
      }
    }
  } catch (error: unknown) {
    process.exitCode = 1;
    const message = formatRedactedError(error);
    if (options.json) {
      errorSafe(JSON.stringify(sanitizeError({ error: message })));
    } else {
      errorSafe('❌ XDR inspect-meta error:', message);
    }
  }
}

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

export interface FeeBumpOptions {
  feeSource: string;
  maxFee: string;
  network: string;
  signEnv?: string;
  json?: boolean;
}

export function runFeeBump(innerXdr: string, options: FeeBumpOptions, command: Command): void {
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
}

export interface HashOptions {
  network: string;
  networkPassphrase?: string;
  signatureBase?: boolean;
  json?: boolean;
}

export async function runHashXdr(xdrArg: string | undefined, options: HashOptions): Promise<void> {
  let xdrInput: string;
  try {
    xdrInput = await readTextInput({ positional: xdrArg });
  } catch (error: unknown) {
    errorSafe('❌ Input error:', formatRedactedError(error));
    process.exitCode = 1;
    return;
  }

  try {
    const network = resolveNetwork(options.network);
    const networkPassphrase = options.networkPassphrase ?? network.networkPassphrase;
    if (networkPassphrase.length === 0) {
      throw new Error('Network passphrase must not be empty.');
    }

    const transaction = TransactionBuilder.fromXDR(xdrInput, networkPassphrase);
    const hashBytes = transaction.hash();
    const result = {
      hash: Buffer.from(hashBytes).toString('hex'),
      preAuthTxSigner: StrKey.encodePreAuthTx(hashBytes),
      ...(options.signatureBase
        ? { signatureBase: Buffer.from(transaction.signatureBase()).toString('hex') }
        : {}),
    };

    if (options.json) {
      logSafe(JSON.stringify(result));
      return;
    }

    logSafe('Transaction hash: ' + result.hash);
    logSafe('Pre-auth transaction signer: ' + result.preAuthTxSigner);
    if (result.signatureBase !== undefined) {
      logSafe('Signature base: ' + result.signatureBase);
    }
  } catch (error: unknown) {
    errorSafe('Failed to compute transaction hash:', formatRedactedError(error));
    process.exitCode = 1;
  }
}

export interface Sep7Options {
  fromXdr?: string;
  parse?: string;
  callback?: string;
  msg?: string;
  originDomain?: string;
  networkPassphrase?: string;
  signingKeyFile?: string;
  verifyKey?: string;
  json?: boolean;
}

async function renderSep7Table(
  result: ReturnType<typeof buildSep7TransactionUri> | ReturnType<typeof parseSep7Uri>,
): Promise<string> {
  // Loaded here so the other `xdr` subcommands never load cli-table3.
  const { default: Table } = await import('cli-table3');
  const table = new Table({ head: ['Field', 'Value'], style: { head: ['cyan'] } });
  table.push(
    ['Operation', result.operation],
    ['URI', result.uri],
    ['Parameters', JSON.stringify(result.parameters)],
  );
  if (result.transaction !== null) {
    table.push(
      ['Embedded XDR type', result.transaction.type],
      ['Transaction hash', result.transaction.hash],
      ['Source', result.transaction.source],
      ['Sequence', result.transaction.sequence],
      ['Fee (stroops)', result.transaction.fee],
      [
        'Operations',
        result.transaction.operationCount + ': ' + result.transaction.operationTypes.join(', '),
      ],
    );
  }
  if (result.signature !== null) {
    table.push(
      ['Signature present', String(result.signature.present)],
      [
        'Signature verified',
        result.signature.verified === null ? 'not checked' : String(result.signature.verified),
      ],
      ['Signing public key', result.signature.publicKey ?? 'not supplied'],
    );
  }
  if (result.warnings.length > 0) {
    table.push(['Warnings', result.warnings.join('\n')]);
  }
  return table.toString();
}

export async function runSep7Xdr(options: Sep7Options): Promise<void> {
  try {
    if ((options.fromXdr === undefined) === (options.parse === undefined)) {
      throw new Error('Provide exactly one of --from-xdr or --parse.');
    }

    let result: ReturnType<typeof buildSep7TransactionUri> | ReturnType<typeof parseSep7Uri>;
    if (options.fromXdr !== undefined) {
      if (options.verifyKey !== undefined) {
        throw new Error('--verify-key can only be used with --parse.');
      }

      const environmentSecret = process.env.LOOM_SEP7_SIGNING_SECRET;
      if (options.signingKeyFile !== undefined && environmentSecret !== undefined) {
        throw new Error('Use either --signing-key-file or LOOM_SEP7_SIGNING_SECRET, not both.');
      }
      let signingSecret: string | undefined;
      if (options.signingKeyFile !== undefined) {
        signingSecret = (await readFile(options.signingKeyFile, 'utf8')).trim();
        if (!signingSecret) throw new Error('Signing key file is empty.');
      } else if (environmentSecret !== undefined) {
        signingSecret = environmentSecret.trim();
        if (!signingSecret) throw new Error('LOOM_SEP7_SIGNING_SECRET is empty.');
      }

      if (options.originDomain !== undefined && signingSecret === undefined) {
        throw new Error('Signed URIs require a key file or LOOM_SEP7_SIGNING_SECRET.');
      }
      if (signingSecret !== undefined && options.originDomain === undefined) {
        throw new Error('A signing key requires --origin-domain.');
      }

      result = buildSep7TransactionUri(options.fromXdr, {
        callback: options.callback,
        msg: options.msg,
        originDomain: options.originDomain,
        networkPassphrase: options.networkPassphrase,
        signingSecret,
      });
    } else {
      if (
        options.callback !== undefined ||
        options.msg !== undefined ||
        options.originDomain !== undefined ||
        options.networkPassphrase !== undefined ||
        options.signingKeyFile !== undefined
      ) {
        throw new Error('Generation options can only be used with --from-xdr.');
      }
      result = parseSep7Uri(options.parse!, { verifyPublicKey: options.verifyKey });
    }

    if (options.json) {
      logSafe(JSON.stringify(result));
    } else {
      logSafe(await renderSep7Table(result));
    }
  } catch (error: unknown) {
    const message = formatRedactedError(error);
    const inputError = message === 'Provide exactly one of --from-xdr or --parse.';
    errorSafe(inputError ? '❌ SEP-0007 input error:' : 'Failed to process SEP-0007 URI:', message);
    process.exitCode = 1;
  }
}

export interface DiffCommandOptions {
  json?: boolean;
  ignoreSignatures?: boolean;
  exitCode?: boolean;
}

function formatDiffValue(value: JsonValue | undefined): string {
  return JSON.stringify(value);
}

function formatDiffEntry(entry: DiffEntry): string {
  const path = entry.path === '' ? '(root)' : entry.path;
  const flag = entry.risk === undefined ? '  ' : '⚠ ';
  const tag = entry.risk === undefined ? '' : ` [HIGH-RISK: ${entry.risk}]`;
  if (entry.kind === 'added') return `${flag}+ ${path}: ${formatDiffValue(entry.after)}${tag}`;
  if (entry.kind === 'removed') return `${flag}- ${path}: ${formatDiffValue(entry.before)}${tag}`;
  return `${flag}~ ${path}: ${formatDiffValue(entry.before)} -> ${formatDiffValue(entry.after)}${tag}`;
}

export function runDiffXdr(xdrA: string, xdrB: string, options: DiffCommandOptions): void {
  let result: DiffResult;
  try {
    result = diffEnvelopes(xdrA, xdrB, { ignoreSignatures: options.ignoreSignatures });
  } catch (error: unknown) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    errorSafe('Failed to decode XDR as TransactionEnvelope:', message);
    process.exitCode = 1;
    return;
  }

  if (options.json) {
    logSafe(JSON.stringify(result));
  } else if (result.identical) {
    logSafe('No differences found.');
  } else {
    logSafe(`${result.differences.length} difference(s) found:`);
    for (const entry of result.differences) logSafe(formatDiffEntry(entry));
  }

  if (options.exitCode && !result.identical) process.exitCode = 1;
}

export interface SanitizeCommandOptions {
  redactMemos?: boolean;
  redactSignatures?: boolean;
  anonymizeAccounts?: boolean;
  json?: boolean;
  out?: string;
}

/**
 * With no redaction flag, memos and signatures are redacted: the command
 * exists to make a transaction safe to share, so the safe set is the default.
 * Naming any flag selects exactly the categories named.
 */
export function resolveSanitizeOptions(options: SanitizeCommandOptions): SanitizeOptions {
  const anyFlag = Boolean(
    options.redactMemos || options.redactSignatures || options.anonymizeAccounts,
  );
  return {
    redactMemos: anyFlag ? Boolean(options.redactMemos) : true,
    redactSignatures: anyFlag ? Boolean(options.redactSignatures) : true,
    anonymizeAccounts: Boolean(options.anonymizeAccounts),
  };
}

export function runSanitizeXdr(xdrString: string, options: SanitizeCommandOptions): void {
  try {
    const report = sanitizeEnvelope(xdrString, resolveSanitizeOptions(options));
    const text = JSON.stringify(report, null, options.json ? undefined : 2);
    if (options.out) {
      writeFileSync(options.out, `${text}\n`, 'utf8');
      errorSafe(`Sanitized report written to ${options.out}`);
      return;
    }
    logSafe(text);
  } catch (error: unknown) {
    process.exitCode = 1;
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    if (options.json) {
      errorSafe(JSON.stringify(sanitizeError({ error: message })));
    } else {
      errorSafe('❌ Sanitize error:', message);
    }
  }
}
