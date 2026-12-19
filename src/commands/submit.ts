import { Command } from 'commander';
import { Horizon, TransactionBuilder } from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { resolveNetwork } from '../network.js';
import { withSpinner } from '../ui/spinner.js';

export const submitCommand = new Command('submit')
  .description('Submit a signed transaction envelope (XDR) to the network')
  .argument('<xdr>', 'Base64 encoded signed transaction XDR')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .action(async (xdrInput: string, options: { network: string }, command: Command) => {
    try {
      const isCliOption = command.getOptionValueSource('network') === 'cli';
      const targetNetwork = isCliOption
        ? options.network
        : readConfig().network || options.network || 'testnet';
      const netConfig = resolveNetwork(targetNetwork);

      const server = new Horizon.Server(netConfig.horizonUrl);

      console.log(`Submitting transaction to ${netConfig.name}...\n`);

      const transaction = TransactionBuilder.fromXDR(xdrInput, netConfig.networkPassphrase);
      const response = await withSpinner(`Submitting transaction to ${netConfig.name}...`, () =>
        server.submitTransaction(transaction),
      );

      console.log('✅ Transaction submitted successfully!\n');
      console.log(`Hash: ${response.hash}`);
      if (response.ledger) {
        console.log(`Ledger: ${response.ledger}`);
      }
      console.log(`Explorer: ${netConfig.explorerBase}/tx/${response.hash}`);
    } catch (error: unknown) {
      console.error('❌ Error submitting transaction:');
      process.exitCode = 1;

      const err = error instanceof Error ? error : new Error(String(error));
      const maybeSdkErr = error as {
        getResultCodes?: () => unknown;
        response?: { data?: { detail?: string; extras?: { result_codes?: unknown } } };
      };

      const sdkCodes =
        typeof maybeSdkErr?.getResultCodes === 'function' ? maybeSdkErr.getResultCodes() : null;
      const horizonCodes = maybeSdkErr?.response?.data?.extras?.result_codes;

      if (sdkCodes || horizonCodes) {
        console.error('Result Codes:', sdkCodes || horizonCodes);
      } else {
        console.error(maybeSdkErr?.response?.data?.detail || err.message);
      }
    }
  });
