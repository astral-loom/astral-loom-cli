import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  horizonUrl: '',
  assetsCall: vi.fn(),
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
        assets() {
          const builder = {
            forCode: vi.fn(() => builder),
            forIssuer: vi.fn(() => builder),
            call: state.assetsCall,
          };
          return builder;
        }
        accounts() {
          return {
            accountId: vi.fn(() => ({ call: state.accountCall })),
          };
        }
      },
    },
  };
});

import {
  assetCommand,
  buildTomlUrl,
  findTomlCurrency,
  parseAssetSpec,
  renderAssetInfo,
} from '../asset.js';
import { parseToml } from '../stellar-toml.js';

const issuer = Keypair.random().publicKey();

function assetRecord() {
  return {
    asset_type: 'credit_alphanum4',
    asset_code: 'USDC',
    asset_issuer: issuer,
    accounts: { authorized: 10, unauthorized: 2 },
    balances: { authorized: '1000.0000000', unauthorized: '20.0000000' },
    num_claimable_balances: 0,
    num_liquidity_pools: 1,
    num_contracts: 0,
    claimable_balances_amount: '0',
    liquidity_pools_amount: '10',
    contracts_amount: '0',
    flags: { auth_required: false, auth_revocable: false, auth_immutable: true },
  };
}

describe('asset helpers', () => {
  it('parses valid specs and rejects invalid code or issuer', () => {
    expect(parseAssetSpec(`USDC:${issuer}`)).toEqual({ code: 'USDC', issuer });
    expect(() => parseAssetSpec('USDC')).toThrow(/Expected "CODE:ISSUER"/);
    expect(() => parseAssetSpec(`BAD-CODE:${issuer}`)).toThrow(/Invalid asset code/);
    expect(() => parseAssetSpec('USDC:NOT-A-KEY')).toThrow(/Invalid asset issuer/);
  });

  it('builds only HTTPS TOML URLs and rejects invalid URLs', () => {
    expect(buildTomlUrl('example.com')).toBe('https://example.com/.well-known/stellar.toml');
    expect(buildTomlUrl('https://example.com/')).toBe(
      'https://example.com/.well-known/stellar.toml',
    );
    expect(buildTomlUrl('http://example.com')).toBeNull();
    expect(buildTomlUrl('')).toBeNull();
    expect(buildTomlUrl('://bad')).toBeNull();
  });

  it('finds matching currencies and handles missing or malformed entries', () => {
    const parsed = parseToml(`
[[CURRENCIES]]
code = "USDC"
issuer = "${issuer}"
name = "USD Coin"
desc = "A stablecoin"
display_decimals = 2
conditions = "Redeemable"
is_asset_anchored = true
anchor_asset_type = "fiat"
anchor_asset_code = "USD"
status = "live"
`);
    expect(findTomlCurrency(parsed, 'USDC', issuer)).toEqual({
      name: 'USD Coin',
      description: 'A stablecoin',
      display_decimals: 2,
      conditions: 'Redeemable',
      anchor_status: true,
      is_asset_anchored: true,
      anchor_asset_type: 'fiat',
      anchor_asset_code: 'USD',
      status: 'live',
    });
    expect(findTomlCurrency(parseToml('CURRENCIES = "bad"'), 'USDC', issuer)).toBeNull();
    expect(findTomlCurrency({ CURRENCIES: ['bad', {}] }, 'USDC', issuer)).toBeNull();
  });

  it('renders table output for metadata and TOML warnings', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const base = {
      asset: assetRecord(),
    };
    renderAssetInfo(base, false, 'example.com', {
      url: 'https://example.com/.well-known/stellar.toml',
      fetched: true,
      matched: true,
      metadata: {
        name: 'USD Coin',
        description: 'A stablecoin',
        display_decimals: 2,
        conditions: 'Redeemable',
        anchor_status: true,
      },
    });
    expect(String(logSpy.mock.calls[0][0])).toContain('USDC');
    renderAssetInfo(base, false, null, {
      url: null,
      fetched: false,
      matched: false,
      metadata: null,
      warning: 'Issuer account has no home_domain',
    });
    renderAssetInfo(base, false, null, {
      url: null,
      fetched: false,
      matched: false,
      metadata: null,
    });
    logSpy.mockRestore();
  });
});

