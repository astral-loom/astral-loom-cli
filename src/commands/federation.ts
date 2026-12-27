import { Command } from 'commander';
import { StrKey } from '@stellar/stellar-sdk';
import { parseToml } from './stellar-toml.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';

export type FederationLookupType = 'name' | 'id';

export interface ParsedFederationInput {
  type: FederationLookupType;
  query: string;
  domain: string;
}

export interface FederationResolveResult {
  type: FederationLookupType;
  query: string;
  domain: string;
  federationServer: string;
  accountId: string;
  stellarAddress: string | null;
  memoType?: string;
  memo?: string;
}

export interface FederationResolveOptions {
  domain?: string;
}

function normalizeFederationDomain(input: string): string {
  const trimmed = input
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
  if (
    !trimmed ||
    /\s/.test(trimmed) ||
    trimmed.includes('/') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d+)?$/.test(trimmed)
  ) {
    throw new Error(`Invalid federation domain "${input}".`);
  }
  return trimmed;
}

/**
 * Parse a SEP-0002 lookup target. `user*domain.com` performs a forward name
 * lookup; a G... public key with `--domain` performs a reverse ID lookup.
 */
export function parseFederationInput(
  addressOrKey: string,
  domainOption?: string,
): ParsedFederationInput {
  const input = addressOrKey.trim();

  if (StrKey.isValidEd25519PublicKey(input)) {
    if (!domainOption || domainOption.trim() === '') {
      throw new Error('Reverse lookup for a G... account requires --domain <domain>.');
    }
    return {
      type: 'id',
      query: input,
      domain: normalizeFederationDomain(domainOption),
    };
  }

  const parts = input.split('*');
  if (parts.length !== 2) {
    throw new Error(
      `Invalid federation address "${addressOrKey}". Expected user*domain.com or a G... public key with --domain.`,
    );
  }

  const name = parts[0].trim();
  if (!name || /\s/.test(name)) {
    throw new Error(
      `Invalid federation address "${addressOrKey}". Expected user*domain.com or a G... public key with --domain.`,
    );
  }

  const domain = normalizeFederationDomain(parts[1]);
  return {
    type: 'name',
    query: `${name}*${domain}`,
    domain,
  };
}

/** Validate and normalize a FEDERATION_SERVER URL from stellar.toml. */
export function validateFederationServerUrl(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('Missing FEDERATION_SERVER URL in stellar.toml.');
  }

  const trimmed = value.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`Malformed FEDERATION_SERVER URL "${trimmed}".`);
  }

  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) {
    throw new Error(`Malformed FEDERATION_SERVER URL "${trimmed}". Expected an https:// URL.`);
  }

  return url.toString();
}

