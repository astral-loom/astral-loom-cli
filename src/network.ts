import { Horizon, Networks, rpc } from '@stellar/stellar-sdk';
import { resolveCustomHeaders, type TransportOptions } from './http/transport.js';

export type CliNetworkName = 'mainnet' | 'testnet' | 'futurenet';

export interface CliNetworkConfig {
  name: CliNetworkName;
  horizonUrl: string;
  rpcUrl: string;
  networkPassphrase: string;
  explorerBase: string;
  friendbotUrl?: string;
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
    networkPassphrase: Networks.TESTNET,
    explorerBase: 'https://stellar.expert/explorer/testnet',
    friendbotUrl: 'https://friendbot.stellar.org',
  },
  mainnet: {
    name: 'mainnet',
    horizonUrl: 'https://horizon.stellar.org',
    rpcUrl: 'https://mainnet.sorobanrpc.com',
    networkPassphrase: Networks.PUBLIC,
    explorerBase: 'https://stellar.expert/explorer/public',
  },
  futurenet: {
    name: 'futurenet',
    horizonUrl: 'https://horizon-futurenet.stellar.org',
    rpcUrl: 'https://rpc-futurenet.stellar.org',
    networkPassphrase: Networks.FUTURENET,
    explorerBase: 'https://stellar.expert/explorer/futurenet',
    friendbotUrl: 'https://friendbot-futurenet.stellar.org',
  },
};

export const VALID_NETWORK_NAMES = Object.keys(CLI_NETWORKS) as CliNetworkName[];

export function resolveNetwork(name: string): CliNetworkConfig {
  const key = name as CliNetworkName;
  const config = Object.hasOwn(CLI_NETWORKS, key) ? CLI_NETWORKS[key] : undefined;
  if (!config) {
    throw new Error(`Unknown network "${name}". Valid networks: ${VALID_NETWORK_NAMES.join(', ')}`);
  }
  return config;
}

export interface ClientFactoryOptions extends Pick<TransportOptions, 'timeoutMs' | 'headers'> {
  cliHeaders?: string[];
  horizonUrl?: string;
  rpcUrl?: string;
  allowHttp?: boolean;
}

export function createHorizonServer(
  networkName: string,
  options: ClientFactoryOptions = {},
): Horizon.Server {
  const net = resolveNetwork(networkName);
  const url = options.horizonUrl ?? net.horizonUrl;
  const headers = {
    ...resolveCustomHeaders(options.cliHeaders),
    ...options.headers,
  };
  return new Horizon.Server(url, {
    allowHttp: options.allowHttp ?? url.startsWith('http://'),
    headers: Object.keys(headers).length > 0 ? headers : undefined,
  });
}

export function createSorobanRpcServer(
  networkName: string,
  options: ClientFactoryOptions = {},
): rpc.Server {
  const net = resolveNetwork(networkName);
  const url = options.rpcUrl ?? net.rpcUrl;
  const headers = {
    ...resolveCustomHeaders(options.cliHeaders),
    ...options.headers,
  };
  return new rpc.Server(url, {
    allowHttp: options.allowHttp ?? url.startsWith('http://'),
    headers: Object.keys(headers).length > 0 ? headers : undefined,
  });
}
