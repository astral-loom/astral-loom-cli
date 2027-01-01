import { Command } from 'commander';
import { existsSync } from 'node:fs';
import {
  isValidProfileName,
  readNetworkProfiles,
  type NetworkProfile,
} from '../config/profiles.js';
import { CliError, ExitCode, errorMessage, handleCommandError } from '../exit-codes.js';
import { writeFileAtomic } from '../io/atomic-write.js';
import { homeFile } from '../io/paths.js';
import { readTextFile } from '../io/text.js';
import { CLI_NETWORKS, findNetwork, networkNames, type CliNetworkConfig } from '../network.js';
import { redactSecrets } from '../security/redact.js';
import { validateEndpointUrl } from '../security/url-guard.js';
import { errorSafe } from '../utils/logger.js';

interface AddOptions {
  horizonUrl: string;
  rpcUrl: string;
  networkPassphrase: string;
  explorerBase?: string;
  friendbotUrl?: string;
  allowHttp?: boolean;
  force?: boolean;
}

type ConfigFile = Record<string, unknown> & { profiles?: Record<string, unknown> };

const invalid = (message: string): CliError => new CliError(message, ExitCode.VALIDATION_ERROR);
const isBuiltIn = (name: string): boolean => Object.hasOwn(CLI_NETWORKS, name);
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Applies one change to `~/.loomrc.json`, keeping every other setting as it is.
 * A file that cannot be parsed is an error: rewriting it would lose the rest.
 */
function updateConfigFile(change: (config: ConfigFile) => void): void {
  const path = homeFile('.loomrc.json');
  let config: unknown = {};
  if (existsSync(path)) {
    try {
      config = JSON.parse(readTextFile(path));
    } catch (error: unknown) {
      throw new CliError(
        `${path} is not valid JSON, so it was left unchanged: ${errorMessage(error)}`,
        ExitCode.GENERAL_ERROR,
        { cause: error },
      );
    }
  }
  if (!isObject(config) || (config.profiles !== undefined && !isObject(config.profiles))) {
    throw new CliError(
      `${path} does not have the expected structure, so it was left unchanged. Run "loom config validate".`,
    );
  }
  change(config as ConfigFile);
  writeFileAtomic(path, JSON.stringify(config, null, 2), { mode: 0o600 });
}

function run(action: () => void): void {
  try {
    action();
  } catch (error: unknown) {
    errorSafe('Error:', redactSecrets(errorMessage(error)));
    handleCommandError(error);
  }
}

function buildProfile(options: AddOptions): NetworkProfile {
  const allowHttpLocalhost = options.allowHttp === true;
  const endpoint = (value: string): string =>
    validateEndpointUrl(value, { allowHttpLocalhost }).trim();
  if (options.networkPassphrase.trim() === '') {
    throw invalid('--network-passphrase cannot be empty.');
  }
  return {
    horizonUrl: endpoint(options.horizonUrl),
    rpcUrl: endpoint(options.rpcUrl),
    // Kept exactly as given: the passphrase is hashed into every signature.
    networkPassphrase: options.networkPassphrase,
    ...(options.explorerBase !== undefined
      ? { explorerBase: endpoint(options.explorerBase).replace(/\/+$/, '') }
      : {}),
    ...(options.friendbotUrl !== undefined ? { friendbotUrl: endpoint(options.friendbotUrl) } : {}),
  };
}

function addProfile(name: string, options: AddOptions): void {
  if (!isValidProfileName(name)) {
    throw invalid(
      `Invalid profile name "${name}". Use 1-32 lower-case letters, digits, "_" or "-", starting with a letter or digit.`,
    );
  }
  if (!options.force) {
    if (isBuiltIn(name)) {
      throw invalid(`"${name}" is a built-in network. Pass --force to override it.`);
    }
    if (readNetworkProfiles().has(name)) {
      throw invalid(`Profile "${name}" already exists. Pass --force to replace it.`);
    }
  }
  const profile = buildProfile(options);
  updateConfigFile((config) => {
    config.profiles = { ...config.profiles, [name]: profile };
  });
  console.log(
    `Saved profile '${name}'. Use it with -n ${name} or: loom config profile use ${name}`,
  );
}

function requireNetwork(name: string): CliNetworkConfig {
  const network = findNetwork(name);
  if (!network) {
    throw invalid(`Unknown profile "${name}". Available: ${networkNames().join(', ')}`);
  }
  return network;
}

