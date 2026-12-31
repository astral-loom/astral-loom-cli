/**
 * Command metadata only. The handler lives in `src/handlers/balance.ts` and is
 * imported when the command runs, so `loom --help` never loads the Stellar SDK.
 */
import { Command, Option } from 'commander';

export const balanceCommand = new Command('balance')
  .alias('bal')
  .description('Check account balances and trustlines')
  .argument('<publicKey>', 'Public key of the account')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .addOption(
    new Option(
      '--all-networks',
      'Query testnet, mainnet, and futurenet in parallel and compare the results',
    ).conflicts('network'),
  )
  .option('--horizon-url <url>', 'Custom Horizon endpoint URL')
  .option('--allow-http', 'Allow http://localhost endpoints for local development')
  .option('--json', 'Output result as JSON, with error hints under a hint field')
  .action(
    async (
      publicKey: string,
      options: {
        network: string;
        allNetworks?: boolean;
        horizonUrl?: string;
        allowHttp?: boolean;
        json?: boolean;
      },
      command: Command,
    ) => {
      const { runBalance } = await import('../handlers/balance.js');
      await runBalance(publicKey, options, command);
    },
  );
