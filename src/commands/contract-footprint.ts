/**
 * Command metadata only. The handlers live in `src/handlers/contract-footprint.ts` and are
 * imported when a command runs, so `loom --help` never loads the Stellar SDK (#143).
 */
import { Command } from 'commander';
import { SIMULATION_SOURCE_ACCOUNT } from '../network.js';

export const contractFootprintCommand = new Command('footprint-analyze')
  .description(
    'Audit a Soroban invocation footprint (ledger-key counts/bytes by type) against resource ceilings',
  )
  .argument('[contractId]', 'Contract ID (C...) for live simulation')
  .argument('[method]', 'Method name for live simulation')
  .argument(
    '[args...]',
    'Arguments (JSON values or typed prefixes like address:G..., u32:1, i128:100)',
  )
  .option(
    '--xdr <assembledXdr>',
    'Offline base64 XDR: assembled transaction envelope, SorobanTransactionData, or LedgerFootprint',
  )
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option(
    '-s, --source <address>',
    'Source account address used for live simulation',
    SIMULATION_SOURCE_ACCOUNT,
  )
  .option('--json', 'Output the footprint report as JSON')
  .option('--max-read-entries <n>', 'Read-entry ceiling (readOnly + readWrite)')
  .option('--max-write-entries <n>', 'Write-entry ceiling (readWrite)')
  .option('--max-key-bytes <n>', 'Flag single keys larger than this many serialized bytes')
  .option('--warn-ratio <ratio>', 'Warn at this fraction of a ceiling, in (0, 1] (default 0.8)')
  .action(async (...args: unknown[]) => {
    const { runContractFootprint } = await import('../handlers/contract-footprint.js');
    await (runContractFootprint as (...a: unknown[]) => Promise<void>)(...args);
  });
