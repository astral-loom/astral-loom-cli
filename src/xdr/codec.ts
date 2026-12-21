import { xdr } from '@stellar/stellar-sdk';

/** XDR types supported by `loom xdr decode` and `loom xdr encode`. */
export const SUPPORTED_XDR_TYPES = [
  'TransactionEnvelope',
  'ScVal',
  'LedgerKey',
  'Memo',
  'Asset',
] as const;

export type SupportedXdrType = (typeof SUPPORTED_XDR_TYPES)[number];

/** Default XDR type when `--type` is omitted. */
export const DEFAULT_XDR_TYPE: SupportedXdrType = 'TransactionEnvelope';

export class XdrCodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'XdrCodecError';
  }
}

export interface EncodeXdrResult {
  type: SupportedXdrType;
  xdr: string;
  byteLength: number;
}

export interface DecodeXdrResult {
  type: SupportedXdrType;
  value: xdr.JsonValue;
}

interface IntrospectableFieldArm {
  readonly kind: 'field';
  readonly name: string;
  readonly schema: IntrospectableSchema;
}

interface IntrospectableUnionCase {
  readonly name: string;
  readonly discriminant: unknown;
  readonly arm: IntrospectableFieldArm | IntrospectableSchema;
}

interface IntrospectableSchema {
  readonly kind: string;
  readonly name?: string;
  readonly memberPrefix?: string;
  readonly nameByValue?: ReadonlyMap<unknown, string>;
  readonly getSchema?: () => IntrospectableSchema;
  readonly element?: IntrospectableSchema;
  readonly entries?: ReadonlyArray<readonly [string, IntrospectableSchema]>;
  readonly switchOn?: IntrospectableSchema;
  readonly cases?: ReadonlyArray<IntrospectableUnionCase>;
}

interface XdrTypeCodec {
  readonly schema: IntrospectableSchema;
  fromJson(json: xdr.JsonValue): xdr.XdrValue;
  fromXdr(input: string, format: 'base64'): xdr.XdrValue;
}

interface BigIntSpec {
  readonly signed: boolean;
  readonly bits: number;
  readonly label: string;
}

const XDR_CODECS: Record<SupportedXdrType, XdrTypeCodec> = {
  TransactionEnvelope: xdr.TransactionEnvelope as unknown as XdrTypeCodec,
  ScVal: xdr.ScVal as unknown as XdrTypeCodec,
  LedgerKey: xdr.LedgerKey as unknown as XdrTypeCodec,
  Memo: xdr.Memo as unknown as XdrTypeCodec,
  Asset: xdr.Asset as unknown as XdrTypeCodec,
};

const BIGINT_NAMED_SPECS: Record<string, BigIntSpec> = {
  Int128Parts: { signed: true, bits: 128, label: 'int128' },
  Uint128Parts: { signed: false, bits: 128, label: 'uint128' },
  Int256Parts: { signed: true, bits: 256, label: 'int256' },
  Uint256Parts: { signed: false, bits: 256, label: 'uint256' },
};

const INT64_SPEC: BigIntSpec = { signed: true, bits: 64, label: 'int64' };
const UINT64_SPEC: BigIntSpec = { signed: false, bits: 64, label: 'uint64' };

/**
 * Schemas whose SEP-0051 JSON representation is a string (StrKey or escaped asset code)
 * rather than their underlying XDR struct/union shape.
 */
const STRING_OVERRIDE_NAMES = new Set([
  'PublicKey',
  'MuxedAccount',
  'MuxedEd25519Account',
  'MuxedAccountMed25519',
  'MuxedContract',
  'SignerKey',
  'SignerKeyEd25519SignedPayload',
  'ScAddress',
  'ClaimableBalanceId',
  'PoolId',
  'ContractId',
  'AssetCode4',
  'AssetCode12',
  'AssetCode',
]);

const DECIMAL_INTEGER_PATTERN = /^[+-]?\d+$/;
const LOG10_OF_2 = 0.30103;
const UNION_CASE_CACHE = new WeakMap<
  IntrospectableSchema,
  ReadonlyMap<string, IntrospectableUnionCase>
>();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toSnakeCase(input: string): string {
  return input
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}

function describeValueType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFieldArm(
  arm: IntrospectableFieldArm | IntrospectableSchema,
): arm is IntrospectableFieldArm {
  return 'schema' in arm;
}

function unwrapSchema(schema: IntrospectableSchema): IntrospectableSchema {
  let current = schema;
  while (current.kind === 'lazy' && current.getSchema) {
    current = current.getSchema();
  }
  return current;
}

function getBigIntSpec(schema: IntrospectableSchema): BigIntSpec | undefined {
  if (schema.kind === 'int64') return INT64_SPEC;
  if (schema.kind === 'uint64') return UINT64_SPEC;
  if (schema.name !== undefined && Object.hasOwn(BIGINT_NAMED_SPECS, schema.name)) {
    return BIGINT_NAMED_SPECS[schema.name];
  }
  return undefined;
}

