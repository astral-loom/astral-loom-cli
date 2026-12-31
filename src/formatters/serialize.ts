/** Dependency-free BigInt-safe serialization shared by every output path. */

/** JSON.stringify replacer: BigInt has no JSON form, so it becomes a decimal string. */
export function bigintReplacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}

/**
 * Deep-copies a value with object keys in sorted order and BigInts as strings,
 * so the same data always serializes to the same bytes. Does not support cycles.
 */
export function sortKeysDeep(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map((item) => sortKeysDeep(item));
  if (value !== null && typeof value === 'object') {
    const toJSON = (value as { toJSON?: () => unknown }).toJSON;
    if (typeof toJSON === 'function') return sortKeysDeep(toJSON.call(value));
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = sortKeysDeep((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/**
 * BigInt-safe `JSON.stringify`. Key order is the object's own by default, so
 * existing `--json` outputs are unchanged; pass `sortKeys` for deterministic order.
 */
export function stringifyBigIntSafe(
  value: unknown,
  options: { space?: number; sortKeys?: boolean } = {},
): string {
  const source = options.sortKeys ? sortKeysDeep(value) : value;
  return JSON.stringify(source, bigintReplacer, options.space) ?? 'null';
}
