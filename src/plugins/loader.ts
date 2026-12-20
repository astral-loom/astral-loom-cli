import { Command } from 'commander';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { pathToFileURL } from 'url';
import { resolve } from 'path';
import { CONFIG_PATH, readConfig } from '../commands/config.js';
import { resolveNetwork } from '../network.js';
import { errorSafe } from '../utils/logger.js';
import {
  RESERVED_CORE_COMMANDS,
  type LoomPlugin,
  type LoomPluginContext,
  type PluginLoadSummary,
} from './types.js';

const PLUGIN_PACKAGE_PATTERN = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?loom-plugin-[a-z0-9-._~]+$/;

export type PluginImporter = (specifier: string) => Promise<unknown>;

export function isValidPluginSpecifier(specifier: string): boolean {
  if (PLUGIN_PACKAGE_PATTERN.test(specifier)) return true;
  if (specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/')) {
    return true;
  }
  return false;
}

export function validatePluginModule(rawModule: unknown): LoomPlugin {
  const candidate =
    typeof rawModule === 'object' && rawModule !== null && 'default' in rawModule
      ? (rawModule as { default: unknown }).default
      : rawModule;

  if (typeof candidate !== 'object' || candidate === null) {
    throw new Error('Plugin module must export a LoomPlugin object.');
  }

  const obj = candidate as Record<string, unknown>;
  if (typeof obj.name !== 'string' || obj.name.trim().length === 0) {
    throw new Error('Plugin is missing a non-empty string "name".');
  }
  if (typeof obj.version !== 'string' || obj.version.trim().length === 0) {
    throw new Error('Plugin is missing a non-empty string "version".');
  }
  if (typeof obj.register !== 'function') {
    throw new Error('Plugin is missing a "register(program, context)" function.');
  }

  return {
    name: obj.name,
    version: obj.version,
    description: typeof obj.description === 'string' ? obj.description : undefined,
    register: obj.register as LoomPlugin['register'],
  };
}

function readRawConfigObject(configPath: string): Record<string, unknown> {
  if (!existsSync(configPath)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf-8'));
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

export function readEnabledPlugins(configPath: string = CONFIG_PATH): string[] {
  const raw = readRawConfigObject(configPath);
  if (!Array.isArray(raw.plugins)) return [];
  return raw.plugins.filter(
    (entry): entry is string => typeof entry === 'string' && entry.length > 0,
  );
}

export function enablePlugin(packageName: string, configPath: string = CONFIG_PATH): string[] {
  if (!isValidPluginSpecifier(packageName)) {
    throw new Error(
      `Invalid plugin name "${packageName}". Package names must match "loom-plugin-*" (or "@scope/loom-plugin-*").`,
    );
  }
  const raw = readRawConfigObject(configPath);
  const current = readEnabledPlugins(configPath);
  if (!current.includes(packageName)) {
    current.push(packageName);
  }
  raw.plugins = current;
  writeFileSync(configPath, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
  return current;
}

export function disablePlugin(packageName: string, configPath: string = CONFIG_PATH): boolean {
  const raw = readRawConfigObject(configPath);
  const current = readEnabledPlugins(configPath);
  const next = current.filter((p) => p !== packageName);
  if (next.length === current.length) {
    return false;
  }
  raw.plugins = next;
  writeFileSync(configPath, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
  return true;
}

export async function defaultPluginImporter(specifier: string): Promise<unknown> {
  if (specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/')) {
    const fileUrl = pathToFileURL(resolve(specifier)).href;
    return import(fileUrl);
  }
  return import(specifier);
}

export async function verifyPluginPackage(
  packageName: string,
  importer: PluginImporter = defaultPluginImporter,
): Promise<LoomPlugin> {
  if (!isValidPluginSpecifier(packageName)) {
    throw new Error(
      `Invalid plugin name "${packageName}". Package names must match "loom-plugin-*" (or "@scope/loom-plugin-*").`,
    );
  }
  const mod = await importer(packageName);
  return validatePluginModule(mod);
}

export async function registerPluginSafely(
  program: Command,
  plugin: LoomPlugin,
  context: LoomPluginContext,
): Promise<string[]> {
  const existingNames = new Set(program.commands.map((c) => c.name()));
  const staging = new Command(program.name());

  await plugin.register(staging, context);

  const registeredNames: string[] = [];
  for (const cmd of staging.commands) {
    const cmdName = cmd.name();
    if (RESERVED_CORE_COMMANDS.has(cmdName)) {
      throw new Error(
        `Plugin "${plugin.name}" attempted to override reserved core command "${cmdName}".`,
      );
    }
    if (existingNames.has(cmdName)) {
      throw new Error(
        `Plugin "${plugin.name}" attempted to register duplicate command "${cmdName}".`,
      );
    }
    registeredNames.push(cmdName);
  }

  for (const cmd of staging.commands) {
    program.addCommand(cmd);
  }
  return registeredNames;
}

export async function loadEnabledPlugins(
  program: Command,
  options: {
    configPath?: string;
    importer?: PluginImporter;
    onWarning?: (message: string) => void;
  } = {},
): Promise<PluginLoadSummary> {
  const enabled = readEnabledPlugins(options.configPath);
  const importer = options.importer ?? defaultPluginImporter;
  const warn = options.onWarning ?? ((msg: string) => errorSafe(msg));
  const context: LoomPluginContext = {
    cliVersion: program.version() ?? '1.0.0',
    resolveNetwork,
    readConfig,
  };

  const summary: PluginLoadSummary = { loaded: [], failed: [] };

  for (const packageName of enabled) {
    try {
      const plugin = await verifyPluginPackage(packageName, importer);
      const commands = await registerPluginSafely(program, plugin, context);
      summary.loaded.push({
        packageName,
        name: plugin.name,
        version: plugin.version,
        commands,
      });
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      summary.failed.push({ packageName, reason });
      warn(`Warning: failed to load plugin "${packageName}": ${reason}`);
    }
  }

  return summary;
}
