import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  Asset,
  Keypair,
  LiquidityPoolFeeV18,
  NotFoundError,
  getLiquidityPoolId,
} from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  horizonUrl: '',
  requestedPoolId: '',
  requestedAccount: '',
  poolCall: vi.fn(),
  accountCall: vi.fn(),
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
        liquidityPools() {
          return {
            liquidityPoolId: (id: string) => {
              state.requestedPoolId = id;
              return { call: state.poolCall };
            },
          };
        }
        accounts() {
          return {
            accountId: (id: string) => {
              state.requestedAccount = id;
              return { call: state.accountCall };
            },
          };
        }
      },
    },
  };
});

import {
  displayPoolAsset,
  poolCommand,
  poolIdForPair,
  resolvePoolId,
  spotPrices,
  valueShares,
} from '../pool.js';

const ISSUER = Keypair.random().publicKey();
const USDC = `USDC:${ISSUER}`;
const HOLDER = Keypair.random().publicKey();
const POOL_ID = 'ab'.repeat(32);

const POOL = {
  id: POOL_ID,
  type: 'constant_product',
  fee_bp: 30,
  total_trustlines: '12',
  total_shares: '1000.0000000',
  reserves: [
    { asset: 'native', amount: '5000.0000000' },
    { asset: USDC, amount: '600.0000000' },
  ],
};

function run(...args: string[]) {
  return poolCommand.parseAsync(['node', 'pool', 'inspect', ...args]);
}

describe('pool helpers', () => {
  it('derives the same pool ID regardless of asset order', () => {
    const usdc = new Asset('USDC', ISSUER);
    const expected = Buffer.from(
      getLiquidityPoolId('constant_product', {
        assetA: Asset.native(),
        assetB: usdc,
        fee: LiquidityPoolFeeV18,
      }),
    ).toString('hex');
    expect(poolIdForPair(Asset.native(), usdc)).toBe(expected);
    expect(poolIdForPair(usdc, Asset.native())).toBe(expected);
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects a pair of identical assets', () => {
    expect(() => poolIdForPair(Asset.native(), Asset.native())).toThrow(/must differ/);
  });

  it('resolves a pool from an ID or a pair, and validates both forms', () => {
    expect(resolvePoolId(POOL_ID.toUpperCase(), undefined)).toBe(POOL_ID);
    expect(resolvePoolId(undefined, ['XLM', USDC])).toMatch(/^[0-9a-f]{64}$/);
    expect(() => resolvePoolId('abc', undefined)).toThrow(/64 hexadecimal/);
    expect(() => resolvePoolId(undefined, undefined)).toThrow(/Pass a <poolId>/);
    expect(() => resolvePoolId(POOL_ID, ['XLM', USDC])).toThrow(/not both/);
    expect(() => resolvePoolId(undefined, ['XLM'])).toThrow(/exactly two assets, got 1/);
    expect(() => resolvePoolId(undefined, ['XLM', 'USDC:GBAD'])).toThrow(/Invalid asset issuer/);
  });

  it('computes spot prices with integer math and skips empty reserves', () => {
    expect(spotPrices(POOL.reserves)).toEqual({ aPerB: '8.3333333', bPerA: '0.1200000' });
    expect(
      spotPrices([
        { asset: 'native', amount: '0.0000000' },
        { asset: USDC, amount: '1.0000000' },
      ]),
    ).toBeNull();
  });

  it('values LP shares exactly, rounding down like the protocol', () => {
    expect(valueShares(POOL.reserves, POOL.total_shares, '250')).toEqual({
      shares: '250.0000000',
      poolSharePercent: '25.0000',
      claimable: [
        { asset: 'native', amount: '1250.0000000' },
        { asset: USDC, amount: '150.0000000' },
      ],
    });
    // 1 stroop of 3 total shares against 1 stroop reserves rounds down to 0.
    const tiny = valueShares(
      [
        { asset: 'native', amount: '0.0000001' },
        { asset: USDC, amount: '0.0000002' },
      ],
      '0.0000003',
      '0.0000001',
    );
    expect(tiny.claimable.map((c) => c.amount)).toEqual(['0.0000000', '0.0000000']);
    expect(tiny.poolSharePercent).toBe('33.3333');
  });

  it('keeps precision for balances beyond float-safe integers', () => {
    const big = valueShares(
      [
        { asset: 'native', amount: '900000000000.0000001' },
        { asset: USDC, amount: '1.0000000' },
      ],
      '900000000000.0000001',
      '900000000000.0000001',
    );
    expect(big.claimable[0].amount).toBe('900000000000.0000001');
  });

  it('rejects invalid share amounts', () => {
    expect(() => valueShares(POOL.reserves, POOL.total_shares, '0')).toThrow(/positive amount/);
    expect(() => valueShares(POOL.reserves, POOL.total_shares, '1000.0000001')).toThrow(
      /exceeds the pool's total shares/,
    );
    expect(() => valueShares(POOL.reserves, '0', '1')).toThrow(/no shares outstanding/);
    expect(() => valueShares(POOL.reserves, POOL.total_shares, 'abc')).toThrow();
  });

  it('displays Horizon asset strings', () => {
    expect(displayPoolAsset('native')).toBe('XLM');
    expect(displayPoolAsset(USDC)).toBe(`USDC:${ISSUER.slice(0, 4)}...${ISSUER.slice(-4)}`);
    expect(displayPoolAsset(USDC, true)).toBe(USDC);
  });
});

