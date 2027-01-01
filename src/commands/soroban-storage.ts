import { Command } from 'commander';
import { Address, StrKey, rpc, xdr } from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { parseCliScValArg } from '../soroban/scval-parser.js';
import { decodeEventScVal, serializeJsonValue } from './soroban-events.js';
import { resolveNetwork, savedEndpoint } from '../network.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';

export const STORAGE_DURABILITIES = ['instance', 'persistent', 'temporary'] as const;

export type StorageDurability = (typeof STORAGE_DURABILITIES)[number];

export type StorageEntryStatus = 'live' | 'expired' | 'missing';

export interface StorageInstanceEntry {
  key: unknown;
  value: unknown;
}

export interface StorageInstanceInfo {
  executable: { type: 'wasm'; wasmHash: string } | { type: 'stellarAsset' };
  storage: StorageInstanceEntry[];
}

export interface SorobanStorageResult {
  contractId: string;
  durability: StorageDurability;
  network: string;
  key: unknown;
  status: StorageEntryStatus;
  latestLedger: number;
  lastModifiedLedgerSeq: number | null;
  liveUntilLedgerSeq: number | null;
  remainingLedgers: number | null;
  sizeBytes: number | null;
  value: unknown;
  instance: StorageInstanceInfo | null;
  keyXdr?: string;
  entryXdr?: string | null;
}

/** Validates a --durability value, throwing on anything other than the three storage kinds. */
export function parseDurability(value: string): StorageDurability {
  const normalized = value.toLowerCase();
  if (!(STORAGE_DURABILITIES as readonly string[]).includes(normalized)) {
    throw new Error(
      `--durability must be one of ${STORAGE_DURABILITIES.join(', ')}, got "${value}"`,
    );
  }
  return normalized as StorageDurability;
}

/**
 * Resolves the storage key ScVal for a durability. Instance storage always lives
 * under the ledger-instance key; persistent and temporary entries need --key.
 */
export function resolveStorageKey(
  durability: StorageDurability,
  rawKey: string | undefined,
): xdr.ScVal {
  if (durability === 'instance') {
    if (rawKey !== undefined) {
      throw new Error(
        '--key is not used with --durability instance; instance storage is read from the contract instance entry.',
      );
    }
    return xdr.ScVal.scvLedgerKeyContractInstance();
  }
  if (rawKey === undefined) {
    throw new Error(`--key is required with --durability ${durability}`);
  }
  return parseCliScValArg(rawKey);
}

/** Builds the contractData ledger key for a contract, storage key, and durability. */
export function buildContractDataKey(
  contractId: string,
  key: xdr.ScVal,
  durability: StorageDurability,
): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key,
      durability:
        durability === 'temporary'
          ? xdr.ContractDataDurability.temporary
          : xdr.ContractDataDurability.persistent,
    }),
  );
}

function decodeInstance(instance: xdr.ScContractInstance): StorageInstanceInfo {
  const executable = instance.executable;
  return {
    executable:
      executable.type === 'contractExecutableWasm'
        ? { type: 'wasm', wasmHash: Buffer.from(executable.wasmHash.value).toString('hex') }
        : { type: 'stellarAsset' },
    storage: (instance.storage ?? []).map((entry) => ({
      key: decodeEventScVal(entry.key),
      value: decodeEventScVal(entry.val),
    })),
  };
}

