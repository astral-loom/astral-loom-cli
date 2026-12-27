import { logger } from '../logger.js';
import { redactSecrets } from '../security/redact.js';

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_RETRIES = 3;
export const DEFAULT_BASE_DELAY_MS = 250;
export const DEFAULT_MAX_DELAY_MS = 10_000;
export const RETRYABLE_STATUS_CODES: readonly number[] = [429, 503];
export const LOOM_RPC_AUTH_HEADER_ENV = 'LOOM_RPC_AUTH_HEADER';
export const REDACTED_HEADER_VALUE = '[REDACTED]';

export type HeaderInput = string | readonly string[] | Record<string, string> | Headers | undefined;

export interface TransportConfig {
  timeoutMs?: number;
  retries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  headers?: HeaderInput;
  signal?: AbortSignal;
  random?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  fetchImpl?: typeof fetch;
  onRetry?: (info: RetryEventInfo) => void;
}

export interface RetryContext<T> {
  attempt: number;
  result?: T;
  error?: unknown;
}

export interface RetryEventInfo {
  attempt: number;
  delayMs: number;
  error?: unknown;
  result?: unknown;
}

export interface WithRetryOptions<T> {
  retries?: number;
  maxRetries?: number;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  shouldRetry?: (context: RetryContext<T>) => boolean;
  retryAfterMs?: (context: RetryContext<T>) => number | undefined;
  onRetry?: (info: RetryEventInfo) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

interface TransportSettings {
  timeoutMs: number;
  retries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  headers: string[];
}

const DEFAULT_SETTINGS: TransportSettings = {
  timeoutMs: DEFAULT_TIMEOUT_MS,
  retries: DEFAULT_RETRIES,
  baseDelayMs: DEFAULT_BASE_DELAY_MS,
  maxDelayMs: DEFAULT_MAX_DELAY_MS,
  headers: [],
};

let settings: TransportSettings = { ...DEFAULT_SETTINGS, headers: [] };

function normalizeNonNegativeInt(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(0, Math.floor(numeric));
}

export function parseTimeoutOption(value: unknown, fallback: number = DEFAULT_TIMEOUT_MS): number {
  return normalizeNonNegativeInt(value, fallback);
}

export function parseRetriesOption(value: unknown, fallback: number = DEFAULT_RETRIES): number {
  return normalizeNonNegativeInt(value, fallback);
}

function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error(typeof reason === 'string' ? reason : 'The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function createTimeoutError(timeoutMs: number): Error {
  const error = new Error(`Request timed out after ${timeoutMs}ms`);
  error.name = 'TimeoutError';
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) return Promise.reject(createAbortError(signal));
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError(signal));
      return;
    }
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      cleanup();
      reject(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Compute an exponentially increasing delay with jitter. Attempt is 1-based:
 * attempt 1 waits around baseDelayMs, attempt 2 around 2x, and so on, capped at
 * maxDelayMs. Jitter returns between 50% and 100% of the capped delay.
 */
export function computeBackoffDelay(
  attempt: number,
  baseDelayMs: number = DEFAULT_BASE_DELAY_MS,
  maxDelayMs: number = DEFAULT_MAX_DELAY_MS,
  random: () => number = Math.random,
): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const safeBase = Math.max(0, baseDelayMs);
  const safeMax = Math.max(safeBase, maxDelayMs);
  const exponential = Math.min(safeMax, safeBase * 2 ** (safeAttempt - 1));
  const sample = Math.min(1, Math.max(0, random()));
  const jitter = 0.5 + sample * 0.5;
  return Math.round(exponential * jitter);
}

/**
 * Parse an HTTP Retry-After header value into milliseconds. Supports both
 * delta-seconds and HTTP-date formats. Returns undefined for invalid values.
 */
export function parseRetryAfter(
  value: string | null | undefined,
  now: number = Date.now(),
): number | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Math.round(Number(trimmed) * 1000));
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isNaN(timestamp)) return undefined;
  return Math.max(0, timestamp - now);
}

export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUS_CODES.includes(status);
}

function readHeader(headers: unknown, name: string): string | null {
  if (headers === null || headers === undefined) return null;
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name);
  }
  if (typeof headers === 'object') {
    const record = headers as Record<string, unknown>;
    const direct = record[name] ?? record[name.toLowerCase()];
    if (typeof direct === 'string') return direct;
  }
  return null;
}

