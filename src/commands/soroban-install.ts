import { Command } from 'commander';
import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { resolve } from 'path';
import { Keypair, Operation, TransactionBuilder, rpc, xdr } from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { resolveNetwork, savedEndpoint } from '../network.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';

export const WASM_MAGIC = Buffer.from([0x00, 0x61, 0x73, 0x6d]);
export const MAX_POLL_ATTEMPTS = 30;
export const DEFAULT_POLL_INTERVAL_MS = 1000;

export interface ExistingWasmInfo {
  liveUntilLedgerSeq: number | null;
  lastModifiedLedgerSeq: number | null;
  latestLedger: number | null;
  remainingTtl: number | null;
  codeSize: number | null;
}

export interface SorobanInstallResult {
  wasmPath: string;
  wasmHash: string;
  wasmSize: number;
  network: string;
  status: 'exists' | 'installed' | 'dry-run';
  forced: boolean;
  txHash?: string;
  minResourceFee?: string;
  ttl?: ExistingWasmInfo;
}

/** Computes the SHA-256 hex digest of WASM bytes. */
export function computeWasmSha256(wasmBytes: Buffer): string {
  return createHash('sha256').update(wasmBytes).digest('hex');
}

/** Validates that a buffer starts with the WebAssembly magic header (`\0asm`). */
export function validateWasmBytes(bytes: Buffer): void {
  if (bytes.length < 4 || !bytes.subarray(0, 4).equals(WASM_MAGIC)) {
    throw new Error('Invalid WASM bytecode: file does not start with the \\0asm magic header.');
  }
}

/** Reads and validates a .wasm file from disk. */
export function readWasmFile(wasmPath: string): Buffer {
  const resolvedPath = resolve(wasmPath);
  if (!existsSync(resolvedPath)) {
    throw new Error(`WASM file not found: ${wasmPath}`);
  }
  const bytes = readFileSync(resolvedPath);
  validateWasmBytes(bytes);
  return bytes;
}

/** Queries the ledger for an installed contract code entry by WASM hash. */
export async function checkWasmInstalled(
  server: rpc.Server,
  wasmHash: string,
): Promise<ExistingWasmInfo | null> {
  const key = xdr.LedgerKey.contractCode(
    new xdr.LedgerKeyContractCode({ hash: Buffer.from(wasmHash, 'hex') }),
  );
  const response = await server.getLedgerEntries(key);
  const entry = response.entries?.[0];
  if (!entry) {
    return null;
  }
  const liveUntilLedgerSeq = entry.liveUntilLedgerSeq ?? null;
  const latestLedger = response.latestLedger ?? null;
  const remainingTtl =
    liveUntilLedgerSeq !== null && latestLedger !== null
      ? Math.max(0, liveUntilLedgerSeq - latestLedger)
      : null;
  const codeSize =
    entry.val && entry.val.type === 'contractCode' ? entry.val.contractCode.code.length : null;
  return {
    liveUntilLedgerSeq,
    lastModifiedLedgerSeq: entry.lastModifiedLedgerSeq ?? null,
    latestLedger,
    remainingTtl,
    codeSize,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, ms);
  });
}

/** Polls an upload transaction until it succeeds, fails, or times out. */
export async function pollUploadTransaction(
  server: rpc.Server,
  txHash: string,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  maxAttempts = MAX_POLL_ATTEMPTS,
): Promise<rpc.Api.GetSuccessfulTransactionResponse> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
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

/** Formats an install result as human-readable text. */
export function formatInstallResult(result: SorobanInstallResult): string {
  const lines: string[] = [];
  if (result.status === 'exists') {
    lines.push(`✅ WASM is already installed on ${result.network}; skipping upload.`);
  } else if (result.status === 'dry-run') {
    lines.push(`🧪 Dry Run: WASM would be uploaded to ${result.network}.`);
  } else {
    lines.push(`✅ WASM installed on ${result.network}.`);
  }
  lines.push(`WASM Path: ${result.wasmPath}`);
  lines.push(`WASM Hash: ${result.wasmHash}`);
  lines.push(`WASM Size: ${result.wasmSize} bytes`);
  if (result.status === 'exists' && result.ttl) {
    lines.push(
      `TTL: liveUntilLedger=${result.ttl.liveUntilLedgerSeq ?? 'unknown'}, ` +
        `remaining=${result.ttl.remainingTtl ?? 'unknown'}, ` +
        `lastModifiedLedger=${result.ttl.lastModifiedLedgerSeq ?? 'unknown'}, ` +
        `latestLedger=${result.ttl.latestLedger ?? 'unknown'}`,
    );
    if (result.ttl.codeSize !== null) {
      lines.push(`Installed Code Size: ${result.ttl.codeSize} bytes`);
    }
  }
  if (result.txHash) {
    lines.push(`Transaction Hash: ${result.txHash}`);
  }
  if (result.minResourceFee) {
    lines.push(`Min Resource Fee: ${result.minResourceFee} stroops`);
  }
  if (result.status === 'dry-run') {
    lines.push('No fees were spent.');
  }
  return lines.join('\n');
}

