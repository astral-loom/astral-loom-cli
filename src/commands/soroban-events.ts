import { Command } from 'commander';
import Table from 'cli-table3';
import { StrKey, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { resolveNetwork, savedEndpoint } from '../network.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';

export const DEFAULT_EVENTS_START_LEDGER = 1;
export const MAX_EVENTS_LIMIT = 10000;

export interface SorobanEvent {
  id: string;
  ledger: number;
  ledgerClosedAt: string;
  contractId: string | null;
  type: string;
  txHash: string;
  transactionIndex: number;
  operationIndex: number;
  topics: unknown[];
  value: unknown;
}

export interface SorobanEventsResult {
  network: string;
  startLedger: number;
  latestLedger: number;
  cursor: string;
  count: number;
  events: SorobanEvent[];
}

/** JSON serializer that converts BigInt values to strings and bytes to hex. */
export function serializeJsonValue(value: unknown, indent = 2): string {
  return JSON.stringify(
    value,
    (_key, val: unknown) => {
      if (typeof val === 'bigint') {
        return val.toString();
      }
      if (val instanceof Uint8Array || Buffer.isBuffer(val)) {
        return Buffer.from(val).toString('hex');
      }
      return val;
    },
    indent,
  );
}

/** Decodes an ScVal with scValToNative, falling back to base64 XDR on failure. */
export function decodeEventScVal(value: xdr.ScVal | undefined): unknown {
  if (!value) {
    return null;
  }
  try {
    return scValToNative(value);
  } catch {
    return value.toXDR('base64');
  }
}

function resolveEventContractId(rawContractId: unknown): string | null {
  if (!rawContractId) {
    return null;
  }
  if (typeof rawContractId === 'string') {
    return rawContractId;
  }
  if (
    typeof rawContractId === 'object' &&
    typeof (rawContractId as { contractId?: unknown }).contractId === 'function'
  ) {
    return (rawContractId as { contractId(): string }).contractId();
  }
  return null;
}

/** Normalizes an RPC event response into decoded, BigInt-safe JSON data. */
export function normalizeEvent(raw: rpc.Api.EventResponse): SorobanEvent {
  const contractId = resolveEventContractId(raw.contractId);
  const rawTopics = Array.isArray(raw.topic) ? raw.topic : [];
  return {
    id: raw.id,
    ledger: raw.ledger,
    ledgerClosedAt: raw.ledgerClosedAt,
    contractId,
    type: raw.type,
    txHash: raw.txHash,
    transactionIndex: raw.transactionIndex,
    operationIndex: raw.operationIndex,
    topics: rawTopics.map((topic: xdr.ScVal) => decodeEventScVal(topic)),
    value: decodeEventScVal(raw.value),
  };
}

function formatInlineValue(value: unknown): string {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return `0x${Buffer.from(value).toString('hex')}`;
  }
  if (typeof value === 'string') {
    return value;
  }
  return serializeJsonValue(value, 0);
}

/** Formats normalized events as a cli-table3 table. */
export function formatEventsTable(result: SorobanEventsResult): string {
  const table = new Table({
    head: ['Ledger', 'Type', 'Contract', 'Topics', 'Value'],
    style: { head: ['cyan'] },
  });
  for (const event of result.events) {
    table.push([
      String(event.ledger),
      event.type,
      event.contractId ?? '-',
      event.topics.map((topic) => formatInlineValue(topic)).join(', '),
      formatInlineValue(event.value),
    ]);
  }
  return table.toString();
}

/** Parses a positive integer CLI option, throwing on invalid values. */
export function parsePositiveIntegerOption(value: string, flag: string, max?: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${flag} must be a positive integer, got "${value}"`);
  }
  if (max !== undefined && parsed > max) {
    throw new Error(`${flag} cannot exceed ${max}, got "${value}"`);
  }
  return parsed;
}

interface SorobanEventsOptions {
  network: string;
  rpcUrl?: string;
  contract?: string;
  startLedger?: string;
  limit?: string;
  json?: boolean;
}

export const sorobanEventsCommand = new Command('soroban-events')
  .description('Inspect emitted Soroban contract events from a Stellar RPC endpoint')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option('--contract <contractId>', 'Filter events by contract ID (C...)')
  .option('--start-ledger <number>', 'Ledger sequence to start scanning from')
  .option('--limit <number>', 'Maximum number of events to return (1-10000)')
  .option('--json', 'Output events as JSON with BigInt-safe formatting')
  .action(async (options: SorobanEventsOptions, command: Command) => {
    try {
      if (options.contract && !StrKey.isValidContract(options.contract)) {
        const message = redactSecrets(`❌ Invalid Soroban contract ID: "${options.contract}"`);
        if (options.json) {
          errorSafe(JSON.stringify({ error: message, hint: [] }));
        } else {
          errorSafe(message);
        }
        process.exitCode = 1;
        return;
      }

      const startLedger =
        options.startLedger !== undefined
          ? parsePositiveIntegerOption(options.startLedger, '--start-ledger')
          : DEFAULT_EVENTS_START_LEDGER;
      const limit =
        options.limit !== undefined
          ? parsePositiveIntegerOption(options.limit, '--limit', MAX_EVENTS_LIMIT)
          : undefined;

      const savedConfig = readConfig();
      const isCliNetwork = command.getOptionValueSource('network') === 'cli';
      const targetNetwork = isCliNetwork
        ? options.network
        : savedConfig.network || options.network || 'testnet';
      const netConfig = resolveNetwork(targetNetwork);
      const rpcUrl =
        options.rpcUrl || savedEndpoint(savedConfig, netConfig, 'rpcUrl') || netConfig.rpcUrl;

      const server = new rpc.Server(rpcUrl);
      const request: rpc.Api.GetEventsRequest = {
        filters: [
          {
            type: 'contract',
            ...(options.contract ? { contractIds: [options.contract] } : {}),
          },
        ],
        startLedger,
        ...(limit !== undefined ? { limit } : {}),
      };
      const response = await server.getEvents(request);
      const events = (response.events ?? []).map((event) => normalizeEvent(event));
      const result: SorobanEventsResult = {
        network: netConfig.name,
        startLedger,
        latestLedger: response.latestLedger,
        cursor: response.cursor,
        count: events.length,
        events,
      };

      if (options.json) {
        console.log(serializeJsonValue(result));
      } else {
        console.log(formatEventsTable(result));
        console.log(
          `Found ${result.count} event(s) from ledger ${startLedger} on ${netConfig.name} (latest ledger ${result.latestLedger}).`,
        );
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
