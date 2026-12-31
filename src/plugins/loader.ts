import { Command } from 'commander';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import type { LoomPlugin, LoomPluginModule, PluginContext } from './types.js';

export const RESERVED_CORE_COMMANDS = [
  'account',
  'balance',
  'xdr',
  'submit',
  'soroban-invoke',
  'config',
];

export const CONFIG_PATH = join(homedir(), '.loomrc.json');

export function getPluginAllowlist(): string[] {
  if (!existsSync(CONFIG_PATH)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return [];
    const plugins = (parsed as Record<string, unknown>).plugins;
    if (Array.isArray(plugins)) return plugins.filter((p): p is string => typeof p === 'string');
    return [];
  } catch {
    return [];
  }
}

export function setPluginAllowlist(plugins: string[]): void {
  let config: Record<string, unknown> = {};
  if (existsSync(CONFIG_PATH)) {
    try {
      const parsed = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'));
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        config = parsed as Record<string, unknown>;
      }
    } catch {
      config = {};
    }
  }
  config.plugins = plugins;
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), { mode: 0o600 });
}

export function isReservedCommand(name: string): boolean {
  return RESERVED_CORE_COMMANDS.includes(name);
}

export async function loadPluginModule(pkg: string): Promise<LoomPlugin | null> {
  try {
    const mod = (await import(pkg)) as LoomPluginModule;
    const plugin = mod.default ?? (mod as unknown as LoomPlugin);
    if (
      !plugin ||
      typeof plugin.name !== 'string' ||
      typeof plugin.version !== 'string' ||
      typeof plugin.register !== 'function'
    ) {
      return null;
    }
    return plugin;
  } catch {
    return null;
  }
}

export async function verifyPlugin(
  pkg: string,
): Promise<{ valid: boolean; reason?: string; plugin?: LoomPlugin }> {
  const plugin = await loadPluginModule(pkg);
  if (!plugin) {
    return { valid: false, reason: `Plugin module "${pkg}" could not be loaded or is invalid.` };
  }
  if (isReservedCommand(plugin.name)) {
    return {
      valid: false,
      reason: `Plugin name "${plugin.name}" shadows a reserved core command.`,
    };
  }
  return { valid: true, plugin };
}

export async function loadPlugins(program: Command, context: PluginContext = {}): Promise<void> {
  const allowlist = getPluginAllowlist();
  for (const pkg of allowlist) {
    try {
      const result = await verifyPlugin(pkg);
      if (!result.valid || !result.plugin) {
        console.warn(`[loom plugin] Skipping "${pkg}": ${result.reason}`);
        continue;
      }
      const plugin = result.plugin;
      // guard shadowing at registration time
      const before = program.commands.map((c) => c.name());
      await plugin.register(program, context);
      const after = program.commands.map((c) => c.name());
      const shadowed = after.filter(
        (name) => before.includes(name) === false && RESERVED_CORE_COMMANDS.includes(name),
      );
      // remove any newly added reserved command (shouldn't happen)
      for (const name of shadowed) {
        const mutable = program.commands as Command[];
        const idx = mutable.findIndex((c) => c.name() === name);
        if (idx !== -1) mutable.splice(idx, 1);
        console.warn(
          `[loom plugin] Plugin "${plugin.name}" attempted to shadow reserved command "${name}"; blocked.`,
        );
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[loom plugin] Failed to load "${pkg}": ${message}`);
    }
  }
}
