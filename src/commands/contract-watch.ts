import { Command } from 'commander';
import { createHash, randomBytes } from 'crypto';
import { existsSync, readFileSync, watch as fsWatch, type FSWatcher } from 'fs';
import { resolve } from 'path';
import {
  Account,
  Address,
  Contract,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
} from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { parseCliScValArg } from '../soroban/scval-parser.js';
import {
  SIMULATION_SOURCE_ACCOUNT,
  findNetwork,
  resolveNetwork,
  savedEndpoint,
} from '../network.js';

export const LOCAL_DEFAULT_RPC_URL = 'http://localhost:8000/soroban/rpc';
export const DEFAULT_DEBOUNCE_MS = 300;
export const DEFAULT_POLL_INTERVAL_MS = 1000;
const MAX_POLL_ATTEMPTS = 30;

export interface WatchNetworkConfig {
  name: string;
  rpcUrl: string;
  networkPassphrase: string;
}

export interface SmokeTestOutput {
  method: string;
  status: 'success' | 'error';
  minResourceFee?: string;
  returnValue?: unknown;
  error?: string;
}

export interface DeployCycleResult {
  timestamp: string;
  wasmHash: string;
  contractId: string;
  mode: 'deploy' | 'upgrade';
  uploadResourceFee: string;
  deployResourceFee: string;
  totalResourceFee: string;
  smokeTest?: SmokeTestOutput;
}

export interface WatchContractOptions {
  wasmPath: string;
  network: string;
  rpcUrl?: string;
  networkPassphrase?: string;
  sourceSecret: string;
  contractId?: string;
  debounceMs: number;
  smokeMethod?: string;
  smokeArgs?: string[];
  pollIntervalMs?: number;
  signal?: AbortSignal;
  now?: () => Date;
  watchFn?: typeof fsWatch;
  createServer?: (rpcUrl: string, opts?: rpc.Server.Options) => rpc.Server;
  onCycle?: (result: DeployCycleResult) => void;
}

function formatJsonSafe(value: unknown): string {
  return JSON.stringify(value, (_key, val: unknown) => {
    if (typeof val === 'bigint') {
      return val.toString();
    }
    if (val instanceof Uint8Array || Buffer.isBuffer(val)) {
      return Buffer.from(val).toString('hex');
    }
    return val;
  });
}

/**
 * Computes the SHA-256 hex digest of a WASM binary buffer.
 */
export function computeWasmSha256(wasmBytes: Buffer): string {
  return createHash('sha256').update(wasmBytes).digest('hex');
}

/**
 * Resolves the target network for contract-watch and explicitly refuses mainnet.
 */
export function resolveWatchNetwork(
  network: string,
  rpcUrl?: string,
  networkPassphrase?: string,
): WatchNetworkConfig {
  const normalized = network.trim().toLowerCase();
  if (normalized === 'mainnet' || normalized === 'public') {
    throw new Error(
      'Refusing to run contract-watch auto-deploy against mainnet. Use testnet, futurenet, or local.',
    );
  }
  if (networkPassphrase === Networks.PUBLIC) {
    throw new Error(
      'Refusing to run contract-watch auto-deploy with the mainnet network passphrase.',
    );
  }

  if (normalized === 'local') {
    return {
      name: 'local',
      rpcUrl: rpcUrl || LOCAL_DEFAULT_RPC_URL,
      networkPassphrase: networkPassphrase || Networks.STANDALONE,
    };
  }

  const netConfig = resolveNetwork(normalized);
  if (!networkPassphrase && netConfig.networkPassphrase === Networks.PUBLIC) {
    throw new Error(
      `Refusing to run contract-watch auto-deploy: profile "${normalized}" uses the mainnet network passphrase.`,
    );
  }
  return {
    name: netConfig.name,
    rpcUrl: rpcUrl || netConfig.rpcUrl,
    networkPassphrase: networkPassphrase || netConfig.networkPassphrase,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

async function pollTransaction(
  server: rpc.Server,
  txHash: string,
  pollIntervalMs: number,
): Promise<rpc.Api.GetSuccessfulTransactionResponse> {
  for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt++) {
    const response = await server.getTransaction(txHash);
    if (response.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return response;
    }
    if (response.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`Transaction ${txHash} failed on-chain.`);
    }
    await delay(pollIntervalMs);
  }
  throw new Error(`Timed out waiting for transaction ${txHash} to confirm.`);
}

