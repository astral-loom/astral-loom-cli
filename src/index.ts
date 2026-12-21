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
import { configCommand } from './commands/config.js';
import { envCommand } from './commands/env.js';
import { pluginCommand } from './commands/plugin.js';
import { scriptCommand } from './commands/script.js';
import { contractCommand } from './commands/contract-trace.js';
import { contractFootprintCommand } from './commands/contract-footprint.js';
import { localCommand } from './commands/local.js';
import { airgapCommand } from './commands/airgap.js';
import { helpExportCommand } from './commands/help-export.js';

export function createProgram(): Command {
  const program = new Command();

  program
    .name('loom')
    .description('Astral Loom CLI - Command-line tools for Stellar & Soroban developers')
    .version('1.0.0');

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
  program.addCommand(configCommand);
  program.addCommand(envCommand);
  program.addCommand(pluginCommand);
  program.addCommand(scriptCommand);
  if (!contractCommand.commands.some((c) => c.name() === contractFootprintCommand.name())) {
    contractCommand.addCommand(contractFootprintCommand);
  }
  program.addCommand(contractCommand);
  program.addCommand(localCommand);
  program.addCommand(airgapCommand);
  program.addCommand(helpExportCommand);

  return program;
}

if (process.env.VITEST !== 'true') {
  createProgram().parse(process.argv);
}
