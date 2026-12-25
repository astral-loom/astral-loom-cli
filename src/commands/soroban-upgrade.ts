import { Command } from 'commander';
import {
  Contract,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  contract,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { readConfig } from './config.js';
import { resolveNetwork } from '../network.js';
import { diffSpecs, formatSpecDiff, type SpecDiff } from '../soroban/spec-diff.js';
import { decryptSecret } from '../keystore/store.js';
import { promptHidden } from './keys.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';

export const UPGRADE_POLL_ATTEMPTS = 30;
export const UPGRADE_POLL_INTERVAL_MS = 1000;

export interface SorobanUpgradeOptions {
  wasm: string;
  upgradeMethod: string;
  source?: string;
  network: string;
  rpcUrl?: string;
  dryRun?: boolean;
  json?: boolean;
  allowBreaking?: boolean;
  passwordEnv?: string;
}

export interface UpgradeReport {
  contractId: string;
  network: string;
  wasmHash: string;
  wasmSize: number;
  diff: SpecDiff;
  status: 'dry-run' | 'upgraded';
  uploadTxHash?: string;
  upgradeTxHash?: string;
}

export function hashWasm(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function isBreakingSpecDiff(diff: SpecDiff): boolean {
  return diff.changes.some(
    (change) =>
      change.section === 'functions' &&
      (change.kind === 'removed' || change.kind === 'changed'),
  );
}

export function formatUpgradeReport(report: UpgradeReport): string {
  const lines = [
    report.status === 'dry-run'
      ? 'Dry run complete. No ledger changes were submitted.'
      : 'Contract upgrade confirmed.',
    `Contract: ${report.contractId}`,
    `Network: ${report.network}`,
    `New WASM SHA-256: ${report.wasmHash}`,
    `WASM size: ${report.wasmSize} bytes`,
    formatSpecDiff(report.diff, 'on-chain', 'local WASM'),
  ];
  if (report.uploadTxHash) lines.push(`WASM upload transaction: ${report.uploadTxHash}`);
  if (report.upgradeTxHash) lines.push(`Upgrade transaction: ${report.upgradeTxHash}`);
  return lines.join('\n');
}

async function pollConfirmation(server: rpc.Server, hash: string): Promise<void> {
  for (let attempt = 0; attempt < UPGRADE_POLL_ATTEMPTS; attempt += 1) {
    const result = await server.getTransaction(hash);
    if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) return;
    if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`Transaction ${hash} failed on-chain.`);
    }
    await new Promise((done) => setTimeout(done, UPGRADE_POLL_INTERVAL_MS));
  }
  throw new Error(`Timed out waiting for transaction ${hash} to confirm.`);
}

async function simulateAndSubmit(
  server: rpc.Server,
  source: Keypair,
  networkPassphrase: string,
  operation: xdr.Operation,
  dryRun: boolean,
): Promise<string | undefined> {
  const account = await server.getAccount(source.publicKey());
  const tx = new TransactionBuilder(account, { fee: '100', networkPassphrase })
    .addOperation(operation)
    .setTimeout(30)
    .build();
  const simulation = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(simulation)) {
    throw new Error(`Transaction simulation failed: ${simulation.error}`);
  }
  if (!rpc.Api.isSimulationSuccess(simulation)) {
    throw new Error('Transaction simulation did not return a successful result.');
  }
  if (dryRun) return undefined;
  const prepared = rpc.assembleTransaction(tx, simulation).build();
  prepared.sign(source);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === 'ERROR') throw new Error(`Transaction submission failed: ${sent.hash}`);
  await pollConfirmation(server, sent.hash);
  return sent.hash;
}

async function resolveSource(sourceInput: string, passwordEnv?: string): Promise<Keypair> {
  const trimmed = sourceInput.trim();
  try {
    return Keypair.fromSecret(trimmed);
  } catch {
    const passphrase = passwordEnv
      ? process.env[passwordEnv]
      : process.env.LOOM_KEYS_PASSWORD || (await promptHidden('Keystore passphrase: '));
    if (!passphrase) throw new Error('A keystore passphrase is required for a named signer.');
    return Keypair.fromSecret(decryptSecret(trimmed, passphrase));
  }
}

