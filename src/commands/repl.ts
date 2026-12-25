/**
 * Command metadata only. The REPL loop lives in `src/repl/session.ts` and is
 * imported when `loom repl` runs.
 */
import { Command } from 'commander';

export const replCommand = new Command('repl')
  .description(
    'Start an interactive session that keeps network, aliases and $last between commands',
  )
  .option('-n, --network <network>', 'Network for every command in the session')
  .option('--rpc-url <url>', 'Soroban RPC endpoint for every command that accepts --rpc-url')
  .option('--no-history', 'Do not read or write ~/.loom_history')
  .action(async (options: { network?: string; rpcUrl?: string; history: boolean }) => {
    const { runRepl } = await import('../repl/session.js');
    await runRepl(options);
  });
