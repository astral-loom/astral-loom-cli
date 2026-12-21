import { Command } from 'commander';
import {
  Account,
  Address,
  Contract,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { SIMULATION_SOURCE_ACCOUNT, resolveNetwork } from '../network.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { validateEndpointUrl } from '../security/url-guard.js';
import {
  CliError,
  ExitCode,
  errorMessage,
  handleCommandError,
  resolveSimulationExitCode,
} from '../exit-codes.js';
import { errorSafe } from '../utils/logger.js';
import { addPrintXdrOption } from '../utils/dry-run.js';
import { withSpinner } from '../ui/spinner.js';

function formatBigIntSafe(value: unknown): string {
  return JSON.stringify(value, (_key, val) => (typeof val === 'bigint' ? val.toString() : val), 2);
}

/**
 * Parses a CLI argument string into an `xdr.ScVal`.
 * Supports explicit type prefixes (`address:G...`, `symbol:foo`, `u32:42`, `i128:1000`,
 * `bool:true`, `string:hello`, `void`), automatic Stellar G/C address detection,
 * and JSON fallback.
 */
export function parseCliScValArg(argStr: string): xdr.ScVal {
  const prefixMatch = argStr.match(
    /^(address|symbol|string|bool|u32|i32|u64|i64|u128|i128|void):(.*)$/,
  );
  if (prefixMatch) {
    const [, type, rawValue] = prefixMatch;
    if (type === 'address') {
      return new Address(rawValue).toScVal();
    }
    if (type === 'void') {
      return xdr.ScVal.scvVoid();
    }
    if (type === 'bool') {
      return nativeToScVal(rawValue === 'true', { type: 'bool' });
    }
    if (type === 'u32' || type === 'i32') {
      return nativeToScVal(Number(rawValue), { type });
    }
    if (type === 'u64' || type === 'i64' || type === 'u128' || type === 'i128') {
      return nativeToScVal(BigInt(rawValue), { type });
    }
    if (type === 'symbol') {
      return nativeToScVal(rawValue, { type: 'symbol' });
    }
    return nativeToScVal(rawValue, { type: 'string' });
  }

  if (StrKey.isValidEd25519PublicKey(argStr) || StrKey.isValidContract(argStr)) {
    return new Address(argStr).toScVal();
  }

  try {
    const parsed: unknown = JSON.parse(argStr);
    if (
      typeof parsed === 'string' &&
      (StrKey.isValidEd25519PublicKey(parsed) || StrKey.isValidContract(parsed))
    ) {
      return new Address(parsed).toScVal();
    }
    return nativeToScVal(parsed);
  } catch {
    return nativeToScVal(argStr);
  }
}

export const sorobanInvokeCommand = addPrintXdrOption(
  new Command('soroban-invoke')
    .description('Simulate a Soroban smart contract invocation')
    .argument('<contractId>', 'Contract ID (C...)')
    .argument('<method>', 'Method name')
    .argument(
      '[args...]',
      'Arguments (JSON values or typed prefixes like address:G..., u32:1, i128:100)',
    )
    .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
    .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
    .option('--allow-http', 'Allow http://localhost endpoints for local development')
    .option(
      '-s, --source <address>',
      'Source account address used for simulation',
      SIMULATION_SOURCE_ACCOUNT,
    )
    .option('--json', 'Output result as JSON, with error hints under a hint field'),
).action(
  async (
    contractId: string,
    method: string,
    args: string[],
    options: {
      network: string;
      rpcUrl?: string;
      allowHttp?: boolean;
      source: string;
      json?: boolean;
      printXdr?: boolean;
    },
    command: Command,
  ) => {
    try {
      if (!StrKey.isValidContract(contractId)) {
        const message = redactSecrets(`❌ Invalid Soroban contract ID: "${contractId}"`);
        if (options.json) {
          errorSafe(JSON.stringify({ error: message, hint: [] }));
        } else {
          errorSafe(message);
        }
        handleCommandError(new CliError(message, ExitCode.VALIDATION_ERROR));
        return;
      }

      const savedConfig = readConfig();
      const isCliNetwork = command.getOptionValueSource('network') === 'cli';
      const targetNetwork = isCliNetwork
        ? options.network
        : savedConfig.network || options.network || 'testnet';
      const netConfig = resolveNetwork(targetNetwork);
      const rpcUrl = options.rpcUrl || savedConfig.rpcUrl || netConfig.rpcUrl;

      const contract = new Contract(contractId);
      let scValArgs: xdr.ScVal[];
      try {
        scValArgs = args.map((argStr) => parseCliScValArg(argStr));
      } catch (error) {
        throw new CliError(`Invalid argument: ${errorMessage(error)}`, ExitCode.VALIDATION_ERROR, {
          cause: error,
        });
      }

      const account = new Account(options.source, '0');
      const tx = new TransactionBuilder(account, {
        fee: '100',
        networkPassphrase: netConfig.networkPassphrase,
      })
        .addOperation(contract.call(method, ...scValArgs))
        .setTimeout(30)
        .build();

      if (options.printXdr) {
        const txXdr = tx.toXDR();
        if (options.json) {
          console.log(
            JSON.stringify({
              contractId,
              method,
              network: netConfig.name,
              xdr: txXdr,
            }),
          );
        } else {
          console.log(txXdr);
        }
        return;
      }

      validateEndpointUrl(rpcUrl, { allowHttpLocalhost: options.allowHttp === true });
      const server = new rpc.Server(rpcUrl, {
        allowHttp: options.allowHttp === true && rpcUrl.startsWith('http://'),
      });

      if (!options.json) {
        console.log(`Simulating ${method} on contract ${contractId} (${netConfig.name})...`);
      }

      const simResult = await withSpinner(
        `Simulating ${method} on ${netConfig.name}...`,
        () => server.simulateTransaction(tx),
        { json: options.json },
      );

      if (rpc.Api.isSimulationError(simResult)) {
        const simError = redactSecrets(simResult.error);
        if (options.json) {
          errorSafe(
            JSON.stringify(
              sanitizeError({ error: simError, hint: getErrorHints(simResult.error) }),
            ),
          );
        } else {
          errorSafe('❌ Simulation Error:', simError);
          printErrorHints(simResult.error);
        }
        handleCommandError(
          new CliError(simResult.error, resolveSimulationExitCode(simResult.error)),
        );
        return;
      }

      if (rpc.Api.isSimulationRestore(simResult)) {
        if (options.json) {
          errorSafe(
            JSON.stringify({
              error: 'RESTORE_REQUIRED',
              restoreMinResourceFee: simResult.restorePreamble.minResourceFee,
              hint: getErrorHints('RESTORE_REQUIRED'),
            }),
          );
        } else {
          errorSafe('⚠️  Simulation requires state restoration before invocation.');
          errorSafe(
            'Restore Min Resource Fee:',
            simResult.restorePreamble.minResourceFee,
            'stroops',
          );
          printErrorHints('RESTORE_REQUIRED');
        }
        handleCommandError(new CliError('RESTORE_REQUIRED', ExitCode.RESTORE_REQUIRED));
        return;
      }

      if (rpc.Api.isSimulationSuccess(simResult)) {
        const decoded = simResult.result?.retval ? scValToNative(simResult.result.retval) : null;
        if (options.json) {
          console.log(
            JSON.stringify(
              {
                contractId,
                method,
                network: netConfig.name,
                minResourceFee: simResult.minResourceFee,
                returnValue: decoded,
              },
              (_key, val) => (typeof val === 'bigint' ? val.toString() : val),
            ),
          );
          return;
        }
        console.log('✅ Simulation Success!');
        console.log('Min Resource Fee:', `${simResult.minResourceFee} stroops`);
        if (simResult.result?.retval) {
          console.log('Return Value:', formatBigIntSafe(decoded));
        }
      } else {
        const message = 'Simulation failed or incomplete';
        if (options.json) {
          errorSafe(JSON.stringify({ error: message, hint: getErrorHints(message) }));
        } else {
          errorSafe(`❌ ${message}`);
          printErrorHints(message);
        }
        handleCommandError(new CliError(message, ExitCode.SIMULATION_ERROR));
      }
    } catch (error: unknown) {
      const message = redactSecrets(errorMessage(error));
      if (options.json) {
        errorSafe(JSON.stringify(sanitizeError({ error: message, hint: getErrorHints(error) })));
      } else {
        errorSafe('❌ Error:', message);
        printErrorHints(error);
      }
      handleCommandError(error);
    }
  },
);
