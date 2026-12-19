import { Command } from 'commander';
import { Horizon, TransactionBuilder } from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { resolveNetwork } from '../network.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { addDryRunOption, renderDryRunSummary } from '../utils/dry-run.js';

export const submitCommand = addDryRunOption(
  new Command('submit')
    .description('Submit a signed transaction envelope (XDR) to the network')
    .argument('<xdr>', 'Base64 encoded signed transaction XDR')
    .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
    .option('--json', 'Output result as JSON, with error hints under a hint field'),
).action(
  async (
    xdrInput: string,
    options: { network: string; json?: boolean; dryRun?: boolean },
    command: Command,
  ) => {
    try {
      const isCliOption = command.getOptionValueSource('network') === 'cli';
      const targetNetwork = isCliOption
        ? options.network
        : readConfig().network || options.network || 'testnet';
      const netConfig = resolveNetwork(targetNetwork);

      const transaction = TransactionBuilder.fromXDR(xdrInput, netConfig.networkPassphrase);

      if (options.dryRun) {
        console.log(
          renderDryRunSummary({ network: netConfig, tx: transaction, json: options.json }),
        );
        return;
      }

      const server = new Horizon.Server(netConfig.horizonUrl);

      if (!options.json) {
        console.log(`Submitting transaction to ${netConfig.name}...\n`);
      }

      const response = await server.submitTransaction(transaction);

      const explorer = `${netConfig.explorerBase}/tx/${response.hash}`;
      if (options.json) {
        console.log(
          JSON.stringify({ hash: response.hash, ledger: response.ledger ?? null, explorer }),
        );
        return;
      }
      console.log('✅ Transaction submitted successfully!\n');
      console.log(`Hash: ${response.hash}`);
      if (response.ledger) {
        console.log(`Ledger: ${response.ledger}`);
      }
      console.log(`Explorer: ${explorer}`);
    } catch (error: unknown) {
      process.exitCode = 1;

      const err = error instanceof Error ? error : new Error(String(error));
      const maybeSdkErr = error as {
        getResultCodes?: () => unknown;
        response?: { data?: { detail?: string; extras?: { result_codes?: unknown } } };
      };

      const sdkCodes =
        typeof maybeSdkErr?.getResultCodes === 'function' ? maybeSdkErr.getResultCodes() : null;
      const horizonCodes = maybeSdkErr?.response?.data?.extras?.result_codes;

      const resultCodes = sdkCodes || horizonCodes || null;
      const detail = maybeSdkErr?.response?.data?.detail || err.message;
      if (options.json) {
        console.error(JSON.stringify({ error: detail, resultCodes, hint: getErrorHints(error) }));
        return;
      }
      console.error('❌ Error submitting transaction:');
      if (resultCodes) {
        console.error('Result Codes:', resultCodes);
      } else {
        console.error(detail);
      }
      printErrorHints(error);
    }
  },
);