export const sorobanUpgradeCommand = new Command('soroban-upgrade')
  .description('Safely upgrade a Soroban contract after previewing its exported ABI changes')
  .argument('<contractId>', 'Deployed Soroban contract ID (C...)')
  .requiredOption('--wasm <path>', 'Path to the new compiled .wasm file')
  .option('--upgrade-method <name>', 'Contract method that applies the WASM hash', 'upgrade')
  .option('-s, --source <secretOrAlias>', 'Source secret seed or named encrypted keystore key')
  .option('-n, --network <network>', 'Network (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option(
    '--password-env <envVar>',
    'Read the named keystore passphrase from this environment variable',
  )
  .option('--dry-run', 'Simulate WASM installation and preview ABI changes without submitting')
  .option('--allow-breaking', 'Allow removed or signature-changed contract methods')
  .option('--json', 'Output a machine-readable JSON report')
  .action(async (contractId: string, options: SorobanUpgradeOptions, command: Command) => {
    try {
      if (!StrKey.isValidContract(contractId)) {
        throw new Error('Invalid contract ID; expected a C... address.');
      }
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(options.upgradeMethod)) {
        throw new Error('Invalid upgrade method name.');
      }
      const wasmPath = resolve(options.wasm);
      if (!existsSync(wasmPath)) throw new Error(`WASM file not found: ${options.wasm}`);
      const wasmBytes = readFileSync(wasmPath);
      if (
        wasmBytes.length < 8 ||
        !wasmBytes.subarray(0, 4).equals(Buffer.from([0, 0x61, 0x73, 0x6d]))
      ) {
        throw new Error('Invalid WASM bytecode: missing WebAssembly magic header.');
      }

      const saved = readConfig();
      const networkName =
        command.getOptionValueSource('network') === 'cli'
          ? options.network
          : saved.network || options.network || 'testnet';
      const net = resolveNetwork(networkName);
      const rpcUrl = options.rpcUrl || saved.rpcUrl || net.rpcUrl;
      const server = new rpc.Server(rpcUrl);
      const oldWasm = await server.getContractWasmByContractId(contractId);
      const oldSpec = contract.Spec.fromWasm(oldWasm);
      const newSpec = contract.Spec.fromWasm(wasmBytes);
      const diff = diffSpecs(oldSpec.entries, newSpec.entries);
      const breaking = isBreakingSpecDiff(diff);
      if (breaking && !options.allowBreaking) {
        throw new Error(
          'Breaking ABI changes detected (removed or signature-changed methods). ' +
            'Review the diff and pass --allow-breaking only if the upgrade is intentional.\n' +
            formatSpecDiff(diff, 'on-chain', 'local WASM'),
        );
      }

      const wasmHash = hashWasm(wasmBytes);
      const sourceInput = options.source || process.env.LOOM_SECRET_KEY || saved.source;
      if (!sourceInput) {
        throw new Error('Missing source. Pass --source <secretOrAlias> or set LOOM_SECRET_KEY.');
      }
      const source = await resolveSource(sourceInput, options.passwordEnv);
      const uploadOperation = Operation.uploadContractWasm({ wasm: wasmBytes });
      const uploadTxHash = await simulateAndSubmit(
        server,
        source,
        net.networkPassphrase,
        uploadOperation,
        Boolean(options.dryRun),
      );
      if (options.dryRun) {
        const report: UpgradeReport = {
          contractId,
          network: net.name,
          wasmHash,
          wasmSize: wasmBytes.length,
          diff,
          status: 'dry-run',
        };
        if (options.json) console.log(JSON.stringify(report, null, 2));
        else console.log(formatUpgradeReport(report));
        return;
      }

      const upgradeOperation = new Contract(contractId).call(
        options.upgradeMethod,
        xdr.ScVal.scvBytesN(Buffer.from(wasmHash, 'hex')),
      );
      const upgradeTxHash = await simulateAndSubmit(
        server,
        source,
        net.networkPassphrase,
        upgradeOperation,
        false,
      );
      const report: UpgradeReport = {
        contractId,
        network: net.name,
        wasmHash,
        wasmSize: wasmBytes.length,
        diff,
        status: 'upgraded',
        ...(uploadTxHash ? { uploadTxHash } : {}),
        ...(upgradeTxHash ? { upgradeTxHash } : {}),
      };
      if (options.json) console.log(JSON.stringify(report, null, 2));
      else console.log(formatUpgradeReport(report));
    } catch (error: unknown) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      if (options.json) errorSafe(JSON.stringify({ error: message }));
      else errorSafe('❌ Error:', message);
      process.exitCode = 1;
    }
  });
