#!/usr/bin/env node
import { Command } from 'commander';
import { accountCommand } from './commands/account.js';
import { xdrCommand } from './commands/xdr.js';
import { balanceCommand } from './commands/balance.js';
import { submitCommand } from './commands/submit.js';
import { sorobanInvokeCommand } from './commands/soroban-invoke.js';
import { configCommand } from './commands/config.js';
import { contractCommand } from './commands/contract-trace.js';
import { contractWatchCommand } from './commands/contract-watch.js';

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
  program.addCommand(configCommand);
  program.addCommand(contractCommand);
  program.addCommand(contractWatchCommand);

  return program;
}

if (process.env.VITEST !== 'true') {
  createProgram().parse(process.argv);
}
