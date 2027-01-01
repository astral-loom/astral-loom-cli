import { Command } from 'commander';
import {
  Account,
  Address,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  rpc,
  scValToNative,
} from '@stellar/stellar-sdk';
import { readFileSync } from 'fs';
import { createHash, randomBytes } from 'node:crypto';
import { readConfig } from './config.js';
import { resolveNetwork, savedEndpoint } from '../network.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';
import { withSpinner } from '../ui/spinner.js';
import { parseCliScValArg } from '../soroban/scval-parser.js';

function computeWasmSha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

async function pollTransaction(
  server: rpc.Server,
  hash: string,
  pollIntervalMs: number,
): Promise<rpc.Api.GetSuccessfulTransactionResponse> {
  if (typeof server.pollTransaction === 'function') {
    const response = await server.pollTransaction(hash);
    if (response) {
      if (response.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new Error(`Transaction ${hash} failed on-chain.`);
      }
      if (response.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
        throw new Error(`Transaction ${hash} did not confirm (status: ${response.status}).`);
      }
      return response as rpc.Api.GetSuccessfulTransactionResponse;
    }
  }

  const maxAttempts = 30;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const response = await server.getTransaction(hash);
    if (response.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return response as rpc.Api.GetSuccessfulTransactionResponse;
    }
    if (response.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`Transaction ${hash} failed on-chain.`);
    }
    await delay(pollIntervalMs);
  }
  throw new Error(`Timed out waiting for transaction ${hash} to confirm.`);
}

function extractDeployedContractId(txResult: rpc.Api.GetSuccessfulTransactionResponse): string {
  const retval = txResult.returnValue;
  if (!retval) {
    throw new Error('Deploy transaction succeeded without a return value for the contract ID.');
  }
  const decoded = scValToNative(retval);
  if (typeof decoded === 'string' && StrKey.isValidContract(decoded)) {
    return decoded;
  }
  return Address.fromScVal(retval).toString();
}

function handleSimulationError(simResult: unknown, options: { json?: boolean }): void {
  const simResultObj = simResult as { error: unknown };
  const simError = redactSecrets(simResultObj.error as string);
  if (options.json) {
    errorSafe(
      JSON.stringify(sanitizeError({ error: simError, hint: getErrorHints(simResultObj.error) })),
    );
  } else {
    errorSafe('❌ Simulation Error:', simError);
    printErrorHints(simResultObj.error);
  }
}

function handleSimulationRestore(simResult: unknown, options: { json?: boolean }): void {
  if (options.json) {
    errorSafe(
      JSON.stringify({
        error: 'RESTORE_REQUIRED',
        restoreMinResourceFee: (simResult as { restorePreamble?: { minResourceFee?: unknown } })
          ?.restorePreamble?.minResourceFee,
        hint: getErrorHints('RESTORE_REQUIRED'),
      }),
    );
  } else {
    errorSafe('⚠️  Simulation requires state restoration before invocation.');
    const restorePreamble = (simResult as { restorePreamble?: { minResourceFee?: unknown } })
      ?.restorePreamble;
    if (restorePreamble?.minResourceFee !== undefined) {
      errorSafe('Restore Min Resource Fee:', restorePreamble.minResourceFee, 'stroops');
    }
    printErrorHints('RESTORE_REQUIRED');
  }
}

function handleSimulationIncomplete(options: { json?: boolean }): void {
  const message = 'Simulation failed or incomplete';
  if (options.json) {
    errorSafe(JSON.stringify({ error: message, hint: getErrorHints(message) }));
  } else {
    errorSafe(`❌ ${message}`);
    printErrorHints(message);
  }
}

export interface SorobanDeployOptions {
  wasm?: string;
  wasmHash?: string;
  source?: string;
  salt?: string;
  constructorArgs?: string[];
  network: string;
  rpcUrl?: string;
  json?: boolean;
}

