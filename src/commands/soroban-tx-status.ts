import { Command } from 'commander';
import { StrKey, rpc, xdr } from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { classifyLedgerKey } from '../handlers/contract-footprint.js';
import { extractDiagnosticEventsFromMeta } from '../handlers/contract-trace.js';
import {
  decodeEventScVal,
  parsePositiveIntegerOption,
  serializeJsonValue,
} from './soroban-events.js';
import { resolveNetwork, savedEndpoint } from '../network.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';

export const DEFAULT_TX_POLL_INTERVAL_MS = 1000;
export const DEFAULT_TX_MAX_ATTEMPTS = 30;

export interface TxStatusEvent {
  type: string;
  contractId: string | null;
  inSuccessfulContractCall?: boolean;
  topics: unknown[];
  data: unknown;
}

export interface TxFootprintSummary {
  readOnly: number;
  readWrite: number;
  readOnlyByType: Record<string, number>;
  readWriteByType: Record<string, number>;
}

export interface TxLedgerChanges {
  total: number;
  created: number;
  updated: number;
  removed: number;
  state: number;
  restored: number;
}

export interface SorobanTxStatusResult {
  txHash: string;
  network: string;
  status: string;
  attempts: number;
  timedOut: boolean;
  latestLedger: number;
  ledger: number | null;
  createdAt: number | null;
  applicationOrder: number | null;
  feeBump: boolean | null;
  returnValue: unknown;
  diagnosticEvents: TxStatusEvent[];
  contractEvents: TxStatusEvent[];
  footprint: TxFootprintSummary | null;
  ledgerChanges: TxLedgerChanges;
}

/** A Soroban transaction hash is 32 bytes written as 64 hex characters. */
export function isValidTxHash(value: string): boolean {
  return /^[0-9a-fA-F]{64}$/.test(value);
}

/**
 * Walks decoded ScVal output so nested values keep their shape, while
 * BigInt and byte values are left for the BigInt-safe serializer.
 */
function normalizeDecoded(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => normalizeDecoded(entry));
  }
  if (value !== null && typeof value === 'object' && !(value instanceof Uint8Array)) {
    const entries: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      entries[key] = normalizeDecoded(entry);
    }
    return entries;
  }
  return value;
}

function decodeScVal(value: xdr.ScVal | undefined): unknown {
  return normalizeDecoded(decodeEventScVal(value));
}

function normalizeContractEvent(
  event: xdr.ContractEvent,
  inSuccessfulContractCall?: boolean,
): TxStatusEvent {
  const rawContractId = event.contractId?.value;
  const body = event.body.v0;
  return {
    type: event.type.name,
    contractId:
      rawContractId && rawContractId.length === 32
        ? StrKey.encodeContract(Buffer.from(rawContractId))
        : null,
    ...(inSuccessfulContractCall !== undefined ? { inSuccessfulContractCall } : {}),
    topics: body.topics.map((topic) => decodeScVal(topic)),
    data: decodeScVal(body.data),
  };
}

function countKeysByType(keys: xdr.LedgerKey[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const key of keys) {
    const category = classifyLedgerKey(key);
    counts[category] = (counts[category] ?? 0) + 1;
  }
  return counts;
}

/** Reads the Soroban footprint counts from a transaction envelope, if present. */
function summarizeFootprint(
  envelope: xdr.TransactionEnvelope | undefined,
): TxFootprintSummary | null {
  if (!envelope) {
    return null;
  }
  const tx =
    envelope.type === 'envelopeTypeTxFeeBump'
      ? envelope.feeBump.tx.innerTx.v1.tx
      : envelope.type === 'envelopeTypeTx'
        ? envelope.v1.tx
        : undefined;
  if (!tx || tx.ext.type !== 'sorobanData') {
    return null;
  }
  const footprint = tx.ext.sorobanData.resources.footprint;
  return {
    readOnly: footprint.readOnly.length,
    readWrite: footprint.readWrite.length,
    readOnlyByType: countKeysByType(footprint.readOnly),
    readWriteByType: countKeysByType(footprint.readWrite),
  };
}

