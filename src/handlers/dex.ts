/**
 * Handler for `loom dex paths` (#109).
 *
 * Lists the routes Horizon finds for a swap, best rate first. Rates are
 * compared by cross-multiplying `bigint` stroops, so two routes are never
 * misordered by rounding.
 */
import type { Command } from 'commander';
import { Asset, Horizon } from '@stellar/stellar-sdk';
import { readConfig } from '../commands/config.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { CliError, ExitCode, errorMessage, handleCommandError } from '../exit-codes.js';
import { resolveNetwork } from '../network.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { withSpinner } from '../ui/spinner.js';
import { renderTable } from '../ui/table.js';
import {
  BPS_DENOMINATOR,
  formatStroopsToAmount,
  formatUnits,
  parseAmountToStroops,
  STROOPS_PER_XLM,
} from '../utils/amount.js';
import { formatAssetDisplay, parseCliAsset } from '../utils/asset.js';
import { errorSafe } from '../utils/logger.js';

/** A route that loses at least this much against a small trade is flagged as thin (1%). */
export const THIN_LIQUIDITY_BPS = 100n;
/** The reference quote trades this fraction of the requested amount. */
const PROBE_DIVISOR = 100n;
/**
 * Smallest quoted amount, in stroops, a reference rate is taken from. Below it,
 * rounding to one stroop alone could look like a price impact.
 */
const MIN_PROBE_STROOPS = 10_000n;

export interface DexPathsOptions {
  send: string;
  receive: string;
  amount: string;
  mode: string;
  network: string;
  json?: boolean;
}

type PathRecord = Horizon.ServerApi.PaymentPathRecord;
type Mode = 'strict-send' | 'strict-receive';

export interface SwapRoute {
  /** Full asset ids from the sent asset to the received one. */
  hops: string[];
  sent: bigint;
  received: bigint;
}

export interface RankedRoute extends SwapRoute {
  /** Loss against the small-trade rate in basis points; `null` when there is no usable reference. */
  priceImpactBps: bigint | null;
  thinLiquidity: boolean;
}

const fullId = (asset: Asset): string => formatAssetDisplay(asset, { fullIssuer: true });

/** Orders by received/sent, best first, then by fewer hops. */
function compareRoutes(a: SwapRoute, b: SwapRoute): number {
  const left = a.received * b.sent;
  const right = b.received * a.sent;
  if (left !== right) return left > right ? -1 : 1;
  return a.hops.length - b.hops.length;
}

export function toRoutes(records: readonly PathRecord[], send: Asset, receive: Asset): SwapRoute[] {
  return records
    .map((record) => ({
      hops: [
        fullId(send),
        ...record.path.map((hop) =>
          hop.asset_type === 'native'
            ? fullId(Asset.native())
            : fullId(new Asset(hop.asset_code, hop.asset_issuer)),
        ),
        fullId(receive),
      ],
      sent: parseAmountToStroops(record.source_amount),
      received: parseAmountToStroops(record.destination_amount),
    }))
    .filter((route) => route.sent > 0n && route.received > 0n)
    .sort(compareRoutes);
}

/**
 * Ranks routes and measures each one against the best rate a small trade gets.
 * A route that is worse than that rate is losing value to a shallow order book
 * or pool, whichever route the small trade happened to take.
 */
export function rankRoutes(
  routes: readonly SwapRoute[],
  reference: SwapRoute | undefined,
): RankedRoute[] {
  const usable =
    reference !== undefined &&
    reference.sent >= MIN_PROBE_STROOPS &&
    reference.received >= MIN_PROBE_STROOPS;
  return [...routes].sort(compareRoutes).map((route) => {
    if (!usable) return { ...route, priceImpactBps: null, thinLiquidity: false };
    const expected = reference.received * route.sent;
    const actual = route.received * reference.sent;
    const impact = actual >= expected ? 0n : ((expected - actual) * BPS_DENOMINATOR) / expected;
    return { ...route, priceImpactBps: impact, thinLiquidity: impact >= THIN_LIQUIDITY_BPS };
  });
}

function parseMode(raw: string): Mode {
  if (raw === 'strict-send' || raw === 'strict-receive') return raw;
  throw new Error(`Invalid --mode "${raw}". Expected strict-send or strict-receive.`);
}

function parseInputs(options: DexPathsOptions): {
  mode: Mode;
  send: Asset;
  receive: Asset;
  amount: bigint;
} {
  try {
    const mode = parseMode(options.mode);
    const send = parseCliAsset(options.send);
    const receive = parseCliAsset(options.receive);
    if (send.equals(receive)) throw new Error('--send and --receive must be different assets.');
    const amount = parseAmountToStroops(options.amount);
    if (amount === 0n) throw new Error('--amount must be greater than 0.');
    return { mode, send, receive, amount };
  } catch (error: unknown) {
    throw new CliError(errorMessage(error), ExitCode.VALIDATION_ERROR, { cause: error });
  }
}