export const sorobanDeployCommand = new Command('soroban-deploy')
  .description('Deploy a Soroban smart contract from a compiled .wasm artifact')
  .option('--wasm <path>', 'Path to a compiled Soroban .wasm file')
  .option('--wasm-hash <hex>', 'Hex hash of an already-installed WASM blob')
  .option('--source <secretOrAlias>', 'Source account secret (S...) used to sign the deploy')
  .option('--salt <hex>', '32-byte (64 hex char) salt for deterministic contract address')
  .option(
    '--constructor-args <args...>',
    'Constructor arguments (JSON values or typed prefixes like address:G..., u32:1)',
  )
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option('--json', 'Output result as JSON')
  .action(async (options: SorobanDeployOptions, command: Command) => {
    const json = Boolean(options.json);

    try {
      if (!options.wasm && !options.wasmHash) {
        const message = '❌ Provide either --wasm <path> or --wasm-hash <hex>.';
        if (json) {
          errorSafe(JSON.stringify({ error: message, hint: [] }));
        } else {
          errorSafe(message);
        }
        process.exitCode = 1;
        return;
      }

      if (options.wasm && options.wasmHash) {
        const message = '❌ Provide only one of --wasm or --wasm-hash.';
        if (json) {
          errorSafe(JSON.stringify({ error: message, hint: [] }));
        } else {
          errorSafe(message);
        }
        process.exitCode = 1;
        return;
      }

      const savedConfig = readConfig();
      const isCliNetwork = command.getOptionValueSource('network') === 'cli';
      const targetNetwork = isCliNetwork
        ? options.network
        : savedConfig.network || options.network || 'testnet';
      const netConfig = resolveNetwork(targetNetwork);
      const rpcUrl =
        options.rpcUrl || savedEndpoint(savedConfig, netConfig, 'rpcUrl') || netConfig.rpcUrl;

      const sourceInput = options.source || process.env.LOOM_SECRET_KEY || savedConfig.source;
      if (!sourceInput) {
        const message = '❌ Missing source secret. Pass --source <secret> or set LOOM_SECRET_KEY.';
        if (json) {
          errorSafe(JSON.stringify({ error: message, hint: [] }));
        } else {
          errorSafe(message);
        }
        process.exitCode = 1;
        return;
      }

      let keypair: Keypair;
      try {
        keypair = Keypair.fromSecret(sourceInput.trim());
      } catch {
        const message = redactSecrets(
          '❌ Invalid source secret key. Provide a valid Stellar secret seed (S...).',
        );
        if (json) {
          errorSafe(JSON.stringify({ error: message, hint: [] }));
        } else {
          errorSafe(message);
        }
        process.exitCode = 1;
        return;
      }

      // Resolve salt.
      let salt: Buffer;
      if (options.salt) {
        const trimmed = options.salt.trim();
        if (!/^[0-9a-fA-F]{64}$/.test(trimmed)) {
          const message = redactSecrets(
            `❌ Invalid --salt: expected 32 bytes (64 hex chars), got "${trimmed}".`,
          );
          if (json) {
            errorSafe(JSON.stringify({ error: message, hint: [] }));
          } else {
            errorSafe(message);
          }
          process.exitCode = 1;
          return;
        }
        salt = Buffer.from(trimmed, 'hex');
      } else {
        salt = randomBytes(32);
      }

      const server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http://') });

      // Resolve WASM bytes / hash.
      let wasmHash: string;
      if (options.wasm) {
        let wasmBytes: Buffer;
        try {
          wasmBytes = readFileSync(options.wasm);
        } catch (error: unknown) {
          const message = redactSecrets(error instanceof Error ? error.message : String(error));
          if (json) {
            errorSafe(JSON.stringify({ error: message, hint: [] }));
          } else {
            errorSafe('❌ Error reading WASM file:', message);
          }
          process.exitCode = 1;
          return;
        }

        wasmHash = computeWasmSha256(wasmBytes);

        // Upload WASM bytecode.
        try {
          const uploadOp = Operation.uploadContractWasm({ wasm: wasmBytes });
          const sourceAccount =
            typeof server.getAccount === 'function'
              ? await server.getAccount(keypair.publicKey())
              : new Account(keypair.publicKey(), '0');

          const builtTx = new TransactionBuilder(sourceAccount, {
            fee: '100',
            networkPassphrase: netConfig.networkPassphrase,
          })
            .addOperation(uploadOp)
            .setTimeout(30)
            .build();

          const simResult = await withSpinner(
            `Simulating WASM upload on ${netConfig.name}...`,
            () => server.simulateTransaction(builtTx),
            { json },
          );

          if (rpc.Api.isSimulationError(simResult)) {
            handleSimulationError(simResult, { json });
            process.exitCode = 1;
            return;
          }
          if (rpc.Api.isSimulationRestore(simResult)) {
            handleSimulationRestore(simResult, { json });
            process.exitCode = 1;
            return;
          }
          if (!rpc.Api.isSimulationSuccess(simResult)) {
            handleSimulationIncomplete({ json });
            process.exitCode = 1;
            return;
          }

          const preparedTx = rpc.assembleTransaction(builtTx, simResult).build();
          preparedTx.sign(keypair);

          const sendResponse = await withSpinner(
            `Submitting WASM upload on ${netConfig.name}...`,
            () => server.sendTransaction(preparedTx),
            { json },
          );

          if (sendResponse.status === 'ERROR') {
            const message = redactSecrets(
              `Transaction submission failed for hash ${sendResponse.hash}.`,
            );
            if (json) {
              errorSafe(JSON.stringify({ error: message, hint: getErrorHints(sendResponse) }));
            } else {
              errorSafe('❌ Error submitting transaction:', message);
              printErrorHints(sendResponse);
            }
            process.exitCode = 1;
            return;
          }

          await pollTransaction(server, sendResponse.hash, 1000);
        } catch (error: unknown) {
          const message = redactSecrets(error instanceof Error ? error.message : String(error));
          if (json) {
            errorSafe(
              JSON.stringify(sanitizeError({ error: message, hint: getErrorHints(error) })),
            );
          } else {
            errorSafe('❌ Error:', message);
            printErrorHints(error);
          }
          process.exitCode = 1;
          return;
        }
      } else {
        wasmHash = (options.wasmHash as string).trim();
      }

      // Build, simulate, assemble, sign, submit createCustomContract.
      const constructorArgs = (options.constructorArgs || []).map((arg) => parseCliScValArg(arg));

      const deployOp = Operation.createCustomContract({
        address: Address.fromString(keypair.publicKey()),
        wasmHash: Buffer.from(wasmHash, 'hex'),
        salt,
        constructorArgs,
      });

      let hash: string;
      let ledger: number | null = null;
      let contractId: string;

      try {
        const sourceAccount =
          typeof server.getAccount === 'function'
            ? await server.getAccount(keypair.publicKey())
            : new Account(keypair.publicKey(), '0');

        const builtTx = new TransactionBuilder(sourceAccount, {
          fee: '100',
          networkPassphrase: netConfig.networkPassphrase,
        })
          .addOperation(deployOp)
          .setTimeout(30)
          .build();

        const simResult = await withSpinner(
          `Simulating contract deploy on ${netConfig.name}...`,
          () => server.simulateTransaction(builtTx),
          { json },
        );

        if (rpc.Api.isSimulationError(simResult)) {
          handleSimulationError(simResult, { json });
          process.exitCode = 1;
          return;
        }
        if (rpc.Api.isSimulationRestore(simResult)) {
          handleSimulationRestore(simResult, { json });
          process.exitCode = 1;
          return;
        }
        if (!rpc.Api.isSimulationSuccess(simResult)) {
          handleSimulationIncomplete({ json });
          process.exitCode = 1;
          return;
        }

        const preparedTx = rpc.assembleTransaction(builtTx, simResult).build();
        preparedTx.sign(keypair);

        const sendResponse = await withSpinner(
          `Submitting contract deploy on ${netConfig.name}...`,
          () => server.sendTransaction(preparedTx),
          { json },
        );

        if (sendResponse.status === 'ERROR') {
          const message = redactSecrets(
            `Transaction submission failed for hash ${sendResponse.hash}.`,
          );
          if (json) {
            errorSafe(JSON.stringify({ error: message, hint: getErrorHints(sendResponse) }));
          } else {
            errorSafe('❌ Error submitting transaction:', message);
            printErrorHints(sendResponse);
          }
          process.exitCode = 1;
          return;
        }

        hash = sendResponse.hash;

        const txResult = await pollTransaction(server, hash, 1000);
        ledger = typeof txResult.ledger === 'number' ? txResult.ledger : (txResult.ledger ?? null);
        contractId = extractDeployedContractId(txResult);
      } catch (error: unknown) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        if (json) {
          errorSafe(JSON.stringify(sanitizeError({ error: message, hint: getErrorHints(error) })));
        } else {
          errorSafe('❌ Error:', message);
          printErrorHints(error);
        }
        process.exitCode = 1;
        return;
      }

      if (json) {
        console.log(
          JSON.stringify({ contractId, wasmHash, hash, ledger, network: netConfig.name }),
        );
        return;
      }

      console.log('✅ Contract deployed successfully!');
      console.log(`Contract ID: ${contractId}`);
      console.log(`WASM Hash: ${wasmHash}`);
      console.log(`Transaction Hash: ${hash}`);
      console.log(`Ledger: ${ledger}`);
      if (netConfig.explorerBase) {
        console.log(`Stellar Expert: ${netConfig.explorerBase}/contract/${contractId}`);
        console.log(`Stellar Expert (tx): ${netConfig.explorerBase}/tx/${hash}`);
      }
    } catch (error: unknown) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      if (json) {
        errorSafe(JSON.stringify(sanitizeError({ error: message, hint: getErrorHints(error) })));
      } else {
        errorSafe('❌ Error:', message);
        printErrorHints(error);
      }
      process.exitCode = 1;
    }
  });

export { computeWasmSha256 };
