import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { configureTransport, resetTransportConfig } from '../http/transport.js';
import { resetLogger } from '../logger.js';

const mocks = vi.hoisted(() => ({
  horizonCtor: vi.fn(),
  rpcCtor: vi.fn(),
  horizonMakeRequest: vi.fn(),
  rpcMakeRequest: vi.fn(),
  mode: 'normal' as 'normal' | 'noHttpClient' | 'noMakeRequest' | 'noDefaults',
}));

vi.mock('@stellar/stellar-sdk', () => {
  const createMockServer = (
    record: (url: string, opts: unknown) => void,
    makeRequestFactory: (config: unknown) => Promise<unknown>,
  ) =>
    class MockServer {
      httpClient:
        | {
            defaults?: { timeout?: number };
            makeRequest?: (config: unknown) => Promise<unknown>;
          }
        | undefined;

      constructor(url: string, opts: unknown) {
        record(url, opts);
        if (mocks.mode === 'noHttpClient') {
          this.httpClient = undefined;
          return;
        }
        this.httpClient = {
          defaults: mocks.mode === 'noDefaults' ? undefined : { timeout: 9000 },
          ...(mocks.mode === 'noMakeRequest'
            ? {}
            : { makeRequest: (config: unknown) => makeRequestFactory(config) }),
        };
      }
    };

  return {
    Horizon: { Server: createMockServer(mocks.horizonCtor, mocks.horizonMakeRequest) },
    rpc: { Server: createMockServer(mocks.rpcCtor, mocks.rpcMakeRequest) },
    Networks: {
      TESTNET: 'Test SDF Network ; September 2015',
      PUBLIC: 'Public Global Stellar Network ; September 2015',
      FUTURENET: 'Test SDF Future Network ; October 2022',
    },
  };
});

import { CLI_NETWORKS, type CliNetworkConfig } from '../network.js';
import {
  createHorizonClient,
  createHorizonServer,
  createRpcServer,
  createSorobanRpcClient,
  createSorobanRpcServer,
  createSorobanServer,
} from '../network-clients.js';

interface FakeHttpClient {
  defaults?: { timeout?: number };
  makeRequest?: (config: unknown) => Promise<unknown>;
}

interface FakeServer {
  httpClient?: FakeHttpClient;
}

function clientOf(server: unknown): FakeHttpClient {
  const httpClient = (server as FakeServer).httpClient;
  if (!httpClient) throw new Error('Expected a mocked httpClient');
  return httpClient;
}