function getRetryAfterFromResponse(
  response: unknown,
  now: number = Date.now(),
): number | undefined {
  if (response === null || response === undefined || typeof response !== 'object') return undefined;
  const headers = (response as { headers?: unknown }).headers;
  return parseRetryAfter(readHeader(headers, 'retry-after'), now);
}

function getRetryAfterFromError(error: unknown, now: number = Date.now()): number | undefined {
  if (error === null || error === undefined || typeof error !== 'object') return undefined;
  const candidate = error as {
    retryAfterMs?: unknown;
    response?: { headers?: unknown; status?: number };
  };
  if (typeof candidate.retryAfterMs === 'number' && Number.isFinite(candidate.retryAfterMs)) {
    return Math.max(0, candidate.retryAfterMs);
  }
  if (candidate.response) {
    return getRetryAfterFromResponse(candidate.response, now);
  }
  return undefined;
}

/**
 * Parse custom HTTP header input into a name/value map. Accepts `Name: Value`,
 * `Name=Value`, JSON objects, repeated option arrays, or plain values (treated
 * as an Authorization header). Header values are never included in errors.
 */
export function parseCustomHeaders(input: HeaderInput): Record<string, string> {
  const result: Record<string, string> = {};
  if (input === undefined) return result;

  if (typeof input === 'string') {
    return parseCustomHeaders([input]);
  }

  if (typeof Headers !== 'undefined' && input instanceof Headers) {
    input.forEach((value, name) => {
      result[name] = value;
    });
    return result;
  }

  if (!Array.isArray(input) && typeof input === 'object') {
    for (const [name, value] of Object.entries(input as Record<string, string>)) {
      const cleanName = name.trim();
      if (cleanName.length === 0) {
        throw new Error('Invalid HTTP header: name must not be empty.');
      }
      result[cleanName] = String(value).trim();
    }
    return result;
  }

  const entries = Array.isArray(input) ? input : [];
  for (const rawEntry of entries) {
    const entry = String(rawEntry).trim();
    if (entry.length === 0) continue;

    const looksLikeJson =
      entry.startsWith('{') ||
      entry.startsWith('[') ||
      entry.startsWith('"') ||
      /^-?\d/.test(entry) ||
      entry === 'null' ||
      entry === 'true' ||
      entry === 'false';
    if (looksLikeJson) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(entry);
      } catch {
        throw new Error('Invalid HTTP header JSON: unable to parse header object.');
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Invalid HTTP header JSON: expected an object of header names to values.');
      }
      Object.assign(result, parseCustomHeaders(parsed as Record<string, string>));
      continue;
    }

    let name: string;
    let value: string;
    const colonIndex = entry.indexOf(':');
    if (colonIndex > 0) {
      name = entry.slice(0, colonIndex);
      value = entry.slice(colonIndex + 1);
    } else {
      const equalsIndex = entry.indexOf('=');
      if (equalsIndex > 0 && /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(entry.slice(0, equalsIndex))) {
        name = entry.slice(0, equalsIndex);
        value = entry.slice(equalsIndex + 1);
      } else {
        name = 'Authorization';
        value = entry;
      }
    }

    const cleanName = name.trim();
    if (cleanName.length === 0 || !/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(cleanName)) {
      throw new Error('Invalid HTTP header: name contains unsupported characters.');
    }
    result[cleanName] = value.trim();
  }
  return result;
}

/** Return a copy of a header map with every value replaced by a redaction marker. */
export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const redacted: Record<string, string> = {};
  for (const name of Object.keys(headers)) {
    redacted[name] = REDACTED_HEADER_VALUE;
  }
  return redacted;
}

/** Format a header map for diagnostics without exposing any header values. */
export function formatRedactedHeaders(headers: Record<string, string>): string {
  return Object.keys(headers)
    .map((name) => `${name}: ${REDACTED_HEADER_VALUE}`)
    .join(', ');
}

function normalizeHeaderInput(input: HeaderInput): string[] {
  if (input === undefined) return [];
  if (typeof input === 'string') return [input];
  if (Array.isArray(input)) return input.map(String);
  if (typeof Headers !== 'undefined' && input instanceof Headers) {
    const entries: string[] = [];
    input.forEach((value, name) => entries.push(`${name}: ${value}`));
    return entries;
  }
  return Object.entries(input as Record<string, string>).map(
    ([name, value]) => `${name}: ${value}`,
  );
}

