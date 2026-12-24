import { Command } from 'commander';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, resolve as resolvePath } from 'path';
import { Horizon, StrKey } from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { resolveNetwork } from '../network.js';
import { errorSafe, logSafe } from '../utils/logger.js';
import { redactSecrets } from '../security/redact.js';

/** Horizon operation types that move value into or out of an account. */
export const PAYMENT_OPERATION_TYPES = [
  'payment',
  'create_account',
  'path_payment_strict_send',
  'path_payment_strict_receive',
] as const;

export const DEFAULT_RECONNECT_BASE_MS = 1000;
export const MAX_RECONNECT_DELAY_MS = 30_000;

export type PaymentDirection = 'in' | 'out' | 'all';

/** A payment flattened to the fields this command filters and prints on. */
export interface PaymentSummary {
  id: string;
  pagingToken: string;
  type: string;
  createdAt: string;
  from: string;
  to: string;
  amount: string;
  assetCode: string;
  assetIssuer: string | null;
  direction: Exclude<PaymentDirection, 'all'> | 'unknown';
  transactionHash: string;
}

type HorizonPaymentRecord = Record<string, unknown>;

export type CreateHorizonServer = (horizonUrl: string) => Horizon.Server;

const defaultCreateServer: CreateHorizonServer = (horizonUrl) => new Horizon.Server(horizonUrl);

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * Flatten a Horizon payment record.
 *
 * `create_account` names its participants `funder`/`account` rather than
 * `from`/`to`, and reports `starting_balance` rather than `amount`, so it is
 * mapped onto the common shape instead of being treated as a special case by
 * every caller downstream.
 */
export function normalizePayment(record: HorizonPaymentRecord, account: string): PaymentSummary {
  const type = asString(record.type);
  const isCreateAccount = type === 'create_account';

  const from = isCreateAccount ? asString(record.funder) : asString(record.from);
  const to = isCreateAccount ? asString(record.account) : asString(record.to);
  const amount = isCreateAccount ? asString(record.starting_balance) : asString(record.amount);

  const assetType = asString(record.asset_type);
  const assetCode = assetType === 'native' || isCreateAccount ? 'XLM' : asString(record.asset_code);

  let direction: PaymentSummary['direction'] = 'unknown';
  if (to === account) direction = 'in';
  else if (from === account) direction = 'out';

  return {
    id: asString(record.id),
    pagingToken: asString(record.paging_token),
    type,
    createdAt: asString(record.created_at),
    from,
    to,
    amount,
    assetCode,
    assetIssuer:
      assetType === 'native' || isCreateAccount ? null : asString(record.asset_issuer) || null,
    direction,
    transactionHash: asString(record.transaction_hash),
  };
}

export interface PaymentFilters {
  direction: PaymentDirection;
  assetCode?: string;
}

/**
 * Whether a payment passes the user's filters.
 *
 * A payment that matches neither side of the account (`direction: 'unknown'`)
 * is only emitted when no direction filter is in force, so `--direction in`
 * can never surface something that is not incoming.
 */
export function matchesFilters(payment: PaymentSummary, filters: PaymentFilters): boolean {
  if (filters.direction !== 'all' && payment.direction !== filters.direction) return false;
  if (filters.assetCode && payment.assetCode.toUpperCase() !== filters.assetCode.toUpperCase()) {
    return false;
  }
  return true;
}

/** Render a payment as one aligned line. */
export function formatPaymentLine(payment: PaymentSummary): string {
  const arrow = payment.direction === 'in' ? '←' : payment.direction === 'out' ? '→' : '·';
  const counterparty = payment.direction === 'in' ? payment.from : payment.to;
  return (
    `${payment.createdAt || '-'}  ${arrow} ${payment.amount || '0'} ${payment.assetCode}  ` +
    `${counterparty || '-'}  (${payment.type})`
  );
}

/** Read a cursor previously saved by `--save-cursor`, if the file exists. */
export function readCursorFile(filePath: string): string | undefined {
  const target = resolvePath(filePath);
  if (!existsSync(target)) return undefined;
  const contents = readFileSync(target, 'utf8').trim();
  return contents.length > 0 ? contents : undefined;
}

