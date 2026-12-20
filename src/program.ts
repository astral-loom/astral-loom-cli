import { Command } from 'commander';
import { accountCommand } from './commands/account.js';
import { xdrCommand } from './commands/xdr.js';
import { balanceCommand } from './commands/balance.js';
import { submitCommand } from './commands/submit.js';
import { sorobanInvokeCommand } from './commands/soroban-invoke.js';
import { configCommand } from './commands/config.js';
import { contractCommand } from './commands/contract-trace.js';
import { replCommand } from './commands/repl.js';
import { localCommand } from './commands/local.js';
// Added on main after lazy loading (#143); these two still import the SDK when the module loads.
import { contractFootprintCommand } from './commands/contract-footprint.js';
import { airgapCommand } from './commands/airgap.js';

/**
 * Builds the `loom` program synchronously from lightweight command metadata.
 *
 * Every command module imports only `commander` (and SDK-free helpers); the
 * code that needs `@stellar/stellar-sdk` or `cli-table3` sits in
 * `src/handlers/*` and is loaded with `import()` when a command actually runs.
 * So `--help`, `--version` and option introspection never pay for the SDK.
 */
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
  if (!contractCommand.commands.some((c) => c.name() === contractFootprintCommand.name())) {
    contractCommand.addCommand(contractFootprintCommand);
  }
  program.addCommand(contractCommand);
  program.addCommand(replCommand);
  program.addCommand(localCommand);
  program.addCommand(airgapCommand);

  return program;
}