/** Configure process-wide transport defaults, typically from global CLI flags. */
export function configureTransport(options: TransportConfig = {}): TransportSettings {
  settings = {
    timeoutMs: parseTimeoutOption(options.timeoutMs, settings.timeoutMs),
    retries: parseRetriesOption(options.retries, settings.retries),
    baseDelayMs: normalizeNonNegativeInt(options.baseDelayMs, settings.baseDelayMs),
    maxDelayMs: normalizeNonNegativeInt(options.maxDelayMs, settings.maxDelayMs),
    headers:
      options.headers !== undefined ? normalizeHeaderInput(options.headers) : settings.headers,
  };
  return getTransportConfig();
}

export function resetTransportConfig(): TransportSettings {
  settings = { ...DEFAULT_SETTINGS, headers: [] };
  return getTransportConfig();
}

export function getTransportConfig(): TransportSettings {
  return { ...settings, headers: [...settings.headers] };
}

function resolveCustomHeaders(input?: HeaderInput): Record<string, string> {
  const envHeader = process.env[LOOM_RPC_AUTH_HEADER_ENV];
  const headers: Record<string, string> = {};
  if (envHeader !== undefined && envHeader.trim().length > 0) {
    Object.assign(headers, parseCustomHeaders(envHeader));
  }
  if (settings.headers.length > 0) {
    Object.assign(headers, parseCustomHeaders(settings.headers));
  }
  if (input !== undefined) {
    Object.assign(headers, parseCustomHeaders(input));
  }
  return headers;
}

/**
 * Execute an async operation with exponential backoff retries. By default any
 * thrown error except an abort is retried. `shouldRetry` can inspect results
 * and errors, and `retryAfterMs` can override the computed delay (for example
 * to honor a Retry-After header).
 */
export async function withRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: WithRetryOptions<T> = {},
): Promise<T> {
  const retries = normalizeNonNegativeInt(
    options.maxAttempts !== undefined
      ? Math.max(0, options.maxAttempts - 1)
      : (options.maxRetries ?? options.retries),
    DEFAULT_RETRIES,
  );
  const baseDelayMs = normalizeNonNegativeInt(options.baseDelayMs, DEFAULT_BASE_DELAY_MS);
  const maxDelayMs = normalizeNonNegativeInt(options.maxDelayMs, DEFAULT_MAX_DELAY_MS);
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? defaultSleep;
  const shouldRetry =
    options.shouldRetry ??
    ((context: RetryContext<T>) =>
      context.error !== undefined &&
      !isAbortError(context.error) &&
      !isTimeoutError(context.error));

  for (let attempt = 1; ; attempt += 1) {
    if (options.signal?.aborted) {
      throw createAbortError(options.signal);
    }

    try {
      const result = await operation(attempt);
      const context: RetryContext<T> = { attempt, result };
      if (attempt <= retries && shouldRetry(context)) {
        const delayMs =
          options.retryAfterMs?.(context) ??
          computeBackoffDelay(attempt, baseDelayMs, maxDelayMs, random);
        options.onRetry?.({ attempt, delayMs, result });
        logger.verbose(`Retrying request (attempt ${attempt}, delay ${delayMs}ms)`);
        await sleep(delayMs, options.signal);
        continue;
      }
      return result;
    } catch (caught: unknown) {
      if (options.signal?.aborted) {
        throw createAbortError(options.signal);
      }
      const context: RetryContext<T> = { attempt, error: caught };
      if (attempt > retries || !shouldRetry(context)) {
        throw caught;
      }
      const delayMs =
        options.retryAfterMs?.(context) ??
        computeBackoffDelay(attempt, baseDelayMs, maxDelayMs, random);
      options.onRetry?.({ attempt, delayMs, error: caught });
      logger.verbose(
        `Retrying request after error (attempt ${attempt}, delay ${delayMs}ms): ${redactSecrets(
          errorMessage(caught),
        )}`,
      );
      await sleep(delayMs, options.signal);
    }
  }
}

function mergeRequestHeaders(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  custom: Record<string, string>,
): Headers | undefined {
  const headerNames = Object.keys(custom);
  if (headerNames.length === 0 && init?.headers === undefined) {
    if (typeof Request !== 'undefined' && input instanceof Request) {
      return new Headers(input.headers);
    }
    return undefined;
  }

  const headers = new Headers();
  for (const [name, value] of Object.entries(custom)) {
    headers.set(name, value);
  }
  if (typeof Request !== 'undefined' && input instanceof Request) {
    input.headers.forEach((value, name) => headers.set(name, value));
  }
  if (init?.headers !== undefined) {
    new Headers(init.headers).forEach((value, name) => headers.set(name, value));
  }
  return headers;
}

