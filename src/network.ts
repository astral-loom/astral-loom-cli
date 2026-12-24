import { CliError, ExitCode } from './exit-codes.js';
import { validateEndpointUrl } from './security/url-guard.js';
import { Horizon, rpc } from '@stellar/stellar-sdk';
import {
  getTransportConfig,
  parseCustomHeaders,
  parseRetryAfter,
  parseRetriesOption,
  withRetry,
  isRetryableStatus,
  parseTimeoutOption,
} from './http/transport.js';

/**
 * Network passphrases, inlined rather than imported from `@stellar/stellar-sdk`
 * so that command registration (and `loom --help`) never loads the SDK.
 * `src/__tests__/network.test.ts` pins them to the SDK's `Networks` constants.
 */
export const NETWORK_PASSPHRASES = {
  PUBLIC: 'Public Global Stellar Network ; September 2015',
  TESTNET: 'Test SDF Network ; September 2015',
  FUTURENET: 'Test SDF Future Network ; October 2022',
} as const;

export type CliNetworkName = 'mainnet' | 'testnet' | 'futurenet';

export interface CliNetworkConfig {
  name: CliNetworkName;
  horizonUrl: string;
  rpcUrl: string;
  networkPassphrase: string;
  explorerBase: string;
  friendbotUrl?: string;
}