describe('pool inspect command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    state.config = {};
    state.horizonUrl = '';
    state.requestedPoolId = '';
    state.requestedAccount = '';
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

  function jsonOut() {
    return JSON.parse(String(logSpy.mock.calls[0][0]));
  }

  function jsonError() {
    return JSON.parse(String(errorSpy.mock.calls[0][0]));
  }

  it('prints pool details as JSON by pool ID', async () => {
    state.poolCall.mockResolvedValueOnce(POOL);

    await run(POOL_ID, '--json');

    expect(process.exitCode).toBeUndefined();
    expect(state.requestedPoolId).toBe(POOL_ID);
    expect(state.horizonUrl).toBe('https://horizon-testnet.stellar.org');
    expect(jsonOut()).toEqual({
      network: 'testnet',
      poolId: POOL_ID,
      type: 'constant_product',
      feeBps: 30,
      totalShares: '1000.0000000',
      totalTrustlines: '12',
      reserves: POOL.reserves,
      spotPrice: { aPerB: '8.3333333', bPerA: '0.1200000' },
      valuation: null,
    });
  });

  it('resolves the pool from --pair and values --shares', async () => {
    state.poolCall.mockResolvedValueOnce(POOL);

    await run('--pair', USDC, 'XLM', '--shares', '100', '--json');

    expect(state.requestedPoolId).toBe(poolIdForPair(Asset.native(), new Asset('USDC', ISSUER)));
    expect(jsonOut().valuation).toEqual({
      shares: '100.0000000',
      poolSharePercent: '10.0000',
      claimable: [
        { asset: 'native', amount: '500.0000000' },
        { asset: USDC, amount: '60.0000000' },
      ],
    });
  });

  it("values an account's LP share balance with --account", async () => {
    state.poolCall.mockResolvedValueOnce(POOL);
    state.accountCall.mockResolvedValueOnce({
      balances: [
        { asset_type: 'native', balance: '10.0000000' },
        { asset_type: 'liquidity_pool_shares', liquidity_pool_id: 'cd'.repeat(32), balance: '9.0' },
        { asset_type: 'liquidity_pool_shares', liquidity_pool_id: POOL_ID, balance: '50.0000000' },
      ],
    });

    await run(POOL_ID, '--account', HOLDER, '--json');

    expect(state.requestedAccount).toBe(HOLDER);
    const out = jsonOut();
    expect(out.account).toBe(HOLDER);
    expect(out.valuation.shares).toBe('50.0000000');
    expect(out.valuation.claimable[1]).toEqual({ asset: USDC, amount: '30.0000000' });
  });

  it('renders reserve and valuation tables for humans', async () => {
    state.poolCall.mockResolvedValueOnce(POOL);

    await run(POOL_ID, '--shares', '250');

    const text = printed();
    expect(text).toContain(`Liquidity pool ${POOL_ID} on testnet`);
    expect(text).toContain('Fee:               30 bps');
    expect(text).toContain('1 XLM = 0.1200000 USDC:');
    expect(text).toContain('Value of 250.0000000 shares (25.0000% of the pool)');
    expect(text).toContain('1250.0000000');
  });

  it('notes an empty reserve instead of a spot price', async () => {
    state.poolCall.mockResolvedValueOnce({
      ...POOL,
      total_shares: '0.0000000',
      reserves: [
        { asset: 'native', amount: '0.0000000' },
        { asset: USDC, amount: '0.0000000' },
      ],
    });

    await run(POOL_ID);

    expect(printed()).toContain('Spot price:        - (pool has an empty reserve)');
    expect(process.exitCode).toBeUndefined();
  });

  it('uses the network from ~/.loomrc.json unless -n is given', async () => {
    state.config = { network: 'mainnet' };
    state.poolCall.mockResolvedValue(POOL);

    await run(POOL_ID, '--json');
    expect(state.horizonUrl).toBe('https://horizon.stellar.org');

    await run(POOL_ID, '--json', '-n', 'futurenet');
    expect(state.horizonUrl).toBe('https://horizon-futurenet.stellar.org');
  });

  it('reports a nonexistent pool clearly with exitCode 1', async () => {
    state.poolCall.mockRejectedValueOnce(new NotFoundError('Not Found', { status: 404, data: {} }));

    await run(POOL_ID);

    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      'Error inspecting liquidity pool:',
      `Liquidity pool ${POOL_ID} not found on testnet.`,
    );
  });

  it('treats any HTTP 404 response as a missing pool', async () => {
    state.poolCall.mockRejectedValueOnce(
      Object.assign(new Error('Request failed'), { response: { status: 404 } }),
    );

    await run(POOL_ID, '--json');

    expect(process.exitCode).toBe(1);
    expect(jsonError().error).toBe(`Liquidity pool ${POOL_ID} not found on testnet.`);
  });

  it('passes other Horizon errors through with exitCode 1', async () => {
    state.poolCall.mockRejectedValueOnce(new Error('Request failed with status code 504'));

    await run(POOL_ID, '--json');

    expect(process.exitCode).toBe(1);
    expect(jsonError().error).toBe('Request failed with status code 504');
  });

  it('reports non-Error rejections as text', async () => {
    state.poolCall.mockRejectedValueOnce(null);

    await run(POOL_ID);

    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith('Error inspecting liquidity pool:', 'null');
  });

  it('fails when the account holds no shares in the pool', async () => {
    state.poolCall.mockResolvedValueOnce(POOL);
    state.accountCall.mockResolvedValueOnce({ balances: [{ asset_type: 'native', balance: '1' }] });

    await run(POOL_ID, '--account', HOLDER, '--json');

    expect(process.exitCode).toBe(1);
    expect(jsonError().error).toMatch(/holds no shares/);
  });

  it('rejects invalid input before querying Horizon', async () => {
    await run(POOL_ID, '--shares', '1', '--account', HOLDER);
    expect(errorSpy).toHaveBeenLastCalledWith(
      'Error inspecting liquidity pool:',
      expect.stringContaining('either --shares or --account'),
    );

    await run(POOL_ID, '--account', 'GNOTAKEY');
    expect(errorSpy).toHaveBeenLastCalledWith(
      'Error inspecting liquidity pool:',
      expect.stringContaining('Invalid Stellar public key'),
    );

    await run('not-a-pool-id');
    expect(errorSpy).toHaveBeenLastCalledWith(
      'Error inspecting liquidity pool:',
      expect.stringContaining('Invalid pool ID'),
    );

    expect(process.exitCode).toBe(1);
    expect(state.poolCall).not.toHaveBeenCalled();
  });

  it('rejects a share amount larger than the pool', async () => {
    state.poolCall.mockResolvedValueOnce(POOL);

    await run(POOL_ID, '--shares', '5000', '--json');

    expect(process.exitCode).toBe(1);
    expect(jsonError().error).toMatch(/exceeds the pool's total shares/);
  });
});
