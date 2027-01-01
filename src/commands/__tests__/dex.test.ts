import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Asset, Keypair } from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  horizonUrl: '',
  strictSend: vi.fn(),
  strictReceive: vi.fn(),
}));

vi.mock('../config.js', () => ({ readConfig: () => state.config }));

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  return {
    ...actual,
    Horizon: {
      ...actual.Horizon,
      Server: class {
        constructor(url: string) {
          state.horizonUrl = url;
        }
        strictSendPaths(...args: unknown[]) {
          return { call: async () => ({ records: await state.strictSend(...args) }) };
        }
        strictReceivePaths(...args: unknown[]) {
          return { call: async () => ({ records: await state.strictReceive(...args) }) };
        }
      },
    },
  };
});

import { Command } from 'commander';
import { rankRoutes, runDexPaths, toRoutes, type DexPathsOptions } from '../../handlers/dex.js';
import { dexCommand } from '../dex.js';

const ISSUER = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();
const USDC = `USDC:${ISSUER}`;
const EURC = `EURC:${ISSUER}`;

const hop = (code: string, issuer = ISSUER) => ({
  asset_type: 'credit_alphanum4',
  asset_code: code,
  asset_issuer: issuer,
});
const record = (source: string, destination: string, path: unknown[] = []) => ({
  source_amount: source,
  destination_amount: destination,
  path,
});

