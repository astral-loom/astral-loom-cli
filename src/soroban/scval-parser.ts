import { Address, StrKey, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';
import { resolveAddressOrAlias } from '../config/aliases.js';

/**
 * Typed prefixes `parseCliScValArg` understands, e.g. `u32:42` or
 * `vec:["address:G...","i128:500"]`.
 */
export const SCVAL_PREFIXES = [
  'address',
  'symbol',
  'string',
  'bool',
  'u32',
  'i32',
  'u64',
  'i64',
  'u128',
  'i128',
  'u256',
  'i256',
  'void',
  'bytes',
  'vec',
  'map',
  'struct',
  'option',
] as const;

export type ScValPrefix = (typeof SCVAL_PREFIXES)[number];

type IntegerType = 'u32' | 'i32' | 'u64' | 'i64' | 'u128' | 'i128' | 'u256' | 'i256';

const INTEGER_BITS: Record<IntegerType, number> = {
  u32: 32,
  i32: 32,
  u64: 64,
  i64: 64,
  u128: 128,
  i128: 128,
  u256: 256,
  i256: 256,
};

/** Nesting limit for `vec:`/`map:`/`struct:`/`option:` values. */
export const MAX_SCVAL_DEPTH = 32;

const PREFIX_PATTERN = new RegExp(`^(${SCVAL_PREFIXES.join('|')}):([\\s\\S]*)$`);
const INTEGER_PATTERN = /^[+-]?\d+$/;
const HEX_PATTERN = /^(?:[0-9a-fA-F]{2})*$/;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Inclusive range of an integer ScVal type. */
export function integerRange(type: IntegerType): { min: bigint; max: bigint } {
  const bits = BigInt(INTEGER_BITS[type]);
  if (type.startsWith('u')) {
    return { min: 0n, max: (1n << bits) - 1n };
  }
  return { min: -(1n << (bits - 1n)), max: (1n << (bits - 1n)) - 1n };
}

function parseInteger(type: IntegerType, raw: string): bigint {
  const text = raw.trim();
  if (!INTEGER_PATTERN.test(text)) {
    throw new Error(`Invalid ${type} value "${raw}": expected a whole number`);
  }
  const value = BigInt(text);
  const { min, max } = integerRange(type);
  if (value < min) {
    throw new Error(
      type.startsWith('u')
        ? `Invalid ${type} value "${raw}": ${type} cannot be negative`
        : `Invalid ${type} value "${raw}": below the ${type} minimum ${min}`,
    );
  }
  if (value > max) {
    throw new Error(`Invalid ${type} value "${raw}": above the ${type} maximum ${max}`);
  }
  return value;
}

function integerToScVal(type: IntegerType, raw: string): xdr.ScVal {
  const value = parseInteger(type, raw);
  if (type === 'u32' || type === 'i32') {
    return nativeToScVal(Number(value), { type });
  }
  return nativeToScVal(value, { type });
}

/**
 * `bytes:` accepts `0x`-prefixed or bare even-length hex, `base64:`-prefixed
 * base64, or bare base64. Bare input that is valid hex is read as hex.
 */
export function parseBytes(raw: string): Buffer {
  const text = raw.trim();
  if (/^0x/i.test(text)) {
    const hex = text.slice(2);
    if (!HEX_PATTERN.test(hex)) {
      throw new Error(`Invalid bytes value "${raw}": expected an even number of hex digits`);
    }
    return Buffer.from(hex, 'hex');
  }
  if (/^base64:/i.test(text)) {
    return decodeBase64(text.slice('base64:'.length), raw);
  }
  if (HEX_PATTERN.test(text)) {
    return Buffer.from(text, 'hex');
  }
  return decodeBase64(text, raw);
}

function decodeBase64(text: string, raw: string): Buffer {
  if (!BASE64_PATTERN.test(text)) {
    throw new Error(`Invalid bytes value "${raw}": expected hex (0x...) or base64`);
  }
  return Buffer.from(text, 'base64');
}

function parseJson(prefix: 'vec' | 'map' | 'struct', raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    const shape = prefix === 'vec' ? 'a JSON array' : 'a JSON object';
    throw new Error(`Invalid ${prefix} value: expected ${shape}, got "${raw}"`);
  }
}

