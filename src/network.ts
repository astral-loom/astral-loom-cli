import { CliError, ExitCode } from './exit-codes.js';
import { validateEndpointUrl } from './security/url-guard.js';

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