/** Fetch a domain's stellar.toml and return its validated FEDERATION_SERVER. */
export async function fetchFederationServer(domain: string): Promise<string> {
  const normalizedDomain = normalizeFederationDomain(domain);
  const tomlUrl = `https://${normalizedDomain}/.well-known/stellar.toml`;
  const response = await fetch(tomlUrl);
  if (!response.ok) {
    const statusText = response.statusText ? ` ${response.statusText}` : '';
    throw new Error(
      `Failed to fetch stellar.toml from ${tomlUrl}: HTTP ${response.status}${statusText}`,
    );
  }

  const content = await response.text();
  let parsed: ReturnType<typeof parseToml>;
  try {
    parsed = parseToml(content);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse stellar.toml from ${tomlUrl}: ${message}`, { cause: error });
  }

  const serverValue = parsed.FEDERATION_SERVER;
  if (typeof serverValue !== 'string' || serverValue.trim() === '') {
    throw new Error(`No FEDERATION_SERVER found in stellar.toml for ${normalizedDomain}.`);
  }

  return validateFederationServerUrl(serverValue);
}

function parseFederationRecord(
  body: unknown,
  request: ParsedFederationInput,
): Omit<FederationResolveResult, 'domain' | 'federationServer'> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('Federation server returned an invalid response.');
  }

  const record = body as Record<string, unknown>;
  const accountId = record.account_id;
  if (typeof accountId !== 'string' || !StrKey.isValidEd25519PublicKey(accountId)) {
    throw new Error(`Federation server returned an invalid account_id: "${String(accountId)}".`);
  }

  const returnedAddress =
    typeof record.stellar_address === 'string' ? record.stellar_address.trim() : '';
  const stellarAddress = returnedAddress || (request.type === 'name' ? request.query : null);
  const memoType =
    typeof record.memo_type === 'string' && record.memo_type.trim() !== ''
      ? record.memo_type.trim()
      : undefined;
  const memo = record.memo !== undefined && record.memo !== null ? String(record.memo) : undefined;

  return {
    type: request.type,
    query: request.query,
    accountId,
    stellarAddress,
    ...(memoType !== undefined ? { memoType } : {}),
    ...(memo !== undefined ? { memo } : {}),
  };
}

/** Resolve a forward federation address or a reverse account ID via SEP-0002. */
export async function resolveFederationLookup(
  addressOrKey: string,
  options: FederationResolveOptions = {},
): Promise<FederationResolveResult> {
  const request = parseFederationInput(addressOrKey, options.domain);
  const federationServer = await fetchFederationServer(request.domain);

  const lookupUrl = new URL(federationServer);
  lookupUrl.searchParams.set('type', request.type);
  lookupUrl.searchParams.set('q', request.query);

  let response: Response;
  try {
    response = await fetch(lookupUrl.toString());
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to query federation server ${federationServer}: ${message}`, {
      cause: error,
    });
  }

  if (response.status === 404) {
    throw new Error(`Federation record not found for "${request.query}" (HTTP 404).`);
  }
  if (!response.ok) {
    const statusText = response.statusText ? ` ${response.statusText}` : '';
    throw new Error(`Federation lookup failed: HTTP ${response.status}${statusText}.`);
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error('Federation server returned invalid JSON.');
  }

  return {
    ...parseFederationRecord(body, request),
    domain: request.domain,
    federationServer,
  };
}

function renderFederationResult(result: FederationResolveResult): string {
  const lines = [
    '✅ Federation resolution successful',
    `Lookup Type: ${result.type}`,
    `Query: ${result.query}`,
    `Domain: ${result.domain}`,
    `Federation Server: ${result.federationServer}`,
  ];

  if (result.stellarAddress) {
    lines.push(`Stellar Address: ${result.stellarAddress}`);
  }
  lines.push(`Account ID: ${result.accountId}`);
  if (result.memoType !== undefined) {
    lines.push(`Memo Type: ${result.memoType}`);
  }
  if (result.memo !== undefined) {
    lines.push(`Memo: ${result.memo}`);
  }

  return lines.join('\n');
}

export const federationCommand = new Command('federation').description(
  'Resolve Stellar federation addresses (SEP-0002)',
);

export const federationResolveCommand = federationCommand
  .command('resolve')
  .description('Resolve a federation address forward or an account ID in reverse')
  .argument(
    '<addressOrKey>',
    'Federation address (user*domain.com) or G... account ID with --domain',
  )
  .option('-d, --domain <domain>', 'Domain of the federation server for reverse G... lookups')
  .option('--json', 'Output result as JSON')
  .action(async (addressOrKey: string, options: FederationResolveOptions & { json?: boolean }) => {
    try {
      const result = await resolveFederationLookup(addressOrKey, {
        domain: options.domain,
      });
      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      console.log(renderFederationResult(result));
    } catch (error: unknown) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      if (options.json) {
        errorSafe(JSON.stringify(sanitizeError({ error: message, hint: getErrorHints(error) })));
      } else {
        errorSafe('❌ Error:', message);
        printErrorHints(error);
      }
      process.exitCode = 1;
    }
  });