interface SorobanInstallOptions {
  network: string;
  rpcUrl?: string;
  source?: string;
  force?: boolean;
  dryRun?: boolean;
  json?: boolean;
}

async function uploadWasm(
  server: rpc.Server,
  wasmBytes: Buffer,
  sourceKeypair: Keypair,
  networkPassphrase: string,
): Promise<{ txHash: string; minResourceFee: string }> {
  const account = await server.getAccount(sourceKeypair.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: '100',
    networkPassphrase,
  })
    .addOperation(Operation.uploadContractWasm({ wasm: wasmBytes }))
    .setTimeout(30)
    .build();

  const simResult = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(simResult)) {
    throw new Error(`Simulation failed: ${simResult.error}`);
  }
  if (!rpc.Api.isSimulationSuccess(simResult)) {
    throw new Error('Simulation did not succeed.');
  }

  const preparedTx = rpc.assembleTransaction(tx, simResult).build();
  preparedTx.sign(sourceKeypair);

  const sendResponse = await server.sendTransaction(preparedTx);
  if (sendResponse.status === 'ERROR') {
    throw new Error(`Transaction submission failed for hash ${sendResponse.hash}.`);
  }

  await pollUploadTransaction(server, sendResponse.hash);
  return { txHash: sendResponse.hash, minResourceFee: simResult.minResourceFee };
}

export const sorobanInstallCommand = new Command('soroban-install')
  .description('Upload Soroban WASM bytecode to the network with deduplication checks')
  .argument('<wasmPath>', 'Path to the compiled Soroban .wasm file')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option('-s, --source <secret>', 'Source account secret key (or set LOOM_SECRET_KEY)')
  .option('--force', 'Upload even when the WASM hash is already installed')
  .option('--dry-run', 'Validate and check the WASM hash without uploading or spending fees')
  .option('--json', 'Output the install result as JSON')
  .action(async (wasmPath: string, options: SorobanInstallOptions, command: Command) => {
    try {
      const wasmBytes = readWasmFile(wasmPath);
      const wasmHash = computeWasmSha256(wasmBytes);

      const savedConfig = readConfig();
      const isCliNetwork = command.getOptionValueSource('network') === 'cli';
      const targetNetwork = isCliNetwork
        ? options.network
        : savedConfig.network || options.network || 'testnet';
      const netConfig = resolveNetwork(targetNetwork);
      const rpcUrl =
        options.rpcUrl || savedEndpoint(savedConfig, netConfig, 'rpcUrl') || netConfig.rpcUrl;
      const server = new rpc.Server(rpcUrl);

      let existing: ExistingWasmInfo | null = null;
      if (!options.force) {
        existing = await checkWasmInstalled(server, wasmHash);
      }

      if (existing && !options.force) {
        const result: SorobanInstallResult = {
          wasmPath,
          wasmHash,
          wasmSize: wasmBytes.length,
          network: netConfig.name,
          status: 'exists',
          forced: false,
          ttl: existing,
        };
        if (options.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(formatInstallResult(result));
        }
        return;
      }

      if (options.dryRun) {
        const result: SorobanInstallResult = {
          wasmPath,
          wasmHash,
          wasmSize: wasmBytes.length,
          network: netConfig.name,
          status: 'dry-run',
          forced: Boolean(options.force),
          ...(existing ? { ttl: existing } : {}),
        };
        if (options.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(formatInstallResult(result));
        }
        return;
      }

      const sourceSecret = options.source || process.env.LOOM_SECRET_KEY;
      if (!sourceSecret) {
        throw new Error(
          'Missing source secret key. Pass --source <secret> or set LOOM_SECRET_KEY.',
        );
      }
      let sourceKeypair: Keypair;
      try {
        sourceKeypair = Keypair.fromSecret(sourceSecret);
      } catch {
        throw new Error('Invalid source secret key.');
      }

      const { txHash, minResourceFee } = await uploadWasm(
        server,
        wasmBytes,
        sourceKeypair,
        netConfig.networkPassphrase,
      );
      const result: SorobanInstallResult = {
        wasmPath,
        wasmHash,
        wasmSize: wasmBytes.length,
        network: netConfig.name,
        status: 'installed',
        forced: Boolean(options.force),
        txHash,
        minResourceFee,
      };
      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatInstallResult(result));
      }
    } catch (error: unknown) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      if (options.json) {
        errorSafe(JSON.stringify({ error: message, hint: getErrorHints(error) }));
      } else {
        errorSafe('❌ Error:', message);
        printErrorHints(error);
      }
      process.exitCode = 1;
    }
  });
