/**
 * Command metadata only. The handler lives in `src/handlers/contract-trace.ts` and is
 * imported when the command runs, so `loom --help` never loads the Stellar SDK.
 */
import { Command } from 'commander';
import { SIMULATION_SOURCE_ACCOUNT } from '../network.js';

export const contractCommand = new Command('contract').description(
  'Inspect and trace Soroban smart contracts',
);

contractCommand
  .command('trace')
  .description('Visualize Soroban diagnostic events and nested cross-contract call trees')
  .argument('[contractId]', 'Contract ID (C...) for live simulation')
  .argument('[method]', 'Method name for live simulation')
  .argument(
    '[args...]',
    'Arguments (JSON values or typed prefixes like address:G..., u32:1, i128:100)',
  )
  .option('--tx-hash <hash>', 'Confirmed transaction hash to trace instead of live simulation')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option('--allow-http', 'Allow http://localhost endpoints for local development')
  .option(
    '-s, --source <address>',
    'Source account address used for live simulation',
    SIMULATION_SOURCE_ACCOUNT,
  )
  .option('--json', 'Export the structured call tree as JSON')
  .action(
    async (
      contractId: string | undefined,
      method: string | undefined,
      args: string[],
      options: {
        txHash?: string;
        network: string;
        rpcUrl?: string;
        allowHttp?: boolean;
        source: string;
        json?: boolean;
      },
      command: Command,
    ) => {
      const { runContractTrace } = await import('../handlers/contract-trace.js');
      await runContractTrace(contractId, method, args, options, command);
    },
  );
