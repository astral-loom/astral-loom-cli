import type { Command } from 'commander';

export interface PluginContext {
  program?: Command;
  config?: Record<string, unknown>;
}

export interface LoomPlugin {
  name: string;
  version: string;
  register(program: Command, context?: PluginContext): void | Promise<void>;
}

export type LoomPluginModule = { default?: LoomPlugin } & Partial<LoomPlugin>;