describe('dex paths', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  const printed = (spy: ReturnType<typeof vi.spyOn>) =>
    spy.mock.calls.map((call: unknown[]) => call.join(' ')).join('\n');

  function run(options: Partial<DexPathsOptions> = {}, source = 'default'): Promise<void> {
    const command = new Command().option('-n, --network <network>');
    command.setOptionValueWithSource('network', options.network ?? 'testnet', source as 'cli');
    return runDexPaths(
      {
        send: 'XLM',
        receive: EURC,
        amount: '100',
        mode: 'strict-send',
        network: 'testnet',
        ...options,
      },
      command,
    );
  }

  beforeEach(() => {
    state.config = {};
    state.horizonUrl = '';
    state.strictSend.mockReset().mockResolvedValue([]);
    state.strictReceive.mockReset().mockResolvedValue([]);
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('ranks strict-send routes by rate and flags the thin one', async () => {
    state.strictSend.mockImplementation((_asset: Asset, amount: string) =>
      amount === '100'
        ? [record('100', '9.5'), record('100', '9.95', [hop('USDC')])]
        : [record('1', '0.1')],
    );
    await run({ json: true });

    expect(state.strictSend.mock.calls.map((call) => call[1])).toEqual(['100', '1']);
    expect(JSON.parse(printed(logSpy))).toEqual({
      network: 'testnet',
      mode: 'strict-send',
      send: 'XLM',
      receive: EURC,
      amount: '100',
      routes: [
        {
          rank: 1,
          hops: ['XLM', USDC, EURC],
          sendAmount: '100',
          receiveAmount: '9.95',
          rate: '0.0995000',
          priceImpactBps: 50,
          thinLiquidity: false,
        },
        {
          rank: 2,
          hops: ['XLM', EURC],
          sendAmount: '100',
          receiveAmount: '9.5',
          rate: '0.0950000',
          priceImpactBps: 500,
          thinLiquidity: true,
        },
      ],
    });
  });

  it('ranks strict-receive routes by the least sent', async () => {
    state.strictReceive.mockImplementation((_assets: Asset[], _asset: Asset, amount: string) =>
      amount === '100' ? [record('1100', '100'), record('1000', '100', [hop('USDC')])] : [],
    );
    await run({ json: true, mode: 'strict-receive' });
    const { routes } = JSON.parse(printed(logSpy)) as { routes: Record<string, unknown>[] };
    expect(routes.map((route) => route.sendAmount)).toEqual(['1000', '1100']);
    expect(routes[0]).toMatchObject({ rate: '0.1000000', priceImpactBps: null });
    expect(state.strictSend).not.toHaveBeenCalled();
  });

  it('prints a table with the hop sequence and explains THIN', async () => {
    state.strictSend.mockImplementation((_asset: Asset, amount: string) =>
      amount === '100' ? [record('100', '9', [hop('USDC')])] : [record('1', '0.1')],
    );
    await run();
    const output = printed(logSpy);
    expect(output).toContain(
      `Swap routes (strict-send) on testnet: XLM -> ${EURC}, sending 100 XLM`,
    );
    expect(output).toContain('XLM -> USDC -> EURC');
    expect(output).toContain('0.0900000');
    expect(output).toContain('10.00%');
    expect(output).toContain('Rate: EURC received per 1 XLM sent.');
    expect(output).toContain('THIN: at least 1.00% worse');
  });

  it('tells apart two assets with the same code, and omits the THIN note when nothing is thin', async () => {
    state.strictReceive.mockImplementation((_assets: Asset[], _asset: Asset, amount: string) =>
      amount === '100'
        ? [record('1000', '100', [hop('EURC', OTHER), { asset_type: 'native' }])]
        : [record('10', '1')],
    );
    await run({ mode: 'strict-receive', send: USDC });
    const output = printed(logSpy);
    expect(output).toContain('receiving 100 EURC');
    // The table may wrap the route, so each asset is looked for on its own.
    expect(output).toContain(`USDC -> EURC:${OTHER.slice(-4)}`);
    expect(output).toContain(`-> EURC:${ISSUER.slice(-4)}`);
    expect(output).toContain('0.00%');
    expect(output).not.toContain('THIN:');
  });

  it('handles no routes without failing', async () => {
    await run();
    expect(printed(logSpy)).toContain('No routes found.');
    logSpy.mockClear();
    await run({ json: true });
    expect(JSON.parse(printed(logSpy))).toMatchObject({ routes: [] });
    expect(process.exitCode).toBeUndefined();
  });

  it('skips the reference quote for tiny amounts and survives losing it', async () => {
    state.strictSend.mockResolvedValue([record('0.001', '0.001')]);
    await run({ amount: '0.001' });
    expect(state.strictSend).toHaveBeenCalledTimes(1);
    expect(printed(logSpy)).toContain('n/a');

    logSpy.mockClear();
    state.strictSend.mockImplementation((_asset: Asset, amount: string) => {
      if (amount !== '100') throw new Error('rate limited');
      return [record('100', '10')];
    });
    await run({ json: true });
    expect(JSON.parse(printed(logSpy)).routes[0]).toMatchObject({
      priceImpactBps: null,
      thinLiquidity: false,
    });
    expect(process.exitCode).toBeUndefined();
  });

  it('orders equal rates by fewer hops and drops empty quotes', () => {
    const routes = toRoutes(
      [
        record('10', '1', [hop('USDC')]),
        record('10', '1'),
        record('10', '0'),
      ] as unknown as Parameters<typeof toRoutes>[0],
      Asset.native(),
      new Asset('EURC', ISSUER),
    );
    expect(routes.map((route) => route.hops.length)).toEqual([2, 3]);
  });

  it('never reports a negative impact and ignores a reference too small to trust', () => {
    const route = { hops: ['A', 'B'], sent: 1_000_000n, received: 1_100_000n };
    const reference = { hops: ['A', 'B'], sent: 10_000n, received: 10_000n };
    expect(rankRoutes([route], reference)[0].priceImpactBps).toBe(0n);
    expect(rankRoutes([route], { ...reference, received: 9_999n })[0].priceImpactBps).toBeNull();
    expect(rankRoutes([route], undefined)[0].priceImpactBps).toBeNull();
  });

  it.each([
    ['zero amount', { amount: '0' }, '--amount must be greater than 0'],
    ['negative amount', { amount: '-5' }, 'Negative amount'],
    ['non-decimal amount', { amount: '1e3' }, 'Invalid amount "1e3"'],
    ['too many decimals', { amount: '0.12345678' }, 'decimal places'],
    ['bad --send', { send: 'USDC' }, 'Invalid asset "USDC"'],
    ['bad --receive issuer', { receive: 'USDC:GBAD' }, 'Invalid asset issuer'],
    ['identical assets', { send: EURC }, 'must be different assets'],
    ['bad --mode', { mode: 'fastest' }, 'Invalid --mode "fastest"'],
  ])('rejects %s before any request', async (_label, options, message) => {
    await run(options);
    expect(process.exitCode).toBe(2);
    expect(printed(errorSpy)).toContain(message);
    expect(state.horizonUrl).toBe('');
  });

  it('reports Horizon failures as text and as JSON', async () => {
    state.strictSend.mockRejectedValue(new Error('fetch failed'));
    await run();
    expect(process.exitCode).toBe(3);
    expect(printed(errorSpy)).toContain('Error finding swap routes: fetch failed');
    errorSpy.mockClear();
    await run({ json: true });
    expect(JSON.parse(printed(errorSpy))).toMatchObject({ error: 'fetch failed' });
  });

  it('uses the saved network unless -n is given', async () => {
    state.config = { network: 'mainnet' };
    await run();
    expect(state.horizonUrl).toBe('https://horizon.stellar.org');
    await run({ network: 'futurenet' }, 'cli');
    expect(state.horizonUrl).toBe('https://horizon-futurenet.stellar.org');
  });

  it('is wired to the command line', async () => {
    await dexCommand.parseAsync([
      ...['node', 'dex', 'paths', '--send', 'XLM', '--receive', USDC],
      ...['--amount', '5', '--json'],
    ]);
    expect(JSON.parse(printed(logSpy))).toMatchObject({ receive: USDC, amount: '5', routes: [] });
  });
});