/** Turns a getLedgerEntries response into a decoded, BigInt-safe storage result. */
export function normalizeStorageEntry(
  response: rpc.Api.GetLedgerEntriesResponse,
  contractId: string,
  durability: StorageDurability,
  key: xdr.ScVal,
  network: string,
  rawXdr: boolean,
): SorobanStorageResult {
  const entry = response.entries[0];
  const latestLedger = response.latestLedger;
  const raw = rawXdr
    ? {
        keyXdr: buildContractDataKey(contractId, key, durability).toXDR('base64'),
        entryXdr: entry ? entry.val.toXDR('base64') : null,
      }
    : {};
  const decodedKey =
    durability === 'instance' ? 'LedgerKeyContractInstance' : decodeEventScVal(key);

  if (!entry) {
    return {
      contractId,
      durability,
      network,
      key: decodedKey,
      status: 'missing',
      latestLedger,
      lastModifiedLedgerSeq: null,
      liveUntilLedgerSeq: null,
      remainingLedgers: null,
      sizeBytes: null,
      value: null,
      instance: null,
      ...raw,
    };
  }

  if (entry.val.type !== 'contractData') {
    throw new Error(`Unexpected ledger entry type "${entry.val.type}" for a contract key.`);
  }
  const data = entry.val.contractData;
  const storedValue = data.val;
  const isInstance = storedValue.type === 'scvContractInstance';
  const liveUntilLedgerSeq = entry.liveUntilLedgerSeq ?? null;
  const expired = liveUntilLedgerSeq !== null && liveUntilLedgerSeq < latestLedger;

  return {
    contractId,
    durability,
    network,
    key: decodedKey,
    status: expired ? 'expired' : 'live',
    latestLedger,
    lastModifiedLedgerSeq: entry.lastModifiedLedgerSeq ?? null,
    liveUntilLedgerSeq,
    remainingLedgers:
      liveUntilLedgerSeq !== null ? Math.max(0, liveUntilLedgerSeq - latestLedger) : null,
    sizeBytes: entry.val.toXDR().length,
    value: isInstance ? null : decodeEventScVal(storedValue),
    instance: isInstance ? decodeInstance(storedValue.instance) : null,
    ...raw,
  };
}

function formatInlineValue(value: unknown): string {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value instanceof Uint8Array) {
    return `0x${Buffer.from(value).toString('hex')}`;
  }
  if (typeof value === 'string') {
    return value;
  }
  return serializeJsonValue(value, 0);
}

/** Explains why a storage lookup did not return a live entry. */
export function describeUnavailableEntry(result: SorobanStorageResult): string {
  const target =
    result.durability === 'instance'
      ? `Contract instance for ${result.contractId}`
      : `${result.durability} key ${formatInlineValue(result.key)} on ${result.contractId}`;
  if (result.status === 'missing') {
    const tail =
      result.durability === 'temporary'
        ? ' It may never have been written, or it expired and was evicted.'
        : result.durability === 'persistent'
          ? ' It may never have been written, or it was archived after expiring (restore it before use).'
          : ' Check the contract ID and network.';
    return `❌ ${target} does not exist on ${result.network} (latest ledger ${result.latestLedger}).${tail}`;
  }
  const action =
    result.durability === 'temporary'
      ? 'Temporary entries cannot be restored.'
      : 'Restore it with a RestoreFootprint operation before use.';
  return (
    `❌ ${target} expired at ledger ${result.liveUntilLedgerSeq} ` +
    `(latest ledger ${result.latestLedger}) on ${result.network}. ${action}`
  );
}

/** Formats a storage result as a human-readable summary. */
export function formatStorageSummary(result: SorobanStorageResult): string {
  if (result.status !== 'live') {
    return describeUnavailableEntry(result);
  }
  const lines = [
    `✅ ${result.durability} storage entry on ${result.contractId} (${result.network})`,
  ];
  if (result.durability !== 'instance') {
    lines.push(`Key: ${formatInlineValue(result.key)}`);
  }
  lines.push(
    `Live until ledger: ${result.liveUntilLedgerSeq ?? 'unknown'} ` +
      `(${result.remainingLedgers ?? 'unknown'} ledgers remaining, latest ledger ${result.latestLedger})`,
  );
  if (result.lastModifiedLedgerSeq !== null) {
    lines.push(`Last modified ledger: ${result.lastModifiedLedgerSeq}`);
  }
  lines.push(`Entry size: ${result.sizeBytes} bytes`);
  if (result.instance) {
    const executable = result.instance.executable;
    lines.push(
      executable.type === 'wasm'
        ? `Executable: wasm ${executable.wasmHash}`
        : 'Executable: Stellar Asset Contract',
    );
    lines.push(`Instance storage: ${result.instance.storage.length} entr(ies)`);
    for (const item of result.instance.storage) {
      lines.push(`  ${formatInlineValue(item.key)} => ${formatInlineValue(item.value)}`);
    }
  } else {
    lines.push(`Value: ${formatInlineValue(result.value)}`);
  }
  return lines.join('\n');
}

