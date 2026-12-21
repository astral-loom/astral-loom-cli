import { Command } from 'commander';
import { readFileSync, writeFileSync, existsSync, copyFileSync, chmodSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { VALID_NETWORK_NAMES } from '../network.js';
import { errorSafe } from '../utils/logger.js';
import {
  validateConfig,
  migrateConfig,
  SCHEMA_VERSION,
  type LoomConfig,
} from '../config/schema.js';

export const CONFIG_PATH = join(homedir(), '.loomrc.json');
export const BACKUP_PATH = `${CONFIG_PATH}.bak`;

export function readConfig(): Record<string, string> {
  if (!existsSync(CONFIG_PATH)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'));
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

export function writeConfig(config: Record<string, string> | LoomConfig): void {
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), { mode: 0o600 });
  try {
    chmodSync(CONFIG_PATH, 0o600);
  } catch {
    // ignore
  }
}

export function readConfigRaw(): unknown {
  if (!existsSync(CONFIG_PATH)) return {};
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'));
  } catch (error: unknown) {
    throw new Error(
      `Invalid JSON in ${CONFIG_PATH}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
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
  // backup
  if (existsSync(CONFIG_PATH)) {
    copyFileSync(CONFIG_PATH, BACKUP_PATH);
    chmodSync(BACKUP_PATH, 0o600);
  }
  const migrated = migrateConfig(raw);
  writeConfig(migrated);
  return { migrated: true, backupPath: BACKUP_PATH };
}

export const configCommand = new Command('config').description('Manage loom CLI configuration');

configCommand
  .command('set <key> <value>')
  .description('Set a configuration value (e.g., config set network testnet)')
  .action((key: string, value: string) => {
    if (key === 'network' && !(VALID_NETWORK_NAMES as string[]).includes(value)) {
      errorSafe(`Invalid network "${value}". Valid values: ${VALID_NETWORK_NAMES.join(', ')}`);
      process.exitCode = 1;
      return;
    }
    const config = readConfig();
    config[key] = value;
    writeConfig(config);
    console.log(`Set ${key} = ${value}`);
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