/**
 * Persist the last processed paging token.
 *
 * Written after the payment has been emitted, never before: a crash between
 * the two must re-deliver that payment rather than skip it.
 */
export function writeCursorFile(filePath: string, cursor: string): void {
  const target = resolvePath(filePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${cursor}\n`, 'utf8');
}

/** Exponential backoff, capped so a long outage still retries promptly. */
export function reconnectDelayMs(attempt: number, baseMs = DEFAULT_RECONNECT_BASE_MS): number {
  const delay = baseMs * 2 ** Math.max(0, attempt - 1);
  return Math.min(delay, MAX_RECONNECT_DELAY_MS);
}

export interface StreamPaymentsOptions {
  account: string;
  network?: string;
  cursor?: string;
  direction?: PaymentDirection;
  assetCode?: string;
  maxEvents?: number;
  saveCursorPath?: string;
  signal?: AbortSignal;
  createServer?: CreateHorizonServer;
  /** Injected so tests do not wait out real backoff delays. */
  sleep?: (ms: number) => Promise<void>;
  onPayment?: (payment: PaymentSummary) => void;
  onReconnect?: (attempt: number, delayMs: number) => void;
  networkFromCli?: boolean;
}

function resolveHorizonUrl(optionNetwork: string | undefined, fromCli: boolean): string {
  const savedConfig = readConfig();
  const targetNetwork = fromCli
    ? (optionNetwork ?? 'testnet')
    : savedConfig.network || optionNetwork || 'testnet';
  return savedConfig.horizonUrl || resolveNetwork(targetNetwork).horizonUrl;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

/**
 * Tail payments for an account, reconnecting across transient SSE drops.
 *
 * Resolves with the number of payments emitted. Horizon's SSE stream ends on
 * any network hiccup, so a dropped connection is reopened from the last
 * processed paging token rather than from `now` — resuming from `now` would
 * silently lose every payment that landed during the gap. Tokens already seen
 * are dropped, because resuming from a token Horizon treats as inclusive
 * would otherwise re-deliver it.
 */
export async function streamPayments(options: StreamPaymentsOptions): Promise<number> {
  const horizonUrl = resolveHorizonUrl(options.network, options.networkFromCli ?? true);
  const server = (options.createServer ?? defaultCreateServer)(horizonUrl);
  const sleep = options.sleep ?? defaultSleep;
  const filters: PaymentFilters = {
    direction: options.direction ?? 'all',
    ...(options.assetCode ? { assetCode: options.assetCode } : {}),
  };

  let cursor =
    options.cursor ??
    (options.saveCursorPath ? readCursorFile(options.saveCursorPath) : undefined) ??
    'now';
  let emitted = 0;
  let attempt = 0;
  const seenTokens = new Set<string>();

  while (!options.signal?.aborted) {
    const outcome = await new Promise<'done' | 'retry'>((resolveOnce) => {
      let settled = false;
      const handle: { close?: () => void } = {};

      const finish = (result: 'done' | 'retry'): void => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener('abort', onAbort);
        try {
          handle.close?.();
        } catch {
          // Closing an already-dead stream must not mask the outcome.
        }
        resolveOnce(result);
      };

      function onAbort(): void {
        finish('done');
      }
      options.signal?.addEventListener('abort', onAbort, { once: true });

      handle.close = server
        .payments()
        .forAccount(options.account)
        .cursor(cursor)
        .stream({
          onmessage: (raw: unknown) => {
            if (settled) return;
            attempt = 0;
            const payment = normalizePayment(raw as HorizonPaymentRecord, options.account);

            if (payment.pagingToken) {
              if (seenTokens.has(payment.pagingToken)) return;
              seenTokens.add(payment.pagingToken);
              cursor = payment.pagingToken;
            }

            if (!matchesFilters(payment, filters)) return;

            emitted += 1;
            options.onPayment?.(payment);

            // Saved only after delivery, so a crash re-delivers rather than skips.
            if (options.saveCursorPath && payment.pagingToken) {
              writeCursorFile(options.saveCursorPath, payment.pagingToken);
            }

            if (options.maxEvents !== undefined && emitted >= options.maxEvents) finish('done');
          },
          onerror: () => {
            finish('retry');
          },
        });
    });

    if (outcome === 'done') break;
    if (options.signal?.aborted) break;
    if (options.maxEvents !== undefined && emitted >= options.maxEvents) break;

    attempt += 1;
    const delay = reconnectDelayMs(attempt);
    options.onReconnect?.(attempt, delay);
    await sleep(delay);
  }

  return emitted;
}

function reportError(error: unknown, asJson: boolean | undefined): void {
  const message = redactSecrets(error instanceof Error ? error.message : String(error));
  if (asJson) errorSafe(JSON.stringify({ error: message }));
  else errorSafe(`❌ ${message}`);
  process.exitCode = 1;
}

/** Parse a positive integer CLI option, rejecting anything else. */
export function parseCountOption(value: string, flag: string): number {
  if (!/^\d+$/.test(value.trim())) {
    throw new Error(`Invalid ${flag} value: "${value}". Expected a positive integer.`);
  }
  const parsed = Number(value.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid ${flag} value: "${value}". Expected a positive integer.`);
  }
  return parsed;
}

