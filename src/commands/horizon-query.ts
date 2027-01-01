import { Command } from 'commander';
import { readConfig } from './config.js';
import { resolveNetwork, savedEndpoint } from '../network.js';
import { validateEndpointUrl } from '../security/url-guard.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { errorSafe, logSafe } from '../utils/logger.js';

export const DEFAULT_HORIZON_QUERY_TIMEOUT_MS = 10_000;

export interface HorizonQueryOptions {
  param?: string[];
  paginate?: string;
  network?: string;
  horizonUrl?: string;
  allowHttp?: boolean;
  timeout?: string;
  json?: boolean;
}

export interface HorizonQueryDeps {
  fetch?: typeof globalThis.fetch;
  readConfig?: () => Record<string, string>;
}

export class HorizonQueryError extends Error {
  readonly status: number;
  readonly detail: string;

  constructor(status: number, detail: string) {
    super(`Horizon returned HTTP ${status}: ${detail}`);
    this.name = 'HorizonQueryError';
    this.status = status;
    this.detail = detail;
  }
}

export interface HorizonQueryResult {
  kind: 'resource' | 'collection';
  url: string;
  pages: number;
  data: unknown;
  records?: unknown[];
  next?: string | null;
}

function hasControlCharacter(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) as number;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function assertSafePathText(rawPath: string): void {
  let decoded = rawPath;
  for (let pass = 0; pass < 4; pass += 1) {
    if (hasControlCharacter(decoded)) {
      throw new Error('Horizon path contains control characters.');
    }
    if (decoded.includes('\\')) {
      throw new Error('Horizon path must not contain backslashes.');
    }
    const segments = decoded.split('/');
    if (segments.some((segment) => segment === '.' || segment === '..')) {
      throw new Error('Horizon path must not contain "." or ".." traversal segments.');
    }
    if (decoded.startsWith('//')) {
      throw new Error('Horizon path must stay on the configured Horizon origin.');
    }
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch (error: unknown) {
      throw new Error('Horizon path contains invalid percent encoding.', { cause: error });
    }
    if (next === decoded) return;
    decoded = next;
  }
  throw new Error('Horizon path contains excessively encoded segments.');
}

/**
 * Validates a user-supplied Horizon route and returns a normalized path that
 * starts with `/`. Absolute URLs, protocol-relative URLs and traversal segments
 * (including percent-encoded ones) are rejected.
 */
export function normalizeHorizonPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) throw new Error('Horizon path cannot be empty.');
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    throw new Error('Absolute URLs are not allowed; provide a Horizon path such as /accounts/G...');
  }
  if (trimmed.startsWith('//')) {
    throw new Error('Horizon path must stay on the configured Horizon origin.');
  }
  const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const pathAndQuery = withSlash.split('#')[0];
  const queryIndex = pathAndQuery.indexOf('?');
  const pathOnly = queryIndex === -1 ? pathAndQuery : pathAndQuery.slice(0, queryIndex);
  if (pathOnly === '/' || pathOnly === '') {
    throw new Error('Horizon path must name a resource, for example /accounts/G.../effects.');
  }
  assertSafePathText(pathOnly);
  return pathAndQuery;
}

/** Parses one repeatable `--param key=value` argument. */
export function parseHorizonParam(raw: string): [string, string] {
  const equals = raw.indexOf('=');
  if (equals <= 0) {
    throw new Error(`Invalid --param "${raw}". Expected key=value.`);
  }
  const key = raw.slice(0, equals).trim();
  if (!key) throw new Error(`Invalid --param "${raw}". Parameter key cannot be empty.`);
  return [key, raw.slice(equals + 1)];
}

/** Builds the final request URL from the configured origin, path and params. */
export function buildHorizonUrl(
  horizonUrl: string,
  rawPath: string,
  rawParams: readonly string[] = [],
): URL {
  const validatedBase = validateEndpointUrl(horizonUrl, { allowHttpLocalhost: true });
  const base = new URL(validatedBase);
  const path = normalizeHorizonPath(rawPath);
  const url = new URL(path, base.origin);
  for (const rawParam of rawParams) {
    const [key, value] = parseHorizonParam(rawParam);
    url.searchParams.append(key, value);
  }
  return url;
}

