import type { Command } from 'commander';
import { TransactionBuilder } from '@stellar/stellar-sdk';
import { readConfig } from '../commands/config.js';
import type { SubmitOptions } from '../commands/submit.js';
import { resolveNetwork, savedEndpoint, httpAllowed } from '../network.js';
import { createHorizonServer } from '../network-clients.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { withSpinner } from '../ui/spinner.js';
import { InputError, readTextInput } from '../io/input.js';
import { confirmMainnetAction, isMainnetPassphrase } from '../security/mainnet-guard.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { validateEndpointUrl } from '../security/url-guard.js';
import { CliError, ExitCode, errorMessage, handleCommandError } from '../exit-codes.js';
import { errorSafe } from '../utils/logger.js';

export async function runSubmit(
  xdrArg: string | undefined,
  options: SubmitOptions,
  command: Command,
): Promise<void> {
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
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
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
    const horizonUrl =
      options.horizonUrl ||
      savedEndpoint(savedConfig, netConfig, 'horizonUrl') ||
      netConfig.horizonUrl;
    const allowHttp = httpAllowed(horizonUrl, netConfig, options.allowHttp);
    validateEndpointUrl(horizonUrl, { allowHttpLocalhost: allowHttp });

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

    const server = createHorizonServer(horizonUrl, {
      allowHttp: allowHttp && horizonUrl.startsWith('http://'),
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
        { cause: error },
      );
    }
    const response = await withSpinner(
      `Submitting transaction to ${netConfig.name}...`,
      () => server.submitTransaction(transaction),
      { json: options.json },
    );

    const explorer = netConfig.explorerBase
      ? `${netConfig.explorerBase}/tx/${response.hash}`
      : null;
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
    if (explorer) console.log(`Explorer: ${explorer}`);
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
}
