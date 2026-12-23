import { Command } from 'commander';
import { existsSync } from 'fs';
import { checkFilePermissions, writeFileAtomic } from '../io/atomic-write.js';
import { homeFile } from '../io/paths.js';
import { readTextFile } from '../io/text.js';
import { VALID_NETWORK_NAMES } from '../network.js';
import { validateEndpointUrl } from '../security/url-guard.js';
import { CliError, ExitCode, errorMessage, handleCommandError } from '../exit-codes.js';
import { errorSafe } from '../utils/logger.js';

export const CONFIG_PATH = homeFile('.loomrc.json');

/** Permission warnings already printed, so a REPL session warns once per file and mode. */
const printedWarnings = new Set<string>();

const ENDPOINT_CONFIG_KEYS = new Set(['rpcUrl', 'horizonUrl', 'rpc_url', 'horizon_url']);

export function readConfig(): Record<string, string> {
  if (!existsSync(CONFIG_PATH)) return {};
  const warning = checkFilePermissions(CONFIG_PATH);
  if (warning && !printedWarnings.has(warning)) {
    printedWarnings.add(warning);
    console.error(warning);
  }
  try {
    const parsed: unknown = JSON.parse(readTextFile(CONFIG_PATH));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

/**
 * Persists the config atomically: an interrupted or failed write leaves the
 * previous `~/.loomrc.json` intact instead of a truncated file.
 */
export function writeConfig(config: Record<string, string>): void {
  writeFileAtomic(CONFIG_PATH, JSON.stringify(config, null, 2), { mode: 0o600 });
}

export const configCommand = new Command('config').description('Manage loom CLI configuration');

configCommand
  .command('set <key> <value>')
  .description('Set a configuration value (e.g., config set network testnet)')
  .option('--allow-http', 'Allow http://localhost endpoints for local development')
  .action((key: string, value: string, options: { allowHttp?: boolean }) => {
    try {
      if (key === 'network' && !(VALID_NETWORK_NAMES as string[]).includes(value)) {
        const message = `Invalid network "${value}". Valid values: ${VALID_NETWORK_NAMES.join(', ')}`;
        errorSafe(message);
        handleCommandError(new CliError(message, ExitCode.VALIDATION_ERROR));
        return;
      }
      if (ENDPOINT_CONFIG_KEYS.has(key)) {
        validateEndpointUrl(value, { allowHttpLocalhost: options.allowHttp === true });
      }
      const config = readConfig();
      config[key] = value;
      writeConfig(config);
      console.log(`Set ${key} = ${value}`);
    } catch (error: unknown) {
      errorSafe('Invalid configuration:', errorMessage(error));
      handleCommandError(error);
    }
  });

configCommand
  .command('get <key>')
  .description('Get a configuration value')
  .action((key: string) => {
    const config = readConfig();
    if (Object.hasOwn(config, key)) {
      console.log(config[key]);
    } else {
      console.log(`Key '${key}' not set.`);
    }
  });

configCommand
  .command('unset <key>')
  .description('Remove a configuration value')
  .action((key: string) => {
    const config = readConfig();
    if (Object.hasOwn(config, key)) {
      delete config[key];
      writeConfig(config);
      console.log(`Removed '${key}'.`);
    } else {
      console.log(`Key '${key}' not set.`);
    }
  });

configCommand
  .command('list')
  .description('List all configuration values')
  .action(() => {
    const config = readConfig();
    if (Object.keys(config).length === 0) {
      console.log('No configuration values set.');
    } else {
      for (const [k, v] of Object.entries(config)) {
        console.log(`${k} = ${v}`);
      }
    }
  });
