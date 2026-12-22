#!/usr/bin/env node
import { Command } from 'commander';
import { accountCommand } from './commands/account.js';
import { xdrCommand } from './commands/xdr.js';
import { balanceCommand } from './commands/balance.js';
import { submitCommand } from './commands/submit.js';
import { txCommand } from './commands/tx.js';
import { sorobanInvokeCommand } from './commands/soroban-invoke.js';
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
import { initCommand } from './commands/init.js';
import { completionCommand } from './commands/completion.js';
import { configureLogger } from './logger.js';
import { configureTransport, parseRetriesOption, parseTimeoutOption } from './http/transport.js';

interface GlobalCliOptions {
  quiet?: boolean;
  verbose?: boolean;
  debug?: boolean;
  color?: boolean;
  json?: boolean;
  timeout?: string;
  retries?: string;
  header?: string[];
}

function collectHeaderOption(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

function addGlobalOptionsRecursively(command: Command): void {
  const definitions: {
    flags: string;
    description: string;
    parser?: (value: string, previous: string[]) => string[];
    defaultValue?: string[];
  }[] = [
    { flags: '--quiet', description: 'Suppress informational output' },
    { flags: '--verbose', description: 'Emit verbose diagnostics and request timings to stderr' },
    { flags: '--debug', description: 'Emit debug diagnostics to stderr' },
    { flags: '--no-color', description: 'Disable ANSI color output' },
    { flags: '--timeout <ms>', description: 'Default HTTP request timeout in milliseconds' },
    { flags: '--retries <n>', description: 'Default HTTP retry attempts for transient failures' },
    {
      flags: '--header <header>',
      description: 'Custom HTTP header "Name: Value" (repeatable)',
      parser: collectHeaderOption,
      defaultValue: [],
    },
  ];

  for (const definition of definitions) {
    const longFlag = definition.flags.split(' ')[0].replace(/^--no-/, '--');
    const conflict = command.options.some(
      (option) => option.long === longFlag || option.long === `--no-${longFlag.replace(/^--/, '')}`,
    );
    if (conflict) continue;
    if (definition.parser) {
      command.option(
        definition.flags,
        definition.description,
        definition.parser,
        definition.defaultValue,
      );
    } else {
      command.option(definition.flags, definition.description);
    }
  }
  for (const subcommand of command.commands) {
    addGlobalOptionsRecursively(subcommand);
  }
}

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
  program.addCommand(txCommand);
  program.addCommand(sorobanInvokeCommand);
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
  program.addCommand(initCommand);
  program.addCommand(completionCommand);

  addGlobalOptionsRecursively(program);
  return program;
}

if (process.env.VITEST !== 'true') {
  createProgram().parse(process.argv);
}
