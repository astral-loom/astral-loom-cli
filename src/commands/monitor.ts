/**
 * Command metadata only. The handler lives in `src/handlers/monitor.ts` and is
 * imported when the command runs, so `loom --help` never loads the Stellar SDK.
 */
import { Command } from 'commander';
import { addFormatOption } from '../formatters/options.js';
import type { MonitorAddressOptions } from '../handlers/monitor.js';

const addressCommand = new Command('address')
  .description('Check an account against balance and reserve thresholds (exit 1 on a breach)')
  .argument('<publicKey>', 'Public key (or alias) of the account to monitor')
  .option('--min-xlm <amount>', 'Alert when the total XLM balance drops below this amount')
  .option(
    '--min-spendable-xlm <amount>',
    'Alert when spendable XLM (balance - minimum reserve - selling liabilities) drops below this amount',
  )
  .option('--asset <CODE:ISSUER>', 'Issued asset whose balance to check (with --min-asset)')
  .option('--min-asset <amount>', 'Alert when the --asset balance drops below this amount')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--horizon-url <url>', 'Custom Horizon endpoint URL')
  .option('--allow-http', 'Allow http://localhost endpoints for local development')
  .option('--json', 'Output the alert status as compact JSON')
  .option('--watch', 'Keep checking until interrupted (Ctrl+C)')
  .option('--interval <ms>', 'Milliseconds between checks with --watch (minimum 1000)', '30000');
addFormatOption(addressCommand, ['table', 'json', 'compact-json', 'csv', 'ndjson']);
addressCommand.action(
  async (publicKey: string, options: MonitorAddressOptions, command: Command) => {
    const { runMonitorAddress } = await import('../handlers/monitor.js');
    await runMonitorAddress(publicKey, options, command);
  },
);

export const monitorCommand = new Command('monitor')
  .description('Alert on account balances and low reserves')
  .addCommand(addressCommand);