export interface NetworkClientOptions {
  timeoutMs?: number;
  retries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  headers?: string | readonly string[] | Record<string, string> | Headers;
  allowHttp?: boolean;
  signal?: AbortSignal;
  random?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Standard Stellar zero/null Ed25519 public key used as a placeholder source
 * account for read-only Soroban transaction simulations.
 */
export const SIMULATION_SOURCE_ACCOUNT = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

export const CLI_NETWORKS: Record<CliNetworkName, CliNetworkConfig> = {
  testnet: {
    name: 'testnet',
    horizonUrl: 'https://horizon-testnet.stellar.org',
    rpcUrl: 'https://soroban-testnet.stellar.org',
    networkPassphrase: NETWORK_PASSPHRASES.TESTNET,
    explorerBase: 'https://stellar.expert/explorer/testnet',
    friendbotUrl: 'https://friendbot.stellar.org',
  },
  mainnet: {
    name: 'mainnet',
    horizonUrl: 'https://horizon.stellar.org',
    rpcUrl: 'https://mainnet.sorobanrpc.com',
    networkPassphrase: NETWORK_PASSPHRASES.PUBLIC,
    explorerBase: 'https://stellar.expert/explorer/public',
  },
  futurenet: {
    name: 'futurenet',
    horizonUrl: 'https://horizon-futurenet.stellar.org',
    rpcUrl: 'https://rpc-futurenet.stellar.org',
    networkPassphrase: NETWORK_PASSPHRASES.FUTURENET,
    explorerBase: 'https://stellar.expert/explorer/futurenet',
    friendbotUrl: 'https://friendbot-futurenet.stellar.org',
  },
};

export const VALID_NETWORK_NAMES = Object.keys(CLI_NETWORKS) as CliNetworkName[];

export function resolveNetwork(name: string): CliNetworkConfig {
  const key = name as CliNetworkName;
  const config = Object.hasOwn(CLI_NETWORKS, key) ? CLI_NETWORKS[key] : undefined;
  if (!config) {
    throw new CliError(
      `Unknown network "${name}". Valid networks: ${VALID_NETWORK_NAMES.join(', ')}`,
      ExitCode.VALIDATION_ERROR,
    );
  }
  validateEndpointUrl(config.horizonUrl);
  validateEndpointUrl(config.rpcUrl);
  if (config.friendbotUrl) {
    validateEndpointUrl(config.friendbotUrl);
  }
  return config;
}

function resolveEndpoint(
  target: CliNetworkConfig | CliNetworkName | string,
  kind: 'horizon' | 'rpc',
): string {
  if (typeof target !== 'string') {
    return kind === 'horizon' ? target.horizonUrl : target.rpcUrl;
  }
  if (/^https?:\/\//i.test(target)) return target;
  const config = resolveNetwork(target);
  return kind === 'horizon' ? config.horizonUrl : config.rpcUrl;
}

function resolveNetworkHeaders(options: NetworkClientOptions): Record<string, string> | undefined {
  const envHeader = process.env.LOOM_RPC_AUTH_HEADER;
  const headers: Record<string, string> = {};
  const config = getTransportConfig();
  if (config.headers.length > 0) {
    Object.assign(headers, parseCustomHeaders(config.headers));
  }
  if (envHeader !== undefined && envHeader.trim().length > 0) {
    Object.assign(headers, parseCustomHeaders(envHeader));
  }
  if (options.headers !== undefined) {
    Object.assign(headers, parseCustomHeaders(options.headers));
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}

interface RetryableClientError {
  status?: number;
  response?: { status?: number; headers?: unknown };
  retryAfterMs?: number;
  name?: string;
}

function extractHttpStatus(error: unknown): number | undefined {
  if (error === null || error === undefined || typeof error !== 'object') return undefined;
  const candidate = error as RetryableClientError;
  if (typeof candidate.status === 'number') return candidate.status;
  if (typeof candidate.response?.status === 'number') return candidate.response.status;
  return undefined;
}

function extractRetryAfterMs(error: unknown): number | undefined {
  if (error === null || error === undefined || typeof error !== 'object') return undefined;
  const candidate = error as RetryableClientError;
  if (typeof candidate.retryAfterMs === 'number' && Number.isFinite(candidate.retryAfterMs)) {
    return Math.max(0, candidate.retryAfterMs);
  }
  const headers = candidate.response?.headers;
  if (headers === null || headers === undefined) return undefined;
  let value: string | null = null;
  if (typeof (headers as Headers).get === 'function') {
    value = (headers as Headers).get('retry-after');
  } else if (typeof headers === 'object') {
    const record = headers as Record<string, unknown>;
    const raw = record['retry-after'] ?? record['Retry-After'];
    if (typeof raw === 'string') value = raw;
  }
  return parseRetryAfter(value);
}

function applyRetryToClient(
  server: { httpClient?: { makeRequest?: (config: unknown) => Promise<unknown> } },
  options: NetworkClientOptions,
): void {
  const client = server.httpClient;
  if (!client || typeof client.makeRequest !== 'function') return;
  const config = getTransportConfig();
  const retries = parseRetriesOption(options.retries, config.retries);
  if (retries <= 0) return;

  const originalMakeRequest = client.makeRequest.bind(client);
  client.makeRequest = (requestConfig: unknown) =>
    withRetry(() => originalMakeRequest(requestConfig), {
      retries,
      baseDelayMs: options.baseDelayMs ?? config.baseDelayMs,
      maxDelayMs: options.maxDelayMs ?? config.maxDelayMs,
      signal: options.signal,
      random: options.random,
      sleep: options.sleep,
      shouldRetry: (context) => {
        if (options.signal?.aborted) return false;
        if (context.error !== undefined) {
          const status = extractHttpStatus(context.error);
          if (status !== undefined) return isRetryableStatus(status);
          if (context.error instanceof Error && context.error.name === 'AbortError') return false;
          return true;
        }
        return false;
      },
      retryAfterMs: (context) => extractRetryAfterMs(context.error),
    });
}

/**
 * Create a Horizon client wired with CLI transport configuration (timeouts,
 * custom headers, and retry behavior).
 */
export function createHorizonServer(
  target: CliNetworkConfig | CliNetworkName | string,
  options: NetworkClientOptions = {},
): Horizon.Server {
  const url = resolveEndpoint(target, 'horizon');
  const config = getTransportConfig();
  const timeoutMs = parseTimeoutOption(options.timeoutMs, config.timeoutMs);
  const headers = resolveNetworkHeaders(options);
  const allowHttp = options.allowHttp ?? /^http:\/\//i.test(url);
  const server = new Horizon.Server(url, {
    ...(allowHttp ? { allowHttp: true } : {}),
    ...(headers ? { headers } : {}),
  });

  const httpClient = (
    server as unknown as {
      httpClient?: { defaults?: { timeout?: number } };
    }
  ).httpClient;
  if (httpClient?.defaults && timeoutMs > 0) {
    httpClient.defaults.timeout = timeoutMs;
  }
  applyRetryToClient(
    server as unknown as { httpClient?: { makeRequest?: (config: unknown) => Promise<unknown> } },
    options,
  );
  return server;
}

/**
 * Create a Soroban RPC client wired with CLI transport configuration (timeouts,
 * custom headers, and retry behavior).
 */
export function createSorobanServer(
  target: CliNetworkConfig | CliNetworkName | string,
  options: NetworkClientOptions = {},
): rpc.Server {
  const url = resolveEndpoint(target, 'rpc');
  const config = getTransportConfig();
  const timeoutMs = parseTimeoutOption(options.timeoutMs, config.timeoutMs);
  const headers = resolveNetworkHeaders(options);
  const allowHttp = options.allowHttp ?? /^http:\/\//i.test(url);
  const server = new rpc.Server(url, {
    ...(allowHttp ? { allowHttp: true } : {}),
    ...(headers ? { headers } : {}),
    ...(timeoutMs > 0 ? { timeout: Math.min(timeoutMs, 2 ** 31 - 1) } : {}),
  });
  applyRetryToClient(
    server as unknown as { httpClient?: { makeRequest?: (config: unknown) => Promise<unknown> } },
    options,
  );
  return server;
}

export const createHorizonClient = createHorizonServer;
export const createRpcServer = createSorobanServer;
export const createSorobanRpcServer = createSorobanServer;
export const createSorobanRpcClient = createSorobanServer;