function useProfile(name: string): void {
  requireNetwork(name);
  updateConfigFile((config) => {
    config.network = name;
  });
  console.log(`Now using '${name}' by default.`);
}

function removeProfile(name: string, options: { force?: boolean }): void {
  const stored = readNetworkProfiles().has(name);
  if (isBuiltIn(name)) {
    if (!stored) throw invalid(`"${name}" is a built-in network and cannot be removed.`);
    if (!options.force) {
      throw invalid(
        `"${name}" overrides a built-in network. Pass --force to remove the override and restore the built-in settings.`,
      );
    }
  } else if (!stored) {
    throw invalid(`Unknown profile "${name}".`);
  }
  let wasDefault = false;
  updateConfigFile((config) => {
    delete config.profiles?.[name];
    if (config.profiles && Object.keys(config.profiles).length === 0) delete config.profiles;
    // A default that names a removed profile would make every command fail.
    wasDefault = config.network === name && !isBuiltIn(name);
    if (wasDefault) delete config.network;
  });
  console.log(
    isBuiltIn(name)
      ? `Removed the override of '${name}'; its built-in settings apply again.`
      : `Removed profile '${name}'.`,
  );
  if (wasDefault) console.log('It was the default network; commands use testnet again.');
}

function describe(network: CliNetworkConfig): Record<string, unknown> {
  const { profile, ...settings } = network;
  return { ...settings, builtIn: !profile };
}

/** The network the global file selects, which is what `profile use` changes. */
function defaultNetwork(): string {
  try {
    const config: unknown = JSON.parse(readTextFile(homeFile('.loomrc.json')));
    if (isObject(config) && typeof config.network === 'string') return config.network;
  } catch {
    // No readable config file: the built-in default applies.
  }
  return 'testnet';
}

export const profileCommand = new Command('profile').description(
  'Manage named network profiles for local nodes and private networks',
);

profileCommand
  .command('add')
  .description('Save a custom network that every -n/--network option then accepts')
  .argument('<name>', 'Profile name, for example local')
  .requiredOption('--horizon-url <url>', 'Horizon endpoint URL')
  .requiredOption('--rpc-url <url>', 'Soroban RPC endpoint URL')
  .requiredOption('--network-passphrase <passphrase>', 'Network passphrase')
  .option('--explorer-base <url>', 'Block explorer base URL, used for transaction links')
  .option('--friendbot-url <url>', 'Friendbot URL, used by loom account create')
  .option('--allow-http', 'Allow http://localhost endpoints for local development')
  .option('--force', 'Replace an existing profile or override a built-in network')
  .action((name: string, options: AddOptions) => run(() => addProfile(name, options)));

profileCommand
  .command('use')
  .description('Make a profile or built-in network the default')
  .argument('<name>', 'Profile or built-in network name')
  .action((name: string) => run(() => useProfile(name)));

profileCommand
  .command('list')
  .description('List built-in networks and saved profiles')
  .option('--json', 'Output result as JSON')
  .action((options: { json?: boolean }) =>
    run(() => {
      const active = defaultNetwork();
      const networks = networkNames().map(requireNetwork);
      if (options.json) {
        console.log(
          JSON.stringify(networks.map((n) => ({ ...describe(n), default: n.name === active }))),
        );
        return;
      }
      for (const network of networks) {
        const marker = network.name === active ? '*' : ' ';
        console.log(
          `${marker} ${network.name}  ${network.horizonUrl}${network.profile ? '' : '  (built-in)'}`,
        );
      }
    }),
  );

profileCommand
  .command('show')
  .description('Show the settings of a profile or built-in network')
  .argument('<name>', 'Profile or built-in network name')
  .option('--json', 'Output result as JSON')
  .action((name: string, options: { json?: boolean }) =>
    run(() => {
      const settings = describe(requireNetwork(name));
      if (options.json) {
        console.log(JSON.stringify(settings));
        return;
      }
      for (const [key, value] of Object.entries(settings)) console.log(`${key} = ${value}`);
    }),
  );

profileCommand
  .command('remove')
  .description('Delete a saved profile')
  .argument('<name>', 'Profile name')
  .option('--force', 'Remove an override of a built-in network')
  .action((name: string, options: { force?: boolean }) => run(() => removeProfile(name, options)));
