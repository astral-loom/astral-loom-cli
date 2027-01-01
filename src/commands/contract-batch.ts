import { readFile } from 'node:fs/promises';
import { Command } from 'commander';
import Table from 'cli-table3';
import {
  Account,
  Address,
  Contract,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
} from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { SIMULATION_SOURCE_ACCOUNT, resolveNetwork, savedEndpoint } from '../network.js';
import { getErrorHints } from '../errors/hints.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';

export interface ContractCall {
  id?: string;
  contractId: string;
  method: string;
  args: unknown[];
}

export interface ContractCallResult {
  id?: string;
  contractId: string;
  method: string;
  status: 'success' | 'restore' | 'error';
  minResourceFee: string | null;
  returnValue?: unknown;
  error?: string;
  restoreMinResourceFee?: string;
  hint?: ReturnType<typeof getErrorHints>;
}

function stringifyJson(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, item) => (typeof item === 'bigint' ? item.toString() : item),
    2,
  );
}

function validateManifest(value: unknown): ContractCall[] {
  if (!Array.isArray(value)) throw new Error('Manifest must be a JSON array of calls');
  return value.map((call: unknown, index: number) => {
    if (!call || typeof call !== 'object' || Array.isArray(call)) {
      throw new Error(`Call at index ${index} must be an object`);
    }
    const candidate = call as Record<string, unknown>;
    if (typeof candidate.contractId !== 'string' || !StrKey.isValidContract(candidate.contractId)) {
      throw new Error(`Call at index ${index} has an invalid contractId`);
    }
    if (typeof candidate.method !== 'string' || candidate.method.length === 0) {
      throw new Error(`Call at index ${index} must have a non-empty method`);
    }
    if (candidate.id !== undefined && typeof candidate.id !== 'string') {
      throw new Error(`Call at index ${index} id must be a string`);
    }
    if (candidate.args !== undefined && !Array.isArray(candidate.args)) {
      throw new Error(`Call at index ${index} args must be an array`);
    }
    return {
      id: candidate.id as string | undefined,
      contractId: candidate.contractId,
      method: candidate.method,
      args: (candidate.args as unknown[] | undefined) ?? [],
    };
  });
}

export async function runBounded<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error('Concurrency must be a positive integer');
  }
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      await worker(items[index], index);
    }
  });
  await Promise.all(workers);
}

async function simulateCall(
  call: ContractCall,
  server: rpc.Server,
  networkPassphrase: string,
): Promise<ContractCallResult> {
  const base = { id: call.id, contractId: call.contractId, method: call.method };
  try {
    const contract = new Contract(call.contractId);
    const args = call.args.map((arg) => {
      if (
        typeof arg === 'string' &&
        (StrKey.isValidEd25519PublicKey(arg) || StrKey.isValidContract(arg))
      ) {
        return new Address(arg).toScVal();
      }
      return nativeToScVal(arg);
    });
    const tx = new TransactionBuilder(new Account(SIMULATION_SOURCE_ACCOUNT, '0'), {
      fee: '100',
      networkPassphrase,
    })
      .addOperation(contract.call(call.method, ...args))
      .setTimeout(30)
      .build();
    const response = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationRestore(response)) {
      const fee = response.restorePreamble.minResourceFee;
      return {
        ...base,
        status: 'restore',
        minResourceFee: null,
        restoreMinResourceFee: fee,
        error: 'Simulation requires state restoration',
        hint: getErrorHints('RESTORE_REQUIRED'),
      };
    }
    if (rpc.Api.isSimulationError(response)) {
      const message = redactSecrets(response.error);
      return {
        ...base,
        status: 'error',
        minResourceFee: null,
        error: message,
        hint: getErrorHints(message),
      };
    }
    if (rpc.Api.isSimulationSuccess(response)) {
      const returnValue = response.result?.retval ? scValToNative(response.result.retval) : null;
      return {
        ...base,
        status: 'success',
        minResourceFee: response.minResourceFee,
        returnValue,
      };
    }
    return {
      ...base,
      status: 'error',
      minResourceFee: null,
      error: 'Simulation failed or incomplete',
      hint: getErrorHints('Simulation failed or incomplete'),
    };
  } catch (error: unknown) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    return {
      ...base,
      status: 'error',
      minResourceFee: null,
      error: message,
      hint: getErrorHints(error),
    };
  }
}

export const contractBatchCommand = new Command('contract-batch')
  .description('Run bounded parallel read-only Soroban contract simulations from a JSON manifest')
  .requiredOption('--file <calls.json>', 'JSON array of contract calls to simulate')
  .option('--concurrency <n>', 'Maximum number of concurrent simulations', '5')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option('--json', 'Output the ordered result array as JSON')
  .option('--allow-partial', 'Return success when one or more calls fail')
  .action(
    async (
      options: {
        file: string;
        concurrency: string;
        network: string;
        rpcUrl?: string;
        json?: boolean;
        allowPartial?: boolean;
      },
      command: Command,
    ) => {
      try {
        const concurrency = Number(options.concurrency);
        if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
          throw new Error('--concurrency must be a positive integer');
        }
        const calls = validateManifest(JSON.parse(await readFile(options.file, 'utf8')) as unknown);
        const savedConfig = readConfig();
        const targetNetwork =
          command.getOptionValueSource('network') === 'cli'
            ? options.network
            : savedConfig.network || options.network || 'testnet';
        const network = resolveNetwork(targetNetwork);
        const server = new rpc.Server(
          options.rpcUrl || savedEndpoint(savedConfig, network, 'rpcUrl') || network.rpcUrl,
        );
        const results: ContractCallResult[] = new Array(calls.length);
        await runBounded(calls, concurrency, async (call, index) => {
          results[index] = await simulateCall(call, server, network.networkPassphrase);
        });

        if (options.json) {
          console.log(stringifyJson(results));
        } else {
          const table = new Table({
            head: ['ID', 'Contract', 'Method', 'Status', 'Min Resource Fee', 'Return / Error'],
            style: { head: ['cyan'] },
          });
          for (const result of results) {
            table.push([
              result.id ?? '-',
              result.contractId,
              result.method,
              result.status,
              result.minResourceFee ?? result.restoreMinResourceFee ?? '-',
              stringifyJson(result.returnValue ?? result.error ?? null).replace(/\s+/g, ' '),
            ]);
          }
          console.log(table.toString());
        }
        if (!options.allowPartial && results.some((result) => result.status !== 'success')) {
          process.exitCode = 1;
        }
      } catch (error: unknown) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        if (options.json) {
          errorSafe(stringifyJson({ error: message, hint: getErrorHints(error) }));
        } else {
          errorSafe('Contract batch failed:', message);
        }
        process.exitCode = 1;
      }
    },
  );
