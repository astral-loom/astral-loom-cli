import { Command } from 'commander';
import { Horizon } from '@stellar/stellar-sdk';
import Table from 'cli-table3';
import { readConfig } from './config.js';
import { resolveNetwork } from '../network.js';

export const feeStatsCommand = new Command('fee-stats')
  .description('Inspect live Horizon network fee percentiles and ledger capacity')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--json', 'Output raw fee stats as JSON', false)
  .action(async (options: { network: string; json: boolean }, command: Command) => {
    try {
      const isCliOption = command.getOptionValueSource('network') === 'cli';
      const targetNetwork = isCliOption
        ? options.network
        : readConfig().network || options.network || 'testnet';
      const netConfig = resolveNetwork(targetNetwork);

      const server = new Horizon.Server(netConfig.horizonUrl);
      const stats = await server.feeStats();

      if (options.json) {
        console.log(JSON.stringify({ network: netConfig.name, ...stats }, null, 2));
        return;
      }

      const capacityPct = (Number.parseFloat(stats.ledger_capacity_usage) * 100).toFixed(1);
      console.log(
        `Horizon fee stats (${netConfig.name}) — Ledger #${stats.last_ledger} | Base fee: ${stats.last_ledger_base_fee} stroops | Capacity usage: ${capacityPct}%\n`,
      );

      const table = new Table({
        head: ['Metric', 'Fee Charged (stroops)', 'Max Fee (stroops)'],
        style: { head: ['cyan'] },
      });

      const percentiles: Array<['min' | 'mode' | 'p50' | 'p90' | 'p99' | 'max', string]> = [
        ['min', 'Min'],
        ['mode', 'Mode'],
        ['p50', 'p50'],
        ['p90', 'p90'],
        ['p99', 'p99'],
        ['max', 'Max'],
      ];

      for (const [key, label] of percentiles) {
        table.push([label, stats.fee_charged[key], stats.max_fee[key]]);
      }

      console.log(table.toString());
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('Error fetching fee stats:', message);
      process.exitCode = 1;
    }
  });
