import { Command } from 'commander';
import { chmodSync, copyFileSync, existsSync, readFileSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import { checkFilePermissions, writeFileAtomic } from '../io/atomic-write.js';
import { homeFile } from '../io/paths.js';
import { readTextFile } from '../io/text.js';
import { networkNames } from '../network.js';
import { validateEndpointUrl } from '../security/url-guard.js';
import { CliError, ExitCode, errorMessage, handleCommandError } from '../exit-codes.js';
import { errorSafe } from '../utils/logger.js';
import { findProjectConfig, loadEffectiveConfig, resolveConfig } from '../config/loader.js';
import { addFormatOption, resolveOutputFormat } from '../formatters/options.js';
import { profileCommand } from './config-profile.js';
import {
  validateConfig,
  migrateConfig,
  SCHEMA_VERSION,
  type LoomConfig,
} from '../config/schema.js';

export const CONFIG_PATH = homeFile('.loomrc.json');
export const BACKUP_PATH = `${CONFIG_PATH}.bak`;

/** Permission warnings already printed, so a REPL session warns once per file and mode. */
const printedWarnings = new Set<string>();

const ENDPOINT_CONFIG_KEYS = new Set(['rpcUrl', 'horizonUrl', 'rpc_url', 'horizon_url']);

/**
 * The global `~/.loomrc.json` only. `config set` / `config unset` read and
 * rewrite this so project and environment values are never persisted into it.
 */
export function readGlobalConfig(): Record<string, string> {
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
 * The effective settings commands read: global config, overlaid by the nearest
 * project `.loomrc.json`, overlaid by `LOOM_*` environment variables. Commands
 * apply their own CLI flags on top, which completes the precedence chain
 * (flags > env > project > global > defaults).
 */
export function readConfig(): Record<string, string> {
  return loadEffectiveConfig({ global: readGlobalConfig() });
}

/** Reads `~/.loomrc.json` as JSON for schema validation and migration. */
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

/** Writes a v1 config, keeping a `0600` `.bak` copy of the previous file. */
export function migrateConfigFile(): { migrated: boolean; backupPath: string } {
  const raw = readConfigRaw();
  if (existsSync(CONFIG_PATH)) {
    copyFileSync(CONFIG_PATH, BACKUP_PATH);
    try {
      chmodSync(BACKUP_PATH, 0o600);
    } catch {
      // Best effort: some file systems ignore POSIX modes.
    }
  }
  const migrated: LoomConfig = migrateConfig(raw);
  writeFileSync(CONFIG_PATH, JSON.stringify(migrated, null, 2), { mode: 0o600 });
  try {
    chmodSync(CONFIG_PATH, 0o600);
  } catch {
    // Best effort: some file systems ignore POSIX modes.
  }
  return { migrated: true, backupPath: BACKUP_PATH };
}

/** Settings that are not flat strings (`profiles`, `plugins`, ...), which `readGlobalConfig` leaves out. */
function readStructuredSettings(): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readTextFile(CONFIG_PATH));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(([, value]) => typeof value !== 'string'),
    );
  } catch {
    return {};
  }
}

/**
 * Persists the flat settings atomically: an interrupted or failed write leaves
 * the previous `~/.loomrc.json` intact instead of a truncated file. Settings
 * that are not strings are carried over, so `config set` never drops profiles.
 */
export function writeConfig(config: Record<string, string>): void {
  const content = { ...config, ...readStructuredSettings() };
  writeFileAtomic(CONFIG_PATH, JSON.stringify(content, null, 2), { mode: 0o600 });
}

export const configCommand = new Command('config')
  .alias('cfg')
  .description('Manage loom CLI configuration')
  .addCommand(profileCommand);

configCommand
  .command('set <key> <value>')
  .description('Set a configuration value (e.g., config set network testnet)')
  .option('--allow-http', 'Allow http://localhost endpoints for local development')
  .action((key: string, value: string, options: { allowHttp?: boolean }) => {
    try {
      if (key === 'profiles') {
        throw new CliError(
          'Use "loom config profile add" to save a network profile.',
          ExitCode.VALIDATION_ERROR,
        );
      }
      if (key === 'network' && !networkNames().includes(value)) {
        const message = `Invalid network "${value}". Valid values: ${networkNames().join(', ')}`;
        errorSafe(message);
        handleCommandError(new CliError(message, ExitCode.VALIDATION_ERROR));
        return;
      }
      if (ENDPOINT_CONFIG_KEYS.has(key)) {
        validateEndpointUrl(value, { allowHttpLocalhost: options.allowHttp === true });
      }
      const config = readGlobalConfig();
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
    const config = readGlobalConfig();
    if (Object.hasOwn(config, key)) {
      delete config[key];
      writeConfig(config);
      console.log(`Removed '${key}'.`);
    } else {
      console.log(`Key '${key}' not set.`);
    }
  });

interface SourcesOptions {
  network?: string;
  rpcUrl?: string;
  horizonUrl?: string;
  format?: string;
  json?: boolean;
}

/** Prints every setting with the layer it came from and, for files, which file. */
async function printSources(options: SourcesOptions): Promise<void> {
  try {
    const format = resolveOutputFormat(options, 'table');
    const projectPath = findProjectConfig();
    const resolved = resolveConfig({
      cli: { network: options.network, rpcUrl: options.rpcUrl, horizonUrl: options.horizonUrl },
      project: projectPath ? loadProjectValues(projectPath) : {},
      global: readGlobalConfig(),
    });
    const rows = Object.entries(resolved).map(([key, { value, source }]) => ({
      key,
      value,
      source,
      path: source === 'project' ? projectPath : source === 'global' ? CONFIG_PATH : '',
    }));
    // Loaded here so `loom --help` never pulls in the table renderer.
    const { formatOutput } = await import('../formatters/index.js');
    console.log(formatOutput(rows, format, { columns: ['key', 'value', 'source', 'path'] }));
  } catch (error: unknown) {
    errorSafe('Error:', errorMessage(error));
    handleCommandError(error);
  }
}

function loadProjectValues(path: string): Record<string, string> {
  return loadEffectiveConfig({ global: {}, cwd: dirname(path), env: {} });
}

function addSourcesOptions(command: Command): Command {
  command
    .option('-n, --network <network>', 'Show this network as the command-line value')
    .option('--rpc-url <url>', 'Show this RPC URL as the command-line value')
    .option('--horizon-url <url>', 'Show this Horizon URL as the command-line value')
    .option('--json', 'Output as JSON');
  return addFormatOption(command, ['table', 'json', 'csv']);
}

addSourcesOptions(
  configCommand
    .command('where')
    .description(
      'Show the effective value and source (cli, env, project, global, default) of every setting',
    ),
).action(async (options: SourcesOptions) => printSources(options));

addSourcesOptions(
  configCommand
    .command('list')
    .description('List all configuration values')
    .option('--sources', 'Show the effective value and source of every setting'),
).action(async (options: SourcesOptions & { sources?: boolean }) => {
  if (options.sources) {
    await printSources(options);
    return;
  }
  const config = readGlobalConfig();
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
