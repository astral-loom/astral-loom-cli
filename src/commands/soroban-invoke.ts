import { Command } from 'commander';
import { SIMULATION_SOURCE_ACCOUNT } from '../network.js';

/**
 * Command metadata only. The handler lives in `src/handlers/soroban-invoke.ts` and is
 * imported when the command runs, so `loom --help` never loads the Stellar SDK.
 */
export const sorobanInvokeCommand = new Command('soroban-invoke')
  .aliases(['invoke', 'inv'])
  .description('Simulate a Soroban smart contract invocation')
  .argument('<contractId>', 'Contract ID (C...)')
  .argument('[method]', 'Method name (with --interactive, chosen from a list when omitted)')
  .argument(
    '[args...]',
    'Arguments (JSON values or typed prefixes like address:G..., u32:1, i128:100)',
  )
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option('--allow-http', 'Allow http://localhost endpoints for local development')
  .option(
    '-s, --source <address>',
    'Source account address used for simulation',
    SIMULATION_SOURCE_ACCOUNT,
  )
  .option('--json', 'Output result as JSON, with error hints under a hint field')
  .option(
    '--interactive',
    'Read the contract spec and prompt for the method and each typed argument (needs a TTY)',
  )
  // Same flag as addPrintXdrOption() in utils/dry-run.ts, declared inline because that
  // module loads the Stellar SDK and this file must stay SDK-free for fast --help.
  .option('--print-xdr', 'Print the unsigned base64 transaction XDR envelope')
  .action(
    async (
      contractId: string,
      method: string | undefined,
      args: string[],
      options: {
        network: string;
        rpcUrl?: string;
        allowHttp?: boolean;
        source: string;
        json?: boolean;
        printXdr?: boolean;
        interactive?: boolean;
      },
      command: Command,
    ) => {
      const { runSorobanInvoke } = await import('../handlers/soroban-invoke.js');
      await runSorobanInvoke(contractId, method, args, options, command);
    },
  );