function urlForLogging(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (typeof URL !== 'undefined' && input instanceof URL) return input.toString();
  if (typeof Request !== 'undefined' && input instanceof Request) return input.url;
  return String(input);
}

async function fetchWithAttemptTimeout(
  fetchImpl: typeof fetch,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
): Promise<Response> {
  if (externalSignal?.aborted) {
    throw createAbortError(externalSignal);
  }

  const controller = new AbortController();
  const onExternalAbort = (): void => {
    controller.abort(externalSignal?.reason);
  };
  if (externalSignal) {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener(
      'abort',
      () => {
        reject(createAbortError(controller.signal));
      },
      { once: true },
    );
  });
  // Keep a rejection handler attached so an abort after settlement never leaks.
  abortPromise.catch(() => undefined);

  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      controller.abort(createTimeoutError(timeoutMs));
    }, timeoutMs);
  }

  try {
    const requestInit: RequestInit = { ...init, signal: controller.signal };
    const response = await Promise.race([fetchImpl(input, requestInit), abortPromise]);
    return response;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

function shouldRetryResponseOrError(
  externalSignal: AbortSignal | undefined,
  context: RetryContext<Response>,
): boolean {
  if (externalSignal?.aborted) return false;
  if (context.error !== undefined) {
    if (isAbortError(context.error) && !isTimeoutError(context.error)) return false;
    if (isTimeoutError(context.error)) return true;
    return true;
  }
  if (context.result !== undefined && typeof context.result.status === 'number') {
    return isRetryableStatus(context.result.status);
  }
  return false;
}

function retryAfterFromContext(context: RetryContext<Response>): number | undefined {
  if (context.result !== undefined) {
    return getRetryAfterFromResponse(context.result);
  }
  if (context.error !== undefined) {
    return getRetryAfterFromError(context.error);
  }
  return undefined;
}

/**
 * Create a resilient fetch implementation that applies configured headers,
 * per-attempt timeouts, exponential backoff retries, and Retry-After support.
 */
export function createResilientFetch(options: TransportConfig = {}): typeof fetch {
  const timeoutMs = parseTimeoutOption(options.timeoutMs, settings.timeoutMs);
  const retries = parseRetriesOption(options.retries, settings.retries);
  const baseDelayMs = normalizeNonNegativeInt(options.baseDelayMs, settings.baseDelayMs);
  const maxDelayMs = normalizeNonNegativeInt(options.maxDelayMs, settings.maxDelayMs);
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? defaultSleep;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const customHeaders = resolveCustomHeaders(options.headers);
  const externalSignal = options.signal;

  const resilient = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const headers = mergeRequestHeaders(input, init, customHeaders);
    const mergedInit: RequestInit | undefined =
      init === undefined && headers === undefined ? undefined : { ...init, headers };
    const requestSignal = init?.signal ?? externalSignal;
    const method =
      init?.method ??
      (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET');
    const startedAt = Date.now();

    try {
      const response = await withRetry<Response>(
        () => fetchWithAttemptTimeout(fetchImpl, input, mergedInit, timeoutMs, requestSignal),
        {
          retries,
          baseDelayMs,
          maxDelayMs,
          signal: requestSignal ?? undefined,
          random,
          sleep,
          shouldRetry: (context) => shouldRetryResponseOrError(requestSignal ?? undefined, context),
          retryAfterMs: retryAfterFromContext,
          onRetry: (info) => {
            options.onRetry?.(info);
          },
        },
      );
      logger.logRequestTiming(String(method), Date.now() - startedAt, urlForLogging(input));
      return response;
    } catch (error: unknown) {
      logger.logRequestTiming(String(method), Date.now() - startedAt, urlForLogging(input));
      throw error;
    }
  };

  return resilient as typeof fetch;
}

/** One-shot resilient fetch wrapper. */
export function resilientFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  options: TransportConfig = {},
): Promise<Response> {
  return createResilientFetch(options)(input, init);
}

export const createRetryFetch = createResilientFetch;
export const fetchWithRetry = resilientFetch;
export const parseRetryAfterMs = parseRetryAfter;
export const parseHeaders = parseCustomHeaders;
export const redactHeaderValues = redactHeaders;