function getUnionCaseMap(
  schema: IntrospectableSchema,
): ReadonlyMap<string, IntrospectableUnionCase> {
  const cached = UNION_CASE_CACHE.get(schema);
  if (cached) return cached;

  const map = new Map<string, IntrospectableUnionCase>();
  const switchOn = schema.switchOn;
  const cases = schema.cases ?? [];

  if (switchOn?.kind === 'enum' && switchOn.nameByValue) {
    const prefix = switchOn.memberPrefix;
    for (const unionCase of cases) {
      const member = switchOn.nameByValue.get(unionCase.discriminant) ?? unionCase.name;
      const stripped = prefix && member.startsWith(prefix) ? member.slice(prefix.length) : member;
      map.set(toSnakeCase(stripped), unionCase);
    }
  } else {
    for (const unionCase of cases) {
      map.set(`v${String(unionCase.discriminant)}`, unionCase);
    }
  }

  UNION_CASE_CACHE.set(schema, map);
  return map;
}

/**
 * Validate and normalize a 64/128/256-bit integer value into a canonical
 * base-10 string without ever passing large values through IEEE-754 floats.
 */
function normalizeBigIntValue(value: unknown, spec: BigIntSpec, path: string): string {
  const { signed, bits, label } = spec;
  let parsed: bigint;

  if (typeof value === 'bigint') {
    parsed = value;
  } else if (typeof value === 'number') {
    if (!Number.isInteger(value)) {
      throw new XdrCodecError(
        `Invalid ${label} at "${path}": expected an integer or decimal string, got ${String(value)}.`,
      );
    }
    if (!Number.isSafeInteger(value)) {
      throw new XdrCodecError(
        `Invalid ${label} at "${path}": integer exceeds JavaScript safe precision; pass large integers as decimal strings.`,
      );
    }
    parsed = BigInt(value);
  } else if (typeof value === 'string') {
    const maxDigits = Math.ceil(bits * LOG10_OF_2) + 2;
    if (value.length > maxDigits) {
      throw new XdrCodecError(
        `Invalid ${label} at "${path}": decimal string length ${value.length} exceeds the ${maxDigits}-character limit for a ${bits}-bit integer.`,
      );
    }
    if (!DECIMAL_INTEGER_PATTERN.test(value)) {
      throw new XdrCodecError(
        `Invalid ${label} at "${path}": "${value}" is not a valid base-10 integer string.`,
      );
    }
    parsed = BigInt(value);
  } else {
    throw new XdrCodecError(
      `Invalid ${label} at "${path}": expected a decimal integer string or safe integer, got ${describeValueType(value)}.`,
    );
  }

  const min = signed ? -(1n << BigInt(bits - 1)) : 0n;
  const max = signed ? (1n << BigInt(bits - 1)) - 1n : (1n << BigInt(bits)) - 1n;
  if (parsed < min || parsed > max) {
    throw new XdrCodecError(
      `Invalid ${label} at "${path}": value ${parsed.toString()} is out of range [${min.toString()}, ${max.toString()}].`,
    );
  }

  return parsed.toString();
}

