import { Command } from 'commander';
import { existsSync, readFileSync } from 'fs';
import { resolve } from 'path';
import Table from 'cli-table3';
import { Address, StrKey, rpc, xdr } from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { resolveNetwork, savedEndpoint } from '../network.js';
import {
  normalizeContractSpec,
  parseContractSpecFromWasm,
  type NormalizedContractSpec,
} from '../soroban/spec-parser.js';
import { printErrorHints } from '../errors/hints.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe, logSafe } from '../utils/logger.js';

interface SorobanInspectOptions {
  wasm?: string;
  network: string;
  rpcUrl?: string;
  json?: boolean;
}

interface LedgerEntryLike {
  val?: {
    type?: string;
    contractData?: { val?: unknown };
    contractCode?: { code?: unknown };
  };
}

function toBytes(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (typeof value === 'object' && value !== null && 'value' in value) {
    const inner = (value as { value?: unknown }).value;
    if (inner instanceof Uint8Array) {
      return inner;
    }
  }
  return undefined;
}

/** Extract the WASM hash from a contract instance ledger entry. */
export function extractWasmHash(entry: LedgerEntryLike): Uint8Array | undefined {
  const val = entry.val;
  if (!val || val.type !== 'contractData') {
    return undefined;
  }
  const contractDataVal = val.contractData?.val as
    | {
        type?: string;
        instance?: { executable?: { type?: string; wasmHash?: unknown } };
      }
    | undefined;
  if (!contractDataVal || contractDataVal.type !== 'scvContractInstance') {
    return undefined;
  }
  const executable = contractDataVal.instance?.executable;
  if (!executable || executable.type !== 'contractExecutableWasm') {
    return undefined;
  }
  return toBytes(executable.wasmHash);
}

/** Extract WASM bytecode from a contract code ledger entry. */
export function extractWasmBytes(entry: LedgerEntryLike): Uint8Array | undefined {
  const val = entry.val;
  if (!val || val.type !== 'contractCode') {
    return undefined;
  }
  return toBytes(val.contractCode?.code);
}

function buildContractInstanceKey(contractId: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

/** Fetch the contract instance entry and linked WASM bytecode from Soroban RPC. */
export async function fetchContractWasm(
  server: rpc.Server,
  contractId: string,
  networkName: string,
): Promise<Uint8Array> {
  const instanceKey = buildContractInstanceKey(contractId);
  const instanceResponse = await server.getLedgerEntries(instanceKey);
  const instanceEntry = instanceResponse.entries?.[0] as LedgerEntryLike | undefined;
  if (!instanceEntry) {
    throw new Error(
      `Contract ${contractId} was not found on ${networkName}. ` +
        'Check the contract ID and network, or use --wasm <path> for offline inspection.',
    );
  }

  const wasmHash = extractWasmHash(instanceEntry);
  if (!wasmHash) {
    throw new Error(
      `Contract ${contractId} does not use a WASM executable. Only WASM-based Soroban contracts can be inspected.`,
    );
  }

  const codeKey = xdr.LedgerKey.contractCode(
    new xdr.LedgerKeyContractCode({ hash: Buffer.from(wasmHash) }),
  );
  const codeResponse = await server.getLedgerEntries(codeKey);
  const codeEntry = codeResponse.entries?.[0] as LedgerEntryLike | undefined;
  if (!codeEntry) {
    throw new Error(
      `WASM bytecode for contract ${contractId} (hash ${Buffer.from(wasmHash).toString('hex')}) was not found on ${networkName}.`,
    );
  }

  const wasmBytes = extractWasmBytes(codeEntry);
  if (!wasmBytes) {
    throw new Error(`Ledger entry for contract ${contractId} does not contain WASM bytecode.`);
  }
  return wasmBytes;
}

/** Render callable functions as a cli-table3 summary. */
export function renderInspectTable(spec: NormalizedContractSpec): string {
  const table = new Table({
    head: ['Function', 'Signature'],
    wordWrap: true,
  });
  for (const fn of spec.functions) {
    table.push([fn.name, fn.signature]);
  }
  return table.toString();
}

function formatSummary(spec: NormalizedContractSpec): string {
  return (
    `Functions: ${spec.functions.length} | Structs: ${spec.structs.length} | ` +
    `Unions: ${spec.unions.length} | Enums: ${spec.enums.length} | ` +
    `Errors: ${spec.errors.length} | Events: ${spec.events.length}`
  );
}

export const sorobanInspectCommand = new Command('soroban-inspect')
  .description('Inspect a Soroban contract ABI from on-chain WASM or a local .wasm file')
  .argument('[contractId]', 'Contract ID (C...) to inspect from Soroban RPC')
  .option('--wasm <path>', 'Path to a compiled Soroban .wasm file containing contractspecv0')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option('--json', 'Output the full normalized ABI schema as JSON')
  .action(
    async (contractId: string | undefined, options: SorobanInspectOptions, command: Command) => {
      try {
        if (options.wasm && contractId) {
          errorSafe('❌ Specify either a <contractId> or --wasm <path>, not both.');
          process.exitCode = 1;
          return;
        }
        if (!options.wasm && !contractId) {
          errorSafe('❌ Provide either a <contractId> or --wasm <path>.');
          process.exitCode = 1;
          return;
        }
        if (contractId && !StrKey.isValidContract(contractId)) {
          errorSafe(`❌ Invalid Soroban contract ID: "${contractId}"`);
          process.exitCode = 1;
          return;
        }

        let wasmBytes: Uint8Array;
        if (options.wasm) {
          const wasmPath = resolve(options.wasm);
          if (!existsSync(wasmPath)) {
            throw new Error(`WASM file not found: ${options.wasm}`);
          }
          wasmBytes = readFileSync(wasmPath);
        } else {
          const savedConfig = readConfig();
          const isCliNetwork = command.getOptionValueSource('network') === 'cli';
          const targetNetwork = isCliNetwork
            ? options.network
            : savedConfig.network || options.network || 'testnet';
          const netConfig = resolveNetwork(targetNetwork);
          const rpcUrl =
            options.rpcUrl || savedEndpoint(savedConfig, netConfig, 'rpcUrl') || netConfig.rpcUrl;
          const server = new rpc.Server(rpcUrl);
          wasmBytes = await fetchContractWasm(server, contractId!, targetNetwork);
        }

        const spec = normalizeContractSpec(parseContractSpecFromWasm(wasmBytes));
        if (options.json) {
          logSafe(JSON.stringify(spec, undefined, 2));
        } else {
          logSafe(formatSummary(spec));
          logSafe(renderInspectTable(spec));
        }
      } catch (error: unknown) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        errorSafe('❌ Error:', message);
        printErrorHints(error);
        process.exitCode = 1;
      }
    },
  );
