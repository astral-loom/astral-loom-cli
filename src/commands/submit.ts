/**
 * Command metadata only. The handler lives in `src/handlers/submit.ts` and is
 * imported when the command runs, so `loom --help` never loads the Stellar SDK.
 */
import { Command } from 'commander';

export const submitCommand = new Command('submit')
  .description('Submit a signed transaction envelope (XDR) to the network')
  .argument('<xdr>', 'Base64 encoded signed transaction XDR')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--json', 'Output result as JSON, with error hints under a hint field')
  .action(
    async (xdrInput: string, options: { network: string; json?: boolean }, command: Command) => {
      const { runSubmit } = await import('../handlers/submit.js');
      await runSubmit(xdrInput, options, command);
    },
  );
