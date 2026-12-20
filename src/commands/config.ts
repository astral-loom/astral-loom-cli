import { Command } from 'commander';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { VALID_NETWORK_NAMES } from '../network.js';
import { errorSafe } from '../utils/logger.js';
import {
  extractFlatConfigValues,
  migrateConfigFile,
  parseAndValidateConfigJson,
} from '../config/schema.js';

export const CONFIG_PATH = join(homedir(), '.loomrc.json');

export function readConfig(): Record<string, string> {
  if (!existsSync(CONFIG_PATH)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    return extractFlatConfigValues(parsed as Record<string, unknown>);
  } catch {
    return {};
  }
}

export function writeConfig(config: Record<string, string>): void {
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), { mode: 0o600 });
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
  .description('Validate ~/.loomrc.json against the strict config schema')
  .option('--file <path>', 'Path to config file to validate', CONFIG_PATH)
  .option('--json', 'Output validation result as JSON')
  .action((options: { file: string; json?: boolean }) => {
    const targetPath = options.file;
    if (!existsSync(targetPath)) {
      const result = {
        valid: true,
        schemaVersion: 0,
        issues: [],
        file: targetPath,
        note: 'Config file does not exist yet (defaults apply).',
      };
      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(`Config file not found at ${targetPath} (valid: defaults apply).`);
      }
      return;
    }

    const raw = readFileSync(targetPath, 'utf-8');
    const result = parseAndValidateConfigJson(raw);

    if (options.json) {
      console.log(JSON.stringify({ file: targetPath, ...result }, null, 2));
    } else if (result.valid) {
      console.log(`Config is valid (schemaVersion=${result.schemaVersion}): ${targetPath}`);
    } else {
      errorSafe(`Config validation failed for ${targetPath}:`);
      for (const issue of result.issues) {
        errorSafe(`  - ${issue.path}: ${issue.message}`);
      }
    }

    if (!result.valid) {
      process.exitCode = 1;
    }
  });

configCommand
  .command('migrate')
  .description('Migrate legacy v0 ~/.loomrc.json to schemaVersion 1 with a 0600 backup')
  .option('--file <path>', 'Path to config file to migrate', CONFIG_PATH)
  .option('--json', 'Output migration result as JSON')
  .action((options: { file: string; json?: boolean }) => {
    try {
      const result = migrateConfigFile(options.file);
      if (options.json) {
        console.log(JSON.stringify({ file: options.file, ...result }, null, 2));
      } else if (result.migrated) {
        console.log(`Migrated ${options.file} to schemaVersion 1 (backup: ${result.backupPath}).`);
      } else {
        console.log(`Config at ${options.file} is already at schemaVersion 1.`);
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      if (options.json) {
        errorSafe(JSON.stringify({ error: message }));
      } else {
        errorSafe(message);
      }
      process.exitCode = 1;
    }
  });
