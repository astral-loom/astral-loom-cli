import { Command } from 'commander';
import Table from 'cli-table3';
import { Address, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { resolveNetwork, savedEndpoint } from '../network.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';
import { parsePositiveIntegerOption, serializeJsonValue } from './soroban-events.js';

/** Maximum number of LedgerKeys accepted by one getLedgerEntries request. */
export const MAX_LEDGER_ENTRIES_PER_REQUEST = 200;

/** Default remaining-TTL threshold used to flag soon-to-expire entries. */
export const DEFAULT_EXPIRING_SOON_LEDGERS = 100;

export type FootprintKind = 'readOnly' | 'readWrite';

export type LedgerEntryStatus = 'live' | 'expiring-soon' | 'expired' | 'missing';

export interface LedgerFootprintKeys {
  readOnly: xdr.LedgerKey[];
  readWrite: xdr.LedgerKey[];
}

export interface RequestedLedgerKey {
  key: xdr.LedgerKey;
  keyXdr: string;
  footprints: FootprintKind[];
}

export interface LedgerEntryReportItem {
  keyXdr: string;
  key: Record<string, unknown>;
  footprints: FootprintKind[];
  found: boolean;
  missing: boolean;
  status: LedgerEntryStatus;
  lastModifiedLedgerSeq: number | null;
  liveUntilLedgerSeq: number | null;
  remainingLedgers: number | null;
  value: unknown | null;
}

export interface LedgerEntriesReport {
  network: string;
  latestLedger: number;
  requestedKeys: number;
  foundKeys: number;
  missingKeys: number;
  expiringSoonKeys: number;
  expiringWithinLedgers: number;
  entries: LedgerEntryReportItem[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function bytesToHex(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString('hex');
  const maybeBytes = value as {
    toXdrObject?: () => unknown;
    value?: unknown;
    toString?: () => string;
  };
  if (typeof maybeBytes.toXdrObject === 'function') {
    const raw = maybeBytes.toXdrObject();
    if (raw instanceof Uint8Array) return Buffer.from(raw).toString('hex');
    if (typeof raw === 'string') return raw;
  }
  if (maybeBytes.value instanceof Uint8Array) {
    return Buffer.from(maybeBytes.value).toString('hex');
  }
  return null;
}

function toPlainXdr(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return Buffer.from(value).toString('hex');
  }
  if (Array.isArray(value)) return value.map(toPlainXdr);
  if (typeof value === 'object' && value !== null) {
    const maybeXdr = value as { toXdrObject?: () => unknown };
    if (typeof maybeXdr.toXdrObject === 'function') {
      return toPlainXdr(maybeXdr.toXdrObject());
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = toPlainXdr(item);
    }
    return out;
  }
  return value;
}

function decodeScVal(value: xdr.ScVal): unknown {
  try {
    const native = scValToNative(value);
    if (native !== undefined) return native;
    const maybeXdr = value as { toXDR?: (format: 'base64') => string };
    if (typeof maybeXdr.toXDR === 'function') {
      return maybeXdr.toXDR('base64');
    }
    return toPlainXdr(value);
  } catch {
    const maybeXdr = value as { toXDR?: (format: 'base64') => string };
    if (typeof maybeXdr.toXDR === 'function') {
      return maybeXdr.toXDR('base64');
    }
    return toPlainXdr(value);
  }
}

function decodeContractAddress(address: xdr.ScAddress): unknown {
  try {
    return Address.fromScAddress(address).toString();
  } catch {
    const maybeXdr = address as { toXDR?: (format: 'base64') => string };
    return typeof maybeXdr.toXDR === 'function' ? maybeXdr.toXDR('base64') : toPlainXdr(address);
  }
}

/** Decodes a LedgerKey into a BigInt-safe JSON object. */
export function decodeLedgerKey(key: xdr.LedgerKey): Record<string, unknown> {
  if (key.type === 'contractData') {
    return {
      type: 'contractData',
      contractId: decodeContractAddress(key.contractData.contract),
      contractKey: decodeScVal(key.contractData.key),
      durability: key.contractData.durability.name,
    };
  }
  if (key.type === 'contractCode') {
    return {
      type: 'contractCode',
      hash: bytesToHex(key.contractCode.hash),
    };
  }
  if (key.type === 'ttl') {
    return {
      type: 'ttl',
      keyHash: bytesToHex(key.ttl.keyHash),
    };
  }
  try {
    return {
      type: key.type,
      decoded: toPlainXdr(key.toXdrObject()),
      xdr: key.toXDR('base64'),
    };
  } catch {
    return { type: key.type, data: toPlainXdr(key) };
  }
}

/** Decodes LedgerEntryData into a BigInt-safe JSON object. */
export function decodeLedgerEntryData(value: xdr.LedgerEntryData): Record<string, unknown> {
  const raw = value as unknown as {
    type?: string;
    contractData?: {
      contract: xdr.ScAddress;
      key: xdr.ScVal;
      durability: { name?: string } | string;
      val: xdr.ScVal;
    };
    contractCode?: { hash?: unknown; code?: Uint8Array };
    ttl?: { keyHash?: unknown; liveUntilLedgerSeq?: number };
    toXdrObject?: () => unknown;
    toXDR?: (format: 'base64') => string;
  };

  if (raw.type === 'contractData' && raw.contractData) {
    const data = raw.contractData;
    const durability =
      typeof data.durability === 'string' ? data.durability : (data.durability?.name ?? 'unknown');
    return {
      type: 'contractData',
      contractId: decodeContractAddress(data.contract),
      key: decodeScVal(data.key),
      durability,
      value: decodeScVal(data.val),
    };
  }

  if (raw.type === 'contractCode' && raw.contractCode) {
    return {
      type: 'contractCode',
      hash: bytesToHex(raw.contractCode.hash),
      codeSize: raw.contractCode.code ? raw.contractCode.code.length : null,
    };
  }

  if (raw.type === 'ttl' && raw.ttl) {
    return {
      type: 'ttl',
      keyHash: bytesToHex(raw.ttl.keyHash),
      liveUntilLedgerSeq: raw.ttl.liveUntilLedgerSeq ?? null,
    };
  }

  try {
    if (typeof raw.toXdrObject !== 'function' || typeof raw.toXDR !== 'function') {
      throw new Error('Unsupported LedgerEntryData value');
    }
    return {
      type: raw.type ?? 'unknown',
      data: toPlainXdr(raw.toXdrObject()),
      xdr: raw.toXDR('base64'),
    };
  } catch {
    return { type: raw.type ?? 'unknown', data: toPlainXdr(value) };
  }
}

/**
 * Extracts read-only and read-write footprint keys from a base64-encoded
 * Soroban TransactionEnvelope XDR (v1 or fee-bump).
 */
export function extractFootprintKeysFromTransaction(txXdr: string): LedgerFootprintKeys {
  const trimmed = txXdr.trim();
  if (!trimmed) {
    throw new Error('Transaction envelope XDR must not be empty.');
  }
  let envelope: xdr.TransactionEnvelope;
  try {
    envelope = xdr.TransactionEnvelope.fromXDR(trimmed, 'base64');
  } catch (error) {
    throw new Error(`Invalid transaction envelope base64 XDR: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  const tx =
    envelope.type === 'envelopeTypeTxFeeBump'
      ? envelope.feeBump.tx.innerTx.v1.tx
      : envelope.type === 'envelopeTypeTx'
        ? envelope.v1.tx
        : undefined;
  if (!tx || tx.ext.type !== 'sorobanData') {
    throw new Error(
      'Transaction envelope carries no Soroban footprint. Pass an assembled Soroban TransactionEnvelope.',
    );
  }
  return {
    readOnly: [...tx.ext.sorobanData.resources.footprint.readOnly],
    readWrite: [...tx.ext.sorobanData.resources.footprint.readWrite],
  };
}

/** Parses one base64-encoded LedgerKey XDR string. */
export function parseLedgerKeyXdr(keyXdr: string): xdr.LedgerKey {
  const trimmed = keyXdr.trim();
  if (!trimmed) {
    throw new Error('LedgerKey XDR must not be empty.');
  }
  try {
    return xdr.LedgerKey.fromXDR(trimmed, 'base64');
  } catch (error) {
    throw new Error(`Invalid LedgerKey base64 XDR: ${errorMessage(error)}`, { cause: error });
  }
}

export interface LedgerKeyInput {
  key: xdr.LedgerKey;
  footprint?: FootprintKind;
}

/** Deduplicates keys (RPC rejects repeated keys) while merging footprint labels. */
export function collectRequestedKeys(inputs: LedgerKeyInput[]): RequestedLedgerKey[] {
  const byXdr = new Map<string, RequestedLedgerKey>();
  for (const input of inputs) {
    const keyXdr = input.key.toXDR('base64');
    const existing = byXdr.get(keyXdr);
    if (existing) {
      if (input.footprint && !existing.footprints.includes(input.footprint)) {
        existing.footprints.push(input.footprint);
      }
      continue;
    }
    byXdr.set(keyXdr, {
      key: input.key,
      keyXdr,
      footprints: input.footprint ? [input.footprint] : [],
    });
  }
  return [...byXdr.values()];
}

/** Queries RPC in batches that respect the 200-key getLedgerEntries limit. */
export async function fetchLedgerEntriesBatched(
  server: Pick<rpc.Server, 'getLedgerEntries'>,
  requested: RequestedLedgerKey[],
  batchSize = MAX_LEDGER_ENTRIES_PER_REQUEST,
): Promise<{ entries: rpc.Api.LedgerEntryResult[]; latestLedger: number }> {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_LEDGER_ENTRIES_PER_REQUEST) {
    throw new Error(
      `Batch size must be an integer between 1 and ${MAX_LEDGER_ENTRIES_PER_REQUEST}, got ${batchSize}.`,
    );
  }
  const entries: rpc.Api.LedgerEntryResult[] = [];
  let latestLedger = 0;
  for (let offset = 0; offset < requested.length; offset += batchSize) {
    const chunk = requested.slice(offset, offset + batchSize).map((item) => item.key);
    const response = await server.getLedgerEntries(...chunk);
    entries.push(...(response.entries ?? []));
    if (typeof response.latestLedger === 'number' && response.latestLedger > latestLedger) {
      latestLedger = response.latestLedger;
    }
  }
  return { entries, latestLedger };
}

function resolveEntryKeyXdr(entry: rpc.Api.LedgerEntryResult): string | null {
  const rawKey = (entry as { key?: unknown }).key;
  if (typeof rawKey === 'string') {
    try {
      return xdr.LedgerKey.fromXDR(rawKey.trim(), 'base64').toXDR('base64');
    } catch {
      return null;
    }
  }
  if (rawKey && typeof rawKey === 'object') {
    const maybeXdr = rawKey as { toXDR?: (format: 'base64') => string };
    if (typeof maybeXdr.toXDR === 'function') {
      try {
        return maybeXdr.toXDR('base64');
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** Builds a report that matches RPC entries back to every requested key. */
export function buildLedgerEntriesReport(
  requested: RequestedLedgerKey[],
  rpcEntries: rpc.Api.LedgerEntryResult[],
  options: { network: string; latestLedger: number; expiringWithinLedgers: number },
): LedgerEntriesReport {
  const byKey = new Map<string, rpc.Api.LedgerEntryResult>();
  const keyless: rpc.Api.LedgerEntryResult[] = [];
  for (const entry of rpcEntries) {
    const keyXdr = resolveEntryKeyXdr(entry);
    if (keyXdr) {
      byKey.set(keyXdr, entry);
    } else {
      keyless.push(entry);
    }
  }

  const matched = new Map<string, rpc.Api.LedgerEntryResult>();
  const unmatchedKeys: RequestedLedgerKey[] = [];
  for (const item of requested) {
    const entry = byKey.get(item.keyXdr);
    if (entry) {
      matched.set(item.keyXdr, entry);
    } else {
      unmatchedKeys.push(item);
    }
  }
  // Defensive fallback for responses that omit entry.key: RPC entries are
  // returned in key order, with missing entries left out.
  for (let index = 0; index < unmatchedKeys.length && index < keyless.length; index += 1) {
    matched.set(unmatchedKeys[index].keyXdr, keyless[index]);
  }

  const entries: LedgerEntryReportItem[] = requested.map((item) => {
    const entry = matched.get(item.keyXdr);
    const rawValue = entry?.val ?? null;
    let liveUntilLedgerSeq: number | null = entry?.liveUntilLedgerSeq ?? null;
    if (liveUntilLedgerSeq === null && rawValue?.type === 'ttl') {
      liveUntilLedgerSeq = rawValue.ttl.liveUntilLedgerSeq ?? null;
    }
    const lastModifiedLedgerSeq = entry?.lastModifiedLedgerSeq ?? null;
    const remainingLedgers =
      liveUntilLedgerSeq !== null ? Math.max(0, liveUntilLedgerSeq - options.latestLedger) : null;

    let status: LedgerEntryStatus;
    if (!entry) {
      status = 'missing';
    } else if (liveUntilLedgerSeq !== null && liveUntilLedgerSeq < options.latestLedger) {
      status = 'expired';
    } else if (remainingLedgers !== null && remainingLedgers <= options.expiringWithinLedgers) {
      status = 'expiring-soon';
    } else {
      status = 'live';
    }

    let value: unknown | null = null;
    if (rawValue) {
      try {
        value = decodeLedgerEntryData(rawValue);
      } catch {
        value = toPlainXdr(rawValue);
      }
    }

    let key: Record<string, unknown>;
    try {
      key = decodeLedgerKey(item.key);
    } catch {
      key = { type: item.key.type, xdr: item.keyXdr };
    }

    return {
      keyXdr: item.keyXdr,
      key,
      footprints: [...item.footprints],
      found: Boolean(entry),
      missing: !entry,
      status,
      lastModifiedLedgerSeq,
      liveUntilLedgerSeq,
      remainingLedgers,
      value,
    };
  });

  return {
    network: options.network,
    latestLedger: options.latestLedger,
    requestedKeys: entries.length,
    foundKeys: entries.filter((entry) => entry.found).length,
    missingKeys: entries.filter((entry) => entry.missing).length,
    expiringSoonKeys: entries.filter((entry) => entry.status === 'expiring-soon').length,
    expiringWithinLedgers: options.expiringWithinLedgers,
    entries,
  };
}

function statusLabel(status: LedgerEntryStatus): string {
  switch (status) {
    case 'missing':
      return 'MISSING';
    case 'expired':
      return 'EXPIRED';
    case 'expiring-soon':
      return 'EXPIRING SOON';
    default:
      return 'LIVE';
  }
}

function compactValue(value: unknown): string {
  return serializeJsonValue(value, 0).replace(/\s+/g, ' ');
}

/** Formats the report as a cli-table3 table with missing/soon highlights. */
export function formatLedgerEntriesReport(report: LedgerEntriesReport): string {
  const lines = [
    `Ledger entries on ${report.network} (latest ledger ${report.latestLedger})`,
    `Requested ${report.requestedKeys} key(s): ${report.foundKeys} found, ` +
      `${report.missingKeys} missing, ${report.expiringSoonKeys} expiring soon`,
  ];
  const table = new Table({
    head: [
      'Status',
      'Key Type',
      'Key XDR',
      'lastModifiedLedgerSeq',
      'liveUntilLedgerSeq',
      'Remaining',
      'Decoded Value',
    ],
    style: { head: ['cyan'] },
  });
  for (const item of report.entries) {
    table.push([
      statusLabel(item.status),
      String(item.key.type ?? '-'),
      item.keyXdr,
      item.lastModifiedLedgerSeq !== null ? String(item.lastModifiedLedgerSeq) : '-',
      item.liveUntilLedgerSeq !== null ? String(item.liveUntilLedgerSeq) : '-',
      item.remainingLedgers !== null ? String(item.remainingLedgers) : '-',
      item.value !== null ? compactValue(item.value) : '-',
    ]);
  }
  lines.push(table.toString());

  const missing = report.entries.filter((entry) => entry.status === 'missing');
  if (missing.length > 0) {
    lines.push(`Missing keys (${missing.length}):`);
    for (const item of missing) {
      lines.push(`  ${item.keyXdr}`);
    }
  }
  const soon = report.entries.filter((entry) => entry.status === 'expiring-soon');
  if (soon.length > 0) {
    lines.push(`Expiring soon (${soon.length}):`);
    for (const item of soon) {
      lines.push(
        `  ${item.keyXdr} (liveUntilLedgerSeq=${item.liveUntilLedgerSeq}, ` +
          `${item.remainingLedgers} ledger(s) remaining)`,
      );
    }
  }
  const expired = report.entries.filter((entry) => entry.status === 'expired');
  if (expired.length > 0) {
    lines.push(`Expired (${expired.length}):`);
    for (const item of expired) {
      lines.push(
        `  ${item.keyXdr} (liveUntilLedgerSeq=${item.liveUntilLedgerSeq}, latest ledger ${report.latestLedger})`,
      );
    }
  }
  return lines.join('\n');
}

function reportError(error: unknown, json: boolean | undefined): void {
  const message = redactSecrets(errorMessage(error));
  if (json) {
    errorSafe(serializeJsonValue({ error: message, hint: getErrorHints(error) }, 0));
  } else {
    errorSafe('❌ Error:', message);
    printErrorHints(error);
  }
  process.exitCode = 1;
}

interface SorobanLedgerEntriesOptions {
  fromTx?: string;
  batchSize?: string;
  expiringWithin?: string;
  network: string;
  rpcUrl?: string;
  json?: boolean;
}

export const sorobanLedgerEntriesCommand = new Command('soroban-ledger-entries')
  .description('Fetch and decode arbitrary LedgerKey XDR entries from Soroban RPC')
  .argument('[keys...]', 'Base64-encoded LedgerKey XDR strings to query')
  .option(
    '--from-tx <txXdr>',
    'Base64-encoded Soroban TransactionEnvelope XDR; query every key in its footprint',
  )
  .option(
    '--batch-size <n>',
    `Maximum number of keys per getLedgerEntries request (1-${MAX_LEDGER_ENTRIES_PER_REQUEST})`,
    String(MAX_LEDGER_ENTRIES_PER_REQUEST),
  )
  .option(
    '--expiring-within <ledgers>',
    'Highlight entries expiring within this many ledgers',
    String(DEFAULT_EXPIRING_SOON_LEDGERS),
  )
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option('--json', 'Output the decoded entries as BigInt-safe JSON')
  .action(async (keyArgs: string[], options: SorobanLedgerEntriesOptions, command: Command) => {
    try {
      if (options.fromTx !== undefined && keyArgs.length > 0) {
        throw new Error('Provide either <keys...> or --from-tx <txXdr>, not both.');
      }
      if (options.fromTx === undefined && keyArgs.length === 0) {
        throw new Error(
          'Provide at least one base64-encoded LedgerKey XDR string or --from-tx <txXdr>.',
        );
      }
      const batchSize = parsePositiveIntegerOption(
        options.batchSize ?? String(MAX_LEDGER_ENTRIES_PER_REQUEST),
        '--batch-size',
        MAX_LEDGER_ENTRIES_PER_REQUEST,
      );
      const expiringWithin = parsePositiveIntegerOption(
        options.expiringWithin ?? String(DEFAULT_EXPIRING_SOON_LEDGERS),
        '--expiring-within',
      );

      const inputs: LedgerKeyInput[] = [];
      if (options.fromTx !== undefined) {
        const footprint = extractFootprintKeysFromTransaction(options.fromTx);
        for (const key of footprint.readOnly) {
          inputs.push({ key, footprint: 'readOnly' });
        }
        for (const key of footprint.readWrite) {
          inputs.push({ key, footprint: 'readWrite' });
        }
      } else {
        keyArgs.forEach((raw, index) => {
          try {
            inputs.push({ key: parseLedgerKeyXdr(raw) });
          } catch (error) {
            throw new Error(
              `Invalid LedgerKey XDR at position ${index + 1}: ${errorMessage(error)}`,
              { cause: error },
            );
          }
        });
      }
      const requested = collectRequestedKeys(inputs);

      const savedConfig = readConfig();
      const isCliNetwork = command.getOptionValueSource('network') === 'cli';
      const targetNetwork = isCliNetwork
        ? options.network
        : savedConfig.network || options.network || 'testnet';
      const netConfig = resolveNetwork(targetNetwork);
      const rpcUrl =
        options.rpcUrl || savedEndpoint(savedConfig, netConfig, 'rpcUrl') || netConfig.rpcUrl;
      const server = new rpc.Server(rpcUrl);

      const response = await fetchLedgerEntriesBatched(server, requested, batchSize);
      const report = buildLedgerEntriesReport(requested, response.entries, {
        network: netConfig.name,
        latestLedger: response.latestLedger,
        expiringWithinLedgers: expiringWithin,
      });

      if (options.json) {
        console.log(serializeJsonValue(report));
      } else {
        console.log(formatLedgerEntriesReport(report));
      }
    } catch (error: unknown) {
      reportError(error, options.json);
    }
  });
