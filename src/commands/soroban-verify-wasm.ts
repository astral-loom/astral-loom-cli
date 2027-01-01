import { Command } from 'commander';
import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { resolve } from 'path';
import { StrKey, contract, rpc, type xdr } from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { resolveNetwork, savedEndpoint } from '../network.js';
import { diffSpecs, formatSpecDiff, type SpecDiff } from '../soroban/spec-diff.js';
import { printErrorHints } from '../errors/hints.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';

/**
 * What the contract instance on chain says it runs.
 *
 * - `wasm`: a custom Wasm module, identified by its SHA-256 `wasmHash`
 *   (resolved through the owner's tag entry when the instance uses an
 *   external executable reference).
 * - `stellar_asset`: the built-in Stellar Asset Contract. It has no Wasm
 *   bytecode, so there is nothing to compare a local file against.
 */
export type OnChainExecutable =
  { kind: 'wasm'; wasmHash: string; viaExternalRef: boolean } | { kind: 'stellar_asset' };

export interface VerifyWasmResult {
  verified: boolean;
  contractId: string;
  network: string;
  executable: OnChainExecutable['kind'];
  localHash: string;
  onChainHash: string | null;
  localBytes: number;
  onChainBytes: number | null;
  /** Present on a Wasm mismatch when the on-chain bytecode was fetched and both specs parsed. */
  specDiff?: Pick<SpecDiff, 'hasDifferences' | 'summary'> | null;
  /** Why verification could not succeed, when it is not a plain hash mismatch. */
  reason?: string;
}

type VerifyServer = Pick<
  rpc.Server,
  'getContractInstance' | 'getExternalRefWasmHash' | 'getContractWasmByHash'
>;

/** Lowercase hex SHA-256 of a byte buffer. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * The RPC client rejects with plain `{ code, message }` objects as well as
 * `Error`s; turn either into readable text.
 */
export function describeRpcError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

/**
 * Reads the contract's instance ledger entry and resolves the executable it
 * points at. The Wasm hash is returned as lowercase hex.
 */
export async function resolveOnChainExecutable(
  server: VerifyServer,
  contractId: string,
): Promise<OnChainExecutable> {
  let instance: xdr.ScContractInstance;
  try {
    instance = await server.getContractInstance(contractId);
  } catch (error: unknown) {
    throw new Error(
      `Could not read the contract instance for ${contractId}: ${describeRpcError(error)}. ` +
        'Check the contract ID and that --network points at the network it was deployed to.',
      { cause: error },
    );
  }

  const executable = instance.executable;
  switch (executable.type) {
    case 'contractExecutableWasm':
      return {
        kind: 'wasm',
        wasmHash: Buffer.from(executable.wasmHash.value).toString('hex'),
        viaExternalRef: false,
      };
    case 'contractExecutableStellarAsset':
      return { kind: 'stellar_asset' };
    case 'contractExecutableExternalRef': {
      const hash = await server.getExternalRefWasmHash(executable.externalRef);
      return { kind: 'wasm', wasmHash: Buffer.from(hash).toString('hex'), viaExternalRef: true };
    }
    /* v8 ignore next 2 -- exhaustive over the XDR union */
    default:
      throw new Error(`Unsupported contract executable type for ${contractId}.`);
  }
}

function specEntriesOrNull(bytes: Uint8Array): xdr.ScSpecEntry[] | null {
  try {
    return contract.Spec.fromWasm(bytes).entries;
  } catch {
    return null;
  }
}

/**
 * Compares a local Wasm file against the contract deployed at `contractId`.
 * On a hash mismatch, and unless `fetchBytecode` is false, the on-chain
 * bytecode is downloaded to report its size and an exported-spec diff.
 */
export async function verifyWasm(
  server: VerifyServer,
  contractId: string,
  localWasm: Uint8Array,
  network: string,
  fetchBytecode = true,
): Promise<{ result: VerifyWasmResult; specDiff: SpecDiff | null }> {
  const localHash = sha256Hex(localWasm);
  const localBytes = localWasm.length;
  const executable = await resolveOnChainExecutable(server, contractId);

  if (executable.kind === 'stellar_asset') {
    return {
      result: {
        verified: false,
        contractId,
        network,
        executable: 'stellar_asset',
        localHash,
        onChainHash: null,
        localBytes,
        onChainBytes: null,
        reason:
          'This is a Stellar Asset Contract (SAC). It runs the built-in asset executable, ' +
          'not uploaded Wasm, so there is no bytecode to verify a local file against.',
      },
      specDiff: null,
    };
  }

  const onChainHash = executable.wasmHash;
  if (onChainHash === localHash) {
    return {
      result: {
        verified: true,
        contractId,
        network,
        executable: 'wasm',
        localHash,
        onChainHash,
        localBytes,
        // Identical SHA-256 means identical bytes, so no download is needed.
        onChainBytes: localBytes,
      },
      specDiff: null,
    };
  }

  let onChainBytes: number | null = null;
  let specDiff: SpecDiff | null = null;
  let reason: string | undefined;
  if (fetchBytecode) {
    try {
      const onChainWasm = await server.getContractWasmByHash(onChainHash, 'hex');
      onChainBytes = onChainWasm.length;
      const localEntries = specEntriesOrNull(localWasm);
      const onChainEntries = specEntriesOrNull(onChainWasm);
      if (localEntries && onChainEntries) {
        specDiff = diffSpecs(onChainEntries, localEntries);
      }
    } catch (error: unknown) {
      reason = `Could not fetch on-chain bytecode for size and spec comparison: ${describeRpcError(error)}`;
    }
  }

  return {
    result: {
      verified: false,
      contractId,
      network,
      executable: 'wasm',
      localHash,
      onChainHash,
      localBytes,
      onChainBytes,
      specDiff: specDiff
        ? { hasDifferences: specDiff.hasDifferences, summary: specDiff.summary }
        : null,
      ...(reason ? { reason } : {}),
    },
    specDiff,
  };
}

