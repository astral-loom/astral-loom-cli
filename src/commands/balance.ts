/**
 * Command metadata only. The handler lives in `src/handlers/balance.ts` and is
 * imported when the command runs, so `loom --help` never loads the Stellar SDK.
 */
import { Command } from 'commander';

export const balanceCommand = new Command('balance')
  .description('Check account balances and trustlines')
  .argument('<publicKey>', 'Public key of the account')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--json', 'Output result as JSON, with error hints under a hint field')
  .action(
    async (publicKey: string, options: { network: string; json?: boolean }, command: Command) => {
      const { runBalance } = await import('../handlers/balance.js');
      await runBalance(publicKey, options, command);
    },
  );
