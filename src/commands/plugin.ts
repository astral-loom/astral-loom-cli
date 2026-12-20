import { Command } from 'commander';
import Table from 'cli-table3';
import {
  disablePlugin,
  enablePlugin,
  readEnabledPlugins,
  verifyPluginPackage,
} from '../plugins/loader.js';
import { errorSafe } from '../utils/logger.js';

export const pluginCommand = new Command('plugin').description(
  'Manage opt-in loom-plugin-* CLI extensions',
);

pluginCommand
  .command('list')
  .description('List enabled plugins from ~/.loomrc.json')
  .option('--config <path>', 'Custom config file path')
  .option('--json', 'Output enabled plugins as JSON')
  .action((options: { config?: string; json?: boolean }) => {
    const plugins = readEnabledPlugins(options.config);
    if (options.json) {
      console.log(JSON.stringify({ plugins }, null, 2));
      return;
    }
    if (plugins.length === 0) {
      console.log('No plugins enabled. Use "loom plugin enable <loom-plugin-name>" to opt in.');
      return;
    }
    const table = new Table({
      head: ['Enabled Plugin'],
      style: { head: ['cyan'] },
    });
    for (const pkg of plugins) {
      table.push([pkg]);
    }
    console.log(table.toString());
  });

pluginCommand
  .command('enable <pkg>')
  .description('Add a loom-plugin-* package to the ~/.loomrc.json allowlist')
  .option('--config <path>', 'Custom config file path')
  .action((pkg: string, options: { config?: string }) => {
    try {
      enablePlugin(pkg, options.config);
      console.log(`Enabled plugin "${pkg}".`);
    } catch (error: unknown) {
      errorSafe(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  });

pluginCommand
  .command('disable <pkg>')
  .description('Remove a plugin from the ~/.loomrc.json allowlist')
  .option('--config <path>', 'Custom config file path')
  .action((pkg: string, options: { config?: string }) => {
    const removed = disablePlugin(pkg, options.config);
    if (!removed) {
      errorSafe(`Plugin "${pkg}" is not currently enabled.`);
      process.exitCode = 1;
      return;
    }
    console.log(`Disabled plugin "${pkg}".`);
  });

pluginCommand
  .command('verify <pkg>')
  .description('Load and verify a plugin module implements the LoomPlugin interface')
  .option('--json', 'Output verification result as JSON')
  .action(async (pkg: string, options: { json?: boolean }) => {
    try {
      const plugin = await verifyPluginPackage(pkg);
      if (options.json) {
        console.log(
          JSON.stringify(
            {
              valid: true,
              name: plugin.name,
              version: plugin.version,
              description: plugin.description,
            },
            null,
            2,
          ),
        );
      } else {
        console.log(`Verified plugin "${plugin.name}" v${plugin.version}.`);
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      if (options.json) {
        errorSafe(JSON.stringify({ valid: false, error: message }));
      } else {
        errorSafe(`Plugin verification failed: ${message}`);
      }
      process.exitCode = 1;
    }
  });
