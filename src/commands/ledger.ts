import { Command } from 'commander';
import Table from 'cli-table3';
import { Horizon } from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { resolveNetwork, savedEndpoint } from '../network.js';
import { errorSafe, logSafe } from '../utils/logger.js';
import { redactSecrets } from '../security/redact.js';

/** Horizon ledger fields this command reports, normalised away from snake_case. */
export interface LedgerSummary {
  sequence: number;
  hash: string;
  closedAt: string;
  successfulTransactionCount: number;
  failedTransactionCount: number;
  operationCount: number;
  protocolVersion: number;
  baseFeeInStroops: number;
  baseReserveInStroops: number;
}

/** The shape Horizon returns for a ledger, narrowed to the fields used here. */
type HorizonLedgerRecord = Partial<Horizon.ServerApi.LedgerRecord> & {
  sequence?: number;
  hash?: string;
  closed_at?: string;
};

/**
 * Factory for the Horizon client, injectable so tests never open a socket.
 */
export type CreateHorizonServer = (horizonUrl: string) => Horizon.Server;

const defaultCreateServer: CreateHorizonServer = (horizonUrl) => new Horizon.Server(horizonUrl);

function toFiniteNumber(value: unknown): number {
  const parsed = typeof value === 'string' ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Normalise a Horizon ledger record.
 *
 * Horizon reports the fee and reserve as stroop integers but has used both
 * numeric and string encodings across versions, so every numeric field is
 * coerced rather than trusted.
 */
export function normalizeLedger(record: HorizonLedgerRecord): LedgerSummary {
  return {
    sequence: toFiniteNumber(record.sequence),
    hash: typeof record.hash === 'string' ? record.hash : '',
    closedAt: typeof record.closed_at === 'string' ? record.closed_at : '',
    successfulTransactionCount: toFiniteNumber(record.successful_transaction_count),
    failedTransactionCount: toFiniteNumber(record.failed_transaction_count),
    operationCount: toFiniteNumber(record.operation_count),
    protocolVersion: toFiniteNumber(record.protocol_version),
    baseFeeInStroops: toFiniteNumber(record.base_fee_in_stroops),
    baseReserveInStroops: toFiniteNumber(record.base_reserve_in_stroops),
  };
}

/** Render one ledger as a two-column table. */
export function formatLedgerTable(ledger: LedgerSummary): string {
  const table = new Table({ style: { head: ['cyan'] } });
  table.push(
    { Sequence: String(ledger.sequence) },
    { Hash: ledger.hash || '-' },
    { 'Closed at': ledger.closedAt || '-' },
    {
      'Transactions (ok/failed)': `${ledger.successfulTransactionCount}/${ledger.failedTransactionCount}`,
    },
    { Operations: String(ledger.operationCount) },
    { 'Protocol version': String(ledger.protocolVersion) },
    { 'Base fee (stroops)': String(ledger.baseFeeInStroops) },
    { 'Base reserve (stroops)': String(ledger.baseReserveInStroops) },
  );
  return table.toString();
}

/** One NDJSON line per ledger, so `watch` output pipes into `jq` unchanged. */
export function formatLedgerLine(ledger: LedgerSummary): string {
  return (
    `#${ledger.sequence}  ${ledger.closedAt || '-'}  ` +
    `tx ${ledger.successfulTransactionCount}/${ledger.failedTransactionCount}  ` +
    `ops ${ledger.operationCount}  protocol ${ledger.protocolVersion}`
  );
}

/**
 * Parse a ledger sequence argument.
 *
 * Ledger sequences are positive integers; anything else is a user error that
 * must fail loudly rather than be coerced into a Horizon request.
 */
export function parseLedgerSequence(value: string): number {
  if (!/^\d+$/.test(value.trim())) {
    throw new Error(`Invalid ledger sequence: "${value}". Expected a positive integer.`);
  }
  const parsed = Number(value.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid ledger sequence: "${value}". Expected a positive integer.`);
  }
  return parsed;
}

function resolveHorizonUrl(
  optionNetwork: string | undefined,
  fromCli: boolean,
): {
  horizonUrl: string;
  networkName: string;
} {
  const savedConfig = readConfig();
  const targetNetwork = fromCli
    ? (optionNetwork ?? 'testnet')
    : savedConfig.network || optionNetwork || 'testnet';
  const netConfig = resolveNetwork(targetNetwork);
  return {
    horizonUrl: savedEndpoint(savedConfig, netConfig, 'horizonUrl') || netConfig.horizonUrl,
    networkName: netConfig.name,
  };
}

function reportError(error: unknown, asJson: boolean | undefined): void {
  const message = redactSecrets(error instanceof Error ? error.message : String(error));
  if (asJson) {
    errorSafe(JSON.stringify({ error: message }));
  } else {
    errorSafe(`❌ ${message}`);
  }
  process.exitCode = 1;
}

export interface LedgerInfoOptions {
  network?: string;
  json?: boolean;
  createServer?: CreateHorizonServer;
}

/**
 * Fetch one ledger, or the latest when no sequence is given.
 *
 * The latest ledger is read as the first record of a descending page rather
 * than a dedicated endpoint, because Horizon exposes no "latest ledger" route.
 */
export async function fetchLedger(
  sequence: number | undefined,
  options: LedgerInfoOptions,
  fromCli: boolean,
): Promise<LedgerSummary> {
  const { horizonUrl } = resolveHorizonUrl(options.network, fromCli);
  const server = (options.createServer ?? defaultCreateServer)(horizonUrl);

  if (sequence !== undefined) {
    const record = (await server.ledgers().ledger(sequence).call()) as HorizonLedgerRecord;
    return normalizeLedger(record);
  }

  const page = await server.ledgers().order('desc').limit(1).call();
  const latest = page.records?.[0] as HorizonLedgerRecord | undefined;
  if (!latest) {
    throw new Error('Horizon returned no ledgers.');
  }
  return normalizeLedger(latest);
}

export interface WatchLedgersOptions extends LedgerInfoOptions {
  maxLedgers?: number;
  /** Aborts the stream; the command wires this to SIGINT. */
  signal?: AbortSignal;
  onLedger?: (ledger: LedgerSummary) => void;
}

/**
 * Tail ledger closes until `maxLedgers` is reached or the signal aborts.
 *
 * Resolves with the number of ledgers emitted. The Horizon stream handle is
 * always closed, including on abort and on error, so a `SIGINT` cannot leave
 * the EventSource holding the process open.
 */
export async function watchLedgers(options: WatchLedgersOptions): Promise<number> {
  const { horizonUrl } = resolveHorizonUrl(options.network, true);
  const server = (options.createServer ?? defaultCreateServer)(horizonUrl);
  const max = options.maxLedgers;

  return new Promise<number>((resolve, reject) => {
    let seen = 0;
    let settled = false;
    // Held indirectly: `finish` closes over it but the handle only exists
    // once `stream()` has returned, which is after `finish` is defined.
    const handle: { close?: () => void } = {};

    const finish = (error?: unknown): void => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener('abort', onAbort);
      try {
        handle.close?.();
      } catch {
        // A stream that is already closed must not mask the real outcome.
      }
      if (error) reject(error instanceof Error ? error : new Error(String(error)));
      else resolve(seen);
    };

    function onAbort(): void {
      finish();
    }

    if (options.signal?.aborted) {
      resolve(0);
      return;
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });

    handle.close = server
      .ledgers()
      .cursor('now')
      .stream({
        onmessage: (record: unknown) => {
          if (settled) return;
          const ledger = normalizeLedger(record as HorizonLedgerRecord);
          seen += 1;
          options.onLedger?.(ledger);
          if (max !== undefined && seen >= max) finish();
        },
        onerror: (error: unknown) => {
          finish(error instanceof Error ? error : new Error('Horizon ledger stream failed.'));
        },
      });
  });
}

export const ledgerCommand = new Command('ledger').description(
  'Inspect ledger metrics or tail live ledger closes from Horizon',
);

ledgerCommand
  .command('info')
  .argument('[sequence]', 'Ledger sequence to inspect (defaults to the latest ledger)')
  .description('Show metrics for a single ledger')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--json', 'Output the ledger as JSON')
  .action(async (sequence: string | undefined, options: LedgerInfoOptions, command: Command) => {
    try {
      const parsed = sequence === undefined ? undefined : parseLedgerSequence(sequence);
      const fromCli = command.getOptionValueSource('network') === 'cli';
      const ledger = await fetchLedger(parsed, options, fromCli);
      if (options.json) {
        logSafe(JSON.stringify(ledger, null, 2));
      } else {
        logSafe(formatLedgerTable(ledger));
      }
    } catch (error) {
      reportError(error, options.json);
    }
  });

ledgerCommand
  .command('watch')
  .description('Stream ledgers as they close, until interrupted')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--max-ledgers <n>', 'Stop after this many ledgers')
  .option('--json', 'Emit one JSON object per ledger (NDJSON)')
  .action(async (options: { network?: string; maxLedgers?: string; json?: boolean }) => {
    const controller = new AbortController();
    const onSigint = (): void => controller.abort();
    process.once('SIGINT', onSigint);

    try {
      const maxLedgers =
        options.maxLedgers === undefined ? undefined : parseLedgerSequence(options.maxLedgers);

      const count = await watchLedgers({
        network: options.network,
        maxLedgers,
        signal: controller.signal,
        onLedger: (ledger) => {
          logSafe(options.json ? JSON.stringify(ledger) : formatLedgerLine(ledger));
        },
      });

      if (!options.json) {
        logSafe(`\nStopped after ${count} ledger(s).`);
      }
    } catch (error) {
      reportError(error, options.json);
    } finally {
      process.removeListener('SIGINT', onSigint);
    }
  });
