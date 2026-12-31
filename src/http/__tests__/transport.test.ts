import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { configureLogger, resetLogger } from '../../logger.js';
import {
  DEFAULT_BASE_DELAY_MS,
  DEFAULT_MAX_DELAY_MS,
  DEFAULT_RETRIES,
  DEFAULT_TIMEOUT_MS,
  LOOM_RPC_AUTH_HEADER_ENV,
  REDACTED_HEADER_VALUE,
  RETRYABLE_STATUS_CODES,
  computeBackoffDelay,
  configureTransport,
  createResilientFetch,
  createRetryFetch,
  defaultSleep,
  fetchWithRetry,
  formatRedactedHeaders,
  getTransportConfig,
  isRetryableStatus,
  parseCustomHeaders,
  parseHeaders,
  parseRetriesOption,
  parseRetryAfter,
  parseRetryAfterMs,
  parseTimeoutOption,
  redactHeaderValues,
  redactHeaders,
  resetTransportConfig,
  resilientFetch,
  withRetry,
} from '../transport.js';

function mockFetch(
  handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return vi.fn(handler) as unknown as typeof fetch;
}

function headerValue(init: RequestInit | undefined, name: string): string | null {
  if (!init?.headers) return null;
  return new Headers(init.headers).get(name);
}

