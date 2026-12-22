import { Command } from 'commander';
import { Asset, Horizon } from '@stellar/stellar-sdk';
import Table from 'cli-table3';
import { readConfig } from './config.js';
import { resolveNetwork } from '../network.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';
import { withSpinner } from '../ui/spinner.js';
import { formatAssetDisplay, parseCliAsset } from '../utils/asset.js';
import { formatStroopsToAmount, parseAmountToStroops } from '../utils/amount.js';

export const DEFAULT_ORDERBOOK_LIMIT = 20;
/** Horizon rejects orderbook requests above 200 price levels per side. */
export const MAX_ORDERBOOK_LIMIT = 200;

/** One price level as Horizon returns it. */
export interface OrderbookLevel {
  price: string;
  price_r: { n: number; d: number };
  amount: string;
}

export interface DepthRow {
  /** Price in counter units per one base unit. */
  price: string;
  /** Size of the level in base units. */
  amount: string;
  /** Size of the level in counter units. */
  total: string;
  /** Running size in base units from the best price outward. */
  cumulative: string;
}

export interface OrderbookSummary {
  bestBid: string | null;
  bestAsk: string | null;
  midPrice: string | null;
  /** `(ask - bid) / mid` in basis points; negative when the book is crossed. */
  spreadBps: string | null;
  bids: DepthRow[];
  asks: DepthRow[];
}

export function parseOrderbookLimit(raw: string): number {
  const trimmed = raw.trim();
  const value = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!(value >= 1 && value <= MAX_ORDERBOOK_LIMIT)) {
    throw new Error(
      `Invalid --limit "${raw}". Expected an integer between 1 and ${MAX_ORDERBOOK_LIMIT}.`,
    );
  }
  return value;
}

/**
 * Format `numerator / denominator` as a decimal string rounded half away from
 * zero, using only integer arithmetic.
 */
export function formatRatio(numerator: bigint, denominator: bigint, decimals: number): string {
  const negative = numerator < 0n !== denominator < 0n && numerator !== 0n;
  const num = numerator < 0n ? -numerator : numerator;
  const den = denominator < 0n ? -denominator : denominator;
  const scale = 10n ** BigInt(decimals);
  const scaled = (num * scale * 2n + den) / (den * 2n);
  const whole = scaled / scale;
  const fraction = (scaled % scale).toString().padStart(decimals, '0');
  const body = decimals > 0 ? `${whole}.${fraction}` : `${whole}`;
  return negative && scaled !== 0n ? `-${body}` : body;
}

function priceRatio(level: OrderbookLevel): { n: bigint; d: bigint } {
  const n = BigInt(level.price_r.n);
  const d = BigInt(level.price_r.d);
  if (n <= 0n || d <= 0n) {
    throw new Error(`Horizon returned an invalid price "${level.price}".`);
  }
  return { n, d };
}

/**
 * Normalise one side of the book to base-asset sizes.
 *
 * Horizon denominates `amount` differently per side: an ask's amount is in the
 * base asset, but a bid's amount is in the counter asset. Converting with the
 * exact `price_r` ratio keeps both sides comparable without float rounding.
 */
export function buildDepth(levels: readonly OrderbookLevel[], side: 'bid' | 'ask'): DepthRow[] {
  let cumulative = 0n;
  return levels.map((level) => {
    const { n, d } = priceRatio(level);
    const raw = parseAmountToStroops(level.amount);
    const base = side === 'ask' ? raw : (raw * d) / n;
    const counter = side === 'ask' ? (raw * n) / d : raw;
    cumulative += base;
    return {
      price: level.price,
      amount: formatStroopsToAmount(base, { fixed: true }),
      total: formatStroopsToAmount(counter, { fixed: true }),
      cumulative: formatStroopsToAmount(cumulative, { fixed: true }),
    };
  });
}

