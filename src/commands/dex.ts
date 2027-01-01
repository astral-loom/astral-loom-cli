/**
 * Command metadata only. The handler lives in `src/handlers/dex.ts` and is
 * imported when the command runs, so `loom --help` never loads the Stellar SDK.
 */
import { Command } from 'commander';
import type { DexPathsOptions } from '../handlers/dex.js';

export const dexCommand = new Command('dex').description('Explore Stellar DEX liquidity');

dexCommand
  .command('paths')
  .description('Compare swap routes between two assets, best rate first, and flag thin liquidity')
  .requiredOption('--send <asset>', 'Asset to send: XLM, native or CODE:ISSUER')
  .requiredOption('--receive <asset>', 'Asset to receive: XLM, native or CODE:ISSUER')
  .requiredOption(
    '--amount <decimal>',
    'Amount to send (strict-send) or to receive (strict-receive)',
  )
  .option(
    '--mode <mode>',
    'strict-send fixes the sent amount, strict-receive the received one',
    'strict-send',
  )
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--json', 'Output result as JSON')
  .action(async (options: DexPathsOptions, command: Command) => {
    const { runDexPaths } = await import('../handlers/dex.js');
    await runDexPaths(options, command);
  });
