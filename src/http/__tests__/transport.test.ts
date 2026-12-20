import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  computeBackoffDelayMs,
  createResilientFetch,
  isRetryableNetworkError,
  isRetryableStatus,
  parseHeaderOption,
  parseRetryAfterMs,
  resilientFetch,
  resolveCustomHeaders,
  sanitizeTransportError,
  withRetry,
} from '../transport.js';
import { createHorizonServer, createSorobanRpcServer } from '../../network.js';

describe('HTTP/RPC resilient transport (#131)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('status and error classification helpers', () => {
    it('classifies transient statuses as retryable and 400/404 as non-retryable', () => {
      expect(isRetryableStatus(429)).toBe(true);
      expect(isRetryableStatus(503)).toBe(true);
      expect(isRetryableStatus(502)).toBe(true);
      expect(isRetryableStatus(400)).toBe(false);
      expect(isRetryableStatus(404)).toBe(false);
      expect(isRetryableStatus(200)).toBe(false);
    });

    it('classifies network reset and timeout errors vs explicit AbortError', () => {
      const timeoutErr = new Error('timed out');
      timeoutErr.name = 'TimeoutError';
      expect(isRetryableNetworkError(timeoutErr)).toBe(true);

      const abortErr = new Error('aborted');
      abortErr.name = 'AbortError';
      expect(isRetryableNetworkError(abortErr)).toBe(false);

      const resetErr = Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
      expect(isRetryableNetworkError(resetErr)).toBe(true);

      const nestedErr = Object.assign(new Error('failed'), { cause: { code: 'UND_ERR_SOCKET' } });
      expect(isRetryableNetworkError(nestedErr)).toBe(true);

      expect(isRetryableNetworkError(new Error('fetch failed'))).toBe(true);
      expect(isRetryableNetworkError(new Error('invalid payload'))).toBe(false);
      expect(isRetryableNetworkError('raw-string')).toBe(false);
    });

    it('parses Retry-After delta-seconds and HTTP-date headers', () => {
      expect(parseRetryAfterMs(null)).toBeNull();
      expect(parseRetryAfterMs('   ')).toBeNull();
      expect(parseRetryAfterMs('2.5')).toBe(2500);
      expect(parseRetryAfterMs('invalid-date')).toBeNull();

      const nowMs = Date.parse('2026-12-20T12:00:00Z');
      expect(parseRetryAfterMs('Sun, 20 Dec 2026 12:00:05 GMT', nowMs)).toBe(5000);
      expect(parseRetryAfterMs('Sun, 20 Dec 2026 11:59:55 GMT', nowMs)).toBe(0);
    });

    it('computes bounded exponential backoff with jitter', () => {
      expect(computeBackoffDelayMs(0, 100, 1000, () => 0)).toBe(50);
      expect(computeBackoffDelayMs(0, 100, 1000, () => 1)).toBe(100);
      expect(computeBackoffDelayMs(2, 100, 1000, () => 1)).toBe(400);
      expect(computeBackoffDelayMs(10, 100, 1000, () => 1)).toBe(1000);
    });

    it('parses custom headers, LOOM_RPC_AUTH_HEADER, and redacts header values', () => {
      expect(parseHeaderOption('X-Api-Key: secret-123')).toEqual(['X-Api-Key', 'secret-123']);
      expect(() => parseHeaderOption('NoColon')).toThrow(/Invalid header format/);
      expect(() => parseHeaderOption('EmptyValue:   ')).toThrow(/non-empty/);

      expect(
        resolveCustomHeaders(['X-Org: astral'], {
          LOOM_RPC_AUTH_HEADER: 'Bearer my-super-secret-token',
        }),
      ).toEqual({
        Authorization: 'Bearer my-super-secret-token',
        'X-Org': 'astral',
      });

      expect(
        resolveCustomHeaders([], {
          LOOM_RPC_AUTH_HEADER: 'X-Custom-Auth: key-9999',
        }),
      ).toEqual({ 'X-Custom-Auth': 'key-9999' });

      expect(
        sanitizeTransportError('RPC failed with Bearer my-super-secret-token', {
          Authorization: 'Bearer my-super-secret-token',
        }),
      ).toBe('RPC failed with [REDACTED]');
    });
  });

  describe('withRetry and createResilientFetch (fake timers)', () => {
    it('retries transient errors with exponential backoff via withRetry', async () => {
      vi.useFakeTimers();
      let attempts = 0;
      const onRetry = vi.fn();

      const promise = withRetry(
        async () => {
          attempts += 1;
          if (attempts < 3) {
            throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
          }
          return 'ok';
        },
        {
          retries: 3,
          baseDelayMs: 100,
          maxDelayMs: 500,
          random: () => 1,
          onRetry,
        },
      );

      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(200);

      await expect(promise).resolves.toBe('ok');
      expect(attempts).toBe(3);
      expect(onRetry).toHaveBeenNthCalledWith(1, 1, 100, 'socket hang up');
      expect(onRetry).toHaveBeenNthCalledWith(2, 2, 200, 'socket hang up');
    });

    it('honors custom getRetryDelayMs and stops after max retries in withRetry', async () => {
      vi.useFakeTimers();
      const promise = withRetry(
        async () => {
          throw new Error('fetch failed');
        },
        {
          retries: 1,
          getRetryDelayMs: () => 50,
        },
      );
      const rejection = expect(promise).rejects.toThrow('fetch failed');
      await vi.advanceTimersByTimeAsync(50);
      await rejection;
    });

    it('retries 429 with Retry-After and 503 with exponential backoff, and aborts immediately on 400/404', async () => {
      vi.useFakeTimers();
      const onRetry = vi.fn();
      const mockFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response('rate limited', { status: 429, headers: { 'Retry-After': '1' } }),
        )
        .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
        .mockResolvedValueOnce(new Response('ok', { status: 200 }));

      const wrapped = createResilientFetch({
        fetchImpl: mockFetch,
        retries: 3,
        baseDelayMs: 200,
        maxDelayMs: 5000,
        random: () => 1,
        headers: { Authorization: 'Bearer top-secret-rpc-key' },
        onRetry,
      });

      const reqPromise = wrapped('https://rpc.example.com/health', {
        headers: { 'X-Trace': 'trace-1' },
      });

      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(400);

      const response = await reqPromise;
      expect(response.status).toBe(200);
      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(onRetry).toHaveBeenNthCalledWith(1, 1, 1000, 'HTTP 429');
      expect(onRetry).toHaveBeenNthCalledWith(2, 2, 400, 'HTTP 503');

      const sentHeaders = mockFetch.mock.calls[0][1]?.headers as Headers;
      expect(sentHeaders.get('authorization')).toBe('Bearer top-secret-rpc-key');
      expect(sentHeaders.get('x-trace')).toBe('trace-1');

      // 400 and 404 abort immediately without retrying
      const mock404 = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response('not found', { status: 404 }))
        .mockResolvedValueOnce(new Response('bad request', { status: 400 }));

      const res404 = await resilientFetch('https://rpc.example.com/missing', undefined, {
        fetchImpl: mock404,
        retries: 3,
      });
      expect(res404.status).toBe(404);

      const res400 = await resilientFetch('https://rpc.example.com/bad', undefined, {
        fetchImpl: mock404,
        retries: 3,
      });
      expect(res400.status).toBe(400);
      expect(mock404).toHaveBeenCalledTimes(2);
    });

    it('honors AbortSignal timeouts, external abort signals, and scrubs auth header values from errors', async () => {
      vi.useFakeTimers();

      const hangingFetch = vi.fn<typeof fetch>((_url, init) => {
        return new Promise((_resolve, reject) => {
          const onAbort = () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener('abort', onAbort);
        });
      });

      const timeoutPromise = resilientFetch('https://rpc.example.com/slow', undefined, {
        fetchImpl: hangingFetch,
        timeoutMs: 250,
        retries: 0,
      });
      const timeoutCheck = expect(timeoutPromise).rejects.toThrow(/timed out after 250ms/);
      await vi.advanceTimersByTimeAsync(250);
      await timeoutCheck;

      // External pre-aborted signal aborts immediately without retry
      const external = new AbortController();
      external.abort();
      await expect(
        resilientFetch(
          'https://rpc.example.com/aborted',
          { signal: external.signal },
          { fetchImpl: hangingFetch, retries: 2 },
        ),
      ).rejects.toThrow();

      // External signal aborted mid-flight
      const midAbort = new AbortController();
      const midPromise = resilientFetch(
        'https://rpc.example.com/mid',
        { signal: midAbort.signal },
        { fetchImpl: hangingFetch, timeoutMs: 0, retries: 0 },
      );
      midAbort.abort();
      await expect(midPromise).rejects.toThrow();

      // Auth header value scrubbed from thrown error and retried network reset
      const leakingFetch = vi
        .fn<typeof fetch>()
        .mockRejectedValueOnce(new Error('ECONNRESET using secret-header-xyz'))
        .mockResolvedValueOnce(new Response('recovered', { status: 200 }));

      const onRetry = vi.fn();
      const scrubbedPromise = resilientFetch('https://rpc.example.com/recover', undefined, {
        fetchImpl: leakingFetch,
        retries: 1,
        baseDelayMs: 50,
        random: () => 1,
        headers: { Authorization: 'secret-header-xyz' },
        onRetry,
      });
      await vi.advanceTimersByTimeAsync(50);
      const recovered = await scrubbedPromise;
      expect(recovered.status).toBe(200);
      expect(onRetry).toHaveBeenCalledWith(1, 50, 'ECONNRESET using [REDACTED]');

      // Non-idempotent POST does not retry unless retryNonIdempotent is true
      const postFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response('err', { status: 503 }));
      const postRes = await resilientFetch(
        'https://rpc.example.com/tx',
        { method: 'POST' },
        { fetchImpl: postFetch, retries: 3 },
      );
      expect(postRes.status).toBe(503);
      expect(postFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('shared Horizon and Soroban RPC client factories', () => {
    it('creates configured Horizon and Soroban RPC clients with custom headers and timeout', () => {
      const horizon = createHorizonServer('testnet', {
        timeoutMs: 8000,
        cliHeaders: ['X-Provider: custom-key'],
      });
      expect(horizon).toBeDefined();

      const rpcClient = createSorobanRpcServer('testnet', {
        timeoutMs: 8000,
        rpcUrl: 'http://localhost:8000/soroban/rpc',
      });
      expect(rpcClient).toBeDefined();
    });
  });
});
