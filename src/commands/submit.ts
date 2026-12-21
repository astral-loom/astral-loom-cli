import { Command } from 'commander';
import { Horizon, TransactionBuilder } from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { resolveNetwork } from '../network.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { InputError, readTextInput } from '../io/input.js';
import { confirmMainnetAction, isMainnetPassphrase } from '../security/mainnet-guard.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { validateEndpointUrl } from '../security/url-guard.js';
import { CliError, ExitCode, errorMessage, handleCommandError } from '../exit-codes.js';
import { errorSafe } from '../utils/logger.js';
import { withSpinner } from '../ui/spinner.js';

interface SubmitOptions {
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
    let xdrInput: string;
    try {
      if (options.file !== undefined && options.xdrFile !== undefined) {
        throw new InputError('Provide only one of --file or --xdr-file.');
      }
      xdrInput = await readTextInput({
        positional: xdrArg,
        filePath: options.file ?? options.xdrFile,
        stdin: options.stdin,
      });
    } catch (error: unknown) {
      process.exitCode = 1;
      const message = redactSecrets(errorMessage(error));
      if (options.json) {
        errorSafe(JSON.stringify({ error: message, hint: [] }));
      } else {
        errorSafe('❌ Input error:', message);
      }
      return;
    }

    try {
      const savedConfig = readConfig();
      const isCliOption = command.getOptionValueSource('network') === 'cli';
      const targetNetwork = isCliOption
        ? options.network
        : savedConfig.network || options.network || 'testnet';
      const netConfig = resolveNetwork(targetNetwork);
      const horizonUrl = options.horizonUrl || savedConfig.horizonUrl || netConfig.horizonUrl;
      validateEndpointUrl(horizonUrl, { allowHttpLocalhost: options.allowHttp === true });

      if (isMainnetPassphrase(netConfig.networkPassphrase)) {
        const confirmed = await confirmMainnetAction({
          action: 'submit a transaction',
          details: `network ${netConfig.name}`,
          yes: options.yes,
          interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
          ...(options.json
            ? {
                write: (line: string) => {
                  errorSafe(JSON.stringify({ error: line.trim(), hint: [] }));
                },
              }
            : {}),
        });
        if (!confirmed) {
          process.exitCode = 1;
          return;
        }
      }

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
      const response = await withSpinner(
        `Submitting transaction to ${netConfig.name}...`,
        () => server.submitTransaction(transaction),
        { json: options.json },
      );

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
      const detail = redactSecrets(String(maybeSdkErr?.response?.data?.detail || err.message));
      if (options.json) {
        errorSafe(
          JSON.stringify(sanitizeError({ error: detail, resultCodes, hint: getErrorHints(error) })),
        );
        return;
      }
      errorSafe('❌ Error submitting transaction:');
      if (resultCodes) {
        errorSafe('Result Codes:', resultCodes);
      } else {
        errorSafe(detail);
      }
      printErrorHints(error);
    }
  });
