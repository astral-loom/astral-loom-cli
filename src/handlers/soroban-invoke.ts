import type { Command } from 'commander';
import {
  Account,
  Contract,
  StrKey,
  TransactionBuilder,
  contract,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { readConfig } from '../commands/config.js';
import { resolveAddressOrAlias } from '../config/aliases.js';
import {
  SIMULATION_SOURCE_ACCOUNT,
  resolveNetwork,
  savedEndpoint,
  httpAllowed,
} from '../network.js';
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
import { withSpinner } from '../ui/spinner.js';
import {
  type InteractiveTerminal,
  formatEquivalentCommand,
  isInteractiveTerminal,
  promptInvocation,
} from '../soroban/interactive.js';
import { parseCliScValArg } from '../soroban/scval-parser.js';
import { bigintReplacer } from '../formatters/serialize.js';

/**
 * Where `--interactive` reads answers and writes prompts. Prompts go to
 * stderr so stdout carries only the result, `--json` included. Tests replace
 * these fields.
 */
export const interactiveTerminal: InteractiveTerminal & { isInteractive: () => boolean } = {
  input: process.stdin,
  output: process.stderr,
  isInteractive: () => isInteractiveTerminal(process.stdin, process.stderr),
};

function formatBigIntSafe(value: unknown): string {
  return JSON.stringify(value, bigintReplacer, 2);
}

/**
 * Parses a CLI argument string into an `xdr.ScVal`. Lives in
 * `src/soroban/scval-parser.ts`; re-exported here so existing imports keep working.
 */
export { parseCliScValArg };

export async function runSorobanInvoke(
  contractId: string,
  method: string | undefined,
  args: string[],
  options: {
    network: string;
    rpcUrl?: string;
    allowHttp?: boolean;
    source: string;
    json?: boolean;
    printXdr?: boolean;
    interactive?: boolean;
  },
  command: Command,
): Promise<void> {
  const usageError = (text: string, code: ExitCode = ExitCode.GENERAL_ERROR) => {
    const message = redactSecrets(`❌ ${text}`);
    if (options.json) {
      errorSafe(JSON.stringify({ error: message, hint: [] }));
    } else {
      errorSafe(message);
    }
    process.exitCode = code;
  };

  try {
    const savedConfig = readConfig();
    const isCliNetwork = command.getOptionValueSource('network') === 'cli';
    const targetNetwork = isCliNetwork
      ? options.network
      : savedConfig.network || options.network || 'testnet';
    const netConfig = resolveNetwork(targetNetwork);
    const rpcUrl =
      options.rpcUrl || savedEndpoint(savedConfig, netConfig, 'rpcUrl') || netConfig.rpcUrl;
    const allowHttp = httpAllowed(rpcUrl, netConfig, options.allowHttp);
    validateEndpointUrl(rpcUrl, { allowHttpLocalhost: allowHttp });
    const rpcServerOptions = {
      allowHttp: allowHttp && rpcUrl.startsWith('http://'),
    };

    const resolvedContractId = resolveAddressOrAlias(contractId, netConfig.name);
    if (!StrKey.isValidContract(resolvedContractId)) {
      usageError(`Invalid Soroban contract ID: "${resolvedContractId}"`, ExitCode.VALIDATION_ERROR);
      return;
    }

    if (options.interactive) {
      if (args.length > 0) {
        usageError('--interactive prompts for every argument; do not pass arguments with it.');
        return;
      }
      // Checked before any network call, so a pipe or CI job fails at once
      // instead of waiting for answers that never come.
      if (!interactiveTerminal.isInteractive()) {
        usageError(
          '--interactive needs an interactive terminal (TTY). Pass the method and ' +
            'arguments on the command line instead.',
        );
        return;
      }
    } else if (method === undefined) {
      usageError(
        'Missing <method>. Pass the method name, or use --interactive to choose it from ' +
          'the contract spec.',
      );
      return;
    }

    let server: rpc.Server | undefined;
    let methodName: string;
    let scValArgs: xdr.ScVal[];
    if (options.interactive) {
      server = new rpc.Server(rpcUrl, rpcServerOptions);
      let spec: contract.Spec;
      try {
        const wasm = await server.getContractWasmByContractId(resolvedContractId);
        spec = contract.Spec.fromWasm(wasm);
      } catch (error: unknown) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Could not read the contract spec of ${resolvedContractId}: ${reason}. A Stellar Asset ` +
            'Contract has no WASM spec; call it without --interactive.',
          { cause: error },
        );
      }
      const prompted = await promptInvocation({
        spec,
        method,
        terminal: interactiveTerminal,
        parse: (argStr) => parseCliScValArg(argStr, netConfig.name),
      });
      methodName = prompted.method;
      scValArgs = prompted.args;
      const out = interactiveTerminal.output;
      out.write('\nEquivalent command:\n');
      out.write(
        `  ${formatEquivalentCommand({
          contractId: resolvedContractId,
          method: methodName,
          tokens: prompted.tokens,
          network: netConfig.name,
          rpcUrl: options.rpcUrl,
          source: options.source === SIMULATION_SOURCE_ACCOUNT ? undefined : options.source,
          json: options.json,
          printXdr: options.printXdr,
        })}\n`,
      );
      for (const { name, type } of prompted.inexact) {
        out.write(
          `  ⚠️  ${name} (${type}): loom's argument syntax has no exact form for this value ` +
            'yet, so the command passes it as JSON, which may encode differently.\n',
        );
      }
      out.write('\n');
    } else {
      methodName = method as string;
      try {
        scValArgs = args.map((argStr) => parseCliScValArg(argStr, netConfig.name));
      } catch (error) {
        throw new CliError(`Invalid argument: ${errorMessage(error)}`, ExitCode.VALIDATION_ERROR, {
          cause: error,
        });
      }
    }

    const resolvedSource = resolveAddressOrAlias(options.source, netConfig.name);
    const contractClient = new Contract(resolvedContractId);
    const account = new Account(resolvedSource, '0');
    const tx = new TransactionBuilder(account, {
      fee: '100',
      networkPassphrase: netConfig.networkPassphrase,
    })
      .addOperation(contractClient.call(methodName, ...scValArgs))
      .setTimeout(30)
      .build();

    if (options.printXdr) {
      const txXdr = tx.toXDR();
      if (options.json) {
        console.log(
          JSON.stringify({
            contractId: resolvedContractId,
            method: methodName,
            network: netConfig.name,
            xdr: txXdr,
          }),
        );
      } else {
        console.log(txXdr);
      }
      return;
    }

    const simServer = server ?? new rpc.Server(rpcUrl, rpcServerOptions);

    if (!options.json) {
      console.log(
        `Simulating ${methodName} on contract ${resolvedContractId} (${netConfig.name})...`,
      );
    }

    const simResult = await withSpinner(
      `Simulating ${methodName} on ${netConfig.name}...`,
      () => simServer.simulateTransaction(tx),
      { json: options.json },
    );

    if (rpc.Api.isSimulationError(simResult)) {
      const simError = redactSecrets(simResult.error);
      if (options.json) {
        errorSafe(
          JSON.stringify(sanitizeError({ error: simError, hint: getErrorHints(simResult.error) })),
        );
      } else {
        errorSafe('❌ Simulation Error:', simError);
        printErrorHints(simResult.error);
      }
      handleCommandError(new CliError(simResult.error, resolveSimulationExitCode(simResult.error)));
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
        errorSafe('Restore Min Resource Fee:', simResult.restorePreamble.minResourceFee, 'stroops');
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
              contractId: resolvedContractId,
              method: methodName,
              network: netConfig.name,
              minResourceFee: simResult.minResourceFee,
              returnValue: decoded,
            },
            bigintReplacer,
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
}
