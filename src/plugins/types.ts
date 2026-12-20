import type { Command } from 'commander';
import type { CliNetworkConfig } from '../network.js';

export const RESERVED_CORE_COMMANDS: ReadonlySet<string> = new Set([
  'account',
  'balance',
  'xdr',
  'submit',
  'soroban-invoke',
  'config',
  'contract',
  'local',
  'airgap',
  'plugin',
]);

export interface LoomPluginContext {
  cliVersion: string;
  resolveNetwork: (name: string) => CliNetworkConfig;
  readConfig: () => Record<string, string>;
}

export interface LoomPlugin {
  name: string;
  version: string;
  description?: string;
  register: (program: Command, context: LoomPluginContext) => void | Promise<void>;
}

export interface PluginLoadFailure {
  packageName: string;
  reason: string;
}

export interface PluginLoadSummary {
  loaded: { packageName: string; name: string; version: string; commands: string[] }[];
  failed: PluginLoadFailure[];
}
