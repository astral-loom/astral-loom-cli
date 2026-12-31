import {
  Address,
  Asset,
  FeeBumpTransaction,
  Networks,
  SignerKey,
  StrKey,
  Transaction,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';

export interface SanitizeOptions {
  /** Replace memo values (the memo type is kept). */
  redactMemos: boolean;
  /** Replace signature and hint bytes (the signature count is kept). */
  redactSignatures: boolean;
  /** Replace G... / M... account keys with deterministic pseudonyms. */
  anonymizeAccounts: boolean;
}

export type SanitizedValue = unknown;

export interface SanitizedTransaction {
  source: string;
  fee: string;
  sequence: string;
  memo: { type: string; value?: SanitizedValue };
  preconditions: Record<string, SanitizedValue>;
  operations: Array<Record<string, SanitizedValue>>;
  sorobanData: SanitizedValue | null;
}

export interface SanitizedReport {
  envelopeType: 'transaction' | 'feeBump';
  redaction: SanitizeOptions;
  /** Distinct account keys replaced by a pseudonym (0 unless anonymizing). */
  anonymizedAccounts: number;
  transaction: SanitizedTransaction;
  signatures: SanitizedValue;
  feeBump?: { feeSource: string; fee: string; signatures: SanitizedValue };
}

/**
 * Hands out stable pseudonyms in order of first appearance, so one account
 * always maps to the same `G_REDACTED_n` and relationships stay debuggable.
 */
export class Pseudonymizer {
  private readonly names = new Map<string, string>();
  private readonly counters = { G: 0, M: 0 };

  constructor(private readonly enabled: boolean) {}

  get count(): number {
    return this.names.size;
  }

  account(value: string): string {
    if (!this.enabled) return value;
    const kind = StrKey.isValidMed25519PublicKey(value)
      ? 'M'
      : StrKey.isValidEd25519PublicKey(value)
        ? 'G'
        : undefined;
    if (!kind) return value;
    const existing = this.names.get(value);
    if (existing) return existing;
    this.counters[kind] += 1;
    const name = `${kind}_REDACTED_${this.counters[kind]}`;
    this.names.set(value, name);
    return name;
  }
}

function isBigNumberLike(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { isBigNumber?: boolean }).isBigNumber === true
  );
}

function isXdrObject(value: unknown): boolean {
  return (
    typeof value === 'object' && value !== null && ('toXDR' in value || 'toXdrObject' in value)
  );
}

/** Recursively copies a value, dropping raw bytes and replacing account keys. */
export function scrub(value: unknown, names: Pseudonymizer): SanitizedValue {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return names.account(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (isBigNumberLike(value)) return String(value);
  if (value instanceof Uint8Array) return `<bytes:${value.length}>`;
  if (value instanceof Asset) {
    return value.isNative()
      ? { type: 'native' }
      : { code: value.getCode(), issuer: names.account(value.getIssuer() ?? '') };
  }
  if (Array.isArray(value)) return value.map((item) => scrub(item, names));
  if (isXdrObject(value)) return `<xdr:${(value as object).constructor.name}>`;
  const out: Record<string, SanitizedValue> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = scrub(item, names);
  }
  return out;
}

/** The few `xdr.HostFunction` members the sanitizer reads (it is an XDR union). */
interface HostFunctionLike {
  type: string;
  invokeContract?: {
    contractAddress: xdr.ScAddress;
    functionName: { toString(): string };
    args: Array<{ type: string }>;
  };
  wasm?: { length: number };
}

function isHostFunction(value: unknown): value is HostFunctionLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { type?: unknown }).type === 'string' &&
    (value as { type: string }).type.startsWith('hostFunctionType')
  );
}

function describeHostFunction(func: HostFunctionLike): SanitizedValue {
  if (func.type === 'hostFunctionTypeInvokeContract' && func.invokeContract) {
    const invoke = func.invokeContract;
    return {
      type: 'invokeContract',
      contract: Address.fromScAddress(invoke.contractAddress).toString(),
      function: invoke.functionName.toString(),
      // Argument values can hold customer data, so only their types are kept.
      args: invoke.args.map((arg) => arg.type),
    };
  }
  if (func.type === 'hostFunctionTypeUploadContractWasm' && func.wasm) {
    return { type: 'uploadWasm', wasmBytes: func.wasm.length };
  }
  return { type: func.type.replace('hostFunctionType', '') };
}

function describeOperation(
  op: Record<string, unknown>,
  index: number,
  names: Pseudonymizer,
): Record<string, SanitizedValue> {
  const out: Record<string, SanitizedValue> = { index };
  for (const [key, item] of Object.entries(op)) {
    if (key === 'func' && isHostFunction(item)) {
      out.func = describeHostFunction(item);
    } else if (key === 'auth' && Array.isArray(item)) {
      // Authorization entries carry addresses and signatures: keep only the count.
      out.authEntries = item.length;
    } else if (key === 'value' && op.type === 'manageData') {
      out.value = item instanceof Uint8Array ? `<bytes:${item.length}>` : item;
    } else {
      out[key] = scrub(item, names);
    }
  }
  return out;
}