const rateOf = (route: SwapRoute): string =>
  formatStroopsToAmount((route.received * STROOPS_PER_XLM) / route.sent, { fixed: true });

/** `USDC:GABC...` -> `USDC`, except where two assets on the route share a code. */
function shortHops(hops: readonly string[]): string {
  const code = (id: string): string => id.split(':')[0];
  return hops
    .map((id) => {
      const ambiguous = hops.some((other) => other !== id && code(other) === code(id));
      return ambiguous && id.includes(':') ? `${code(id)}:${id.slice(-4)}` : code(id);
    })
    .join(' -> ');
}

const percent = (bps: bigint): string => `${formatUnits(bps, 2, { fixed: true })}%`;

export async function runDexPaths(options: DexPathsOptions, command: Command): Promise<void> {
  try {
    const { mode, send, receive, amount } = parseInputs(options);
    const isCliOption = command.getOptionValueSource('network') === 'cli';
    const network = resolveNetwork(
      isCliOption ? options.network : readConfig().network || options.network,
    );
    const server = new Horizon.Server(network.horizonUrl);

    const findRoutes = async (stroops: bigint): Promise<SwapRoute[]> => {
      const quantity = formatStroopsToAmount(stroops);
      const request =
        mode === 'strict-send'
          ? server.strictSendPaths(send, quantity, [receive])
          : server.strictReceivePaths([send], receive, quantity);
      return toRoutes((await request.call()).records, send, receive);
    };

    const probe = amount / PROBE_DIVISOR;
    const [routes, references] = await withSpinner(
      `Finding swap routes on ${network.name}...`,
      () =>
        Promise.all([
          findRoutes(amount),
          // The reference quote only adds detail, so losing it must not lose the routes.
          probe >= MIN_PROBE_STROOPS ? findRoutes(probe).catch(() => []) : [],
        ]),
      { json: options.json },
    );
    const ranked = rankRoutes(routes, references[0]);

    if (options.json) {
      console.log(
        JSON.stringify({
          network: network.name,
          mode,
          send: fullId(send),
          receive: fullId(receive),
          amount: formatStroopsToAmount(amount),
          routes: ranked.map((route, index) => ({
            rank: index + 1,
            hops: route.hops,
            sendAmount: formatStroopsToAmount(route.sent),
            receiveAmount: formatStroopsToAmount(route.received),
            rate: rateOf(route),
            priceImpactBps: route.priceImpactBps === null ? null : Number(route.priceImpactBps),
            thinLiquidity: route.thinLiquidity,
          })),
        }),
      );
      return;
    }

    const fixedSide = mode === 'strict-send' ? send : receive;
    console.log(
      `Swap routes (${mode}) on ${network.name}: ${fullId(send)} -> ${fullId(receive)}, ` +
        `${mode === 'strict-send' ? 'sending' : 'receiving'} ${formatStroopsToAmount(amount)} ${fixedSide.getCode()}`,
    );
    if (ranked.length === 0) {
      console.log('No routes found. Try a smaller amount or another asset pair.');
      return;
    }
    console.log(
      renderTable(
        ['#', 'Route', 'Send', 'Receive', 'Rate', 'Impact', 'Liquidity'],
        ranked.map((route, index) => [
          String(index + 1),
          shortHops(route.hops),
          formatStroopsToAmount(route.sent),
          formatStroopsToAmount(route.received),
          rateOf(route),
          route.priceImpactBps === null ? 'n/a' : percent(route.priceImpactBps),
          route.priceImpactBps === null ? 'n/a' : route.thinLiquidity ? 'THIN' : 'ok',
        ]),
      ),
    );
    console.log(`Rate: ${receive.getCode()} received per 1 ${send.getCode()} sent.`);
    if (ranked.some((route) => route.thinLiquidity)) {
      console.log(
        `THIN: at least ${percent(THIN_LIQUIDITY_BPS)} worse than the rate for 1% of this amount.`,
      );
    }
  } catch (error: unknown) {
    const message = redactSecrets(errorMessage(error));
    const isInputError = error instanceof CliError;
    if (options.json) {
      const hint = isInputError ? [] : getErrorHints(error);
      errorSafe(JSON.stringify(sanitizeError({ error: message, hint })));
    } else {
      errorSafe('Error finding swap routes:', message);
      if (!isInputError) printErrorHints(error);
    }
    handleCommandError(error);
  }
}
