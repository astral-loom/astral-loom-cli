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
import { sorobanBindingsCommand } from './commands/soroban-bindings.js';
import { sorobanBudgetCommand } from './commands/soroban-budget.js';
import { sorobanInspectCommand } from './commands/soroban-inspect.js';
import { sorobanTxStatusCommand } from './commands/soroban-tx-status.js';
import { sorobanDiffCommand } from './commands/soroban-diff.js';
import { sorobanVerifyWasmCommand } from './commands/soroban-verify-wasm.js';
import { sorobanStorageCommand } from './commands/soroban-storage.js';
import { configCommand } from './commands/config.js';
import { initCommand } from './commands/init.js';
import { completionCommand } from './commands/completion.js';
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
import { snapshotCommand } from './commands/snapshot.js';
import { networkBenchmarkCommand } from './commands/network-benchmark.js';
import { rpcHealthCommand } from './commands/rpc-health.js';
import { sep10Command } from './commands/sep10.js';
import { assetCommand } from './commands/asset.js';
import { CLI_VERSION } from './version.js';
import { configureLogger } from './logger.js';
import { configureTransport } from './http/transport.js';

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
    .option('--quiet', 'Suppress non-essential output')
    .option('-v, --verbose', 'Verbose output')
    .option('--debug', 'Debug output')
    .option('--no-color', 'Disable color output')
    .option('--timeout <ms>', 'Request timeout in milliseconds')
    .option('--retries <n>', 'Number of retry attempts')
    .option(
      '--header <header>',
      'Custom HTTP header (repeatable)',
      (value: string, previous: string[]) => [...previous, value],
      [],
    );

  program.hook('preAction', () => {
    const opts = program.opts() as {
      quiet?: boolean;
      verbose?: boolean;
      debug?: boolean;
      color?: boolean;
      timeout?: string;
      retries?: string;
      header?: string[];
    };
    configureLogger({
      quiet: opts.quiet,
      verbose: opts.verbose,
      debug: opts.debug,
      color: opts.color,
    });
    configureTransport({
      timeoutMs: opts.timeout !== undefined ? Number(opts.timeout) : undefined,
      retries: opts.retries !== undefined ? Number(opts.retries) : undefined,
      headers: opts.header,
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
  program.addCommand(sorobanBindingsCommand);
  program.addCommand(sorobanBudgetCommand);
  program.addCommand(sorobanInspectCommand);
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
  program.addCommand(replCommand);
  program.addCommand(localCommand);
  program.addCommand(airgapCommand);
  program.addCommand(helpExportCommand);
  program.addCommand(contractBatchCommand);
  program.addCommand(selfCheckCommand);
  program.addCommand(aliasCommand);
  program.addCommand(sorobanCommand);
  program.addCommand(snapshotCommand);
  program.addCommand(networkBenchmarkCommand);
  program.addCommand(rpcHealthCommand);
  program.addCommand(sep10Command);
  program.addCommand(assetCommand);

  return program;
}
