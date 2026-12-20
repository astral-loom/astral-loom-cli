#!/usr/bin/env node
import { Command } from 'commander';
import { configureLogger } from './logger.js';
import { accountCommand } from './commands/account.js';
import { xdrCommand } from './commands/xdr.js';
import { balanceCommand } from './commands/balance.js';
import { submitCommand } from './commands/submit.js';
import { sorobanInvokeCommand } from './commands/soroban-invoke.js';
import { configCommand } from './commands/config.js';
import { contractCommand } from './commands/contract-trace.js';
import { contractFootprintCommand } from './commands/contract-footprint.js';
import { localCommand } from './commands/local.js';
import { airgapCommand } from './commands/airgap.js';

export function createProgram(): Command {
  const program = new Command();

  program
    .name('loom')
    .description('Astral Loom CLI - Command-line tools for Stellar & Soroban developers')
    .version('1.0.0')
    .option('-q, --quiet', 'Suppress informational banners while preserving data and errors')
    .option('-v, --verbose', 'Emit resolved network URLs and request timings to stderr')
    .option('--debug', 'Emit verbose debug diagnostics to stderr')
    .option('--no-color', 'Disable ANSI colors in output and tables')
    .hook('preAction', (thisCommand, actionCommand) => {
      const rootOpts = thisCommand.opts<{
        quiet?: boolean;
        verbose?: boolean;
        debug?: boolean;
        color?: boolean;
      }>();
      const actionOpts = actionCommand.opts<{ json?: boolean }>();
      configureLogger({
        quiet: Boolean(rootOpts.quiet),
        verbose: Boolean(rootOpts.verbose),
        debug: Boolean(rootOpts.debug),
        noColor: rootOpts.color === false,
        machineReadable: Boolean(actionOpts.json),
      });
    });

  program.addCommand(accountCommand);
  program.addCommand(xdrCommand);
  program.addCommand(balanceCommand);
  program.addCommand(submitCommand);
  program.addCommand(sorobanInvokeCommand);
  program.addCommand(configCommand);
  if (!contractCommand.commands.some((c) => c.name() === contractFootprintCommand.name())) {
    contractCommand.addCommand(contractFootprintCommand);
  }
  program.addCommand(contractCommand);
  program.addCommand(localCommand);
  program.addCommand(airgapCommand);

  return program;
}

if (process.env.VITEST !== 'true') {
  createProgram().parse(process.argv);
}
