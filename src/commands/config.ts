import { Command } from 'commander';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { VALID_NETWORK_NAMES } from '../network.js';
import { errorSafe } from '../utils/logger.js';
import { loadResolvedConfig } from '../config/loader.js';

export const CONFIG_PATH = join(homedir(), '.loomrc.json');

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
  .option(
    '--sources',
    'Show the resolved source layer (cli, env, project, global, default) for each key',
  )
  .option('--json', 'Output configuration values as JSON')
  .action((options: { sources?: boolean; json?: boolean }) => {
    if (options.sources) {
      const resolved = loadResolvedConfig();
      if (options.json) {
        console.log(JSON.stringify(resolved, null, 2));
        return;
      }
      for (const entry of Object.values(resolved.sources)) {
        const location = entry.filePath ? ` (${entry.filePath})` : '';
        console.log(`${entry.key} = ${entry.value} [${entry.source}${location}]`);
      }
      return;
    }

    const config = readConfig();
    if (options.json) {
      console.log(JSON.stringify(config, null, 2));
      return;
    }
    if (Object.keys(config).length === 0) {
      console.log('No configuration values set.');
    } else {
      for (const [k, v] of Object.entries(config)) {
        console.log(`${k} = ${v}`);
      }
    }
  });

configCommand
  .command('where')
  .description('Show effective configuration values and their originating layer')
  .option('--json', 'Output resolved config sources as JSON')
  .action((options: { json?: boolean }) => {
    const resolved = loadResolvedConfig();
    if (options.json) {
      console.log(JSON.stringify(resolved, null, 2));
      return;
    }
    for (const entry of Object.values(resolved.sources)) {
      const location = entry.filePath ? ` (${entry.filePath})` : '';
      console.log(`${entry.key} = ${entry.value} [${entry.source}${location}]`);
    }
  });