describe('network client factories', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.mode = 'normal';
    process.env = { ...originalEnv };
    delete process.env.LOOM_RPC_AUTH_HEADER;
    resetTransportConfig();
    resetLogger();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    resetTransportConfig();
    resetLogger();
  });

  describe('createHorizonServer', () => {
    it('creates servers from names, configs, and URLs with timeout defaults', () => {
      const byName = createHorizonServer('testnet');
      expect(mocks.horizonCtor).toHaveBeenLastCalledWith('https://horizon-testnet.stellar.org', {});
      expect(clientOf(byName).defaults?.timeout).toBe(10000);

      const byConfig = createHorizonServer(CLI_NETWORKS.mainnet);
      expect(mocks.horizonCtor).toHaveBeenLastCalledWith('https://horizon.stellar.org', {});
      expect(clientOf(byConfig).defaults?.timeout).toBe(10000);

      const customConfig: CliNetworkConfig = {
        name: 'testnet',
        horizonUrl: 'https://custom.example/horizon',
        rpcUrl: 'https://custom.example/rpc',
        networkPassphrase: 'custom',
        explorerBase: 'https://custom.example',
      };
      createHorizonServer(customConfig);
      expect(mocks.horizonCtor).toHaveBeenLastCalledWith('https://custom.example/horizon', {});

      expect(createHorizonServer('https://horizon.example.org')).toBeDefined();
      expect(mocks.horizonCtor).toHaveBeenLastCalledWith('https://horizon.example.org', {});

      expect(createHorizonServer('http://localhost:8000')).toBeDefined();
      expect(mocks.horizonCtor).toHaveBeenLastCalledWith('http://localhost:8000', {
        allowHttp: true,
      });

      createHorizonServer('http://localhost:8000', { allowHttp: false });
      expect(mocks.horizonCtor).toHaveBeenLastCalledWith('http://localhost:8000', {});
    });

    it('merges config, environment, and option headers and timeouts', () => {
      configureTransport({
        timeoutMs: 2500,
        headers: ['X-Config: from-config', 'X-Shared: config'],
      });
      process.env.LOOM_RPC_AUTH_HEADER = 'Authorization: Bearer env-token';
      const server = createHorizonServer('testnet', {
        headers: ['X-Option: from-option', 'X-Shared: option'],
        timeoutMs: 4000,
      });
      expect(mocks.horizonCtor).toHaveBeenCalledWith('https://horizon-testnet.stellar.org', {
        headers: {
          'X-Config': 'from-config',
          'X-Shared': 'option',
          Authorization: 'Bearer env-token',
          'X-Option': 'from-option',
        },
      });
      expect(clientOf(server).defaults?.timeout).toBe(4000);

      const noTimeout = createHorizonServer('testnet', { timeoutMs: 0 });
      expect(clientOf(noTimeout).defaults?.timeout).toBe(9000);

      const headerObject = createHorizonServer('testnet', {
        headers: { 'X-Object': 'object-value' },
      });
      expect(mocks.horizonCtor).toHaveBeenLastCalledWith(
        'https://horizon-testnet.stellar.org',
        expect.objectContaining({
          headers: expect.objectContaining({ 'X-Object': 'object-value' }),
        }),
      );
      expect(headerObject).toBeDefined();
    });

    it('handles missing HTTP client internals gracefully', () => {
      mocks.mode = 'noHttpClient';
      expect(createHorizonServer('testnet')).toBeDefined();

      mocks.mode = 'noMakeRequest';
      expect(createHorizonServer('testnet')).toBeDefined();

      mocks.mode = 'noDefaults';
      const noDefaults = createHorizonServer('testnet');
      expect((noDefaults as unknown as FakeServer).httpClient?.defaults).toBeUndefined();
    });

    it('wraps makeRequest with retries and retryable status handling', async () => {
      configureTransport({ baseDelayMs: 0, maxDelayMs: 0 });
      const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
      mocks.horizonMakeRequest
        .mockRejectedValueOnce(
          Object.assign(new Error('limited'), { status: 429, retryAfterMs: 0 }),
        )
        .mockResolvedValueOnce({ ok: true });

      const server = createHorizonServer('testnet', { retries: 1, sleep });
      const httpClient = clientOf(server);
      await expect(httpClient.makeRequest?.({ path: '/test' })).resolves.toEqual({ ok: true });
      expect(mocks.horizonMakeRequest).toHaveBeenCalledTimes(2);
      expect(mocks.horizonMakeRequest).toHaveBeenCalledWith({ path: '/test' });
      expect(sleep).toHaveBeenCalledWith(0, undefined);
    });

    it('retries nested HTTP errors, network errors, and honors header delays', async () => {
      configureTransport({ baseDelayMs: 0, maxDelayMs: 0 });
      const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
      mocks.horizonMakeRequest
        .mockRejectedValueOnce(
          Object.assign(new Error('unavailable'), {
            response: {
              status: 503,
              headers: new Headers({ 'Retry-After': '2' }),
            },
          }),
        )
        .mockRejectedValueOnce(
          Object.assign(new Error('limited'), {
            status: 429,
            retryAfterMs: Number.NaN,
            response: { status: 429, headers: { 'Retry-After': '1' } },
          }),
        )
        .mockRejectedValueOnce('non-error failure')
        .mockResolvedValueOnce('done');

      const server = createHorizonServer('testnet', { retries: 3, sleep });
      const httpClient = clientOf(server);
      await expect(httpClient.makeRequest?.({})).resolves.toBe('done');
      expect(sleep.mock.calls.map((call) => call[0])).toEqual([2000, 1000, 0]);

      sleep.mockClear();
      mocks.horizonMakeRequest.mockRejectedValueOnce(
        Object.assign(new Error('bad request'), { status: 400 }),
      );
      await expect(httpClient.makeRequest?.({})).rejects.toThrow('bad request');
      expect(sleep).not.toHaveBeenCalled();

      mocks.horizonMakeRequest.mockRejectedValueOnce(
        Object.assign(new Error('cancelled'), { name: 'AbortError' }),
      );
      await expect(httpClient.makeRequest?.({})).rejects.toThrow('cancelled');
      expect(sleep).not.toHaveBeenCalled();

      mocks.horizonMakeRequest.mockRejectedValueOnce(
        Object.assign(new Error('missing response'), { response: 'invalid' }),
      );
      mocks.horizonMakeRequest.mockRejectedValueOnce(
        Object.assign(new Error('bad headers'), { response: { headers: null } }),
      );
      mocks.horizonMakeRequest.mockResolvedValueOnce('recovered');
      await expect(httpClient.makeRequest?.({})).resolves.toBe('recovered');
    });

    it('skips wrapping when retries are disabled or signal aborts', async () => {
      createHorizonServer('testnet', { retries: 0 });
      expect(mocks.horizonMakeRequest).not.toHaveBeenCalled();

      const controller = new AbortController();
      const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
      mocks.horizonMakeRequest.mockImplementationOnce(async () => {
        controller.abort('stop');
        return 'aborted-result';
      });
      const server = createHorizonServer('testnet', {
        retries: 1,
        signal: controller.signal,
        sleep,
      });
      const httpClient = clientOf(server);
      await expect(httpClient.makeRequest?.({})).resolves.toBe('aborted-result');
      expect(mocks.horizonMakeRequest).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    });

    it('rejects unknown networks', () => {
      expect(() => createHorizonServer('unknown')).toThrow('Unknown network "unknown"');
    });
  });

  describe('createSorobanServer', () => {
    it('creates RPC servers with allowHttp, timeout, and headers', () => {
      const byName = createSorobanServer('futurenet');
      expect(mocks.rpcCtor).toHaveBeenLastCalledWith('https://rpc-futurenet.stellar.org', {
        timeout: 10000,
      });
      expect(byName).toBeDefined();

      const byConfig = createSorobanServer(CLI_NETWORKS.testnet);
      expect(mocks.rpcCtor).toHaveBeenLastCalledWith('https://soroban-testnet.stellar.org', {
        timeout: 10000,
      });
      expect(byConfig).toBeDefined();

      configureTransport({ timeoutMs: 0, headers: ['X-Config: rpc'] });
      process.env.LOOM_RPC_AUTH_HEADER = 'X-Env: env';
      const insecure = createSorobanServer('http://localhost:8000', {
        headers: ['X-Option: option'],
      });
      expect(mocks.rpcCtor).toHaveBeenLastCalledWith('http://localhost:8000', {
        allowHttp: true,
        headers: { 'X-Config': 'rpc', 'X-Env': 'env', 'X-Option': 'option' },
      });
      expect((insecure as unknown as FakeServer).httpClient).toBeDefined();

      resetTransportConfig();
      delete process.env.LOOM_RPC_AUTH_HEADER;
      const clamped = createSorobanServer('testnet', { timeoutMs: 2 ** 40 });
      expect(mocks.rpcCtor).toHaveBeenLastCalledWith('https://soroban-testnet.stellar.org', {
        timeout: 2 ** 31 - 1,
      });
      expect(clamped).toBeDefined();

      const explicitHttp = createSorobanServer('https://rpc.example.org', {
        allowHttp: true,
        timeoutMs: 500,
      });
      expect(mocks.rpcCtor).toHaveBeenLastCalledWith('https://rpc.example.org', {
        allowHttp: true,
        timeout: 500,
      });
      expect(explicitHttp).toBeDefined();
    });

    it('retries RPC makeRequest calls and preserves request payloads', async () => {
      configureTransport({ baseDelayMs: 0, maxDelayMs: 0 });
      const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
      mocks.rpcMakeRequest
        .mockRejectedValueOnce(new Error('temporary network failure'))
        .mockResolvedValueOnce({ jsonrpc: '2.0', result: 'ok' });

      const server = createSorobanServer(CLI_NETWORKS.testnet, { retries: 1, sleep });
      const httpClient = clientOf(server);
      await expect(httpClient.makeRequest?.({ method: 'getHealth' })).resolves.toEqual({
        jsonrpc: '2.0',
        result: 'ok',
      });
      expect(mocks.rpcMakeRequest).toHaveBeenCalledTimes(2);
      expect(mocks.rpcMakeRequest).toHaveBeenCalledWith({ method: 'getHealth' });
      expect(sleep).toHaveBeenCalledTimes(1);
    });

    it('supports RPC config objects and exposes compatibility aliases', () => {
      const customConfig: CliNetworkConfig = {
        name: 'futurenet',
        horizonUrl: 'https://custom.example/horizon',
        rpcUrl: 'https://custom.example/rpc',
        networkPassphrase: 'custom',
        explorerBase: 'https://custom.example',
      };
      createSorobanServer(customConfig);
      expect(mocks.rpcCtor).toHaveBeenLastCalledWith('https://custom.example/rpc', {
        timeout: 10000,
      });

      expect(createHorizonClient).toBe(createHorizonServer);
      expect(createRpcServer).toBe(createSorobanServer);
      expect(createSorobanRpcServer).toBe(createSorobanServer);
      expect(createSorobanRpcClient).toBe(createSorobanServer);
    });
  });
});