function isAddress(text: string): boolean {
  return StrKey.isValidEd25519PublicKey(text) || StrKey.isValidContract(text);
}

/**
 * Converts one element of a `vec:`/`map:`/`struct:` JSON value. Strings may
 * carry a typed prefix (`"i128:500"`); bare G/C strings become addresses and
 * other strings stay strings. Numbers, booleans, null, arrays and objects map
 * to their natural ScVal (array -> vec, object -> map).
 */
function jsonToScVal(value: unknown, depth: number, network?: string): xdr.ScVal {
  if (depth > MAX_SCVAL_DEPTH) {
    throw new Error(`Value nests deeper than ${MAX_SCVAL_DEPTH} levels`);
  }
  if (typeof value === 'string') {
    if (PREFIX_PATTERN.test(value)) return parseTyped(value, depth, network);
    if (isAddress(value)) return new Address(value).toScVal();
    return nativeToScVal(value, { type: 'string' });
  }
  if (Array.isArray(value)) {
    return xdr.ScVal.scvVec(value.map((item) => jsonToScVal(item, depth + 1, network)));
  }
  if (value !== null && typeof value === 'object') {
    return objectToMap(value as Record<string, unknown>, 'map', depth, network);
  }
  if (typeof value === 'number' && !Number.isSafeInteger(value)) {
    throw new Error(
      `Unsupported number ${value} inside a JSON value: use a typed string such as "i128:..."`,
    );
  }
  return nativeToScVal(value);
}

function objectToMap(
  object: Record<string, unknown>,
  kind: 'map' | 'struct',
  depth: number,
  network?: string,
): xdr.ScVal {
  const pairs = Object.entries(object).map(([key, value]) => ({
    key:
      kind === 'struct'
        ? nativeToScVal(key, { type: 'symbol' })
        : jsonToScVal(key, depth + 1, network),
    val: jsonToScVal(value, depth + 1, network),
  }));
  pairs.sort((a, b) => compareScVal(a.key, b.key));
  for (let i = 1; i < pairs.length; i += 1) {
    if (compareScVal(pairs[i - 1].key, pairs[i].key) === 0) {
      throw new Error(`Duplicate ${kind} key ${JSON.stringify(scValToNativeSafe(pairs[i].key))}`);
    }
  }
  const entries = pairs.map((pair) => new xdr.ScMapEntry(pair));
  return xdr.ScVal.scvMap(entries);
}

function scValToNativeSafe(value: xdr.ScVal): unknown {
  const native = scValToNative(value) as unknown;
  return typeof native === 'bigint' ? native.toString() : native;
}

/** `ScValType` discriminants, the host's first ordering criterion for map keys. */
const SCVAL_TYPE_ORDER: Record<string, number> = {
  scvBool: 0,
  scvVoid: 1,
  scvError: 2,
  scvU32: 3,
  scvI32: 4,
  scvU64: 5,
  scvI64: 6,
  scvTimepoint: 7,
  scvDuration: 8,
  scvU128: 9,
  scvI128: 10,
  scvU256: 11,
  scvI256: 12,
  scvBytes: 13,
  scvString: 14,
  scvSymbol: 15,
  scvVec: 16,
  scvMap: 17,
  scvAddress: 18,
};

const NUMERIC_TYPES = new Set([
  'scvU32',
  'scvI32',
  'scvU64',
  'scvI64',
  'scvU128',
  'scvI128',
  'scvU256',
  'scvI256',
]);

/**
 * Orders map keys the way the Soroban host expects: by ScVal type first, then
 * by value (numbers numerically, booleans false before true, strings,
 * symbols and bytes by their bytes, anything else by its XDR encoding).
 */
