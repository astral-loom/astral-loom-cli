/**
 * Handler for `loom account watch-balance` (#90).
 *
 * Polls Horizon for one account and reports what changed between two polls.
 * All amounts are compared as `bigint` stroops, so a delta is exact.
 */
import type { Command } from 'commander';
import { NotFoundError, StrKey, type Horizon } from '@stellar/stellar-sdk';
import { readConfig } from '../commands/config.js';
import { resolveAddressOrAlias } from '../config/aliases.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { CliError, ExitCode, errorMessage, handleCommandError } from '../exit-codes.js';
import { createHorizonServer } from '../network-clients.js';
import { resolveNetwork } from '../network.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { validateEndpointUrl } from '../security/url-guard.js';
import { formatStroopsToAmount, parseAmountToStroops } from '../utils/amount.js';
import { errorSafe } from '../utils/logger.js';
import { BASE_RESERVE_STROOPS } from './account.js';

export const MIN_WATCH_INTERVAL_MS = 1000;
/** Node clamps longer timers to 1 ms, which would turn a slow watch into a busy loop. */
const MAX_WATCH_INTERVAL_MS = 2_147_483_647;

export interface WatchBalanceOptions {
  network: string;
  horizonUrl?: string;
  allowHttp?: boolean;
  interval: string;
  maxUpdates?: string;
  json?: boolean;
}

export interface BalanceSnapshot {
  /** Balance in stroops by asset id: `XLM`, `CODE:ISSUER` or `pool:<id>`. */
  balances: Map<string, bigint>;
  /** Minimum XLM balance the account must keep, in stroops. */
  reserve: bigint;
}

export type BalanceChangeKind = 'increase' | 'decrease' | 'added' | 'removed' | 'reserve';

export interface BalanceChange {
  change: BalanceChangeKind;
  asset: string;
  /** `null` when the trustline did not exist before. */
  previous: string | null;
  /** `null` when the trustline no longer exists. */
  current: string | null;
  /** Signed difference with 7 decimals, e.g. `+10.0000000`. */
  delta: string;
}

type AccountLike = Pick<Horizon.AccountResponse, 'balances' | 'subentry_count'> & {
  num_sponsoring?: number;
  num_sponsored?: number;
};

const fixed = (stroops: bigint): string => formatStroopsToAmount(stroops, { fixed: true });
const signed = (stroops: bigint): string => `${stroops > 0n ? '+' : ''}${fixed(stroops)}`;

function balanceId(line: Horizon.HorizonApi.BalanceLine): string {
  if (line.asset_type === 'native') return 'XLM';
  if (line.asset_type === 'liquidity_pool_shares') return `pool:${line.liquidity_pool_id}`;
  return `${line.asset_code}:${line.asset_issuer}`;
}

export function takeSnapshot(account: AccountLike): BalanceSnapshot {
  const entries =
    2 + account.subentry_count + (account.num_sponsoring ?? 0) - (account.num_sponsored ?? 0);
  return {
    balances: new Map(
      account.balances.map((line) => [balanceId(line), parseAmountToStroops(line.balance)]),
    ),
    reserve: BigInt(entries) * BASE_RESERVE_STROOPS,
  };
}

/** Every difference between two snapshots: balances in Horizon's order, then removals, then reserve. */
export function diffSnapshots(before: BalanceSnapshot, after: BalanceSnapshot): BalanceChange[] {
  const changes: BalanceChange[] = [];
  for (const [asset, current] of after.balances) {
    const previous = before.balances.get(asset);
    if (previous === current) continue;
    const delta = current - (previous ?? 0n);
    changes.push({
      change: previous === undefined ? 'added' : delta > 0n ? 'increase' : 'decrease',
      asset,
      previous: previous === undefined ? null : fixed(previous),
      current: fixed(current),
      delta: signed(delta),
    });
  }
  for (const [asset, previous] of before.balances) {
    if (after.balances.has(asset)) continue;
    changes.push({
      change: 'removed',
      asset,
      previous: fixed(previous),
      current: null,
      delta: signed(-previous),
    });
  }
  if (before.reserve !== after.reserve) {
    changes.push({
      change: 'reserve',
      asset: 'XLM',
      previous: fixed(before.reserve),
      current: fixed(after.reserve),
      delta: signed(after.reserve - before.reserve),
    });
  }
  return changes;
}

const GREEN = '\u001b[32m';
const RED = '\u001b[31m';
const RESET = '\u001b[0m';

/** One readable line per change, e.g. `+10.0000000 XLM (100.0000000 -> 110.0000000)`. */
export function formatChange(change: BalanceChange, color: boolean): string {
  const text = `${change.delta} ${change.asset}`;
  const tint = change.delta.startsWith('-') ? RED : GREEN;
  // More reserve is not good news, so a reserve change is never coloured.
  const highlighted = color && change.change !== 'reserve' ? `${tint}${text}${RESET}` : text;
  switch (change.change) {
    case 'added':
      return `${highlighted} (trustline added, balance ${change.current})`;
    case 'removed':
      return `${highlighted} (trustline removed, balance was ${change.previous})`;
    case 'reserve':
      return `${highlighted} minimum reserve (${change.previous} -> ${change.current})`;
    default:
      return `${highlighted} (${change.previous} -> ${change.current})`;
  }
}

