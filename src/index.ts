#!/usr/bin/env node
import { Command } from 'commander';
import { accountCommand } from './commands/account.js';
import { xdrCommand } from './commands/xdr.js';
import { balanceCommand } from './commands/balance.js';
import { submitCommand } from './commands/submit.js';
import { sorobanInvokeCommand } from './commands/soroban-invoke.js';
import { sorobanDeployCommand } from './commands/soroban-deploy.js';
import { sorobanEventsCommand } from './commands/soroban-events.js';
import { sorobanInstallCommand } from './commands/soroban-install.js';
import { sorobanBindingsCommand } from './commands/soroban-bindings.js';
import { sorobanBudgetCommand } from './commands/soroban-budget.js';
import { sorobanTxStatusCommand } from './commands/soroban-tx-status.js';
import { sorobanDiffCommand } from './commands/soroban-diff.js';
import { configCommand } from './commands/config.js';
import { keysCommand } from './commands/keys.js';
import { contractCommand } from './commands/contract-trace.js';
import { contractFootprintCommand } from './commands/contract-footprint.js';
import { contractStateDiffCommand } from './commands/contract-state-diff.js';
import { localCommand } from './commands/local.js';
import { airgapCommand } from './commands/airgap.js';
import { helpExportCommand } from './commands/help-export.js';
import { contractBatchCommand } from './commands/contract-batch.js';

export function createProgram(): Command {
  const program = new Command();

  program
    .name('loom')
    .description('Astral Loom CLI - Command-line tools for Stellar & Soroban developers')
    .version('1.0.0')
    .option('--quiet', 'Suppress informational output')
    .option('--verbose', 'Emit verbose diagnostics and request timings to stderr')
    .option('--debug', 'Emit debug diagnostics to stderr')
    .option('--no-color', 'Disable ANSI color output')
    .option('--timeout <ms>', 'Default HTTP request timeout in milliseconds')
    .option('--retries <n>', 'Default HTTP retry attempts for transient failures')
    .option(
      '--header <header>',
      'Custom HTTP header "Name: Value" (repeatable)',
      collectHeaderOption,
      [],
    )
    .hook('preAction', (_thisCommand, actionCommand) => {
      const options = actionCommand.optsWithGlobals() as GlobalCliOptions;
      configureLogger({
        quiet: Boolean(options.quiet),
        verbose: Boolean(options.verbose),
        debug: Boolean(options.debug),
        machineReadable: Boolean(options.json),
        ...(options.color === false ? { color: false } : {}),
      });
      configureTransport({
        timeoutMs: options.timeout !== undefined ? parseTimeoutOption(options.timeout) : undefined,
        retries: options.retries !== undefined ? parseRetriesOption(options.retries) : undefined,
        headers:
          options.header !== undefined && options.header.length > 0 ? options.header : undefined,
      });
    });

  program.addCommand(accountCommand);
  program.addCommand(xdrCommand);
  program.addCommand(balanceCommand);
  program.addCommand(submitCommand);
  program.addCommand(sorobanInvokeCommand);
  program.addCommand(sorobanDeployCommand);
  program.addCommand(sorobanEventsCommand);
  program.addCommand(sorobanInstallCommand);
  program.addCommand(sorobanBindingsCommand);
  program.addCommand(sorobanBudgetCommand);
  program.addCommand(sorobanTxStatusCommand);
  program.addCommand(sorobanDiffCommand);
  program.addCommand(configCommand);
  program.addCommand(keysCommand);
  if (!contractCommand.commands.some((c) => c.name() === contractFootprintCommand.name())) {
    contractCommand.addCommand(contractFootprintCommand);
  }
  if (!contractCommand.commands.some((c) => c.name() === contractStateDiffCommand.name())) {
    contractCommand.addCommand(contractStateDiffCommand);
  }
  program.addCommand(contractCommand);
  program.addCommand(localCommand);
  program.addCommand(airgapCommand);
  program.addCommand(helpExportCommand);
  program.addCommand(contractBatchCommand);

  addGlobalOptionsRecursively(program);
  return program;
}

if (process.env.VITEST !== 'true') {
  createProgram().parse(process.argv);
}
