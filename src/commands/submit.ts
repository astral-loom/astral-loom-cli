import { Command } from 'commander';
import { Horizon, TransactionBuilder } from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { resolveNetwork } from '../network.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { validateEndpointUrl } from '../security/url-guard.js';
import { CliError, ExitCode, errorMessage, handleCommandError } from '../exit-codes.js';

export const submitCommand = new Command('submit')
  .description('Submit a signed transaction envelope (XDR) to the network')
  .argument('<xdr>', 'Base64 encoded signed transaction XDR')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--horizon-url <url>', 'Custom Horizon endpoint URL')
  .option('--allow-http', 'Allow http://localhost endpoints for local development')
  .option('--json', 'Output result as JSON, with error hints under a hint field')
  .action(
    async (
      xdrInput: string,
      options: { network: string; horizonUrl?: string; allowHttp?: boolean; json?: boolean },
      command: Command,
    ) => {
      try {
        const savedConfig = readConfig();
        const isCliOption = command.getOptionValueSource('network') === 'cli';
        const targetNetwork = isCliOption
          ? options.network
          : savedConfig.network || options.network || 'testnet';
        const netConfig = resolveNetwork(targetNetwork);
        const horizonUrl = options.horizonUrl || savedConfig.horizonUrl || netConfig.horizonUrl;
        validateEndpointUrl(horizonUrl, { allowHttpLocalhost: options.allowHttp === true });

        const server = new Horizon.Server(horizonUrl, {
          allowHttp: options.allowHttp === true && horizonUrl.startsWith('http://'),
        });

        if (!options.json) {
          console.log(`Submitting transaction to ${netConfig.name}...\n`);
        }

        let transaction;
        try {
          transaction = TransactionBuilder.fromXDR(xdrInput, netConfig.networkPassphrase);
        } catch (error) {
          throw new CliError(
            `Invalid transaction XDR: ${errorMessage(error)}`,
            ExitCode.VALIDATION_ERROR,
            {
              cause: error,
            },
          );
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
        handleCommandError(error);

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