export function compareScVal(left: xdr.ScVal, right: xdr.ScVal): number {
  const typeOrder = (SCVAL_TYPE_ORDER[left.type] ?? 99) - (SCVAL_TYPE_ORDER[right.type] ?? 99);
  if (typeOrder !== 0) return typeOrder;
  const a: unknown = scValToNative(left);
  const b: unknown = scValToNative(right);
  if (NUMERIC_TYPES.has(left.type)) {
    const x = BigInt(a as number | bigint);
    const y = BigInt(b as number | bigint);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (left.type === 'scvBool') return Number(a) - Number(b);
  if (left.type === 'scvString' || left.type === 'scvSymbol' || left.type === 'scvBytes') {
    return Buffer.compare(
      Buffer.from(a as string | Uint8Array),
      Buffer.from(b as string | Uint8Array),
    );
  }
  return Buffer.compare(left.toXDR(), right.toXDR());
}

function parseTyped(argStr: string, depth: number, network?: string): xdr.ScVal {
  const match = argStr.match(PREFIX_PATTERN);
  /* c8 ignore next */
  if (!match) throw new Error(`Not a typed argument: "${argStr}"`);
  const type = match[1] as ScValPrefix;
  const rawValue = match[2];

  switch (type) {
    case 'address':
      return new Address(resolveAddressOrAlias(rawValue, network)).toScVal();
    case 'void':
      return xdr.ScVal.scvVoid();
    case 'bool':
      return nativeToScVal(rawValue === 'true', { type: 'bool' });
    case 'symbol':
      return nativeToScVal(rawValue, { type: 'symbol' });
    case 'string':
      return nativeToScVal(rawValue, { type: 'string' });
    case 'u32':
    case 'i32':
    case 'u64':
    case 'i64':
    case 'u128':
    case 'i128':
    case 'u256':
    case 'i256':
      return integerToScVal(type, rawValue);
    case 'bytes':
      return xdr.ScVal.scvBytes(parseBytes(rawValue));
    case 'vec': {
      const parsed = parseJson('vec', rawValue);
      if (!Array.isArray(parsed)) {
        throw new Error(`Invalid vec value: expected a JSON array, got "${rawValue}"`);
      }
      return jsonToScVal(parsed, depth, network);
    }
    case 'map':
    case 'struct': {
      const parsed = parseJson(type, rawValue);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Invalid ${type} value: expected a JSON object, got "${rawValue}"`);
      }
      return objectToMap(parsed as Record<string, unknown>, type, depth, network);
    }
    case 'option': {
      if (rawValue === 'none') return xdr.ScVal.scvVoid();
      if (depth >= MAX_SCVAL_DEPTH) {
        throw new Error(`Value nests deeper than ${MAX_SCVAL_DEPTH} levels`);
      }
      if (!PREFIX_PATTERN.test(rawValue)) {
        throw new Error(
          `Invalid option value "${rawValue}": expected "none" or a typed value such as "u32:1"`,
        );
      }
      return parseTyped(rawValue, depth + 1, network);
    }
  }
}

/**
 * Parses a CLI argument string into an `xdr.ScVal`.
 *
 * Supports explicit type prefixes (`address:`, `symbol:`, `string:`, `bool:`,
 * `u32:`, `i32:`, `u64:`, `i64:`, `u128:`, `i128:`, `u256:`, `i256:`, `void:`,
 * `bytes:<hex|base64>`, `vec:<json array>`, `map:<json object>`,
 * `struct:<json object>`, `option:<typed value|none>`), automatic Stellar G/C
 * address detection (including `@alias` lookup), and JSON fallback. Integer
 * prefixes are range-checked.
 */
export function parseCliScValArg(argStr: string, network?: string): xdr.ScVal {
  if (PREFIX_PATTERN.test(argStr)) {
    return parseTyped(argStr, 0, network);
  }

  const maybeResolved = argStr.startsWith('@') ? resolveAddressOrAlias(argStr, network) : argStr;
  if (isAddress(maybeResolved)) {
    return new Address(maybeResolved).toScVal();
  }

  try {
    const parsed: unknown = JSON.parse(argStr);
    if (typeof parsed === 'string' && isAddress(parsed)) {
      return new Address(parsed).toScVal();
    }
    return nativeToScVal(parsed);
  } catch {
    return nativeToScVal(argStr);
  }
}