function collectLedgerChanges(meta: xdr.TransactionMeta | undefined): xdr.LedgerEntryChange[] {
  if (!meta) {
    return [];
  }
  switch (meta.type) {
    case 'operations':
      return meta.operations.flatMap((operation) => operation.changes);
    case 'v1':
      return [
        ...meta.v1.txChanges,
        ...meta.v1.operations.flatMap((operation) => operation.changes),
      ];
    case 'v2':
      return [
        ...meta.v2.txChangesBefore,
        ...meta.v2.operations.flatMap((operation) => operation.changes),
        ...meta.v2.txChangesAfter,
      ];
    case 'v3':
      return [
        ...meta.v3.txChangesBefore,
        ...meta.v3.operations.flatMap((operation) => operation.changes),
        ...meta.v3.txChangesAfter,
      ];
    case 'v4':
      return [
        ...meta.v4.txChangesBefore,
        ...meta.v4.operations.flatMap((operation) => operation.changes),
        ...meta.v4.txChangesAfter,
      ];
  }
}

function summarizeLedgerChanges(meta: xdr.TransactionMeta | undefined): TxLedgerChanges {
  const summary: TxLedgerChanges = {
    total: 0,
    created: 0,
    updated: 0,
    removed: 0,
    state: 0,
    restored: 0,
  };
  for (const change of collectLedgerChanges(meta)) {
    summary.total += 1;
    if (change.type === 'ledgerEntryCreated') summary.created += 1;
    else if (change.type === 'ledgerEntryUpdated') summary.updated += 1;
    else if (change.type === 'ledgerEntryRemoved') summary.removed += 1;
    else if (change.type === 'ledgerEntryState') summary.state += 1;
    else summary.restored += 1;
  }
  return summary;
}

