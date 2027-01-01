import { readNetworkProfiles } from './config/profiles.js';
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
  /** A built-in network name, or the name of a saved profile. */
  name: string;
  horizonUrl: string;
  rpcUrl: string;
  networkPassphrase: string;
  /** Absent for a profile saved without one. */
  explorerBase?: string;
  friendbotUrl?: string;
  /** True for a profile from `~/.loomrc.json`, including an override of a built-in network. */
  profile?: boolean;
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

/**
 * Looks a network up by name without validating its endpoints. A saved profile
 * comes first: one that reuses a built-in name can only exist as an override.
 */
export function findNetwork(name: string): CliNetworkConfig | undefined {
  const profile = readNetworkProfiles().get(name);
  if (profile) return { name, ...profile, profile: true };
  return Object.hasOwn(CLI_NETWORKS, name) ? CLI_NETWORKS[name as CliNetworkName] : undefined;
}

/** Every name `-n/--network` accepts: built-in networks, then saved profiles. */
export function networkNames(): string[] {
  return [...new Set<string>([...VALID_NETWORK_NAMES, ...readNetworkProfiles().keys()])];
}

export function resolveNetwork(name: string): CliNetworkConfig {
  const config = findNetwork(name);
  if (!config) {
    throw new CliError(
      `Unknown network "${name}". Valid networks: ${networkNames().join(', ')}`,
      ExitCode.VALIDATION_ERROR,
    );
  }
  // http://localhost in a profile was allowed explicitly when it was added.
  const guard = { allowHttpLocalhost: config.profile === true };
  validateEndpointUrl(config.horizonUrl, guard);
  validateEndpointUrl(config.rpcUrl, guard);
  if (config.friendbotUrl) {
    validateEndpointUrl(config.friendbotUrl, guard);
  }
  return config;
}

/**
 * The saved endpoint that replaces a network's own one.
 *
 * A flat `rpcUrl` / `horizonUrl` in `.loomrc.json` was saved for a built-in
 * network, so it must not redirect a profile, which has its own endpoints and
 * passphrase. `LOOM_RPC_URL` / `LOOM_HORIZON_URL` still override both.
 */
export function savedEndpoint(
  savedConfig: Record<string, string>,
  network: CliNetworkConfig,
  key: 'rpcUrl' | 'horizonUrl',
): string | undefined {
  if (!network.profile) return savedConfig[key];
  return process.env[key === 'rpcUrl' ? 'LOOM_RPC_URL' : 'LOOM_HORIZON_URL'] || undefined;
}

/** Whether plain http may be used for `url`: with `--allow-http`, or for a profile's own endpoint. */
export function httpAllowed(
  url: string,
  network: CliNetworkConfig,
  allowHttp: boolean | undefined,
): boolean {
  const own = network.profile === true && (url === network.horizonUrl || url === network.rpcUrl);
  return allowHttp === true || own;
}
