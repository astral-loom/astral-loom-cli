import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Asset, Keypair } from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  horizonUrl: '',
  orderbookArgs: [] as unknown[],
  limitArg: undefined as number | undefined,
  callMock: vi.fn(),
}));

vi.mock('../config.js', () => ({
  readConfig: () => state.config,
}));

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  return {
    ...actual,
    Horizon: {
      ...actual.Horizon,
      Server: class MockHorizonServer {
        constructor(url: string) {
          state.horizonUrl = url;
        }
        orderbook(...args: unknown[]) {
          state.orderbookArgs = args;
          return {
            limit: (n: number) => {
              state.limitArg = n;
              return { call: state.callMock };
            },
          };
        }
      },
    },
  };
});

import {
  buildDepth,
  dexCommand,
  formatRatio,
  parseOrderbookLimit,
  summarizeOrderbook,
  type OrderbookLevel,
} from '../dex.js';

const ISSUER = Keypair.random().publicKey();
const USDC = `USDC:${ISSUER}`;

function level(price: string, n: number, d: number, amount: string): OrderbookLevel {
  return { price, price_r: { n, d }, amount };
}

// XLM/USDC book: bid 0.25 for 100 USDC (= 400 XLM), ask 0.30 for 10 XLM.
const BIDS = [level('0.2500000', 1, 4, '100.0000000'), level('0.2000000', 1, 5, '20.0000000')];
const ASKS = [level('0.3000000', 3, 10, '10.0000000'), level('0.4000000', 2, 5, '5.0000000')];

function run(...args: string[]) {
  return dexCommand.parseAsync(['node', 'dex', 'orderbook', ...args]);
}

describe('dex orderbook helpers', () => {
  it('parses limits between 1 and 200', () => {
    expect(parseOrderbookLimit('1')).toBe(1);
    expect(parseOrderbookLimit(' 200 ')).toBe(200);
    for (const bad of ['0', '201', 'abc', '1.5', '-3', '']) {
      expect(() => parseOrderbookLimit(bad)).toThrow(/Invalid --limit/);
    }
  });

  it('formats ratios with integer rounding and sign handling', () => {
    expect(formatRatio(1n, 3n, 7)).toBe('0.3333333');
    expect(formatRatio(2n, 3n, 2)).toBe('0.67');
    expect(formatRatio(-1n, 8n, 2)).toBe('-0.13');
    expect(formatRatio(1n, -8n, 2)).toBe('-0.13');
    expect(formatRatio(-1n, -8n, 2)).toBe('0.13');
    expect(formatRatio(0n, 5n, 2)).toBe('0.00');
    expect(formatRatio(-1n, 1000n, 2)).toBe('0.00');
    expect(formatRatio(7n, 2n, 0)).toBe('4');
  });

  it('converts bid sizes from counter units into base units', () => {
    expect(buildDepth(BIDS, 'bid')).toEqual([
      {
        price: '0.2500000',
        amount: '400.0000000',
        total: '100.0000000',
        cumulative: '400.0000000',
      },
      { price: '0.2000000', amount: '100.0000000', total: '20.0000000', cumulative: '500.0000000' },
    ]);
  });

  it('keeps ask sizes in base units and derives the counter total', () => {
    expect(buildDepth(ASKS, 'ask')).toEqual([
      { price: '0.3000000', amount: '10.0000000', total: '3.0000000', cumulative: '10.0000000' },
      { price: '0.4000000', amount: '5.0000000', total: '2.0000000', cumulative: '15.0000000' },
    ]);
  });

  it('computes best prices, mid-price, and spread in basis points', () => {
    const summary = summarizeOrderbook(BIDS, ASKS);
    expect(summary.bestBid).toBe('0.2500000');
    expect(summary.bestAsk).toBe('0.3000000');
    expect(summary.midPrice).toBe('0.2750000');
    // (0.30 - 0.25) / 0.275 * 10_000 = 1818.18 bps
    expect(summary.spreadBps).toBe('1818.18');
  });

  it('reports a negative spread for a crossed book', () => {
    const summary = summarizeOrderbook(
      [level('0.3000000', 3, 10, '1.0000000')],
      [level('0.2500000', 1, 4, '1.0000000')],
    );
    expect(summary.spreadBps).toBe('-1818.18');
  });

  it('leaves mid-price and spread empty when one side of the book is empty', () => {
    expect(summarizeOrderbook([], ASKS)).toMatchObject({
      bestBid: null,
      bestAsk: '0.3000000',
      midPrice: null,
      spreadBps: null,
      bids: [],
    });
    expect(summarizeOrderbook(BIDS, [])).toMatchObject({
      bestBid: '0.2500000',
      bestAsk: null,
      midPrice: null,
      spreadBps: null,
      asks: [],
    });
  });

  it('rejects a non-positive price ratio from Horizon', () => {
    expect(() => summarizeOrderbook([level('0', 0, 1, '1.0000000')], [])).toThrow(/invalid price/);
    expect(() => buildDepth([level('1', 1, 0, '1.0000000')], 'ask')).toThrow(/invalid price/);
  });
});

