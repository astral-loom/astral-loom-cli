import { Command } from 'commander';
import Table from 'cli-table3';
import { getAlias, listAliases, removeAlias, setAlias } from '../config/aliases.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';

export const aliasCommand = new Command('alias').description(
  'Manage address book and contract aliases (@name)',
);

aliasCommand
  .command('set <name> <address>')
  .description(
    'Save an alias for a Stellar account (G...), contract (C...), or muxed address (M...)',
  )
  .option('-n, --network <network>', 'Optional network scope (testnet, mainnet, futurenet)')
  .option('--json', 'Output result as JSON')
  .action((name: string, address: string, options: { network?: string; json?: boolean }) => {
    try {
      const entry = setAlias(name, address, options.network);
      if (options.json) {
        console.log(JSON.stringify(entry));
        return;
      }
      console.log(`Saved alias @${entry.name} (${entry.scope}) = ${entry.address}`);
    } catch (error: unknown) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      if (options.json) {
        errorSafe(JSON.stringify({ error: message }));
      } else {
        errorSafe(message);
      }
      process.exitCode = 1;
    }
  });

aliasCommand
  .command('get <name>')
  .description('Look up a saved alias')
  .option('-n, --network <network>', 'Optional network scope to check before global')
  .option('--json', 'Output result as JSON')
  .action((name: string, options: { network?: string; json?: boolean }) => {
    try {
      const entry = getAlias(name, options.network);
      if (!entry) {
        const message = `Alias "@${name.replace(/^@/, '')}" not found. Run "loom alias list" to view saved aliases.`;
        if (options.json) {
          errorSafe(JSON.stringify({ error: message }));
        } else {
          errorSafe(message);
        }
        process.exitCode = 1;
        return;
      }
      if (options.json) {
        console.log(JSON.stringify(entry));
        return;
      }
      console.log(entry.address);
    } catch (error: unknown) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      if (options.json) {
        errorSafe(JSON.stringify({ error: message }));
      } else {
        errorSafe(message);
      }
      process.exitCode = 1;
    }
  });

aliasCommand
  .command('list')
  .description('List all saved aliases')
  .option('-n, --network <network>', 'Filter aliases by network scope')
  .option('--json', 'Output result as JSON')
  .action((options: { network?: string; json?: boolean }) => {
    try {
      const entries = listAliases(options.network);
      if (options.json) {
        console.log(JSON.stringify(entries, null, 2));
        return;
      }
      if (entries.length === 0) {
        console.log('No aliases saved.');
        return;
      }
      const table = new Table({
        head: ['Alias', 'Scope', 'Address'],
        style: { head: ['cyan'] },
      });
      for (const entry of entries) {
        table.push([`@${entry.name}`, entry.scope, entry.address]);
      }
      console.log(table.toString());
    } catch (error: unknown) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      if (options.json) {
        errorSafe(JSON.stringify({ error: message }));
      } else {
        errorSafe(message);
      }
      process.exitCode = 1;
    }
  });

aliasCommand
  .command('remove <name>')
  .description('Remove a saved alias')
  .option('-n, --network <network>', 'Optional network scope to remove from')
  .option('--json', 'Output result as JSON')
  .action((name: string, options: { network?: string; json?: boolean }) => {
    try {
      const removed = removeAlias(name, options.network);
      if (!removed) {
        const message = `Alias "@${name.replace(/^@/, '')}" not found.`;
        if (options.json) {
          errorSafe(JSON.stringify({ error: message }));
        } else {
          errorSafe(message);
        }
        process.exitCode = 1;
        return;
      }
      if (options.json) {
        console.log(
          JSON.stringify({
            removed: true,
            name: name.replace(/^@/, ''),
            scope: options.network ?? 'global',
          }),
        );
        return;
      }
      console.log(`Removed alias @${name.replace(/^@/, '')}.`);
    } catch (error: unknown) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      if (options.json) {
        errorSafe(JSON.stringify({ error: message }));
      } else {
        errorSafe(message);
      }
      process.exitCode = 1;
    }
  });
