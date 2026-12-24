import { Command } from 'commander';
import { existsSync, readFileSync, writeFileSync, copyFileSync, chmodSync } from 'fs';
import { checkFilePermissions, writeFileAtomic } from '../io/atomic-write.js';
import { homeFile } from '../io/paths.js';
import { readTextFile } from '../io/text.js';
import { VALID_NETWORK_NAMES } from '../network.js';
import { validateEndpointUrl } from '../security/url-guard.js';
import { CliError, ExitCode, errorMessage, handleCommandError } from '../exit-codes.js';
import { errorSafe } from '../utils/logger.js';
import { validateConfig, migrateConfig, SCHEMA_VERSION } from '../config/schema.js';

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

export const BACKUP_PATH = `${CONFIG_PATH}.bak`;

export function readConfigRaw(): Record<string, unknown> {
  if (!existsSync(CONFIG_PATH)) return {};
  let raw: string;
  try {
    raw = readFileSync(CONFIG_PATH, 'utf8') as unknown as string;
  } catch (error: unknown) {
    throw new Error(
      `Invalid JSON in config file: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Invalid JSON in config file');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {};
  }
  return parsed as Record<string, unknown>;
}

export function validateConfigFile(): {
  valid: boolean;
  errors: { path: string; message: string }[];
} {
  const raw = readConfigRaw();
  const result = validateConfig(raw);
  return { valid: result.valid, errors: result.errors };
}

export function migrateConfigFile(): { migrated: boolean; backupPath: string } {
  const raw = readConfigRaw();
  if (existsSync(CONFIG_PATH)) {
    copyFileSync(CONFIG_PATH, BACKUP_PATH);
    try {
      chmodSync(BACKUP_PATH, 0o600);
    } catch {
      // ignore permission errors on platforms that don't support chmod
    }
  }
  const migrated = migrateConfig(raw);
  writeFileSync(CONFIG_PATH, JSON.stringify(migrated, null, 2));
  try {
    chmodSync(CONFIG_PATH, 0o600);
  } catch {
    // ignore
  }
  return { migrated: true, backupPath: BACKUP_PATH };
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

configCommand
  .command('validate')
  .description('Validate ~/.loomrc.json against the config schema')
  .option('--json', 'Output validation results as JSON')
  .action((options: { json?: boolean }) => {
    try {
      const { valid, errors } = validateConfigFile();
      if (options.json) {
        console.log(JSON.stringify({ valid, errors }, null, 2));
      } else if (valid) {
        console.log('Config is valid.');
      } else {
        for (const err of errors) {
          console.error(`${err.path || '<root>'}: ${err.message}`);
        }
      }
      if (!valid) process.exitCode = 1;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      if (options.json) {
        console.log(JSON.stringify({ valid: false, errors: [{ path: '', message }] }, null, 2));
      } else {
        errorSafe(message);
      }
      process.exitCode = 1;
    }
  });

configCommand
  .command('migrate')
  .description('Migrate legacy ~/.loomrc.json to the current schema version')
  .action(() => {
    try {
      const { backupPath } = migrateConfigFile();
      console.log(`Migrated config to v${SCHEMA_VERSION}. Backup written to ${backupPath}.`);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      errorSafe(message);
      process.exitCode = 1;
    }
  });