function formatByteDelta(local: number, onChain: number): string {
  const delta = local - onChain;
  if (delta === 0) return 'same size';
  return `${delta > 0 ? '+' : ''}${delta} bytes vs on-chain`;
}

/** Human-readable report for a verification result. */
export function formatVerifyReport(
  result: VerifyWasmResult,
  wasmLabel: string,
  specDiff: SpecDiff | null,
): string {
  const lines: string[] = [];
  const target = `${result.contractId} (${result.network})`;

  if (result.executable === 'stellar_asset') {
    lines.push(`⚠️  Cannot verify: ${target} is a Stellar Asset Contract.`);
    lines.push(`   ${result.reason}`);
    lines.push(`   Local SHA-256:    ${result.localHash}`);
    return lines.join('\n');
  }

  if (result.verified) {
    lines.push(`✅ Verified: ${wasmLabel} matches the Wasm deployed at ${target}.`);
    lines.push(`   SHA-256: ${result.localHash}`);
    lines.push(`   Size:    ${result.localBytes} bytes`);
    return lines.join('\n');
  }

  lines.push(`❌ Mismatch: ${wasmLabel} is not the Wasm deployed at ${target}.`);
  lines.push(`   Local SHA-256:    ${result.localHash}`);
  lines.push(`   On-chain SHA-256: ${result.onChainHash}`);
  lines.push(`   Local size:       ${result.localBytes} bytes`);
  if (result.onChainBytes !== null) {
    lines.push(
      `   On-chain size:    ${result.onChainBytes} bytes (${formatByteDelta(result.localBytes, result.onChainBytes)})`,
    );
  }
  if (specDiff) {
    lines.push('');
    if (specDiff.hasDifferences) {
      lines.push(formatSpecDiff(specDiff, 'on-chain', wasmLabel));
    } else {
      lines.push('Exported spec is identical; the difference is in the code, not the interface.');
    }
  }
  if (result.reason) {
    lines.push(`   Note: ${result.reason}`);
  }
  return lines.join('\n');
}

interface VerifyWasmOptions {
  wasm: string;
  network: string;
  rpcUrl?: string;
  json?: boolean;
  fetchBytecode: boolean;
}

export const sorobanVerifyWasmCommand = new Command('soroban-verify-wasm')
  .description(
    'Verify that a deployed Soroban contract runs the exact bytecode of a local .wasm file',
  )
  .argument('<contractId>', 'Deployed contract ID (C...)')
  .requiredOption('--wasm <path>', 'Path to the locally built .wasm file')
  .option('-n, --network <network>', 'Network (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option('--json', 'Output the result as JSON')
  .option(
    '--no-fetch-bytecode',
    'On mismatch, skip downloading on-chain bytecode for the size and spec report',
  )
  .action(async (contractId: string, options: VerifyWasmOptions, command: Command) => {
    try {
      const savedConfig = readConfig();
      const isCliNetwork = command.getOptionValueSource('network') === 'cli';
      const networkName = isCliNetwork
        ? options.network
        : savedConfig.network || options.network || 'testnet';
      const netConfig = resolveNetwork(networkName);

      if (!StrKey.isValidContract(contractId)) {
        throw new Error(`Invalid contract ID "${contractId}". Expected a contract address (C...).`);
      }
      const wasmPath = resolve(options.wasm);
      if (!existsSync(wasmPath)) {
        throw new Error(`WASM file not found: ${options.wasm}`);
      }
      const localWasm = readFileSync(wasmPath);

      const savedRpcUrl =
        !savedConfig.network || savedConfig.network === netConfig.name
          ? savedEndpoint(savedConfig, netConfig, 'rpcUrl')
          : undefined;
      const rpcUrl = options.rpcUrl || savedRpcUrl || netConfig.rpcUrl;
      const server = new rpc.Server(rpcUrl);

      const { result, specDiff } = await verifyWasm(
        server,
        contractId,
        localWasm,
        netConfig.name,
        options.fetchBytecode,
      );

      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatVerifyReport(result, options.wasm, specDiff));
      }

      // 0 on an exact SHA-256 match, 1 otherwise, so it gates CI directly.
      if (!result.verified) {
        process.exitCode = 1;
      }
    } catch (error: unknown) {
      const message = redactSecrets(describeRpcError(error));
      errorSafe('❌ Error:', message);
      printErrorHints(error);
      process.exitCode = 1;
    }
  });