describe('asset info command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    state.config = {};
    state.horizonUrl = '';
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('combines Horizon and TOML metadata in JSON format', async () => {
    state.assetsCall.mockResolvedValueOnce({ records: [assetRecord()] });
    state.accountCall.mockResolvedValueOnce({ home_domain: 'example.com' });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        `[[CURRENCIES]]\ncode = "USDC"\nissuer = "${issuer}"\nname = "USD Coin"\ndescription = "A stablecoin"\ndisplay_decimals = 2\nconditions = "Redeemable"\nis_asset_anchored = true\nstatus = "live"`,
        { status: 200 },
      ),
    );

    await assetCommand.parseAsync([
      'node',
      'asset',
      'info',
      `USDC:${issuer}`,
      '--json',
      '-n',
      'mainnet',
    ]);

    expect(state.horizonUrl).toBe('https://horizon.stellar.org');
    const payload = JSON.parse(String(logSpy.mock.calls[0][0])) as {
      asset_code: string;
      home_domain: string;
      toml: { matched: boolean; metadata: { name: string } };
    };
    expect(payload.asset_code).toBe('USDC');
    expect(payload.home_domain).toBe('example.com');
    expect(payload.toml.matched).toBe(true);
    expect(payload.toml.metadata.name).toBe('USD Coin');
  });

  it('uses configured network and table output', async () => {
    state.config = { network: 'mainnet' };
    state.assetsCall.mockResolvedValueOnce({ records: [assetRecord()] });
    state.accountCall.mockResolvedValueOnce({ home_domain: null });

    await assetCommand.parseAsync(['node', 'asset', 'info', `USDC:${issuer}`]);

    expect(state.horizonUrl).toBe('https://horizon.stellar.org');
    expect(String(logSpy.mock.calls.at(-1)?.[0])).toContain('TOML');
  });

  it('supports --no-toml and reports missing home_domain', async () => {
    state.assetsCall.mockResolvedValueOnce({ records: [assetRecord()] });
    state.accountCall.mockResolvedValueOnce({});
    await assetCommand.parseAsync([
      'node',
      'asset',
      'info',
      `USDC:${issuer}`,
      '--no-toml',
      '--json',
    ]);
    let payload = JSON.parse(String(logSpy.mock.calls[0][0])) as {
      toml: { warning: string };
    };
    expect(payload.toml.warning).toContain('--no-toml');

    logSpy.mockClear();
    state.assetsCall.mockResolvedValueOnce({ records: [assetRecord()] });
    state.accountCall.mockResolvedValueOnce({});
    await assetCommand.parseAsync(['node', 'asset', 'info', `USDC:${issuer}`, '--json']);
    payload = JSON.parse(String(logSpy.mock.calls[0][0])) as {
      toml: { warning: string };
    };
    expect(payload.toml.warning).toContain('no home_domain');
  });

  it('blocks insecure and invalid TOML domains while preserving Horizon data', async () => {
    state.assetsCall.mockResolvedValueOnce({ records: [assetRecord()] });
    state.accountCall.mockResolvedValueOnce({ home_domain: 'http://example.com' });
    await assetCommand.parseAsync(['node', 'asset', 'info', `USDC:${issuer}`, '--json']);
    let payload = JSON.parse(String(logSpy.mock.calls[0][0])) as {
      toml: { warning: string };
    };
    expect(payload.toml.warning).toContain('blocked');

    logSpy.mockClear();
    state.assetsCall.mockResolvedValueOnce({ records: [assetRecord()] });
    state.accountCall.mockResolvedValueOnce({ home_domain: '://bad' });
    await assetCommand.parseAsync(['node', 'asset', 'info', `USDC:${issuer}`, '--json']);
    payload = JSON.parse(String(logSpy.mock.calls[0][0])) as {
      toml: { warning: string };
    };
    expect(payload.toml.warning).toContain('blocked');
  });

  it('handles TOML HTTP, parse, size, fetch, and no-match failures gracefully', async () => {
    state.assetsCall.mockResolvedValue({ records: [assetRecord()] });
    state.accountCall.mockResolvedValue({ home_domain: 'example.com' });
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('missing', { status: 404 }))
      .mockResolvedValueOnce(new Response('NO_EQUALS_SIGN', { status: 200 }))
      .mockResolvedValueOnce(new Response('x'.repeat(102401), { status: 200 }))
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockResolvedValueOnce(
        new Response(`[[CURRENCIES]]\ncode = "OTHER"\nissuer = "${issuer}"`, { status: 200 }),
      );

    for (let i = 0; i < 5; i++) {
      logSpy.mockClear();
      await assetCommand.parseAsync(['node', 'asset', 'info', `USDC:${issuer}`, '--json']);
      const payload = JSON.parse(String(logSpy.mock.calls[0][0])) as {
        asset_code: string;
        toml: { warning?: string };
      };
      expect(payload.asset_code).toBe('USDC');
    }
  });

  it('continues when issuer account lookup fails', async () => {
    state.assetsCall.mockResolvedValueOnce({ records: [assetRecord()] });
    state.accountCall.mockRejectedValueOnce(new Error('Account unavailable'));
    await assetCommand.parseAsync(['node', 'asset', 'info', `USDC:${issuer}`]);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('could not fetch issuer account'),
    );
  });

  it('rejects invalid specs and unknown networks', async () => {
    await assetCommand.parseAsync(['node', 'asset', 'info', 'BAD-ASSET', '--json']);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0])).error).toContain('Expected "CODE:ISSUER"');

    process.exitCode = undefined;
    errorSpy.mockClear();
    await assetCommand.parseAsync(['node', 'asset', 'info', `USDC:${issuer}`, '-n', 'bogus']);
    expect(errorSpy).toHaveBeenCalledWith(
      'Error fetching asset info:',
      expect.stringContaining('Unknown network'),
    );
  });

  it('reports missing assets and Horizon failures', async () => {
    state.assetsCall.mockResolvedValueOnce({ records: [] });
    await assetCommand.parseAsync(['node', 'asset', 'info', `USDC:${issuer}`, '--json']);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0])).error).toContain('was not found');

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.assetsCall.mockRejectedValueOnce('raw Horizon failure');
    await assetCommand.parseAsync(['node', 'asset', 'info', `USDC:${issuer}`]);
    expect(errorSpy).toHaveBeenCalledWith('Error fetching asset info:', 'raw Horizon failure');
  });
});