function parseInteger(raw: string, flag: string, min: number, max: number): number {
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new CliError(
      `Invalid ${flag} "${raw}". Expected an integer from ${min} to ${max}.`,
      ExitCode.VALIDATION_ERROR,
    );
  }
  return value;
}

/** Resolves after `ms`, or at once when the signal aborts. Leaves no timer behind. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      signal.removeEventListener('abort', done);
      clearTimeout(timer);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Settles with the request, or with `undefined` as soon as the signal aborts. */
function unlessAborted<T>(request: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const stop = (): void => resolve(undefined);
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop, { once: true });
    request.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

const isNotFound = (error: unknown): boolean =>
  error instanceof NotFoundError ||
  (error as { response?: { status?: number } } | null)?.response?.status === 404;

const useColor = (): boolean =>
  Boolean(process.stdout.isTTY) && !process.env.NO_COLOR && !process.argv.includes('--no-color');

export async function runWatchBalance(
  publicKey: string,
  options: WatchBalanceOptions,
  command: Command,
): Promise<void> {
  const controller = new AbortController();
  const { signal } = controller;
  const stop = (): void => controller.abort();

  try {
    const savedConfig = readConfig();
    const isCliOption = command.getOptionValueSource('network') === 'cli';
    const network = resolveNetwork(
      isCliOption ? options.network : savedConfig.network || options.network,
    );
    const account = resolveAddressOrAlias(publicKey, network.name);
    if (!StrKey.isValidEd25519PublicKey(account)) {
      throw new CliError(`Invalid Stellar public key: "${account}"`, ExitCode.VALIDATION_ERROR);
    }
    const interval = parseInteger(
      options.interval,
      '--interval',
      MIN_WATCH_INTERVAL_MS,
      MAX_WATCH_INTERVAL_MS,
    );
    const maxUpdates =
      options.maxUpdates === undefined
        ? Infinity
        : parseInteger(options.maxUpdates, '--max-updates', 1, Number.MAX_SAFE_INTEGER);
    const horizonUrl = options.horizonUrl || savedConfig.horizonUrl || network.horizonUrl;
    validateEndpointUrl(horizonUrl, { allowHttpLocalhost: options.allowHttp === true });
    const server = createHorizonServer(horizonUrl, {
      allowHttp: options.allowHttp === true && horizonUrl.startsWith('http://'),
    });

    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);

    const poll = async (): Promise<BalanceSnapshot | undefined> => {
      const response = await unlessAborted(server.accounts().accountId(account).call(), signal);
      return response && takeSnapshot(response);
    };

    // The first request must succeed: a wrong network or an unfunded account
    // should fail at once instead of being retried forever.
    let previous = await poll();
    if (!previous) return;
    if (!options.json) {
      console.log(`Watching ${account} on ${network.name} every ${interval} ms (Ctrl+C to stop)`);
      for (const [asset, balance] of previous.balances) console.log(`  ${fixed(balance)} ${asset}`);
      console.log(`  Minimum reserve: ${fixed(previous.reserve)} XLM`);
    }

    const color = useColor();
    let updates = 0;
    while (updates < maxUpdates) {
      await sleep(interval, signal);
      if (signal.aborted) break;

      let current: BalanceSnapshot | undefined;
      try {
        current = await poll();
      } catch (error: unknown) {
        if (isNotFound(error)) {
          throw new CliError(
            `Account ${account} no longer exists on ${network.name}. It was probably merged.`,
            ExitCode.GENERAL_ERROR,
            { cause: error },
          );
        }
        // One failed poll does not end the watch. The next good poll is still
        // compared with the last known state, so no change is lost.
        errorSafe(`Poll failed, retrying in ${interval} ms: ${redactSecrets(errorMessage(error))}`);
        continue;
      }
      if (!current) break;

      const timestamp = new Date().toISOString();
      for (const change of diffSnapshots(previous, current)) {
        if (updates >= maxUpdates) break;
        updates += 1;
        console.log(
          options.json
            ? JSON.stringify({ timestamp, network: network.name, account, ...change })
            : `${timestamp}  ${formatChange(change, color)}`,
        );
      }
      previous = current;
    }
  } catch (error: unknown) {
    const message = redactSecrets(errorMessage(error));
    const hint = error instanceof CliError ? [] : getErrorHints(error);
    if (options.json) {
      errorSafe(JSON.stringify(sanitizeError({ error: message, hint })));
    } else {
      errorSafe('Error watching balance:', message);
      if (!(error instanceof CliError)) printErrorHints(error);
    }
    handleCommandError(error);
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}