describe('resilient HTTP transport', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env[LOOM_RPC_AUTH_HEADER_ENV];
    resetTransportConfig();
    resetLogger();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.useRealTimers();
    resetTransportConfig();
    resetLogger();
    vi.restoreAllMocks();
  });

  describe('option parsing', () => {
    it('normalizes timeout and retry values', () => {
      expect(DEFAULT_TIMEOUT_MS).toBe(10000);
      expect(DEFAULT_RETRIES).toBe(3);
      expect(DEFAULT_BASE_DELAY_MS).toBe(250);
      expect(DEFAULT_MAX_DELAY_MS).toBe(10000);
      expect(RETRYABLE_STATUS_CODES).toEqual([429, 503]);

      expect(parseTimeoutOption(undefined)).toBe(DEFAULT_TIMEOUT_MS);
      expect(parseTimeoutOption(null)).toBe(DEFAULT_TIMEOUT_MS);
      expect(parseTimeoutOption('')).toBe(DEFAULT_TIMEOUT_MS);
      expect(parseTimeoutOption('Infinity')).toBe(DEFAULT_TIMEOUT_MS);
      expect(parseTimeoutOption(Number.NaN, 12)).toBe(12);
      expect(parseTimeoutOption(500)).toBe(500);
      expect(parseTimeoutOption('500.9')).toBe(500);
      expect(parseTimeoutOption(-10)).toBe(0);

      expect(parseRetriesOption(undefined)).toBe(DEFAULT_RETRIES);
      expect(parseRetriesOption('2')).toBe(2);
      expect(parseRetriesOption(-2)).toBe(0);
      expect(parseRetriesOption('nope', 4)).toBe(4);
    });

    it('computes exponential backoff with jitter and caps', () => {
      expect(computeBackoffDelay(1, 100, 1000, () => 0)).toBe(50);
      expect(computeBackoffDelay(1, 100, 1000, () => 1)).toBe(100);
      expect(computeBackoffDelay(2, 100, 1000, () => 0)).toBe(100);
      expect(computeBackoffDelay(3, 100, 250, () => 1)).toBe(250);
      expect(computeBackoffDelay(0, -10, 100, () => 0.5)).toBe(0);
      expect(computeBackoffDelay(1, 100, 1000, () => 2)).toBe(100);
      expect(computeBackoffDelay(1, 100, 1000, () => -2)).toBe(50);
      expect(computeBackoffDelay(2, 100, 50, () => 1)).toBe(100);
    });

    it('parses Retry-After delta seconds and HTTP dates', () => {
      expect(parseRetryAfter(undefined)).toBeUndefined();
      expect(parseRetryAfter(null)).toBeUndefined();
      expect(parseRetryAfter('')).toBeUndefined();
      expect(parseRetryAfter('   ')).toBeUndefined();
      expect(parseRetryAfter('0')).toBe(0);
      expect(parseRetryAfter('1.5')).toBe(1500);
      expect(parseRetryAfter('not-a-date')).toBeUndefined();
      expect(parseRetryAfter(new Date(10000).toUTCString(), 0)).toBe(10000);
      expect(parseRetryAfter(new Date(1000).toUTCString(), 5000)).toBe(0);
      expect(parseRetryAfterMs).toBe(parseRetryAfter);
    });

    it('identifies retryable statuses', () => {
      expect(isRetryableStatus(429)).toBe(true);
      expect(isRetryableStatus(503)).toBe(true);
      expect(isRetryableStatus(400)).toBe(false);
      expect(isRetryableStatus(500)).toBe(false);
    });
  });

  describe('header parsing and redaction', () => {
    it('parses strings, arrays, objects, JSON, and Headers', () => {
      expect(parseCustomHeaders(undefined)).toEqual({});
      expect(parseCustomHeaders('Authorization: Bearer abc')).toEqual({
        Authorization: 'Bearer abc',
      });
      expect(parseCustomHeaders('X-Api-Key=abc')).toEqual({ 'X-Api-Key': 'abc' });
      expect(parseCustomHeaders('plain-token')).toEqual({ Authorization: 'plain-token' });
      expect(parseCustomHeaders('bad name=value')).toEqual({
        Authorization: 'bad name=value',
      });
      expect(parseCustomHeaders('X-Colon: a:b')).toEqual({ 'X-Colon': 'a:b' });
      expect(parseCustomHeaders({ ' X-Object ': ' value ' })).toEqual({ 'X-Object': 'value' });
      expect(parseCustomHeaders(['', '  ', 'X-One: 1', 'X-Two=2'])).toEqual({
        'X-One': '1',
        'X-Two': '2',
      });
      expect(parseCustomHeaders(['{"X-Json":"yes"}'])).toEqual({ 'X-Json': 'yes' });
      const headers = new Headers();
      headers.set('X-Header', 'head');
      expect(parseCustomHeaders(headers)).toEqual({ 'x-header': 'head' });
      expect(parseHeaders).toBe(parseCustomHeaders);
    });

    it('rejects malformed headers without leaking values', () => {
      expect(() => parseCustomHeaders({ '  ': 'secret' })).toThrow('name must not be empty');
      expect(() => parseCustomHeaders(['{not-json'])).toThrow('unable to parse');
      expect(() => parseCustomHeaders(['{"ok":true'])).toThrow('unable to parse');
      expect(() => parseCustomHeaders(['[]'])).toThrow('expected an object');
      expect(() => parseCustomHeaders(['42'])).toThrow('expected an object');
      expect(() => parseCustomHeaders(['null'])).toThrow('expected an object');
      expect(parseCustomHeaders(['{"a":1}'])).toEqual({ a: '1' });
      expect(() => parseCustomHeaders(['bad name: secret-value'])).toThrow(
        'unsupported characters',
      );
    });

    it('redacts header values for diagnostics', () => {
      const headers = { Authorization: 'Bearer secret', 'X-Api-Key': 'token' };
      expect(redactHeaders(headers)).toEqual({
        Authorization: REDACTED_HEADER_VALUE,
        'X-Api-Key': REDACTED_HEADER_VALUE,
      });
      expect(formatRedactedHeaders(headers)).toBe(
        'Authorization: [REDACTED], X-Api-Key: [REDACTED]',
      );
      expect(redactHeaderValues).toBe(redactHeaders);
    });
  });

  describe('global transport configuration', () => {
    it('merges and resets settings', () => {
      expect(getTransportConfig()).toEqual({
        timeoutMs: DEFAULT_TIMEOUT_MS,
        retries: DEFAULT_RETRIES,
        baseDelayMs: DEFAULT_BASE_DELAY_MS,
        maxDelayMs: DEFAULT_MAX_DELAY_MS,
        headers: [],
      });
      expect(configureTransport()).toEqual(getTransportConfig());
      configureTransport({
        timeoutMs: 100,
        retries: 2,
        baseDelayMs: 20,
        maxDelayMs: 200,
        headers: 'X-One: 1',
      });
      expect(getTransportConfig()).toEqual({
        timeoutMs: 100,
        retries: 2,
        baseDelayMs: 20,
        maxDelayMs: 200,
        headers: ['X-One: 1'],
      });

      configureTransport({ headers: ['X-Two: 2'] });
      expect(getTransportConfig().headers).toEqual(['X-Two: 2']);
      configureTransport({ headers: new Headers({ 'X-Three': '3' }) });
      expect(getTransportConfig().headers).toEqual(['x-three: 3']);
      configureTransport({ headers: { 'X-Four': '4' } });
      expect(getTransportConfig().headers).toEqual(['X-Four: 4']);
      configureTransport({ timeoutMs: Number.NaN, retries: -1 });
      expect(getTransportConfig().timeoutMs).toBe(100);
      expect(getTransportConfig().retries).toBe(0);

      const snapshot = getTransportConfig();
      snapshot.headers.push('mutated');
      expect(getTransportConfig().headers).not.toContain('mutated');

      resetTransportConfig();
      expect(getTransportConfig().timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
    });
  });

  describe('defaultSleep', () => {
    it('resolves immediately for non-positive durations unless aborted', async () => {
      await expect(defaultSleep(0)).resolves.toBeUndefined();
      await expect(defaultSleep(-5)).resolves.toBeUndefined();
      const aborted = new AbortController();
      aborted.abort();
      await expect(defaultSleep(0, aborted.signal)).rejects.toThrow();
    });

    it('waits for the timer and rejects on abort', async () => {
      vi.useFakeTimers();
      const pending = defaultSleep(25);
      await vi.advanceTimersByTimeAsync(25);
      await expect(pending).resolves.toBeUndefined();

      const abortedBefore = new AbortController();
      abortedBefore.abort('already');
      await expect(defaultSleep(10, abortedBefore.signal)).rejects.toThrow('already');

      const controller = new AbortController();
      const interrupted = defaultSleep(1000, controller.signal);
      const assertion = expect(interrupted).rejects.toThrow('stop');
      controller.abort('stop');
      await assertion;
    });
  });

  describe('withRetry', () => {
    it('returns on success and calls onRetry with exponential delays', async () => {
      const operation = vi.fn(async (attempt: number) => {
        if (attempt < 3) throw new Error(`fail ${attempt}`);
        return 'ok';
      });
      const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
      const onRetry = vi.fn();
      const result = await withRetry(operation, {
        retries: 2,
        baseDelayMs: 100,
        maxDelayMs: 1000,
        random: () => 0,
        sleep,
        onRetry,
      });
      expect(result).toBe('ok');
      expect(operation).toHaveBeenCalledTimes(3);
      expect(sleep.mock.calls.map((call) => call[0])).toEqual([50, 100]);
      expect(onRetry).toHaveBeenNthCalledWith(1, {
        attempt: 1,
        delayMs: 50,
        error: new Error('fail 1'),
      });
      expect(onRetry).toHaveBeenNthCalledWith(2, {
        attempt: 2,
        delayMs: 100,
        error: new Error('fail 2'),
      });
    });

    it('supports result-based retries, custom delays, and maxAttempts', async () => {
      let resultCalls = 0;
      const operation = vi.fn(async (_attempt: number): Promise<{ done: boolean }> => {
        resultCalls += 1;
        return { done: resultCalls > 1 };
      });
      const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
      const onRetry = vi.fn();
      const result = await withRetry(operation, {
        retries: 1,
        shouldRetry: (context) => context.result?.done === false,
        retryAfterMs: (context) => (context.result?.done === false ? 7 : undefined),
        sleep,
        onRetry,
      });
      expect(result).toEqual({ done: true });
      expect(sleep).toHaveBeenCalledWith(7, undefined);
      expect(onRetry).toHaveBeenCalledWith({
        attempt: 1,
        delayMs: 7,
        result: { done: false },
      });

      const alwaysFail = vi.fn(async () => {
        throw new Error('always');
      });
      await expect(
        withRetry(alwaysFail, { maxAttempts: 2, baseDelayMs: 0, sleep }),
      ).rejects.toThrow('always');
      expect(alwaysFail).toHaveBeenCalledTimes(2);
    });

    it('uses default retry policy and restores error/result branches', async () => {
      const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
      let attempts = 0;
      const result = await withRetry(
        async () => {
          attempts += 1;
          if (attempts === 1) throw 'string error';
          return 'ok';
        },
        { retries: 1, baseDelayMs: 10, random: () => 1, sleep },
      );
      expect(result).toBe('ok');
      expect(sleep).toHaveBeenCalledTimes(1);

      const abortError = Object.assign(new Error('cancelled'), { name: 'AbortError' });
      await expect(
        withRetry(
          async () => {
            throw abortError;
          },
          { retries: 2, sleep },
        ),
      ).rejects.toThrow('cancelled');
      expect(sleep).toHaveBeenCalledTimes(1);

      const timeoutError = Object.assign(new Error('slow'), { name: 'TimeoutError' });
      await expect(
        withRetry(
          async () => {
            throw timeoutError;
          },
          { retries: 2, sleep },
        ),
      ).rejects.toThrow('slow');
      expect(sleep).toHaveBeenCalledTimes(1);

      await expect(
        withRetry(
          async () => {
            throw new Error('no retry');
          },
          { retries: 2, shouldRetry: () => false, sleep },
        ),
      ).rejects.toThrow('no retry');
    });

    it('honors custom retryAfterMs and error delays', async () => {
      const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
      let attempts = 0;
      const result = await withRetry(
        async () => {
          attempts += 1;
          if (attempts === 1) throw new Error('rate limited');
          return 'ok';
        },
        {
          retries: 1,
          retryAfterMs: (context) => (context.error ? 42 : undefined),
          sleep,
        },
      );
      expect(result).toBe('ok');
      expect(sleep).toHaveBeenCalledWith(42, undefined);
    });

    it('checks signals before attempts and after failures', async () => {
      const controller = new AbortController();
      controller.abort('stopped');
      const operation = vi.fn(async () => 'never');
      await expect(withRetry(operation, { signal: controller.signal })).rejects.toThrow('stopped');
      expect(operation).not.toHaveBeenCalled();

      const reason = new Error('reason');
      const abortedWithError = new AbortController();
      abortedWithError.abort(reason);
      await expect(withRetry(operation, { signal: abortedWithError.signal })).rejects.toBe(reason);

      const midAttempt = new AbortController();
      await expect(
        withRetry(
          async () => {
            midAttempt.abort('mid');
            throw new Error('ignored');
          },
          { signal: midAttempt.signal },
        ),
      ).rejects.toThrow('mid');
    });
  });

  describe('createResilientFetch', () => {
    it('applies headers from env, config, options, Request, and init', async () => {
      process.env[LOOM_RPC_AUTH_HEADER_ENV] = 'Authorization: Bearer env-token';
      configureTransport({ headers: ['X-Config: config'] });
      const fetchImpl = mockFetch(async () => new Response('ok', { status: 200 }));
      const request = new Request('https://example.com/request', {
        method: 'POST',
        headers: { 'X-Base': 'base' },
      });
      const resilient = createResilientFetch({
        fetchImpl,
        timeoutMs: 0,
        retries: 0,
        headers: ['X-Option: option'],
      });
      await resilient(request, { headers: { 'X-Init': 'init' } });
      const init = vi.mocked(fetchImpl).mock.calls[0][1];
      expect(headerValue(init, 'authorization')).toBe('Bearer env-token');
      expect(headerValue(init, 'x-config')).toBe('config');
      expect(headerValue(init, 'x-option')).toBe('option');
      expect(headerValue(init, 'x-base')).toBe('base');
      expect(headerValue(init, 'x-init')).toBe('init');
    });

    it('preserves Request headers when no additional headers are configured', async () => {
      const fetchImpl = mockFetch(async () => new Response('ok', { status: 200 }));
      const request = new Request('https://example.com/request', {
        headers: { 'X-Base': 'base' },
      });
      await createResilientFetch({ fetchImpl, timeoutMs: 0, retries: 0 })(request);
      const init = vi.mocked(fetchImpl).mock.calls[0][1];
      expect(headerValue(init, 'x-base')).toBe('base');
    });

    it('handles blank env headers and URL or custom string inputs', async () => {
      process.env[LOOM_RPC_AUTH_HEADER_ENV] = '   ';
      const fetchImpl = mockFetch(async () => new Response('ok', { status: 200 }));
      const resilient = createResilientFetch({ fetchImpl, timeoutMs: 0, retries: 0 });
      await resilient(new URL('https://example.com/url'));
      await resilient({ toString: () => 'custom-target' } as unknown as RequestInfo);
      expect(vi.mocked(fetchImpl)).toHaveBeenCalledTimes(2);
    });

    it('retries 429 responses and honors Retry-After', async () => {
      const fetchImpl = vi
        .fn()
        .mockResolvedValueOnce(
          new Response('slow down', { status: 429, headers: { 'Retry-After': '0' } }),
        )
        .mockResolvedValueOnce(new Response('ok', { status: 200 }));
      const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
      const onRetry = vi.fn();
      const resilient = createResilientFetch({
        fetchImpl: fetchImpl as unknown as typeof fetch,
        timeoutMs: 0,
        retries: 1,
        sleep,
        onRetry,
      });
      const response = await resilient('https://example.com/retry');
      expect(response.status).toBe(200);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenCalledWith(0, undefined);
      expect(onRetry).toHaveBeenCalledWith(expect.objectContaining({ attempt: 1, delayMs: 0 }));
    });

    it('retries 503 responses up to the configured limit and returns the last response', async () => {
      const fetchImpl = vi
        .fn()
        .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
        .mockResolvedValueOnce(new Response('still unavailable', { status: 503 }));
      const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
      const resilient = createResilientFetch({
        fetchImpl: fetchImpl as unknown as typeof fetch,
        timeoutMs: 0,
        retries: 1,
        baseDelayMs: 0,
        sleep,
      });
      const response = await resilient('https://example.com/down');
      expect(response.status).toBe(503);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    });

    it('does not retry non-retryable statuses', async () => {
      const fetchImpl = vi.fn().mockResolvedValue(new Response('nope', { status: 400 }));
      const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
      const resilient = createResilientFetch({
        fetchImpl: fetchImpl as unknown as typeof fetch,
        timeoutMs: 0,
        retries: 2,
        sleep,
      });
      const response = await resilient('https://example.com/bad');
      expect(response.status).toBe(400);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    });

    it('handles response results without a numeric status', async () => {
      const fetchImpl = mockFetch(async () => ({ ok: true }) as Response);
      const responsive = createResilientFetch({
        fetchImpl,
        timeoutMs: 0,
        retries: 2,
      });
      await expect(responsive('https://example.com/odd')).resolves.toEqual({ ok: true });
    });

    it('retries network errors with exponential backoff', async () => {
      const fetchImpl = vi
        .fn()
        .mockRejectedValueOnce(new Error('connection reset'))
        .mockRejectedValueOnce(new Error('connection reset again'))
        .mockResolvedValueOnce(new Response('ok', { status: 200 }));
      const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
      const onRetry = vi.fn();
      const resilient = createResilientFetch({
        fetchImpl: fetchImpl as unknown as typeof fetch,
        timeoutMs: 0,
        retries: 2,
        baseDelayMs: 100,
        maxDelayMs: 1000,
        random: () => 0,
        sleep,
        onRetry,
      });
      const response = await resilient('https://example.com/network');
      expect(response.status).toBe(200);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      expect(sleep.mock.calls.map((call) => call[0])).toEqual([50, 100]);
      expect(onRetry).toHaveBeenCalledTimes(2);
    });

    it('uses retryAfterMs and Retry-After from thrown errors', async () => {
      const firstError = Object.assign(new Error('rate limited'), { retryAfterMs: 40 });
      const fetchImpl = vi
        .fn()
        .mockRejectedValueOnce(firstError)
        .mockResolvedValueOnce(new Response('ok', { status: 200 }));
      const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
      const resilient = createResilientFetch({
        fetchImpl: fetchImpl as unknown as typeof fetch,
        timeoutMs: 0,
        retries: 1,
        sleep,
      });
      await resilient('https://example.com/error-delay');
      expect(sleep).toHaveBeenCalledWith(40, undefined);

      sleep.mockClear();
      const responseError = Object.assign(new Error('limited'), {
        retryAfterMs: Number.NaN,
        response: { headers: { 'retry-after': '1' } },
      });
      const secondFetch = vi
        .fn()
        .mockRejectedValueOnce(responseError)
        .mockResolvedValueOnce(new Response('ok', { status: 200 }));
      const resilientTwo = createResilientFetch({
        fetchImpl: secondFetch as unknown as typeof fetch,
        timeoutMs: 0,
        retries: 1,
        sleep,
      });
      await resilientTwo('https://example.com/error-response-delay');
      expect(sleep).toHaveBeenCalledWith(1000, undefined);

      sleep.mockClear();
      const badResponseError = Object.assign(new Error('limited'), {
        response: 'invalid',
      });
      const thirdFetch = vi
        .fn()
        .mockRejectedValueOnce(badResponseError)
        .mockResolvedValueOnce(new Response('ok', { status: 200 }));
      const resilientThree = createResilientFetch({
        fetchImpl: thirdFetch as unknown as typeof fetch,
        timeoutMs: 0,
        retries: 1,
        baseDelayMs: 0,
        sleep,
      });
      await resilientThree('https://example.com/error-bad-response');
      expect(sleep).toHaveBeenCalledTimes(1);
    });

    it('retries timeout errors and does not retry aborts', async () => {
      const fetchImpl = vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error('slow'), { name: 'TimeoutError' }))
        .mockResolvedValueOnce(new Response('ok', { status: 200 }));
      const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
      const resilient = createResilientFetch({
        fetchImpl: fetchImpl as unknown as typeof fetch,
        timeoutMs: 0,
        retries: 1,
        baseDelayMs: 0,
        sleep,
      });
      await expect(resilient('https://example.com/timeout')).resolves.toHaveProperty('status', 200);

      const abortFetch = vi
        .fn()
        .mockRejectedValue(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      const abortSleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
      const abortResilient = createResilientFetch({
        fetchImpl: abortFetch as unknown as typeof fetch,
        timeoutMs: 0,
        retries: 2,
        sleep: abortSleep,
      });
      await expect(abortResilient('https://example.com/abort')).rejects.toThrow('aborted');
      expect(abortSleep).not.toHaveBeenCalled();
    });

    it('times out hung requests and supports retries with fake timers', async () => {
      vi.useFakeTimers();
      const fetchImpl = vi.fn(() => new Promise<Response>(() => {}));
      const resilient = createResilientFetch({
        fetchImpl: fetchImpl as unknown as typeof fetch,
        timeoutMs: 25,
        retries: 0,
      });
      const promise = resilient('https://example.com/hung');
      const assertion = expect(promise).rejects.toThrow('Request timed out after 25ms');
      await vi.advanceTimersByTimeAsync(25);
      await assertion;
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it('aborts pending requests via external signal', async () => {
      const controller = new AbortController();
      const fetchImpl = vi.fn(() => new Promise<Response>(() => {}));
      const resilient = createResilientFetch({
        fetchImpl: fetchImpl as unknown as typeof fetch,
        timeoutMs: 0,
        retries: 1,
        signal: controller.signal,
      });
      const promise = resilient('https://example.com/pending');
      controller.abort('cancelled');
      await expect(promise).rejects.toThrow('cancelled');
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      const preAborted = new AbortController();
      preAborted.abort('pre-cancelled');
      const neverCalled = vi.fn();
      await expect(
        createResilientFetch({
          fetchImpl: neverCalled as unknown as typeof fetch,
          timeoutMs: 0,
          retries: 0,
          signal: preAborted.signal,
        })('https://example.com/pre'),
      ).rejects.toThrow('pre-cancelled');
      expect(neverCalled).not.toHaveBeenCalled();
    });

    it('stops retrying when the external signal aborts inside a request', async () => {
      const controller = new AbortController();
      const fetchImpl = mockFetch(async () => {
        controller.abort('late');
        return new Response('slow down', { status: 429 });
      });
      const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
      const resilient = createResilientFetch({
        fetchImpl,
        timeoutMs: 0,
        retries: 2,
        sleep,
        signal: controller.signal,
      });
      const response = await resilient('https://example.com/late-abort');
      expect(response.status).toBe(429);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    });

    it('logs timing in verbose mode without exposing header values', async () => {
      configureLogger({ verbose: true, color: false });
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      process.env[LOOM_RPC_AUTH_HEADER_ENV] = 'Authorization: Bearer secret-token';
      const fetchImpl = mockFetch(async () => new Response('ok', { status: 200 }));
      const resilient = createResilientFetch({
        timeoutMs: 0,
        retries: 0,
        fetchImpl,
      });
      await resilient('https://example.com/logged');
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('[verbose] GET https://example.com/logged'),
      );
      expect(errorSpy.mock.calls.flat().join(' ')).not.toContain('secret-token');

      errorSpy.mockClear();
      const request = new Request('https://example.com/request-method', { method: 'POST' });
      await resilient(request);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('[verbose] POST https://example.com/request-method'),
      );
    });

    it('logs timing when a request ultimately fails', async () => {
      configureLogger({ verbose: true, color: false });
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const fetchImpl = mockFetch(async () => {
        throw new Error('down');
      });
      const resilient = createResilientFetch({
        timeoutMs: 0,
        retries: 0,
        fetchImpl,
      });
      await expect(resilient('https://example.com/fail')).rejects.toThrow('down');
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('[verbose] GET https://example.com/fail'),
      );
    });

    it('supports one-shot and alias wrappers', async () => {
      const fetchImpl = mockFetch(async () => new Response('ok', { status: 200 }));
      await expect(
        resilientFetch('https://example.com/one', undefined, {
          fetchImpl,
          timeoutMs: 0,
          retries: 0,
        }),
      ).resolves.toHaveProperty('status', 200);
      await expect(
        fetchWithRetry('https://example.com/two', undefined, {
          fetchImpl,
          timeoutMs: 0,
          retries: 0,
        }),
      ).resolves.toHaveProperty('status', 200);
      expect(createRetryFetch).toBe(createResilientFetch);
      expect(fetchWithRetry).toBe(resilientFetch);
      expect(vi.mocked(fetchImpl)).toHaveBeenCalledTimes(2);
    });

    it('accepts an init signal and explicit headers', async () => {
      const fetchImpl = mockFetch(async () => new Response('ok', { status: 200 }));
      const resilient = createResilientFetch({ fetchImpl, timeoutMs: 0, retries: 0 });
      await resilient('https://example.com/init', {
        method: 'PUT',
        headers: { 'X-Init': 'yes' },
      });
      const init = vi.mocked(fetchImpl).mock.calls[0][1];
      expect(headerValue(init, 'x-init')).toBe('yes');

      const preAborted = new AbortController();
      preAborted.abort('init-abort');
      await expect(
        resilient('https://example.com/init-abort', { signal: preAborted.signal }),
      ).rejects.toThrow('init-abort');
    });
  });
});
