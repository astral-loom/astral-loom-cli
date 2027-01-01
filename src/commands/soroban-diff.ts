import { Command } from 'commander';
import { existsSync, readFileSync } from 'fs';
import { resolve } from 'path';
import { StrKey, contract, rpc, type xdr } from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { resolveNetwork, savedEndpoint } from '../network.js';
import { diffSpecs, formatSpecDiff } from '../soroban/spec-diff.js';
import { printErrorHints } from '../errors/hints.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';

export type DiffTarget =
  | { kind: 'wasm'; path: string; label: string }
  | { kind: 'contract'; contractId: string; network: string; label: string };

/**
 * Parses one diff target. A `.wasm` path is a local file. Anything else
 * must be a contract ID, with an optional `@testnet` or `@mainnet`
 * suffix picking the network for that side only.
 */
export function parseDiffTarget(raw: string, defaultNetwork: string): DiffTarget {
  if (/\.wasm$/i.test(raw)) {
    return { kind: 'wasm', path: raw, label: raw };
  }

  const atIndex = raw.lastIndexOf('@');
  const contractId = atIndex === -1 ? raw : raw.slice(0, atIndex);
  const networkName = atIndex === -1 ? defaultNetwork : raw.slice(atIndex + 1);
  if (!StrKey.isValidContract(contractId)) {
    throw new Error(
      `Invalid diff target "${raw}". Expected a contract ID (C...), ` +
        'optionally with @testnet or @mainnet, or a local .wasm file path.',
    );
  }
  const network = resolveNetwork(networkName).name;
  return { kind: 'contract', contractId, network, label: raw };
}

interface SorobanDiffOptions {
  network: string;
  rpcUrl?: string;
  json?: boolean;
  exitCode?: boolean;
}

async function loadSpecEntries(
  target: DiffTarget,
  options: SorobanDiffOptions,
  savedConfig: Record<string, string>,
): Promise<xdr.ScSpecEntry[]> {
  let wasmBytes: Uint8Array;
  if (target.kind === 'wasm') {
    const wasmPath = resolve(target.path);
    if (!existsSync(wasmPath)) {
      throw new Error(`WASM file not found: ${target.path}`);
    }
    wasmBytes = readFileSync(wasmPath);
  } else {
    const netConfig = resolveNetwork(target.network);
    const savedRpcUrl =
      !savedConfig.network || savedConfig.network === target.network
        ? savedEndpoint(savedConfig, netConfig, 'rpcUrl')
        : undefined;
    const rpcUrl = options.rpcUrl || savedRpcUrl || netConfig.rpcUrl;
    const server = new rpc.Server(rpcUrl);
    wasmBytes = await server.getContractWasmByContractId(target.contractId);
  }
  return contract.Spec.fromWasm(wasmBytes).entries;
}

export const sorobanDiffCommand = new Command('soroban-diff')
  .description('Compare the exported specs of two Soroban contracts or WASM files')
  .argument(
    '<sourceA>',
    'First target: contract ID (C..., optional @testnet/@mainnet) or .wasm path',
  )
  .argument(
    '<sourceB>',
    'Second target: contract ID (C..., optional @testnet/@mainnet) or .wasm path',
  )
  .option(
    '-n, --network <network>',
    'Default network for contract IDs without a suffix (testnet, mainnet, futurenet)',
    'testnet',
  )
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL for contract targets')
  .option('--json', 'Output the diff as deterministic JSON')
  .option('--exit-code', 'Exit with code 1 when differences exist')
  .action(
    async (sourceA: string, sourceB: string, options: SorobanDiffOptions, command: Command) => {
      try {
        const savedConfig = readConfig();
        const isCliNetwork = command.getOptionValueSource('network') === 'cli';
        const defaultNetwork = isCliNetwork
          ? options.network
          : savedConfig.network || options.network || 'testnet';
        // Resolve early so a bad --network fails before any file or RPC work.
        resolveNetwork(defaultNetwork);

        const targetA = parseDiffTarget(sourceA, defaultNetwork);
        const targetB = parseDiffTarget(sourceB, defaultNetwork);

        const entriesA = await loadSpecEntries(targetA, options, savedConfig);
        const entriesB = await loadSpecEntries(targetB, options, savedConfig);
        const diff = diffSpecs(entriesA, entriesB);

        if (options.json) {
          console.log(
            JSON.stringify(
              {
                sourceA: targetA.label,
                sourceB: targetB.label,
                hasDifferences: diff.hasDifferences,
                summary: diff.summary,
                changes: diff.changes,
              },
              null,
              2,
            ),
          );
        } else {
          console.log(formatSpecDiff(diff, targetA.label, targetB.label));
        }

        if (options.exitCode && diff.hasDifferences) {
          process.exitCode = 1;
        }
      } catch (error: unknown) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        errorSafe('❌ Error:', message);
        printErrorHints(error);
        process.exitCode = 1;
      }
    },
  );