/** Normalizes a getTransaction response into a decoded, BigInt-safe summary. */
export function normalizeTxStatus(
  response: rpc.Api.GetTransactionResponse,
  network: string,
  attempts: number,
  timedOut: boolean,
): SorobanTxStatusResult {
  const found = response.status !== rpc.Api.GetTransactionStatus.NOT_FOUND ? response : undefined;
  const diagnosticEvents = found
    ? extractDiagnosticEventsFromMeta(found.resultMetaXdr).map((event) =>
        normalizeContractEvent(event.event, event.inSuccessfulContractCall),
      )
    : [];
  const contractEvents = found
    ? found.events.contractEventsXdr.flatMap((operationEvents) =>
        operationEvents.map((event) => normalizeContractEvent(event)),
      )
    : [];

  return {
    txHash: response.txHash,
    network,
    status: response.status,
    attempts,
    timedOut,
    latestLedger: response.latestLedger,
    ledger: found ? found.ledger : null,
    createdAt: found ? found.createdAt : null,
    applicationOrder: found ? found.applicationOrder : null,
    feeBump: found ? found.feeBump : null,
    returnValue:
      found && response.status === rpc.Api.GetTransactionStatus.SUCCESS
        ? decodeScVal(response.returnValue)
        : null,
    diagnosticEvents,
    contractEvents,
    footprint: found ? summarizeFootprint(found.envelopeXdr) : null,
    ledgerChanges: summarizeLedgerChanges(found?.resultMetaXdr),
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

function formatEventLine(event: TxStatusEvent): string {
  const topics = event.topics.map((topic) => formatInlineValue(topic)).join(', ');
  const contract = event.contractId ? ` [${event.contractId}]` : '';
  return `  [${event.type}]${contract} (${topics}) => ${formatInlineValue(event.data)}`;
}

/** Formats a transaction status result as a structured human summary. */
export function formatTxStatusSummary(result: SorobanTxStatusResult): string {
  const icon = result.status === 'SUCCESS' ? '✅' : '❌';
  const lines = [
    `${icon} Transaction ${result.txHash}`,
    `Status: ${result.status} on ${result.network} (latest ledger ${result.latestLedger})`,
  ];
  if (result.timedOut) {
    lines.push(`Watch timed out after ${result.attempts} attempt(s) with no terminal status.`);
  }
  if (result.ledger !== null) {
    lines.push(
      `Ledger: ${result.ledger}, application order ${result.applicationOrder}, fee bump ${result.feeBump ? 'yes' : 'no'}`,
    );
  }
  if (result.createdAt !== null) {
    lines.push(`Created at: ${new Date(result.createdAt * 1000).toISOString()}`);
  }
  if (result.returnValue !== null) {
    lines.push(`Return value: ${formatInlineValue(result.returnValue)}`);
  }
  lines.push(`Diagnostic events: ${result.diagnosticEvents.length}`);
  for (const event of result.diagnosticEvents) {
    lines.push(formatEventLine(event));
  }
  lines.push(`Contract events: ${result.contractEvents.length}`);
  for (const event of result.contractEvents) {
    lines.push(formatEventLine(event));
  }
  if (result.footprint) {
    lines.push(
      `Footprint: read-only ${result.footprint.readOnly}, read-write ${result.footprint.readWrite}`,
    );
  }
  const changes = result.ledgerChanges;
  lines.push(
    `Ledger footprint changes: ${changes.total} ledger change(s) ` +
      `(created ${changes.created}, updated ${changes.updated}, removed ${changes.removed}, state ${changes.state}, restored ${changes.restored})`,
  );
  return lines.join('\n');
}

export interface TxPollOptions {
  watch: boolean;
  pollIntervalMs: number;
  maxAttempts: number;
}

export interface TxPollOutcome {
  response: rpc.Api.GetTransactionResponse;
  attempts: number;
  timedOut: boolean;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

/**
 * Looks a transaction up once, or polls with --watch until it reaches a
 * terminal status or the attempt budget runs out.
 */
export async function pollTxStatus(
  server: Pick<rpc.Server, 'getTransaction'>,
  txHash: string,
  options: TxPollOptions,
): Promise<TxPollOutcome> {
  const limit = options.watch ? options.maxAttempts : 1;
  for (let attempt = 1; attempt <= limit; attempt++) {
    const response = await server.getTransaction(txHash);
    if (response.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) {
      return { response, attempts: attempt, timedOut: false };
    }
    if (attempt < limit) {
      await delay(options.pollIntervalMs);
    } else {
      return { response, attempts: attempt, timedOut: options.watch };
    }
  }
  throw new Error('unreachable');
}

interface SorobanTxStatusOptions {
  watch?: boolean;
  pollInterval?: string;
  maxAttempts?: string;
  network: string;
  rpcUrl?: string;
  json?: boolean;
}

export const sorobanTxStatusCommand = new Command('soroban-tx-status')
  .description('Poll and decode a Soroban RPC transaction receipt by hash')
  .argument('<txHash>', 'Transaction hash (64-character hex string)')
  .option('--watch', 'Poll until the transaction reaches a terminal status')
  .option('--poll-interval <ms>', 'Milliseconds between polls in watch mode')
  .option('--max-attempts <n>', 'Maximum poll attempts in watch mode')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option('--json', 'Output the transaction summary as JSON with BigInt-safe formatting')
  .action(async (txHash: string, options: SorobanTxStatusOptions, command: Command) => {
    try {
      if (!isValidTxHash(txHash)) {
        const message = redactSecrets(
          `❌ Invalid transaction hash: "${txHash}". Expected a 64-character hex string.`,
        );
        if (options.json) {
          errorSafe(JSON.stringify({ error: message, hint: [] }));
        } else {
          errorSafe(message);
        }
        process.exitCode = 1;
        return;
      }

      const pollIntervalMs =
        options.pollInterval !== undefined
          ? parsePositiveIntegerOption(options.pollInterval, '--poll-interval')
          : DEFAULT_TX_POLL_INTERVAL_MS;
      const maxAttempts =
        options.maxAttempts !== undefined
          ? parsePositiveIntegerOption(options.maxAttempts, '--max-attempts')
          : DEFAULT_TX_MAX_ATTEMPTS;

      const savedConfig = readConfig();
      const isCliNetwork = command.getOptionValueSource('network') === 'cli';
      const targetNetwork = isCliNetwork
        ? options.network
        : savedConfig.network || options.network || 'testnet';
      const netConfig = resolveNetwork(targetNetwork);
      const rpcUrl =
        options.rpcUrl || savedEndpoint(savedConfig, netConfig, 'rpcUrl') || netConfig.rpcUrl;

      const server = new rpc.Server(rpcUrl);
      const outcome = await pollTxStatus(server, txHash.toLowerCase(), {
        watch: options.watch === true,
        pollIntervalMs,
        maxAttempts,
      });
      const result = normalizeTxStatus(
        outcome.response,
        netConfig.name,
        outcome.attempts,
        outcome.timedOut,
      );

      if (options.json) {
        console.log(serializeJsonValue(result));
      } else {
        console.log(formatTxStatusSummary(result));
      }
      if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
        process.exitCode = 1;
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