export function summarizeOrderbook(
  bids: readonly OrderbookLevel[],
  asks: readonly OrderbookLevel[],
): OrderbookSummary {
  const bestBid = bids[0];
  const bestAsk = asks[0];
  let midPrice: string | null = null;
  let spreadBps: string | null = null;

  if (bestBid && bestAsk) {
    const bid = priceRatio(bestBid);
    const ask = priceRatio(bestAsk);
    // Both prices over the common denominator bid.d * ask.d.
    const askScaled = ask.n * bid.d;
    const bidScaled = bid.n * ask.d;
    midPrice = formatRatio(askScaled + bidScaled, 2n * ask.d * bid.d, 7);
    spreadBps = formatRatio(20_000n * (askScaled - bidScaled), askScaled + bidScaled, 2);
  }

  return {
    bestBid: bestBid?.price ?? null,
    bestAsk: bestAsk?.price ?? null,
    midPrice,
    spreadBps,
    bids: buildDepth(bids, 'bid'),
    asks: buildDepth(asks, 'ask'),
  };
}

function assetLabel(asset: Asset): string {
  return asset.isNative() ? 'XLM' : asset.getCode();
}

function renderSide(title: string, rows: DepthRow[], base: Asset, counter: Asset): void {
  console.log(title);
  if (rows.length === 0) {
    console.log('  (empty)\n');
    return;
  }
  const table = new Table({
    head: [
      `Price (${assetLabel(counter)})`,
      `Amount (${assetLabel(base)})`,
      `Total (${assetLabel(counter)})`,
      `Cumulative (${assetLabel(base)})`,
    ],
    style: { head: ['cyan'] },
  });
  for (const row of rows) {
    table.push([row.price, row.amount, row.total, row.cumulative]);
  }
  console.log(`${table.toString()}\n`);
}

export const dexCommand = new Command('dex').description(
  'Inspect the Stellar decentralized exchange (SDEX)',
);

dexCommand
  .command('orderbook')
  .description('Show live SDEX bids and asks with cumulative depth, mid-price, and spread in bps')
  .argument('<baseAsset>', 'Base asset: XLM, native, or CODE:ISSUER')
  .argument('<counterAsset>', 'Counter asset: XLM, native, or CODE:ISSUER')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option(
    '-l, --limit <limit>',
    `Price levels per side (1-${MAX_ORDERBOOK_LIMIT})`,
    String(DEFAULT_ORDERBOOK_LIMIT),
  )
  .option('--json', 'Output result as JSON, with error hints under a hint field')
  .action(
    async (
      baseArg: string,
      counterArg: string,
      options: { network: string; limit: string; json?: boolean },
      command: Command,
    ) => {
      try {
        const base = parseCliAsset(baseArg);
        const counter = parseCliAsset(counterArg);
        if (base.equals(counter)) {
          throw new Error(
            `Base and counter assets must differ (both are ${formatAssetDisplay(base, { fullIssuer: true })}).`,
          );
        }
        const limit = parseOrderbookLimit(options.limit);

        const isCliOption = command.getOptionValueSource('network') === 'cli';
        const targetNetwork = isCliOption
          ? options.network
          : readConfig().network || options.network || 'testnet';
        const netConfig = resolveNetwork(targetNetwork);
        const server = new Horizon.Server(netConfig.horizonUrl);
        const pair = `${formatAssetDisplay(base)}/${formatAssetDisplay(counter)}`;

        const book = await withSpinner(
          `Fetching ${pair} orderbook on ${netConfig.name}...`,
          () => server.orderbook(base, counter).limit(limit).call(),
          { json: options.json },
        );
        const summary = summarizeOrderbook(book.bids, book.asks);

        if (options.json) {
          console.log(
            JSON.stringify({
              network: netConfig.name,
              base: formatAssetDisplay(base, { fullIssuer: true }),
              counter: formatAssetDisplay(counter, { fullIssuer: true }),
              limit,
              ...summary,
            }),
          );
          return;
        }

        console.log(`SDEX orderbook ${pair} on ${netConfig.name}\n`);
        console.log(`Best bid:  ${summary.bestBid ?? '-'}`);
        console.log(`Best ask:  ${summary.bestAsk ?? '-'}`);
        console.log(`Mid price: ${summary.midPrice ?? '-'}`);
        console.log(
          `Spread:    ${summary.spreadBps === null ? '-' : `${summary.spreadBps} bps`}\n`,
        );
        renderSide('Bids', summary.bids, base, counter);
        renderSide('Asks', summary.asks, base, counter);
      } catch (error: unknown) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        if (options.json) {
          errorSafe(JSON.stringify(sanitizeError({ error: message, hint: getErrorHints(error) })));
        } else {
          errorSafe('Error fetching orderbook:', message);
          printErrorHints(error);
        }
        process.exitCode = 1;
      }
    },
  );
