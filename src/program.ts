import { Command } from 'commander';
import { accountCommand } from './commands/account.js';
import { xdrCommand } from './commands/xdr.js';
import { balanceCommand } from './commands/balance.js';
import { submitCommand } from './commands/submit.js';
import { txCommand } from './commands/tx.js';
import { sorobanInvokeCommand } from './commands/soroban-invoke.js';
import { sorobanDeployCommand } from './commands/soroban-deploy.js';
import { sorobanEventsCommand } from './commands/soroban-events.js';
import { sorobanInstallCommand } from './commands/soroban-install.js';
import { sorobanUpgradeCommand } from './commands/soroban-upgrade.js';
import { sorobanAuthSignCommand } from './commands/soroban-auth-sign.js';
import { sorobanBindingsCommand } from './commands/soroban-bindings.js';
import { sorobanBudgetCommand } from './commands/soroban-budget.js';
import { sorobanInspectCommand } from './commands/soroban-inspect.js';
import { sorobanTxStatusCommand } from './commands/soroban-tx-status.js';
import { sorobanDiffCommand } from './commands/soroban-diff.js';
import { sorobanLedgerEntriesCommand } from './commands/soroban-ledger-entries.js';
import { sorobanVerifyWasmCommand } from './commands/soroban-verify-wasm.js';
import { sorobanStorageCommand } from './commands/soroban-storage.js';
import { configCommand } from './commands/config.js';
import { envCommand } from './commands/env.js';
import { pluginCommand } from './commands/plugin.js';
import { scriptCommand } from './commands/script.js';
import { monitorCommand } from './commands/monitor.js';
import { keysCommand } from './commands/keys.js';
import { contractCommand } from './commands/contract-trace.js';
import { contractFootprintCommand } from './commands/contract-footprint.js';
import { contractStateDiffCommand } from './commands/contract-state-diff.js';
import { replCommand } from './commands/repl.js';
import { localCommand } from './commands/local.js';
import { airgapCommand } from './commands/airgap.js';
import { helpExportCommand } from './commands/help-export.js';
import { contractBatchCommand } from './commands/contract-batch.js';
import { selfCheckCommand } from './commands/self-check.js';
import { aliasCommand } from './commands/alias.js';
import { sorobanCommand } from './commands/soroban-extend-ttl.js';
import { sorobanRestoreCommand } from './commands/soroban-restore.js';
import { sorobanSacCommand } from './commands/soroban-sac.js';
import { snapshotCommand } from './commands/snapshot.js';
import { networkBenchmarkCommand } from './commands/network-benchmark.js';
import { rpcHealthCommand } from './commands/rpc-health.js';
import { sep10Command } from './commands/sep10.js';
import { assetCommand } from './commands/asset.js';
import { streamCommand } from './commands/stream.js';
import { ledgerCommand } from './commands/ledger.js';
import { initCommand } from './commands/init.js';
import { completionCommand } from './commands/completion.js';
import { doctorCommand } from './commands/doctor.js';
import { claimablesCommand } from './commands/claimables.js';
import { dexCommand } from './commands/dex.js';
import { horizonCommand } from './commands/horizon-query.js';
import { rpcCommand } from './commands/rpc-call.js';
import { CLI_VERSION } from './version.js';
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

function hasOption(command: Command, longFlag: string): boolean {
  return command.options.some(
    (option) => option.long === longFlag || option.long === `--no-${longFlag.replace(/^--/, '')}`,
  );
}

