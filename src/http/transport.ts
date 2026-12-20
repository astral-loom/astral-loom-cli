import { redactSecrets } from '../security/redact.js';

export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_RETRIES = 3;
export const DEFAULT_BASE_DELAY_MS = 300;
export const DEFAULT_MAX_DELAY_MS = 10_000;

const RETRYABLE_STATUS_CODES = new Set([408, 429, 500, 502, 503, 504]);
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const RETRYABLE_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
]);

export interface RetryOptions {
  retries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  random?: () => number;
  shouldRetry?: (error: unknown, attempt: number) => boolean;
  getRetryDelayMs?: (error: unknown, attempt: number) => number | null;
  onRetry?: (attempt: number, delayMs: number, reason: string) => void;
}

export interface TransportOptions {
  timeoutMs?: number;
  retries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  random?: () => number;
  retryNonIdempotent?: boolean;
  onRetry?: (attempt: number, delayMs: number, reason: string) => void;
}

export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUS_CODES.has(status);
}

export function isRetryableNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'TimeoutError') return true;
  if (error.name === 'AbortError') return false;

  const candidate = error as Error & { code?: string; cause?: { code?: string } };
  const code = candidate.code ?? candidate.cause?.code;
  if (code && RETRYABLE_ERROR_CODES.has(code)) return true;

  return /fetch failed|network|socket hang up|econnreset|etimedout/i.test(error.message);
}

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : null;
  }

  const targetMs = Date.parse(trimmed);
  if (Number.isNaN(targetMs)) return null;
  return Math.max(0, targetMs - nowMs);
}

export function computeBackoffDelayMs(
  attempt: number,
  baseDelayMs: number = DEFAULT_BASE_DELAY_MS,
  maxDelayMs: number = DEFAULT_MAX_DELAY_MS,
  random: () => number = Math.random,
): number {
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt));
  const jitter = 0.5 + random() * 0.5;
  return Math.min(maxDelayMs, Math.round(exponential * jitter));
}

export function parseHeaderOption(raw: string): [string, string] {
  const separator = raw.indexOf(':');
  if (separator <= 0) {
    throw new Error('Invalid header format. Expected "Name: Value".');
  }
  const name = raw.slice(0, separator).trim();
  const value = raw.slice(separator + 1).trim();
  if (!name || !value) {
    throw new Error('Invalid header format. Both header name and value must be non-empty.');
  }
  return [name, value];
}

export function resolveCustomHeaders(
  cliHeaders: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const headers: Record<string, string> = {};

  const envAuth = env.LOOM_RPC_AUTH_HEADER?.trim();
  if (envAuth) {
    if (envAuth.includes(':')) {
      const [name, value] = parseHeaderOption(envAuth);
      headers[name] = value;
    } else {
      headers.Authorization = envAuth;
    }
  }

  for (const raw of cliHeaders) {
    const [name, value] = parseHeaderOption(raw);
    headers[name] = value;
  }

  return headers;
}

export function sanitizeTransportError(message: string, headers?: Record<string, string>): string {
  let sanitized = message;
  if (headers) {
    for (const value of Object.values(headers)) {
      if (value && value.length >= 4) {
        sanitized = sanitized.split(value).join('[REDACTED]');
      }
    }
  }
  return redactSecrets(sanitized);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const maxRetries = Math.max(0, Math.floor(options.retries ?? DEFAULT_RETRIES));
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const random = options.random ?? Math.random;
  const shouldRetry = options.shouldRetry ?? isRetryableNetworkError;

  let attempt = 0;
  for (;;) {
    try {
      return await operation(attempt);
    } catch (error: unknown) {
      if (attempt >= maxRetries || !shouldRetry(error, attempt)) {
        throw error;
      }
      const overrideDelay = options.getRetryDelayMs?.(error, attempt);
      const delayMs =
        overrideDelay !== null && overrideDelay !== undefined
          ? Math.min(maxDelayMs, overrideDelay)
          : computeBackoffDelayMs(attempt, baseDelayMs, maxDelayMs, random);
      const reason = error instanceof Error ? error.message : String(error);
      options.onRetry?.(attempt + 1, delayMs, reason);
      await sleep(delayMs);
      attempt += 1;
    }
  }
}

export function createResilientFetch(options: TransportOptions = {}): typeof fetch {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retries = Math.max(0, Math.floor(options.retries ?? DEFAULT_RETRIES));
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const random = options.random ?? Math.random;
  const defaultHeaders = options.headers ?? resolveCustomHeaders();

  return async function resilientFetchImpl(
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> {
    const method = (init?.method ?? 'GET').toUpperCase();
    const canRetry = options.retryNonIdempotent === true || IDEMPOTENT_METHODS.has(method);
    const maxAttempts = canRetry ? retries : 0;

    const mergedHeaders = new Headers(defaultHeaders);
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        mergedHeaders.set(key, value);
      });
    }

    const executeAttempt = async (): Promise<Response> => {
      const controller = new AbortController();
      let timedOut = false;

      const onExternalAbort = () => {
        controller.abort(init?.signal?.reason);
      };

      if (init?.signal) {
        if (init.signal.aborted) {
          controller.abort(init.signal.reason);
        } else {
          init.signal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              controller.abort();
            }, timeoutMs)
          : undefined;

      try {
        return await fetchImpl(input, {
          ...init,
          headers: mergedHeaders,
          signal: controller.signal,
        });
      } catch (error: unknown) {
        if (timedOut) {
          const timeoutErr = new Error(`Request timed out after ${timeoutMs}ms`);
          timeoutErr.name = 'TimeoutError';
          throw timeoutErr;
        }
        if (error instanceof Error) {
          const cleaned = sanitizeTransportError(error.message, defaultHeaders);
          if (cleaned !== error.message) {
            const safeError = new Error(cleaned);
            safeError.name = error.name;
            throw safeError;
          }
        }
        throw error;
      } finally {
        if (timer) clearTimeout(timer);
        if (init?.signal) {
          init.signal.removeEventListener('abort', onExternalAbort);
        }
      }
    };

    let attempt = 0;
    for (;;) {
      try {
        const response = await executeAttempt();
        if (attempt < maxAttempts && isRetryableStatus(response.status)) {
          const retryAfter = parseRetryAfterMs(response.headers?.get?.('retry-after'));
          const delayMs =
            retryAfter !== null
              ? Math.min(maxDelayMs, retryAfter)
              : computeBackoffDelayMs(attempt, baseDelayMs, maxDelayMs, random);
          options.onRetry?.(attempt + 1, delayMs, `HTTP ${response.status}`);
          await sleep(delayMs);
          attempt += 1;
          continue;
        }
        return response;
      } catch (error: unknown) {
        if (attempt >= maxAttempts || !isRetryableNetworkError(error)) {
          throw error;
        }
        const delayMs = computeBackoffDelayMs(attempt, baseDelayMs, maxDelayMs, random);
        const reason = sanitizeTransportError(
          error instanceof Error ? error.message : String(error),
          defaultHeaders,
        );
        options.onRetry?.(attempt + 1, delayMs, reason);
        await sleep(delayMs);
        attempt += 1;
      }
    }
  };
}

export async function resilientFetch(
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
  options?: TransportOptions,
): Promise<Response> {
  return createResilientFetch(options)(input, init);
}