async function submitSorobanOperation(
  server: rpc.Server,
  sourceKeypair: Keypair,
  networkPassphrase: string,
  operation: ReturnType<typeof Operation.uploadContractWasm>,
  pollIntervalMs: number,
): Promise<{
  txResult: rpc.Api.GetSuccessfulTransactionResponse;
  minResourceFee: string;
}> {
  const sourceAccount = await server.getAccount(sourceKeypair.publicKey());
  const builtTx = new TransactionBuilder(sourceAccount, {
    fee: '100',
    networkPassphrase,
  })
    .addOperation(operation)
    .setTimeout(30)
    .build();

  const simResult = await server.simulateTransaction(builtTx);
  if (rpc.Api.isSimulationError(simResult)) {
    throw new Error(`Simulation failed: ${simResult.error}`);
  }
  if (!rpc.Api.isSimulationSuccess(simResult)) {
    throw new Error('Simulation did not succeed.');
  }

  const preparedTx = rpc.assembleTransaction(builtTx, simResult).build();
  preparedTx.sign(sourceKeypair);

  const sendResponse = await server.sendTransaction(preparedTx);
  if (sendResponse.status === 'ERROR') {
    throw new Error(`Transaction submission failed for hash ${sendResponse.hash}.`);
  }

  const txResult = await pollTransaction(server, sendResponse.hash, pollIntervalMs);
  return {
    txResult,
    minResourceFee: simResult.minResourceFee,
  };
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

/**
 * Executes a single upload -> deploy/upgrade -> optional smoke-test simulation cycle.
 */
export async function runDeployCycle(params: {
  server: rpc.Server;
  sourceKeypair: Keypair;
  networkPassphrase: string;
  wasmBytes: Buffer;
  wasmHash: string;
  contractId?: string;
  smokeMethod?: string;
  smokeArgs?: string[];
  pollIntervalMs: number;
  now: () => Date;
}): Promise<DeployCycleResult> {
  const {
    server,
    sourceKeypair,
    networkPassphrase,
    wasmBytes,
    wasmHash,
    contractId,
    smokeMethod,
    smokeArgs = [],
    pollIntervalMs,
    now,
  } = params;

  const uploadOp = Operation.uploadContractWasm({ wasm: wasmBytes });
  const uploadResult = await submitSorobanOperation(
    server,
    sourceKeypair,
    networkPassphrase,
    uploadOp,
    pollIntervalMs,
  );

  const wasmHashBuffer = Buffer.from(wasmHash, 'hex');
  const mode: 'deploy' | 'upgrade' = contractId ? 'upgrade' : 'deploy';

  let activeContractId: string;
  let deployResourceFee: string;

  if (contractId) {
    const contract = new Contract(contractId);
    const upgradeOp = contract.call('upgrade', nativeToScVal(wasmHashBuffer, { type: 'bytes' }));
    const upgradeResult = await submitSorobanOperation(
      server,
      sourceKeypair,
      networkPassphrase,
      upgradeOp,
      pollIntervalMs,
    );
    activeContractId = contractId;
    deployResourceFee = upgradeResult.minResourceFee;
  } else {
    const deployOp = Operation.createCustomContract({
      address: Address.fromString(sourceKeypair.publicKey()),
      wasmHash: wasmHashBuffer,
      salt: randomBytes(32),
    });
    const deployResult = await submitSorobanOperation(
      server,
      sourceKeypair,
      networkPassphrase,
      deployOp,
      pollIntervalMs,
    );
    activeContractId = extractDeployedContractId(deployResult.txResult);
    deployResourceFee = deployResult.minResourceFee;
  }

  const totalResourceFee = (
    BigInt(uploadResult.minResourceFee) + BigInt(deployResourceFee)
  ).toString();

  let smokeTest: SmokeTestOutput | undefined;
  if (smokeMethod) {
    const contract = new Contract(activeContractId);
    const scValArgs = smokeArgs.map((argStr) => parseCliScValArg(argStr));
    const simAccount = new Account(SIMULATION_SOURCE_ACCOUNT, '0');
    const smokeTx = new TransactionBuilder(simAccount, {
      fee: '100',
      networkPassphrase,
    })
      .addOperation(contract.call(smokeMethod, ...scValArgs))
      .setTimeout(30)
      .build();

    const simResult = await server.simulateTransaction(smokeTx);
    if (rpc.Api.isSimulationError(simResult)) {
      smokeTest = {
        method: smokeMethod,
        status: 'error',
        error: simResult.error,
      };
    } else if (rpc.Api.isSimulationSuccess(simResult)) {
      const decoded = simResult.result?.retval ? scValToNative(simResult.result.retval) : null;
      smokeTest = {
        method: smokeMethod,
        status: 'success',
        minResourceFee: simResult.minResourceFee,
        returnValue: decoded,
      };
    } else {
      smokeTest = {
        method: smokeMethod,
        status: 'error',
        error: 'Smoke-test simulation did not succeed.',
      };
    }
  }

  return {
    timestamp: now().toISOString(),
    wasmHash,
    contractId: activeContractId,
    mode,
    uploadResourceFee: uploadResult.minResourceFee,
    deployResourceFee,
    totalResourceFee,
    smokeTest,
  };
}

/**
 * Formats a deploy cycle result for clear terminal output.
 */
export function formatCycleOutput(result: DeployCycleResult): string {
  const lines: string[] = [
    `[${result.timestamp}] ✅ Contract ${result.mode === 'upgrade' ? 'upgraded' : 'deployed'}`,
    `  WASM SHA-256 : ${result.wasmHash}`,
    `  Contract ID  : ${result.contractId}`,
    `  Resource Fees: upload=${result.uploadResourceFee} stroops, ${result.mode}=${result.deployResourceFee} stroops, total=${result.totalResourceFee} stroops`,
  ];

  if (result.smokeTest) {
    if (result.smokeTest.status === 'success') {
      lines.push(
        `  Smoke Test   : ${result.smokeTest.method}() ✅ (fee=${result.smokeTest.minResourceFee} stroops) => ${formatJsonSafe(result.smokeTest.returnValue)}`,
      );
    } else {
      lines.push(`  Smoke Test   : ${result.smokeTest.method}() ❌ ${result.smokeTest.error}`);
    }
  }

  return lines.join('\n');
}

/**
 * Watches a target `.wasm` file with debouncing, detects SHA-256 content changes,
 * auto-deploys/upgrades on testnet/futurenet/local, and runs an optional smoke test.
 */
export async function watchContract(options: WatchContractOptions): Promise<void> {
  const netConfig = resolveWatchNetwork(options.network, options.rpcUrl, options.networkPassphrase);

  if (!StrKey.isValidEd25519SecretSeed(options.sourceSecret)) {
    throw new Error('Invalid source secret key. Provide a valid Stellar secret key (S...).');
  }

  if (options.contractId && !StrKey.isValidContract(options.contractId)) {
    throw new Error(`Invalid Soroban contract ID: "${options.contractId}"`);
  }

  const resolvedPath = resolve(options.wasmPath);
  if (!existsSync(resolvedPath)) {
    throw new Error(`WASM file not found: ${resolvedPath}`);
  }

  const sourceKeypair = Keypair.fromSecret(options.sourceSecret);
  const allowHttp = netConfig.rpcUrl.startsWith('http://');
  const server = options.createServer
    ? options.createServer(netConfig.rpcUrl, { allowHttp })
    : new rpc.Server(netConfig.rpcUrl, { allowHttp });

  const now = options.now ?? (() => new Date());
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const watchImpl = options.watchFn ?? fsWatch;

  let lastHash: string | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let pendingRerun = false;
  let stopped = false;

  const executeIfChanged = async (): Promise<void> => {
    if (stopped) {
      return;
    }
    if (running) {
      pendingRerun = true;
      return;
    }

    running = true;
    try {
      const wasmBytes = readFileSync(resolvedPath);
      const wasmHash = computeWasmSha256(wasmBytes);

      if (wasmHash === lastHash) {
        console.log(
          `[${now().toISOString()}] ⏭️  WASM unchanged (${wasmHash.slice(0, 12)}...), skipping.`,
        );
        return;
      }

      const result = await runDeployCycle({
        server,
        sourceKeypair,
        networkPassphrase: netConfig.networkPassphrase,
        wasmBytes,
        wasmHash,
        contractId: options.contractId,
        smokeMethod: options.smokeMethod,
        smokeArgs: options.smokeArgs,
        pollIntervalMs,
        now,
      });

      lastHash = wasmHash;
      console.log(formatCycleOutput(result));
      options.onCycle?.(result);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[${now().toISOString()}] ❌ Watch cycle error: ${message}`);
    } finally {
      running = false;
      if (pendingRerun && !stopped) {
        pendingRerun = false;
        void executeIfChanged();
      }
    }
  };

  console.log(
    `[${now().toISOString()}] 👀 Watching ${resolvedPath} on ${netConfig.name} (${netConfig.rpcUrl}) [debounce=${options.debounceMs}ms]`,
  );

  // Run initial deploy cycle on startup
  await executeIfChanged();

  if (options.signal?.aborted) {
    return;
  }

  await new Promise<void>((resolveWatch) => {
    let watcher: FSWatcher | null = null;

    const cleanup = (): void => {
      if (stopped) {
        return;
      }
      stopped = true;
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (watcher) {
        watcher.close();
        watcher = null;
      }
      process.off('SIGINT', onSigInt);
      options.signal?.removeEventListener('abort', onAbort);
      console.log(`[${now().toISOString()}] 🛑 Stopped watching ${resolvedPath}`);
      resolveWatch();
    };

    const onSigInt = (): void => {
      cleanup();
    };

    const onAbort = (): void => {
      cleanup();
    };

    watcher = watchImpl(resolvedPath, () => {
      if (stopped) {
        return;
      }
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
      }
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void executeIfChanged();
      }, options.debounceMs);
    });

    process.on('SIGINT', onSigInt);
    options.signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export const contractWatchCommand = new Command('contract-watch')
  .description(
    'Watch a Soroban .wasm file, auto-deploy/upgrade on changes, and optionally run a smoke-test simulation',
  )
  .argument('<wasmPath>', 'Path to the compiled Soroban .wasm file')
  .option(
    '-n, --network <network>',
    'Target network (testnet, futurenet, local; mainnet is blocked)',
    'testnet',
  )
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option('--network-passphrase <passphrase>', 'Custom Stellar network passphrase')
  .option(
    '-s, --source <secret>',
    'Secret key (S...) used to sign deploy/upgrade transactions (or set LOOM_SECRET_KEY)',
  )
  .option('--contract-id <id>', 'Existing contract ID (C...) to upgrade instead of deploying new')
  .option(
    '--debounce-ms <ms>',
    'Debounce delay in milliseconds for filesystem write events',
    String(DEFAULT_DEBOUNCE_MS),
  )
  .option('--smoke-method <method>', 'Optional contract method name to simulate after each deploy')
  .option(
    '--smoke-args <args...>',
    'Optional arguments for --smoke-method (JSON or typed prefixes like u32:1, address:G...)',
  )
  .action(
    async (
      wasmPath: string,
      options: {
        network: string;
        rpcUrl?: string;
        networkPassphrase?: string;
        source?: string;
        contractId?: string;
        debounceMs: string;
        smokeMethod?: string;
        smokeArgs?: string[];
      },
      command: Command,
    ) => {
      try {
        const savedConfig = readConfig();
        const isCliNetwork = command.getOptionValueSource('network') === 'cli';
        const targetNetwork = isCliNetwork
          ? options.network
          : savedConfig.network || options.network || 'testnet';

        const debounceMs = Number(options.debounceMs);
        if (!Number.isInteger(debounceMs) || debounceMs < 0) {
          console.error('❌ --debounce-ms must be a non-negative integer.');
          process.exitCode = 1;
          return;
        }

        const sourceSecret = options.source || process.env.LOOM_SECRET_KEY;
        if (!sourceSecret) {
          console.error(
            '❌ Missing source secret key. Pass --source <secret> or set LOOM_SECRET_KEY.',
          );
          process.exitCode = 1;
          return;
        }

        await watchContract({
          wasmPath,
          network: targetNetwork,
          rpcUrl:
            options.rpcUrl ||
            (findNetwork(targetNetwork)
              ? savedEndpoint(savedConfig, resolveNetwork(targetNetwork), 'rpcUrl')
              : savedConfig.rpcUrl),
          networkPassphrase: options.networkPassphrase,
          sourceSecret,
          contractId: options.contractId,
          debounceMs,
          smokeMethod: options.smokeMethod,
          smokeArgs: options.smokeArgs,
        });
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        console.error('❌ Error:', message);
        process.exitCode = 1;
      }
    },
  );