describe('dex orderbook command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    state.config = {};
    state.horizonUrl = '';
    state.orderbookArgs = [];
    state.limitArg = undefined;
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  function printed(): string {
    return logSpy.mock.calls.map((c: unknown[]) => c.join(' ')).join('\n');
  }

  it('prints JSON with depth, mid-price, and spread for native and issued assets', async () => {
    state.callMock.mockResolvedValueOnce({ bids: BIDS, asks: ASKS });

    await run('XLM', USDC, '--json', '--limit', '5');

    expect(process.exitCode).toBeUndefined();
    expect(state.horizonUrl).toBe('https://horizon-testnet.stellar.org');
    expect(state.limitArg).toBe(5);
    const [base, counter] = state.orderbookArgs as Asset[];
    expect(base.isNative()).toBe(true);
    expect(counter.getCode()).toBe('USDC');
    expect(counter.getIssuer()).toBe(ISSUER);

    const out = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(out).toMatchObject({
      network: 'testnet',
      base: 'XLM',
      counter: USDC,
      limit: 5,
      bestBid: '0.2500000',
      bestAsk: '0.3000000',
      midPrice: '0.2750000',
      spreadBps: '1818.18',
    });
    expect(out.bids).toHaveLength(2);
    expect(out.asks[1].cumulative).toBe('15.0000000');
  });

  it('renders stacked bid and ask depth tables', async () => {
    state.callMock.mockResolvedValueOnce({ bids: BIDS, asks: ASKS });

    await run('native', USDC);

    const text = printed();
    expect(text).toContain('SDEX orderbook XLM/USDC:');
    expect(text).toContain('Spread:    1818.18 bps');
    expect(text).toContain('Cumulative (XLM)');
    expect(text).toContain('Total (USDC)');
    expect(text).toContain('400.0000000');
    expect(state.limitArg).toBe(20);
  });

  it('shows placeholders and an empty side without failing', async () => {
    state.callMock.mockResolvedValueOnce({ bids: [], asks: ASKS });

    await run(USDC, 'XLM');

    const text = printed();
    expect(text).toContain('Best bid:  -');
    expect(text).toContain('Spread:    -');
    expect(text).toContain('(empty)');
    expect(text).toContain('Amount (USDC)');
    expect(process.exitCode).toBeUndefined();
  });

  it('uses the network from ~/.loomrc.json unless -n is given', async () => {
    state.config = { network: 'mainnet' };
    state.callMock.mockResolvedValue({ bids: [], asks: [] });

    await run('XLM', USDC, '--json');
    expect(state.horizonUrl).toBe('https://horizon.stellar.org');

    await run('XLM', USDC, '--json', '-n', 'futurenet');
    expect(state.horizonUrl).toBe('https://horizon-futurenet.stellar.org');
  });

  it('rejects identical assets with exitCode 1 before querying Horizon', async () => {
    await run('XLM', 'native');

    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      'Error fetching orderbook:',
      expect.stringContaining('must differ'),
    );
    expect(state.callMock).not.toHaveBeenCalled();
  });

  it('rejects malformed issuers with exitCode 1', async () => {
    await run('XLM', 'USDC:GNOTANISSUER', '--json');

    expect(process.exitCode).toBe(1);
    const out = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(out.error).toMatch(/Invalid asset issuer/);
    expect(Array.isArray(out.hint)).toBe(true);
    expect(state.callMock).not.toHaveBeenCalled();
  });

  it('rejects an out-of-range limit with exitCode 1', async () => {
    await run('XLM', USDC, '--limit', '500');

    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      'Error fetching orderbook:',
      expect.stringContaining('Invalid --limit'),
    );
  });

  it('reports Horizon errors with exitCode 1', async () => {
    state.callMock.mockRejectedValueOnce(new Error('Request failed with status code 504'));

    await run('XLM', USDC);

    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      'Error fetching orderbook:',
      'Request failed with status code 504',
    );
  });

  it('reports non-Error rejections as text', async () => {
    state.callMock.mockRejectedValueOnce('socket hang up');

    await run('XLM', USDC, '--json');

    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0])).error).toBe('socket hang up');
  });
});
