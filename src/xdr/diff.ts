import { xdr } from '@stellar/stellar-sdk';

export type JsonValue =
  null | string | number | boolean | JsonValue[] | { [key: string]: JsonValue };

export type DiffKind = 'added' | 'removed' | 'changed';

export interface DiffEntry {
  kind: DiffKind;
  path: string;
  before?: JsonValue;
  after?: JsonValue;
  /** Set when the path touches a high-risk field. */
  risk?: string;
}

export interface DiffOptions {
  ignoreSignatures?: boolean;
}

export interface DiffResult {
  identical: boolean;
  differences: DiffEntry[];
}

/** High-risk field matchers, evaluated in order; the first match wins. */
const RISK_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(^|\.)signatures(\.|\[|$)/, 'signatures'],
  [/(^|\.)footprint(\.|\[|$)/, 'soroban-footprint'],
  [/(^|\.)ext\.v1(\.|\[|$)/, 'soroban-data'],
  [/(^|\.)(source_account|fee_source)(\.|\[|$)/, 'source-account'],
  [/(^|\.)fee(\.|\[|$)/, 'fee'],
  [/(^|\.)destination(\.|\[|$)/, 'destination'],
  [/(^|\.)operations(\.|\[|$)/, 'operations'],
];

export function classifyRisk(path: string): string | undefined {
  for (const [pattern, label] of RISK_RULES) {
    if (pattern.test(path)) return label;
  }
  return undefined;
}

/** Decode a base64 TransactionEnvelope into a BigInt-safe plain JSON tree. */
export function decodeToTree(base64: string): JsonValue {
  const envelope = xdr.TransactionEnvelope.fromXDR(base64.trim(), 'base64');
  const text = JSON.stringify(envelope, (_key, value: unknown) =>
    typeof value === 'bigint' ? value.toString() : value,
  );
  return JSON.parse(text) as JsonValue;
}

/** Return a deep copy of the tree with every `signatures` key removed. */
export function stripSignatures(tree: JsonValue): JsonValue {
  if (Array.isArray(tree)) return tree.map(stripSignatures);
  if (tree !== null && typeof tree === 'object') {
    const out: { [key: string]: JsonValue } = {};
    for (const [key, value] of Object.entries(tree)) {
      if (key === 'signatures') continue;
      out[key] = stripSignatures(value);
    }
    return out;
  }
  return tree;
}

function isContainer(value: JsonValue): value is JsonValue[] | { [key: string]: JsonValue } {
  return value !== null && typeof value === 'object';
}

function join(path: string, key: string | number): string {
  if (typeof key === 'number') return `${path}[${key}]`;
  return path === '' ? key : `${path}.${key}`;
}

function walk(a: JsonValue, b: JsonValue, path: string, out: DiffEntry[]): void {
  if (isContainer(a) && isContainer(b) && Array.isArray(a) === Array.isArray(b)) {
    if (Array.isArray(a) && Array.isArray(b)) {
      const max = Math.max(a.length, b.length);
      for (let i = 0; i < max; i++) {
        const p = join(path, i);
        if (i >= a.length) out.push({ kind: 'added', path: p, after: b[i] });
        else if (i >= b.length) out.push({ kind: 'removed', path: p, before: a[i] });
        else walk(a[i] as JsonValue, b[i] as JsonValue, p, out);
      }
      return;
    }
    const oa = a as { [key: string]: JsonValue };
    const ob = b as { [key: string]: JsonValue };
    const keys = [...new Set([...Object.keys(oa), ...Object.keys(ob)])];
    for (const key of keys) {
      const p = join(path, key);
      if (!(key in ob)) out.push({ kind: 'removed', path: p, before: oa[key] });
      else if (!(key in oa)) out.push({ kind: 'added', path: p, after: ob[key] });
      else walk(oa[key] as JsonValue, ob[key] as JsonValue, p, out);
    }
    return;
  }
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    out.push({ kind: 'changed', path, before: a, after: b });
  }
}

/** Recursive path-based diff of two JSON trees. */
export function diffTrees(a: JsonValue, b: JsonValue): DiffEntry[] {
  const out: DiffEntry[] = [];
  walk(a, b, '', out);
  return out.map((entry) => {
    const risk = classifyRisk(entry.path);
    return risk === undefined ? entry : { ...entry, risk };
  });
}

/** Decode two base64 envelopes and diff them. Throws on invalid XDR. */
export function diffEnvelopes(xdrA: string, xdrB: string, options: DiffOptions = {}): DiffResult {
  let a = decodeToTree(xdrA);
  let b = decodeToTree(xdrB);
  if (options.ignoreSignatures) {
    a = stripSignatures(a);
    b = stripSignatures(b);
  }
  const differences = diffTrees(a, b);
  return { identical: differences.length === 0, differences };
}
