import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join, resolve } from 'path';
import { CLI_NETWORKS, VALID_NETWORK_NAMES, type CliNetworkName } from '../network.js';
import { errorSafe } from '../utils/logger.js';

export const DEFAULT_GLOBAL_CONFIG_PATH = join(homedir(), '.loomrc.json');

export type ConfigSource = 'cli' | 'env' | 'project' | 'global' | 'default';

export interface ResolvedConfigValue {
  key: string;
  value: string;
  source: ConfigSource;
  filePath?: string;
}

export interface LoadConfigOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  cli?: Partial<Record<'network' | 'rpcUrl' | 'horizonUrl', string | undefined>>;
  globalConfigPath?: string;
  globalConfig?: Record<string, string>;
  onWarning?: (message: string) => void;
}

export interface ResolvedConfigResult {
  values: Record<string, string>;
  sources: Record<string, ResolvedConfigValue>;
  projectConfigPath?: string;
  globalConfigPath: string;
  warnings: string[];
}

export function findProjectConfigFile(
  startDir: string = process.cwd(),
  globalConfigPath: string = DEFAULT_GLOBAL_CONFIG_PATH,
): string | undefined {
  let current = resolve(startDir);
  const resolvedGlobal = resolve(globalConfigPath);

  for (;;) {
    const candidate = join(current, '.loomrc.json');
    if (existsSync(candidate) && resolve(candidate) !== resolvedGlobal) {
      return candidate;
    }

    if (existsSync(join(current, '.git'))) {
      return undefined;
    }

    const parent = dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

function readJsonStringMap(
  filePath: string,
  label: string,
  warnings: string[],
  onWarning?: (msg: string) => void,
): Record<string, string> {
  if (!existsSync(filePath)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      const msg = `Warning: malformed ${label} config at ${filePath} (expected JSON object).`;
      warnings.push(msg);
      onWarning?.(msg);
      return {};
    }
    const result: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string') {
        result[k] = v;
      }
    }
    return result;
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    const msg = `Warning: malformed ${label} config at ${filePath} (${detail}).`;
    warnings.push(msg);
    onWarning?.(msg);
    return {};
  }
}

export function loadResolvedConfig(options: LoadConfigOptions = {}): ResolvedConfigResult {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const globalConfigPath = options.globalConfigPath ?? DEFAULT_GLOBAL_CONFIG_PATH;
  const warnings: string[] = [];
  const warn = options.onWarning ?? ((msg: string) => errorSafe(msg));

  const globalValues =
    options.globalConfig ?? readJsonStringMap(globalConfigPath, 'global', warnings, warn);
  const projectConfigPath = findProjectConfigFile(cwd, globalConfigPath);
  const projectValues = projectConfigPath
    ? readJsonStringMap(projectConfigPath, 'project', warnings, warn)
    : {};

  const envValues: Record<string, string> = {};
  if (env.LOOM_NETWORK) envValues.network = env.LOOM_NETWORK;
  if (env.LOOM_RPC_URL) envValues.rpcUrl = env.LOOM_RPC_URL;
  if (env.LOOM_HORIZON_URL) envValues.horizonUrl = env.LOOM_HORIZON_URL;

  const cliValues: Record<string, string> = {};
  if (options.cli?.network) cliValues.network = options.cli.network;
  if (options.cli?.rpcUrl) cliValues.rpcUrl = options.cli.rpcUrl;
  if (options.cli?.horizonUrl) cliValues.horizonUrl = options.cli.horizonUrl;

  const sources: Record<string, ResolvedConfigValue> = {};
  const values: Record<string, string> = {};

  const pick = (key: string, defaultValue?: string): void => {
    if (Object.hasOwn(cliValues, key)) {
      values[key] = cliValues[key];
      sources[key] = { key, value: cliValues[key], source: 'cli' };
    } else if (Object.hasOwn(envValues, key)) {
      values[key] = envValues[key];
      sources[key] = { key, value: envValues[key], source: 'env' };
    } else if (Object.hasOwn(projectValues, key)) {
      values[key] = projectValues[key];
      sources[key] = {
        key,
        value: projectValues[key],
        source: 'project',
        filePath: projectConfigPath,
      };
    } else if (Object.hasOwn(globalValues, key)) {
      values[key] = globalValues[key];
      sources[key] = {
        key,
        value: globalValues[key],
        source: 'global',
        filePath: globalConfigPath,
      };
    } else if (defaultValue !== undefined) {
      values[key] = defaultValue;
      sources[key] = { key, value: defaultValue, source: 'default' };
    }
  };

  pick('network', 'testnet');
  const netName: CliNetworkName = (VALID_NETWORK_NAMES as string[]).includes(values.network)
    ? (values.network as CliNetworkName)
    : 'testnet';
  const netDefaults = CLI_NETWORKS[netName];

  pick('horizonUrl', netDefaults.horizonUrl);
  pick('rpcUrl', netDefaults.rpcUrl);

  const extraKeys = new Set([...Object.keys(globalValues), ...Object.keys(projectValues)]);
  for (const key of Array.from(extraKeys).sort()) {
    if (!Object.hasOwn(values, key)) {
      pick(key);
    }
  }

  return {
    values,
    sources,
    projectConfigPath,
    globalConfigPath,
    warnings,
  };
}