function validateNextUrl(href: string, expectedOrigin: string, currentUrl: URL): URL {
  const trimmed = href.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) && !/^https?:/i.test(trimmed)) {
    throw new Error('Horizon pagination link uses an unsupported URL scheme.');
  }
  const resolved = new URL(trimmed, currentUrl);
  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
    throw new Error('Horizon pagination link uses an unsupported URL scheme.');
  }
  if (resolved.origin !== expectedOrigin) {
    throw new Error('Horizon pagination link attempted to leave the configured Horizon origin.');
  }
  if (resolved.username || resolved.password) {
    throw new Error('Horizon pagination link must not include credentials.');
  }

  let rawPathPart = trimmed;
  const absoluteMatch = /^https?:\/\/[^/?#]*/i.exec(trimmed);
  if (absoluteMatch) {
    rawPathPart = trimmed.slice(absoluteMatch[0].length);
  } else if (trimmed.startsWith('//')) {
    rawPathPart = trimmed.slice((/^\/\/[^/?#]*/.exec(trimmed)?.[0] ?? '//').length);
  }
  const rawPathOnly = rawPathPart.split('#')[0].split('?')[0];
  if (rawPathOnly !== '') assertSafePathText(rawPathOnly);
  return resolved;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${timeoutMs} ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function parsePositiveInt(raw: string, label: string): number {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`${label} must be a positive whole number (received "${raw}").`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive whole number (received "${raw}").`);
  }
  return value;
}

async function readBodyText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    try {
      return JSON.stringify(await response.json());
    } catch {
      return '';
    }
  }
}

async function readResponseJson(
  url: URL,
  fetchImpl: typeof globalThis.fetch,
  timeoutMs: number,
): Promise<unknown> {
  let response: Response;
  try {
    response = await withTimeout(
      fetchImpl(url.toString(), {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      }),
      timeoutMs,
      'Horizon request',
    );
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Horizon request to ${url.origin} failed: ${message}`, { cause: error });
  }

  const raw = await readBodyText(response);
  const trimmed = raw.trim();
  let parsed: unknown;
  if (trimmed !== '') {
    try {
      parsed = JSON.parse(trimmed);
    } catch (error: unknown) {
      if (response.ok === false || response.status >= 400) {
        throw new HorizonQueryError(
          response.status,
          trimmed.slice(0, 500) || response.statusText || 'Unknown error',
        );
      }
      throw new Error('Horizon returned invalid JSON.', { cause: error });
    }
  }

  if (response.ok === false || response.status >= 400) {
    const record =
      typeof parsed === 'object' && parsed !== null
        ? (parsed as Record<string, unknown>)
        : undefined;
    const detail =
      (typeof record?.detail === 'string' && record.detail) ||
      (typeof record?.message === 'string' && record.message) ||
      (typeof record?.title === 'string' && record.title) ||
      trimmed ||
      response.statusText ||
      'Unknown error';
    throw new HorizonQueryError(response.status, detail);
  }

  if (trimmed === '') {
    throw new Error('Horizon returned an empty response.');
  }
  return parsed;
}

function isCollection(body: unknown): body is Record<string, unknown> & {
  _embedded: { records: unknown[] };
  _links?: Record<string, unknown>;
} {
  if (typeof body !== 'object' || body === null) return false;
  const embedded = (body as Record<string, unknown>)._embedded;
  if (typeof embedded !== 'object' || embedded === null) return false;
  return Array.isArray((embedded as Record<string, unknown>).records);
}

function nextLink(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const links = (body as Record<string, unknown>)._links;
  if (typeof links !== 'object' || links === null) return undefined;
  const next = (links as Record<string, unknown>).next;
  if (typeof next !== 'object' || next === null) return undefined;
  const href = (next as Record<string, unknown>).href;
  return typeof href === 'string' && href.trim() !== '' ? href : undefined;
}

export interface ExecuteHorizonQueryInput {
  horizonUrl: string;
  path: string;
  params?: readonly string[];
  maxPages?: number;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

/** Fetches a Horizon resource or follows HAL next links across collection pages. */
export async function executeHorizonQuery(
  input: ExecuteHorizonQueryInput,
): Promise<HorizonQueryResult> {
  const fetchImpl = input.fetch ?? globalThis.fetch;
  const timeoutMs = input.timeoutMs ?? DEFAULT_HORIZON_QUERY_TIMEOUT_MS;
  const initialUrl = buildHorizonUrl(input.horizonUrl, input.path, input.params ?? []);
  const first = await readResponseJson(initialUrl, fetchImpl, timeoutMs);

  if (!isCollection(first)) {
    return {
      kind: 'resource',
      url: initialUrl.toString(),
      pages: 1,
      data: first,
    };
  }

  const records = [...first._embedded.records];
  let pages = 1;
  let currentUrl = initialUrl;
  let currentBody: unknown = first;
  let pendingNext = nextLink(first);
  const maxPages = input.maxPages ?? 1;
  const seenUrls = new Set<string>([initialUrl.toString()]);

  while (pendingNext !== undefined && pages < maxPages) {
    const nextUrl = validateNextUrl(pendingNext, initialUrl.origin, currentUrl);
    const key = nextUrl.toString();
    if (seenUrls.has(key)) {
      throw new Error('Horizon pagination returned a repeated next link.');
    }
    seenUrls.add(key);
    const body = await readResponseJson(nextUrl, fetchImpl, timeoutMs);
    if (!isCollection(body)) {
      throw new Error('Horizon pagination next link did not return a collection page.');
    }
    records.push(...body._embedded.records);
    pages += 1;
    currentUrl = nextUrl;
    currentBody = body;
    pendingNext = nextLink(body);
  }

  return {
    kind: 'collection',
    url: initialUrl.toString(),
    pages,
    data: currentBody,
    records,
    next: pendingNext ?? null,
  };
}

/** Renders a query result as compact JSON (--json) or pretty-printed JSON. */
export function renderHorizonQueryResult(result: HorizonQueryResult, json: boolean): string {
  let output: unknown = result.data;
  if (result.kind === 'collection' && result.records) {
    const body =
      typeof result.data === 'object' && result.data !== null
        ? (result.data as Record<string, unknown>)
        : {};
    const links =
      typeof body._links === 'object' && body._links !== null
        ? (body._links as Record<string, unknown>)
        : {};
    output = {
      _links: links,
      _embedded: { records: result.records },
      records: result.records,
      pages: result.pages,
    };
  }
  return json ? JSON.stringify(output) : JSON.stringify(output, null, 2);
}

function resolveHorizonTarget(
  options: HorizonQueryOptions,
  fromCli: boolean,
  readConfigImpl: () => Record<string, string>,
): { networkName: string; horizonUrl: string } {
  const savedConfig = readConfigImpl();
  const targetNetwork = fromCli
    ? (options.network ?? 'testnet')
    : savedConfig.network || options.network || 'testnet';
  const netConfig = resolveNetwork(targetNetwork);
  return {
    networkName: netConfig.name,
    horizonUrl:
      options.horizonUrl ||
      savedEndpoint(savedConfig, netConfig, 'horizonUrl') ||
      netConfig.horizonUrl,
  };
}

export function createHorizonQueryCommand(deps: HorizonQueryDeps = {}): Command {
  const readConfigImpl = deps.readConfig ?? readConfig;
  const command = new Command('query')
    .description('Query any Horizon endpoint with cursor pagination and HAL next-link support')
    .argument('<path>', 'Relative Horizon path, for example /accounts/G.../effects')
    .option(
      '--param <key=value>',
      'Query parameter (repeatable)',
      (value: string, previous: string[]) => [...previous, value],
      [],
    )
    .option('--paginate <maxPages>', 'Follow HAL next links for up to this many pages')
    .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
    .option('--horizon-url <url>', 'Custom Horizon endpoint URL')
    .option('--allow-http', 'Allow http://localhost endpoints for local development')
    .option(
      '--timeout <ms>',
      'Request timeout in milliseconds',
      String(DEFAULT_HORIZON_QUERY_TIMEOUT_MS),
    )
    .option('--json', 'Output compact JSON');

  command.action(async (path: string, options: HorizonQueryOptions, actionCommand: Command) => {
    try {
      const fromCli = actionCommand.getOptionValueSource('network') === 'cli';
      const { horizonUrl } = resolveHorizonTarget(options, fromCli, readConfigImpl);
      validateEndpointUrl(horizonUrl, { allowHttpLocalhost: options.allowHttp === true });
      const timeoutMs = parsePositiveInt(
        options.timeout ?? String(DEFAULT_HORIZON_QUERY_TIMEOUT_MS),
        '--timeout',
      );
      const maxPages =
        options.paginate === undefined
          ? undefined
          : parsePositiveInt(options.paginate, '--paginate');
      const params = options.param ?? [];
      for (const param of params) parseHorizonParam(param);

      const result = await executeHorizonQuery({
        horizonUrl,
        path,
        params,
        maxPages,
        timeoutMs,
        fetch: deps.fetch,
      });
      logSafe(renderHorizonQueryResult(result, options.json === true));
    } catch (error: unknown) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      if (options.json) {
        const payload: Record<string, unknown> = { error: message };
        if (error instanceof HorizonQueryError) {
          payload.status = error.status;
          payload.detail = redactSecrets(error.detail);
        }
        errorSafe(JSON.stringify(sanitizeError(payload)));
      } else {
        errorSafe(`Horizon query failed: ${message}`);
      }
      process.exitCode = 1;
    }
  });

  return command;
}

export const horizonQueryCommand = createHorizonQueryCommand();

export const horizonCommand = new Command('horizon')
  .description('Explore arbitrary Horizon API endpoints')
  .addCommand(horizonQueryCommand);
