import { Command } from 'commander';
import {
  Account,
  Contract,
  StrKey,
  TransactionBuilder,
  contract,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { SIMULATION_SOURCE_ACCOUNT, resolveNetwork } from '../network.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';
import { addPrintXdrOption } from '../utils/dry-run.js';
import { withSpinner } from '../ui/spinner.js';
import {
  type InteractiveTerminal,
  formatEquivalentCommand,
  isInteractiveTerminal,
  promptInvocation,
} from '../soroban/interactive.js';
import { parseCliScValArg } from '../soroban/scval-parser.js';

/**
 * Where `--interactive` reads answers and writes prompts. Prompts go to
 * stderr so stdout carries only the result, `--json` included. Tests replace
 * these fields.
 */
export const interactiveTerminal: InteractiveTerminal & { isInteractive: () => boolean } = {
  input: process.stdin,
  output: process.stderr,
  isInteractive: () => isInteractiveTerminal(process.stdin, process.stderr),
};

export function formatBigIntSafe(value: unknown): string {
  return JSON.stringify(value, (_key, val) => (typeof val === 'bigint' ? val.toString() : val), 2);
}

/**
 * Command metadata only. The handler lives in `src/handlers/soroban-invoke.ts` and is
 * imported when the command runs, so `loom --help` never loads the Stellar SDK.
 */
import { Command } from 'commander';
import { SIMULATION_SOURCE_ACCOUNT } from '../network.js';

export const sorobanInvokeCommand = new Command('soroban-invoke')
  .description('Simulate a Soroban smart contract invocation')
  .argument('<contractId>', 'Contract ID (C...)')
  .argument('[method]', 'Method name (with --interactive, chosen from a list when omitted)')
  .argument(
    '[args...]',
    'Arguments (JSON values or typed prefixes like address:G..., u32:1, i128:100)',
  )
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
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
