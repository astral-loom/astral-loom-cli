#!/usr/bin/env tsx
/**
 * Optional fixture recorder for Testnet Soroban RPC and Horizon responses.
 *
 * Usage:
 *   tsx scripts/record-fixture.ts --url https://horizon-testnet.stellar.org/fee_stats --out fixtures/fee-stats.json
 *   tsx scripts/record-fixture.ts --rpc-url https://soroban-testnet.stellar.org --out fixtures/rpc-health.json
 *
 * Request/response headers, secret keys, bearer tokens, and sensitive keys are
 * redacted before anything is written to disk.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const SENSITIVE_KEY_PATTERN =
  /authorization|cookie|token|secret|private[_-]?key|api[_-]?key|password|passwd|credential|session|signature/i;
const STELLAR_SECRET_PATTERN = /\bS[A-Z2-7]{55}\b/g;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;

export type SanitizedValue = string | number | boolean | null | SanitizedValue[] | { [key: string]: SanitizedValue };

/** Removes sensitive headers and values from a header map. */
export function sanitizeHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    sanitized[name] = SENSITIVE_KEY_PATTERN.test(name)
      ? '[REDACTED]'
      : sanitizeString(Array.isArray(value) ? value.join(', ') : value);
  }
  return sanitized;
}

function sanitizeString(value: string): string {
  return value.replace(STELLAR_SECRET_PATTERN, '[REDACTED_SECRET_KEY]').replace(BEARER_PATTERN, 'Bearer [REDACTED]');
}

/** Recursively redacts sensitive keys, Stellar secret seeds, and bearer tokens. */
export function anonymizeFixture(value: unknown): SanitizedValue {
  if (typeof value === 'string') return sanitizeString(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) return value.map((entry) => anonymizeFixture(entry));
  if (typeof value === 'object') {
    const result: Record<string, SanitizedValue> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      result[key] = SENSITIVE_KEY_PATTERN.test(key) ? '[REDACTED]' : anonymizeFixture(entry);
    }
    return result;
  }
  return null;
}

/** Removes credentials and query strings from a recorded URL. */
export function sanitizeUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return sanitizeString(rawUrl);
  }
}

interface CliOptions {
  url?: string;
  rpcUrl?: string;
  out: string;
  method?: string;
  body?: string;
  headers: string[];
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    out: `fixtures/fixture-${Date.now()}.json`,
    headers: [],
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--url') {
      options.url = argv[++index];
    } else if (arg === '--rpc-url') {
      options.rpcUrl = argv[++index];
    } else if (arg === '--out') {
      options.out = argv[++index] ?? options.out;
    } else if (arg === '--method') {
      options.method = argv[++index];
    } else if (arg === '--body') {
      options.body = argv[++index];
    } else if (arg === '--header') {
      const header = argv[++index];
      if (header) options.headers.push(header);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: tsx scripts/record-fixture.ts --url <url> | --rpc-url <url> [--out <file>] [--method <method>] [--body <json>] [--header "Name: value"]',
      );
      process.exit(0);
    }
  }

  return options;
}

/** Fetches a live endpoint and writes an anonymized JSON fixture. */
export async function recordFixture(options: CliOptions): Promise<string> {
  const targetUrl = options.url ?? options.rpcUrl;
  if (!targetUrl) {
    throw new Error('Provide --url <url> or --rpc-url <url>.');
  }

  const isRpc = Boolean(options.rpcUrl) && !options.url;
  const method = options.method ?? (isRpc ? 'POST' : 'GET');
  const body = options.body ?? (isRpc ? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getHealth' }) : undefined);

  const requestHeaders: Record<string, string> = {};
  for (const header of options.headers) {
    const separator = header.indexOf(':');
    if (separator > 0) {
      requestHeaders[header.slice(0, separator).trim()] = header.slice(separator + 1).trim();
    }
  }
  if (body !== undefined && !Object.keys(requestHeaders).some((name) => name.toLowerCase() === 'content-type')) {
    requestHeaders['content-type'] = 'application/json';
  }

  const response = await fetch(targetUrl, { method, headers: requestHeaders, body });
  const rawBody = await response.text();
  let parsedBody: unknown = rawBody;
  try {
    parsedBody = JSON.parse(rawBody);
  } catch {
    // Keep non-JSON responses as text.
  }

  const responseHeaders: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    responseHeaders[name] = value;
  });

  const fixture = {
    metadata: {
      recordedAt: new Date().toISOString(),
      sourceUrl: sanitizeUrl(targetUrl),
      method,
    },
    request: {
      method,
      url: sanitizeUrl(targetUrl),
      headers: sanitizeHeaders(requestHeaders),
      body: body === undefined ? null : anonymizeFixture(body),
    },
    response: {
      status: response.status,
      headers: sanitizeHeaders(responseHeaders),
      body: anonymizeFixture(parsedBody),
    },
  };

  mkdirSync(dirname(options.out), { recursive: true });
  writeFileSync(options.out, `${JSON.stringify(fixture, null, 2)}\n`, { mode: 0o600 });
  return options.out;
}

const invokedPath = process.argv[1] ?? '';
if (/record-fixture\.(?:ts|js|mjs|cjs)$/.test(invokedPath)) {
  const options = parseArgs(process.argv.slice(2));
  recordFixture(options)
    .then((outPath) => console.log(`Saved sanitized fixture to ${outPath}`))
    .catch((error: unknown) => {
      console.error('Failed to record fixture:', error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
