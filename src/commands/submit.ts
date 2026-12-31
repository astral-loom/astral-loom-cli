/**
 * Command metadata only. The handler lives in `src/handlers/submit.ts` and is
 * imported when the command runs, so `loom --help` never loads the Stellar SDK.
 */
import { Command } from 'commander';

export interface SubmitOptions {
  network: string;
  horizonUrl?: string;
  allowHttp?: boolean;
  json?: boolean;
  yes?: boolean;
  file?: string;
  xdrFile?: string;
  stdin?: boolean;
}

export const submitCommand = new Command('submit')
  .alias('sub')
  .description('Submit a signed transaction envelope (XDR) to the network')
  .argument('[xdr]', 'Base64 encoded signed transaction XDR (or - to read from stdin)')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--horizon-url <url>', 'Custom Horizon endpoint URL')
  .option('--allow-http', 'Allow http://localhost endpoints for local development')
  .option('--file <path>', 'Read signed transaction XDR from a file')
  .option('--xdr-file <path>', 'Alias for --file <path>')
  .option('--stdin', 'Read signed transaction XDR from stdin')
  .option('--yes', 'Confirm state-mutating actions on mainnet')
  .option('--json', 'Output result as JSON, with error hints under a hint field')
  .action(async (xdrArg: string | undefined, options: SubmitOptions, command: Command) => {
    const { runSubmit } = await import('../handlers/submit.js');
    await runSubmit(xdrArg, options, command);
  });
