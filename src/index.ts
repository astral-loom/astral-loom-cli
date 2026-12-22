#!/usr/bin/env node
import { Command } from 'commander';
import { accountCommand } from './commands/account.js';
import { xdrCommand } from './commands/xdr.js';
import { balanceCommand } from './commands/balance.js';
import { submitCommand } from './commands/submit.js';
import { sorobanInvokeCommand } from './commands/soroban-invoke.js';
import { sorobanSendCommand } from './commands/soroban-send.js';
import { sorobanDeployCommand } from './commands/soroban-deploy.js';
import { sorobanEventsCommand } from './commands/soroban-events.js';
import { sorobanInstallCommand } from './commands/soroban-install.js';
import { sorobanBindingsCommand } from './commands/soroban-bindings.js';
import { sorobanBudgetCommand } from './commands/soroban-budget.js';
import { sorobanTxStatusCommand } from './commands/soroban-tx-status.js';
import { sorobanDiffCommand } from './commands/soroban-diff.js';
import { sorobanVerifyWasmCommand } from './commands/soroban-verify-wasm.js';
import { sorobanStorageCommand } from './commands/soroban-storage.js';
import { configCommand } from './commands/config.js';
import { keysCommand } from './commands/keys.js';
import { contractCommand } from './commands/contract-trace.js';
import { contractFootprintCommand } from './commands/contract-footprint.js';
import { contractStateDiffCommand } from './commands/contract-state-diff.js';
import { localCommand } from './commands/local.js';
import { airgapCommand } from './commands/airgap.js';
import { helpExportCommand } from './commands/help-export.js';
import { contractBatchCommand } from './commands/contract-batch.js';
import { selfCheckCommand } from './commands/self-check.js';
import { CLI_VERSION } from './version.js';

export function createProgram(): Command {
  const program = new Command();

  program
    .name('loom')
    .description('Astral Loom CLI - Command-line tools for Stellar & Soroban developers')
    .version(CLI_VERSION);

  program.addCommand(accountCommand);
  program.addCommand(xdrCommand);
  program.addCommand(balanceCommand);
  program.addCommand(submitCommand);
  program.addCommand(sorobanInvokeCommand);
  program.addCommand(sorobanSendCommand);
  program.addCommand(sorobanDeployCommand);
  program.addCommand(sorobanEventsCommand);
  program.addCommand(sorobanInstallCommand);
  program.addCommand(sorobanBindingsCommand);
  program.addCommand(sorobanBudgetCommand);
  program.addCommand(sorobanTxStatusCommand);
  program.addCommand(sorobanDiffCommand);
  program.addCommand(sorobanVerifyWasmCommand);
  program.addCommand(sorobanStorageCommand);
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
  program.addCommand(selfCheckCommand);

  return program;
}
import { createProgram } from './program.js';

export { createProgram };

if (process.env.VITEST !== 'true') {
  // parseAsync: command actions lazily import their handlers, so they are all async.
  void createProgram().parseAsync(process.argv);
}
