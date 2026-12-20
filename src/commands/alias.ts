import { Command } from 'commander';
import Table from 'cli-table3';
import { getAlias, listAliases, removeAlias, setAlias } from '../config/aliases.js';
import { errorSafe } from '../utils/logger.js';

export const aliasCommand = new Command('alias').description(
  'Manage saved Stellar account and Soroban contract aliases (@name)',
);

aliasCommand
  .command('set <name> <address>')
  .description('Save an alias for a Stellar G..., C..., or M... address')
  .option(
    '-n, --network <network>',
    'Scope alias to a specific network (testnet, mainnet, futurenet)',
  )
  .option('--file <path>', 'Custom alias store file path')
  .action((name: string, address: string, options: { network?: string; file?: string }) => {
    try {
      const entry = setAlias(name, address, {
        network: options.network,
        filePath: options.file,
      });
      const scope = entry.network ? ` [${entry.network}]` : '';
      console.log(`Saved alias @${entry.name}${scope} -> ${entry.address}`);
    } catch (error: unknown) {
      errorSafe(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  });

aliasCommand
  .command('get <name>')
  .description('Look up the address for a saved alias')
  .option('-n, --network <network>', 'Check network-scoped alias before global aliases')
  .option('--file <path>', 'Custom alias store file path')
  .option('--json', 'Output alias entry as JSON')
  .action((name: string, options: { network?: string; file?: string; json?: boolean }) => {
    try {
      const entry = getAlias(name, { network: options.network, filePath: options.file });
      if (!entry) {
        const cleanName = name.startsWith('@') ? name.slice(1) : name;
        const message = `Alias "@${cleanName}" not found. Run "loom alias list" to see saved aliases.`;
        if (options.json) {
          errorSafe(JSON.stringify({ error: message }));
        } else {
          errorSafe(message);
        }
        process.exitCode = 1;
        return;
      }

      if (options.json) {
        console.log(JSON.stringify(entry, null, 2));
      } else {
        console.log(entry.address);
      }
    } catch (error: unknown) {
      errorSafe(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  });

aliasCommand
  .command('list')
  .description('List all saved aliases')
  .option('-n, --network <network>', 'Filter aliases scoped to a specific network')
  .option('--file <path>', 'Custom alias store file path')
  .option('--json', 'Output aliases as JSON')
  .action((options: { network?: string; file?: string; json?: boolean }) => {
    try {
      const entries = listAliases({ network: options.network, filePath: options.file });
      if (options.json) {
        console.log(JSON.stringify({ aliases: entries }, null, 2));
        return;
      }
      if (entries.length === 0) {
        console.log('No aliases configured.');
        return;
      }
      const table = new Table({
        head: ['Alias', 'Scope', 'Address'],
        style: { head: ['cyan'] },
      });
      for (const entry of entries) {
        table.push([`@${entry.name}`, entry.network ?? 'global', entry.address]);
      }
      console.log(table.toString());
    } catch (error: unknown) {
      errorSafe(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  });

aliasCommand
  .command('remove <name>')
  .description('Remove a saved alias')
  .option('-n, --network <network>', 'Remove alias from a specific network scope')
  .option('--file <path>', 'Custom alias store file path')
  .action((name: string, options: { network?: string; file?: string }) => {
    try {
      const removed = removeAlias(name, { network: options.network, filePath: options.file });
      const cleanName = name.startsWith('@') ? name.slice(1) : name;
      if (!removed) {
        errorSafe(`Alias "@${cleanName}" not found.`);
        process.exitCode = 1;
        return;
      }
      console.log(`Removed alias @${cleanName}.`);
    } catch (error: unknown) {
      errorSafe(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  });
