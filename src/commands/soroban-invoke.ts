import { Command } from 'commander';
import {
  Account,
  Address,
  Contract,
  StrKey,
  TransactionBuilder,
  contract,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { SIMULATION_SOURCE_ACCOUNT, resolveNetwork } from '../network.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';
import { addPrintXdrOption } from '../utils/dry-run.js';
import { withSpinner } from '../ui/spinner.js';
import {
  type InteractiveTerminal,
  formatEquivalentCommand,
  isInteractiveTerminal,
  promptInvocation,
} from '../soroban/interactive.js';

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
    .argument('[method]', 'Method name (with --interactive, chosen from a list when omitted)')
    .argument(
      '[args...]',
      'Arguments (JSON values or typed prefixes like address:G..., u32:1, i128:100)',
    )
    .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
    .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
    .option(
      '-s, --source <address>',
      'Source account address used for simulation',
      SIMULATION_SOURCE_ACCOUNT,
    )
    .option('--json', 'Output result as JSON, with error hints under a hint field')
    .option(
      '--interactive',
      'Read the contract spec and prompt for the method and each typed argument (needs a TTY)',
    ),
).action(
  async (
    contractId: string,
    method: string | undefined,
    args: string[],
    options: {
      network: string;
      rpcUrl?: string;
      source: string;
      json?: boolean;
      printXdr?: boolean;
      interactive?: boolean;
    },
    command: Command,
  ) => {
    const usageError = (text: string) => {
      const message = redactSecrets(`❌ ${text}`);
      if (options.json) {
        errorSafe(JSON.stringify({ error: message, hint: [] }));
      } else {
        errorSafe(message);
      }
      process.exitCode = 1;
    };

    try {
      if (!StrKey.isValidContract(contractId)) {
        usageError(`Invalid Soroban contract ID: "${contractId}"`);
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

      const savedConfig = readConfig();
      const isCliNetwork = command.getOptionValueSource('network') === 'cli';
      const targetNetwork = isCliNetwork
        ? options.network
        : savedConfig.network || options.network || 'testnet';
      const netConfig = resolveNetwork(targetNetwork);
      const rpcUrl = options.rpcUrl || savedConfig.rpcUrl || netConfig.rpcUrl;

      let server: rpc.Server | undefined;
      let methodName: string;
      let scValArgs: xdr.ScVal[];
      if (options.interactive) {
        server = new rpc.Server(rpcUrl);
        let spec: contract.Spec;
        try {
          const wasm = await server.getContractWasmByContractId(contractId);
          spec = contract.Spec.fromWasm(wasm);
        } catch (error: unknown) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error(
            `Could not read the contract spec of ${contractId}: ${reason}. A Stellar Asset ` +
              'Contract has no WASM spec; call it without --interactive.',
            { cause: error },
          );
        }
        const prompted = await promptInvocation({
          spec,
          method,
          terminal: interactiveTerminal,
          parse: parseCliScValArg,
        });
        methodName = prompted.method;
        scValArgs = prompted.args;
        const out = interactiveTerminal.output;
        out.write('\nEquivalent command:\n');
        out.write(
          `  ${formatEquivalentCommand({
            contractId,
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
        scValArgs = args.map((argStr) => parseCliScValArg(argStr));
      }

      const contractClient = new Contract(contractId);
      const account = new Account(options.source, '0');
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
              contractId,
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

      const simServer = server ?? new rpc.Server(rpcUrl);

      if (!options.json) {
        console.log(`Simulating ${methodName} on contract ${contractId} (${netConfig.name})...`);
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
            JSON.stringify(
              sanitizeError({ error: simError, hint: getErrorHints(simResult.error) }),
            ),
          );
        } else {
          errorSafe('❌ Simulation Error:', simError);
          printErrorHints(simResult.error);
        }
        process.exitCode = 1;
        return;
      }

      if (rpc.Api.isSimulationRestore(simResult)) {
        if (options.json) {
          console.error(
            JSON.stringify({
              error: 'RESTORE_REQUIRED',
              restoreMinResourceFee: simResult.restorePreamble.minResourceFee,
              hint: getErrorHints('RESTORE_REQUIRED'),
            }),
          );
        } else {
          console.error('⚠️  Simulation requires state restoration before invocation.');
          console.error(
            'Restore Min Resource Fee:',
            simResult.restorePreamble.minResourceFee,
            'stroops',
          );
          printErrorHints('RESTORE_REQUIRED');
        }
        process.exitCode = 1;
        return;
      }

      if (rpc.Api.isSimulationSuccess(simResult)) {
        const decoded = simResult.result?.retval ? scValToNative(simResult.result.retval) : null;
        if (options.json) {
          console.log(
            JSON.stringify(
              {
                contractId,
                method: methodName,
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
        process.exitCode = 1;
      }
    } catch (error: unknown) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      if (options.json) {
        errorSafe(JSON.stringify(sanitizeError({ error: message, hint: getErrorHints(error) })));
      } else {
        errorSafe('❌ Error:', message);
        printErrorHints(error);
      }
      process.exitCode = 1;
    }
  },
);
