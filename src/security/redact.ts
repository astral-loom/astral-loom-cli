import { StrKey } from '@stellar/stellar-sdk';

/** Replacement text used for every detected secret. */
export const REDACTED_SECRET = '[REDACTED_SECRET]';

const SECRET_CANDIDATE = /(?<![A-Za-z0-9+/_-])S[A-Z2-7]{55}(?![A-Za-z0-9+/_-])/g;
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const WORD = '[a-z]{3,8}';
const MNEMONIC_24 = new RegExp(`(?<![a-z])${WORD}(?:\\s+${WORD}){23}(?![a-z])`, 'g');
const MNEMONIC_12 = new RegExp(`(?<![a-z])${WORD}(?:\\s+${WORD}){11}(?![a-z])`, 'g');

/**
 * Redact Stellar secret seeds, 12/24-word mnemonic phrases, and bearer tokens
 * from a string. Public keys (`G...`), contract IDs (`C...`), muxed accounts
 * (`M...`), transaction hashes, and base64 XDR strings are left untouched.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(SECRET_CANDIDATE, (candidate) =>
      StrKey.isValidEd25519SecretSeed(candidate) ? REDACTED_SECRET : candidate,
    )
    .replace(MNEMONIC_24, REDACTED_SECRET)
    .replace(MNEMONIC_12, REDACTED_SECRET)
    .replace(BEARER_TOKEN, `Bearer ${REDACTED_SECRET}`);
}

/**
 * Object keys whose values are always redacted before logging, however
 * harmless they look: a network passphrase is a public identifier, but
 * treating anything passphrase-shaped as sensitive keeps clear-text
 * logging scanners (and future private-network passphrases) safe.
 */
const SENSITIVE_KEYS = new Set(['networkpassphrase', 'network_passphrase', 'passphrase']);

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEYS.has(key.toLowerCase());
}

function sanitizeValue(value: unknown, seen: Map<object, unknown>): unknown {
  if (typeof value === 'string') return redactSecrets(value);
  if (value === null || typeof value !== 'object') return value;

  const prior = seen.get(value);
  if (prior !== undefined) return prior;

  if (value instanceof Error) {
    const safe = new Error(redactSecrets(value.message)) as Error & Record<string, unknown>;
    seen.set(value, safe);
    safe.name = redactSecrets(value.name);
    if (value.stack !== undefined) safe.stack = redactSecrets(value.stack);
    if ('cause' in value) safe.cause = sanitizeValue(value.cause, seen);
    for (const key of Object.keys(value)) {
      if (key === 'name' || key === 'message' || key === 'stack' || key === 'cause') continue;
      safe[key] = isSensitiveKey(key)
        ? REDACTED_SECRET
        : sanitizeValue((value as unknown as Record<string, unknown>)[key], seen);
    }
    return safe;
  }

  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const item of value) copy.push(sanitizeValue(item, seen));
    return copy;
  }

  const copy: Record<string, unknown> = {};
  seen.set(value, copy);
  for (const [key, entry] of Object.entries(value)) {
    copy[key] = isSensitiveKey(key) ? REDACTED_SECRET : sanitizeValue(entry, seen);
  }
  return copy;
}

/**
 * Return a deep, redacted copy of an error or arbitrary value. Nested `cause`
 * chains, custom Error properties, arrays, JSON-like objects, and circular
 * references are all handled safely.
 */
export function sanitizeError(error: unknown): unknown {
  return sanitizeValue(error, new Map());
}