export function parseDirection(value: string): PaymentDirection {
  const lower = value.trim().toLowerCase();
  if (lower === 'in' || lower === 'out' || lower === 'all') return lower;
  throw new Error(`Invalid --direction value: "${value}". Expected "in", "out", or "all".`);
}

export const streamCommand = new Command('stream').description(
  'Tail live Stellar and Soroban activity from the terminal',
);

streamCommand
  .command('payments')
  .argument('<publicKey>', 'Account to monitor (G...)')
  .description('Stream payments to and from an account via Horizon SSE')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--cursor <now|token>', 'Paging token to resume from, or "now"')
  .option('--asset <CODE>', 'Only show payments of this asset code')
  .option('--direction <in|out|all>', 'Only show incoming, outgoing, or all payments', 'all')
  .option('--max-events <n>', 'Stop after this many payments')
  .option('--save-cursor <file>', 'Persist the last paging token to this file')
  .option('--json', 'Emit one JSON object per payment (NDJSON)')
  .action(
    async (
      publicKey: string,
      options: {
        network?: string;
        cursor?: string;
        asset?: string;
        direction?: string;
        maxEvents?: string;
        saveCursor?: string;
        json?: boolean;
      },
      command: Command,
    ) => {
      const controller = new AbortController();
      const onSigint = (): void => controller.abort();
      process.once('SIGINT', onSigint);

      try {
        if (!StrKey.isValidEd25519PublicKey(publicKey)) {
          throw new Error(`Invalid Stellar public key: "${publicKey}".`);
        }
        const direction = parseDirection(options.direction ?? 'all');
        const maxEvents =
          options.maxEvents === undefined
            ? undefined
            : parseCountOption(options.maxEvents, '--max-events');

        const count = await streamPayments({
          account: publicKey,
          network: options.network,
          networkFromCli: command.getOptionValueSource('network') === 'cli',
          ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
          ...(options.asset !== undefined ? { assetCode: options.asset } : {}),
          direction,
          ...(maxEvents !== undefined ? { maxEvents } : {}),
          ...(options.saveCursor !== undefined ? { saveCursorPath: options.saveCursor } : {}),
          signal: controller.signal,
          onPayment: (payment) => {
            logSafe(options.json ? JSON.stringify(payment) : formatPaymentLine(payment));
          },
          onReconnect: (attempt, delayMs) => {
            if (!options.json) {
              errorSafe(`⚠️  Stream dropped; reconnecting in ${delayMs}ms (attempt ${attempt}).`);
            }
          },
        });

        if (!options.json) logSafe(`\nStopped after ${count} payment(s).`);
      } catch (error) {
        reportError(error, options.json);
      } finally {
        process.removeListener('SIGINT', onSigint);
      }
    },
  );
