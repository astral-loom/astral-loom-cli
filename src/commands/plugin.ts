import { Command } from 'commander';
import { existsSync, readdirSync } from 'fs';
import { join } from 'path';
import {
  getPluginAllowlist,
  setPluginAllowlist,
  verifyPlugin,
  RESERVED_CORE_COMMANDS,
} from '../plugins/loader.js';
import { errorSafe } from '../utils/logger.js';

function discoverPlugins(): string[] {
  const found = new Set<string>();
  const allowlist = getPluginAllowlist();
  for (const p of allowlist) found.add(p);
  // scan node_modules for loom-plugin-* packages
  try {
    const nm = join(process.cwd(), 'node_modules');
    if (existsSync(nm)) {
      for (const entry of readdirSync(nm)) {
        if (entry.startsWith('loom-plugin-')) found.add(entry);
      }
    }
  } catch {
    // ignore
  }
  return [...found];
}

export const pluginCommand = new Command('plugin').description('Manage loom CLI plugins');

pluginCommand
  .command('list')
  .description('List discovered and enabled plugins')
  .action(() => {
    const allowlist = getPluginAllowlist();
    const discovered = discoverPlugins();
    if (discovered.length === 0) {
      console.log('No plugins discovered.');
      return;
    }
    for (const pkg of discovered) {
      const enabled = allowlist.includes(pkg) ? 'enabled' : 'disabled';
      console.log(`${pkg} [${enabled}]`);
    }
  });

pluginCommand
  .command('verify <pkg>')
  .description('Verify a plugin module can be loaded')
  .action(async (pkg: string) => {
    const result = await verifyPlugin(pkg);
    if (result.valid) {
      console.log(`Plugin "${pkg}" is valid (${result.plugin?.name}@${result.plugin?.version}).`);
    } else {
      errorSafe(result.reason ?? 'Invalid plugin.');
      process.exitCode = 1;
    }
  });

pluginCommand
  .command('enable <pkg>')
  .description('Enable a plugin (add to allowlist)')
  .action((pkg: string) => {
    const allowlist = getPluginAllowlist();
    if (!allowlist.includes(pkg)) {
      allowlist.push(pkg);
      setPluginAllowlist(allowlist);
    }
    console.log(`Enabled ${pkg}.`);
  });

pluginCommand
  .command('disable <pkg>')
  .description('Disable a plugin (remove from allowlist)')
  .action((pkg: string) => {
    const allowlist = getPluginAllowlist().filter((p) => p !== pkg);
    setPluginAllowlist(allowlist);
    console.log(`Disabled ${pkg}.`);
  });

// expose reserved list for tests
export { RESERVED_CORE_COMMANDS };