function descendantHasOption(command: Command, longFlag: string): boolean {
  return command.commands.some(
    (child) => hasOption(child, longFlag) || descendantHasOption(child, longFlag),
  );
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
    // A command must not shadow an option that a descendant defines itself:
    // Commander would then parse the descendant's flag against this command.
    const conflict = hasOption(command, longFlag) || descendantHasOption(command, longFlag);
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

/**
 * Lines listing every top-level command alias, shown at the end of
 * `loom --help`. Commander's command list only shows a command's first alias,
 * so this keeps all of them (for example `invoke` and `inv`) discoverable.
 */
export function formatAliasHelp(program: Command): string {
  const rows = program.commands
    .filter((command) => command.aliases().length > 0)
    .map((command) => [command.aliases().join(', '), command.name()] as const);
  if (rows.length === 0) return '';
  const width = Math.max(...rows.map(([aliases]) => aliases.length));
  return [
    '',
    'Aliases:',
    ...rows.map(([aliases, name]) => `  ${aliases.padEnd(width)}  ${name}`),
  ].join('\n');
}

/**
 * Builds the `loom` program synchronously from command metadata.
 *
 * account, xdr, balance, submit, soroban-invoke, config, contract trace /
 * footprint-analyze, repl, local and airgap import only `commander` (and
 * SDK-free helpers); their code that needs `@stellar/stellar-sdk` or
 * `cli-table3` sits in `src/handlers/*` and is loaded with `import()` when the
 * command runs. The commands added since (keys, soroban-deploy, self-check, ...)
 * still import the SDK when their module loads.
 */
export function createProgram(): Command {
  const program = new Command();

  program
    .name('loom')
    .description('Astral Loom CLI - Command-line tools for Stellar & Soroban developers')
    .version(CLI_VERSION)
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
  program.addCommand(sorobanDeployCommand);
  program.addCommand(sorobanEventsCommand);
  program.addCommand(sorobanInstallCommand);
  program.addCommand(sorobanUpgradeCommand);
  program.addCommand(sorobanAuthSignCommand);
  program.addCommand(sorobanBindingsCommand);
  program.addCommand(sorobanBudgetCommand);
  program.addCommand(sorobanInspectCommand);
  program.addCommand(sorobanTxStatusCommand);
  program.addCommand(sorobanDiffCommand);
  program.addCommand(sorobanLedgerEntriesCommand);
  program.addCommand(sorobanVerifyWasmCommand);
  program.addCommand(sorobanStorageCommand);
  program.addCommand(configCommand);
  program.addCommand(envCommand);
  program.addCommand(pluginCommand);
  program.addCommand(scriptCommand);
  program.addCommand(monitorCommand);
  program.addCommand(keysCommand);
  if (!contractCommand.commands.some((c) => c.name() === contractFootprintCommand.name())) {
    contractCommand.addCommand(contractFootprintCommand);
  }
  if (!contractCommand.commands.some((c) => c.name() === contractStateDiffCommand.name())) {
    contractCommand.addCommand(contractStateDiffCommand);
  }
  program.addCommand(contractCommand);
  program.addCommand(replCommand);
  program.addCommand(localCommand);
  program.addCommand(airgapCommand);
  program.addCommand(helpExportCommand);
  program.addCommand(contractBatchCommand);
  program.addCommand(selfCheckCommand);
  program.addCommand(aliasCommand);
  if (!sorobanCommand.commands.some((c) => c.name() === sorobanSacCommand.name())) {
    sorobanCommand.addCommand(sorobanSacCommand);
  }
  if (!sorobanCommand.commands.some((c) => c.name() === sorobanRestoreCommand.name())) {
    sorobanCommand.addCommand(sorobanRestoreCommand);
  }
  program.addCommand(sorobanCommand);
  program.addCommand(snapshotCommand);
  program.addCommand(networkBenchmarkCommand);
  program.addCommand(rpcHealthCommand);
  program.addCommand(sep10Command);
  program.addCommand(assetCommand);
  program.addCommand(streamCommand);
  program.addCommand(ledgerCommand);
  program.addCommand(initCommand);
  program.addCommand(completionCommand);
  program.addCommand(doctorCommand);
  program.addCommand(claimablesCommand);
  program.addCommand(dexCommand);
  program.addCommand(horizonCommand);
  program.addCommand(rpcCommand);

  addGlobalOptionsRecursively(program);
  program.addHelpText('after', () => formatAliasHelp(program));

  return program;
}