interface SorobanStorageOptions {
  contract?: string;
  durability?: string;
  key?: string;
  network: string;
  rpcUrl?: string;
  rawXdr?: boolean;
  json?: boolean;
}

function reportError(message: string, json: boolean | undefined, error?: unknown): void {
  const safe = redactSecrets(message);
  if (json) {
    errorSafe(
      JSON.stringify({ error: safe, hint: error === undefined ? [] : getErrorHints(error) }),
    );
  } else {
    errorSafe('❌ Error:', safe);
    if (error !== undefined) {
      printErrorHints(error);
    }
  }
  process.exitCode = 1;
}

export const sorobanStorageCommand = new Command('soroban-storage')
  .description('Read a Soroban contract instance, persistent, or temporary storage entry')
  .requiredOption('--contract <contractId>', 'Contract ID (C...)')
  .option(
    '--durability <durability>',
    'Storage durability: instance, persistent, or temporary (default: persistent with --key, otherwise instance)',
  )
  .option(
    '--key <scVal>',
    'Storage key as a typed ScVal (symbol:Counter, address:G..., u32:1, JSON); required for persistent and temporary',
  )
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option('--raw-xdr', 'Output the base64 LedgerKey and LedgerEntryData XDR')
  .option('--json', 'Output the storage entry as JSON with BigInt-safe formatting')
  .action(async (options: SorobanStorageOptions, command: Command) => {
    try {
      const contractId = String(options.contract);
      if (!StrKey.isValidContract(contractId)) {
        reportError(
          `Invalid contract ID: "${contractId}". Expected a C... contract address.`,
          options.json,
        );
        return;
      }
      const durability =
        options.durability !== undefined
          ? parseDurability(options.durability)
          : options.key !== undefined
            ? 'persistent'
            : 'instance';
      const key = resolveStorageKey(durability, options.key);

      const savedConfig = readConfig();
      const isCliNetwork = command.getOptionValueSource('network') === 'cli';
      const targetNetwork = isCliNetwork
        ? options.network
        : savedConfig.network || options.network || 'testnet';
      const netConfig = resolveNetwork(targetNetwork);
      const rpcUrl =
        options.rpcUrl || savedEndpoint(savedConfig, netConfig, 'rpcUrl') || netConfig.rpcUrl;

      const server = new rpc.Server(rpcUrl);
      const response = await server.getLedgerEntries(
        buildContractDataKey(contractId, key, durability),
      );
      const result = normalizeStorageEntry(
        response,
        contractId,
        durability,
        key,
        netConfig.name,
        options.rawXdr === true,
      );

      if (options.json) {
        console.log(serializeJsonValue(result));
      } else if (options.rawXdr) {
        console.log(`LedgerKey: ${result.keyXdr}`);
        console.log(`LedgerEntryData: ${result.entryXdr ?? '(none)'}`);
        if (result.status !== 'live') {
          errorSafe(describeUnavailableEntry(result));
        }
      } else if (result.status === 'live') {
        console.log(formatStorageSummary(result));
      } else {
        errorSafe(describeUnavailableEntry(result));
      }
      if (result.status !== 'live') {
        process.exitCode = 1;
      }
    } catch (error: unknown) {
      reportError(error instanceof Error ? error.message : String(error), options.json, error);
    }
  });
