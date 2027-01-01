import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, parse } from 'node:path';
import { findNetwork } from '../network.js';

export const CONFIG_FILE_NAME = '.loomrc.json';

/** Where an effective value came from, highest precedence first. */
export type ConfigSource = 'cli' | 'env' | 'project' | 'global' | 'profile' | 'default';

export interface ResolvedValue {
  value: string;
  source: ConfigSource;
}

/** Environment variables that override file config, keyed by config key. */
export const ENV_VARS: Readonly<Record<string, string>> = {
  network: 'LOOM_NETWORK',
  rpcUrl: 'LOOM_RPC_URL',
  horizonUrl: 'LOOM_HORIZON_URL',
};

const KNOWN_KEYS = ['network', 'rpcUrl', 'horizonUrl'] as const;

/**
 * Walks up from `startDir` to the nearest `.loomrc.json`, stopping at the git
 * root (the first directory containing `.git`) or the filesystem root. The
 * git root itself is still searched.
 */
export function findProjectConfig(startDir: string = process.cwd()): string | undefined {
  let dir = startDir;
  const { root } = parse(dir);
  for (;;) {
    const candidate = join(dir, CONFIG_FILE_NAME);
    if (isFile(candidate)) return candidate;
    if (existsSync(join(dir, '.git')) || dir === root) return undefined;
    dir = dirname(dir);
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export interface LayerFile {
  values: Record<string, string>;
  /** Set when the file could not be used as written; the values are then empty or partial. */
  warning?: string;
}

/** Reads one `.loomrc.json`, never throwing: a bad file becomes a warning. */
export function readLayerFile(path: string): LayerFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { values: {}, warning: `Ignoring ${path}: not valid JSON (${reason})` };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { values: {}, warning: `Ignoring ${path}: expected a JSON object of settings` };
  }
  const values: Record<string, string> = {};
  const skipped: string[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === 'string') values[key] = value;
    // Profiles are read from the global file only; see readNetworkProfiles().
    else if (key !== 'profiles') skipped.push(key);
  }
  return skipped.length > 0
    ? { values, warning: `${path}: ignored non-string settings: ${skipped.join(', ')}` }
    : { values };
}

export interface ResolveInput {
  /** Values given as command-line flags. */
  cli?: Record<string, string | undefined>;
  env?: NodeJS.ProcessEnv;
  project?: Record<string, string>;
  global?: Record<string, string>;
}

/**
 * Resolves every setting through the precedence chain
 * CLI flags > LOOM_* env > project `.loomrc.json` > global `~/.loomrc.json` >
 * built-in defaults, recording which layer won.
 */
export function resolveConfig(input: ResolveInput = {}): Record<string, ResolvedValue> {
  const env = input.env ?? process.env;
  const layers: Array<[ConfigSource, Record<string, string | undefined>]> = [
    ['cli', input.cli ?? {}],
    ['env', envValues(env)],
    ['project', input.project ?? {}],
    ['global', input.global ?? {}],
  ];

  const keys = new Set<string>(KNOWN_KEYS);
  for (const [, values] of layers) for (const key of Object.keys(values)) keys.add(key);

  const resolved: Record<string, ResolvedValue> = {};
  const lookup = (key: string): ResolvedValue | undefined => {
    for (const [source, values] of layers) {
      const value = values[key];
      if (typeof value === 'string' && value !== '') return { value, source };
    }
    return undefined;
  };

  // The network is resolved first because the endpoint defaults depend on it.
  const network = lookup('network') ?? { value: 'testnet', source: 'default' as const };
  resolved.network = network;
  const defaults = findNetwork(network.value);

  const ordered = [
    ...KNOWN_KEYS,
    ...[...keys].filter((k) => !KNOWN_KEYS.includes(k as never)).sort(),
  ];
  for (const key of ordered) {
    if (key === 'network') continue;
    const found = lookup(key);
    // Flat endpoints in a file belong to the built-in networks; a profile has its own.
    const fromFile = found?.source === 'project' || found?.source === 'global';
    if (defaults?.profile && (key === 'rpcUrl' || key === 'horizonUrl') && (!found || fromFile)) {
      resolved[key] = { value: defaults[key], source: 'profile' };
    } else if (found) resolved[key] = found;
    else if (key === 'rpcUrl' && defaults)
      resolved[key] = { value: defaults.rpcUrl, source: 'default' };
    else if (key === 'horizonUrl' && defaults) {
      resolved[key] = { value: defaults.horizonUrl, source: 'default' };
    }
  }
  return resolved;
}

function envValues(env: NodeJS.ProcessEnv): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, name] of Object.entries(ENV_VARS)) out[key] = env[name];
  return out;
}

/** Warnings already printed, so a REPL session reports a bad file once. */
const printedWarnings = new Set<string>();

export function warnOnce(message: string, print: (text: string) => void = console.error): void {
  if (printedWarnings.has(message)) return;
  printedWarnings.add(message);
  print(message);
}

/** Test hook: forget which warnings were already printed. */
export function resetWarnings(): void {
  printedWarnings.clear();
}

export interface EffectiveConfigInput {
  global: Record<string, string>;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * The flat settings commands should read: global, overlaid by the nearest
 * project file, overlaid by `LOOM_*` env vars. CLI flags are applied by each
 * command on top of this, which completes the precedence chain.
 */
export function loadEffectiveConfig(input: EffectiveConfigInput): Record<string, string> {
  const projectPath = findProjectConfig(input.cwd);
  let project: Record<string, string> = {};
  if (projectPath) {
    const layer = readLayerFile(projectPath);
    if (layer.warning) warnOnce(layer.warning);
    project = layer.values;
  }
  const merged: Record<string, string> = { ...input.global, ...project };
  for (const [key, name] of Object.entries(ENV_VARS)) {
    const value = (input.env ?? process.env)[name];
    if (typeof value === 'string' && value !== '') merged[key] = value;
  }
  return merged;
}