function describeSorobanData(tx: Transaction): SanitizedValue | null {
  const envelope = tx.toEnvelope();
  if (envelope.type !== 'envelopeTypeTx') return null;
  const ext = envelope.v1.tx.ext;
  if (ext.type !== 'sorobanData') return null;
  const data = ext.sorobanData;
  const { resources } = data;
  return {
    instructions: resources.instructions,
    readBytes: resources.diskReadBytes,
    writeBytes: resources.writeBytes,
    resourceFee: data.resourceFee.toString(),
    readOnlyEntries: resources.footprint.readOnly.length,
    readWriteEntries: resources.footprint.readWrite.length,
  };
}

function describeSignatures(
  signatures: xdr.DecoratedSignature[],
  options: SanitizeOptions,
): SanitizedValue {
  if (options.redactSignatures) return { count: signatures.length, redacted: true };
  return {
    count: signatures.length,
    redacted: false,
    items: signatures.map((s) => ({
      hint: Buffer.from(s.hint.toBytes()).toString('hex'),
      signature: Buffer.from(s.signature.toBytes()).toString('base64'),
    })),
  };
}

function memoValue(type: string, value: unknown): SanitizedValue {
  if (value instanceof Uint8Array) {
    const bytes = Buffer.from(value);
    return type === 'text' ? bytes.toString('utf8') : bytes.toString('hex');
  }
  return value === null || value === undefined ? value : String(value);
}

function describeTransaction(
  tx: Transaction,
  options: SanitizeOptions,
  names: Pseudonymizer,
): SanitizedTransaction {
  // The source goes first so it always gets the lowest pseudonym number.
  const source = names.account(tx.source);
  const preconditions: Record<string, SanitizedValue> = {};
  const candidates: Array<[string, unknown]> = [
    ['timeBounds', tx.timeBounds],
    ['ledgerBounds', tx.ledgerBounds],
    ['minAccountSequence', tx.minAccountSequence],
    ['minAccountSequenceAge', tx.minAccountSequenceAge],
    ['minAccountSequenceLedgerGap', tx.minAccountSequenceLedgerGap],
    [
      'extraSigners',
      tx.extraSigners?.map((signer) =>
        typeof signer === 'string' ? signer : SignerKey.encodeSignerKey(signer),
      ),
    ],
  ];
  for (const [key, value] of candidates) {
    if (value !== undefined && value !== null) preconditions[key] = scrub(value, names);
  }

  const memo: SanitizedTransaction['memo'] = { type: tx.memo.type };
  if (tx.memo.type !== 'none') {
    memo.value = options.redactMemos ? '<redacted>' : memoValue(tx.memo.type, tx.memo.value);
  }

  return {
    source,
    fee: tx.fee,
    sequence: tx.sequence,
    memo,
    preconditions,
    operations: (tx.operations as unknown as Array<Record<string, unknown>>).map((op, index) =>
      describeOperation(op, index, names),
    ),
    sorobanData: describeSorobanData(tx),
  };
}

/**
 * Decodes a base64 transaction envelope and returns a report that is safe to
 * paste into a bug report: structural debugging data (operation types, asset
 * codes, fees, preconditions, Soroban resource bounds) is kept while memos,
 * signatures and, optionally, account keys are replaced.
 *
 * @throws if `xdrString` is not a valid transaction envelope.
 */
export function sanitizeEnvelope(xdrString: string, options: SanitizeOptions): SanitizedReport {
  let parsed: Transaction | FeeBumpTransaction;
  try {
    parsed = TransactionBuilder.fromXDR(xdrString.trim(), Networks.PUBLIC);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid transaction envelope XDR: ${reason}`, { cause: error });
  }

  const names = new Pseudonymizer(options.anonymizeAccounts);
  if (parsed instanceof FeeBumpTransaction) {
    const feeSource = names.account(parsed.feeSource);
    const transaction = describeTransaction(parsed.innerTransaction, options, names);
    return {
      envelopeType: 'feeBump',
      redaction: options,
      anonymizedAccounts: names.count,
      transaction,
      signatures: describeSignatures(parsed.innerTransaction.signatures, options),
      feeBump: {
        feeSource,
        fee: parsed.fee,
        signatures: describeSignatures(parsed.signatures, options),
      },
    };
  }

  const transaction = describeTransaction(parsed, options, names);
  return {
    envelopeType: 'transaction',
    redaction: options,
    anonymizedAccounts: names.count,
    transaction,
    signatures: describeSignatures(parsed.signatures, options),
  };
}