function normalizeForSchema(
  value: unknown,
  rawSchema: IntrospectableSchema,
  path: string,
): xdr.JsonValue {
  const schema = unwrapSchema(rawSchema);

  const bigIntSpec = getBigIntSpec(schema);
  if (bigIntSpec) {
    return normalizeBigIntValue(value, bigIntSpec, path);
  }

  if (schema.name !== undefined && STRING_OVERRIDE_NAMES.has(schema.name)) {
    if (schema.name === 'AssetCode4' && (typeof value !== 'string' || value.length === 0)) {
      throw new XdrCodecError(
        `Invalid asset_code at "${path}": expected a non-empty 1-4 character asset code.`,
      );
    }
    return value as xdr.JsonValue;
  }

  if (schema.kind === 'option') {
    if (value === null || value === undefined) return null;
    return normalizeForSchema(value, schema.element!, path);
  }

  if (schema.kind === 'array') {
    if (!Array.isArray(value)) {
      throw new XdrCodecError(
        `Invalid value at "${path}": expected an array, got ${describeValueType(value)}.`,
      );
    }
    return value.map((item, index) =>
      normalizeForSchema(item, schema.element!, `${path}[${index}]`),
    );
  }

  if (schema.kind === 'struct') {
    if (!isPlainObject(value)) {
      throw new XdrCodecError(
        `Invalid ${schema.name ?? 'struct'} at "${path}": expected a JSON object, got ${describeValueType(value)}.`,
      );
    }

    const out: Record<string, xdr.JsonValue> = {};
    const expectedKeys = new Set<string>();

    for (const [fieldName, fieldSchema] of schema.entries ?? []) {
      const jsonKey = toSnakeCase(fieldName);
      expectedKeys.add(jsonKey);
      const fieldPath = `${path}.${jsonKey}`;

      if (!Object.hasOwn(value, jsonKey)) {
        if (unwrapSchema(fieldSchema).kind === 'option') {
          continue;
        }
        throw new XdrCodecError(`Missing required field "${fieldPath}".`);
      }

      out[jsonKey] = normalizeForSchema(value[jsonKey], fieldSchema, fieldPath);
    }

    for (const key of Object.keys(value)) {
      if (!expectedKeys.has(key)) {
        throw new XdrCodecError(`Unknown field "${path}.${key}".`);
      }
    }

    return out;
  }

  if (schema.kind === 'union') {
    const label = schema.name ?? 'union';
    const caseMap = getUnionCaseMap(schema);
    const validVariants = [...caseMap.keys()].join(', ');

    if (typeof value === 'string') {
      const matched = caseMap.get(value);
      if (!matched) {
        throw new XdrCodecError(
          `Unknown ${label} variant "${value}" at "${path}". Valid variants: ${validVariants}.`,
        );
      }
      if (isFieldArm(matched.arm)) {
        throw new XdrCodecError(
          `Missing required payload for ${label} variant "${value}" at "${path}". Expected { "${value}": ... }.`,
        );
      }
      return value;
    }

    if (isPlainObject(value)) {
      const keys = Object.keys(value);
      if (keys.length !== 1) {
        throw new XdrCodecError(
          `Invalid ${label} at "${path}": expected a single-key object specifying the variant (valid variants: ${validVariants}), got ${keys.length} key(s).`,
        );
      }

      const [variantKey] = keys;
      const matched = caseMap.get(variantKey);
      if (!matched) {
        throw new XdrCodecError(
          `Unknown ${label} variant "${variantKey}" at "${path}". Valid variants: ${validVariants}.`,
        );
      }

      const payload = value[variantKey];
      if (isFieldArm(matched.arm)) {
        if (payload === undefined) {
          throw new XdrCodecError(
            `Missing required payload for ${label} variant "${variantKey}" at "${path}".`,
          );
        }
        return {
          [variantKey]: normalizeForSchema(payload, matched.arm.schema, `${path}.${variantKey}`),
        };
      }

      if (payload !== null && payload !== undefined) {
        throw new XdrCodecError(
          `Unexpected payload for void ${label} variant "${variantKey}" at "${path}".`,
        );
      }
      return variantKey;
    }

    throw new XdrCodecError(
      `Invalid ${label} at "${path}": expected a variant string or single-key object, got ${describeValueType(value)}.`,
    );
  }

  return value as xdr.JsonValue;
}

/** Check whether a string names one of the supported XDR types. */
export function isSupportedXdrType(type: string): type is SupportedXdrType {
  return Object.hasOwn(XDR_CODECS, type);
}

/** Validate an XDR type name or throw a helpful {@link XdrCodecError}. */
export function resolveXdrType(type: string): SupportedXdrType {
  if (!isSupportedXdrType(type)) {
    throw new XdrCodecError(
      `Unknown XDR type "${type}". Supported types: ${SUPPORTED_XDR_TYPES.join(', ')}.`,
    );
  }
  return type;
}

/** Parse a JSON text payload, converting syntax errors into {@link XdrCodecError}. */
export function parseXdrJson(rawJson: string): unknown {
  try {
    return JSON.parse(rawJson) as unknown;
  } catch (error: unknown) {
    throw new XdrCodecError(`Invalid JSON input: ${errorMessage(error)}`);
  }
}

/**
 * Validate required fields and BigInt values for a parsed JSON value, construct
 * the corresponding `@stellar/stellar-sdk` XDR value, and emit canonical base64 XDR.
 */
export function encodeXdrValue(value: unknown, type: string = DEFAULT_XDR_TYPE): EncodeXdrResult {
  const resolvedType = resolveXdrType(type);
  const codec = XDR_CODECS[resolvedType];
  const normalized = normalizeForSchema(value, codec.schema, resolvedType);

  let instance: xdr.XdrValue;
  try {
    instance = codec.fromJson(normalized);
  } catch (error: unknown) {
    throw new XdrCodecError(errorMessage(error));
  }

  const bytes = instance.toXdr('raw');
  return {
    type: resolvedType,
    xdr: Buffer.from(bytes).toString('base64'),
    byteLength: bytes.length,
  };
}

/**
 * Parse a JSON string, validate required fields and BigInt values, and encode
 * the result as canonical base64 XDR for the specified Stellar XDR type.
 */
export function encodeXdr(rawJson: string, type: string = DEFAULT_XDR_TYPE): EncodeXdrResult {
  const resolvedType = resolveXdrType(type);
  const parsed = parseXdrJson(rawJson);
  return encodeXdrValue(parsed, resolvedType);
}

/**
 * Decode a base64 XDR string for the specified Stellar XDR type into canonical
 * SEP-0051 JSON suitable for inspection or round-tripping through {@link encodeXdr}.
 */
export function decodeXdr(base64Xdr: string, type: string = DEFAULT_XDR_TYPE): DecodeXdrResult {
  const resolvedType = resolveXdrType(type);
  const codec = XDR_CODECS[resolvedType];

  try {
    const decoded = codec.fromXdr(base64Xdr, 'base64');
    return {
      type: resolvedType,
      value: decoded.toJson(),
    };
  } catch (error: unknown) {
    throw new XdrCodecError(errorMessage(error));
  }
}
