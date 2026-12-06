import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  horizonUrl: '',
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
        accounts() {
          return {
            accountId: () => ({
              call: state.callMock,
            }),
          };
        }
      },
    },
  };
});

import { balanceCommand } from '../balance.js';

const validKey = Keypair.random().publicKey();
const validIssuer = Keypair.random().publicKey();

describe('balance command', () => {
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

  it('rejects invalid Stellar public keys with exitCode 1', async () => {
    await balanceCommand.parseAsync(['node', 'balance', 'NOT_A_VALID_KEY']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid Stellar public key'));
    expect(process.exitCode).toBe(1);
    expect(state.callMock).not.toHaveBeenCalled();
  });

  it('displays native, issued, and liquidity pool balances on testnet and mainnet', async () => {
    state.callMock.mockResolvedValueOnce({
      balances: [
        { asset_type: 'native', balance: '100.0000000' },
        {
          asset_type: 'credit_alphanum4',
          asset_code: 'USDC',
          asset_issuer: validIssuer,
          balance: '25.0000000',
          limit: '1000.0000000',
        },
        {
          asset_type: 'liquidity_pool_shares',
          liquidity_pool_id: 'abcdef1234567890abcdef',
          balance: '10.0000000',
        },
        {
          asset_type: 'liquidity_pool_shares',
          balance: '1.0000000',
        },
        {
          asset_type: 'credit_alphanum12',
          asset_code: 'SHORT',
          asset_issuer: 'SHORTKEY',
          balance: '5.0000000',
        },
        {
          asset_type: 'credit_alphanum4',
          balance: '0.0000000',
        },
      ],
    });

    await balanceCommand.parseAsync(['node', 'balance', validKey]);
    expect(state.horizonUrl).toBe('https://horizon-testnet.stellar.org');
    const output = logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
    expect(output).toContain('XLM');
    expect(output).toContain('USDC');
    expect(output).toContain('LP Shares');
    expect(process.exitCode).toBeUndefined();

    state.config = { network: 'mainnet' };
    state.callMock.mockResolvedValueOnce({
      balances: [{ asset_type: 'native', balance: '50.0000000' }],
    });
    await balanceCommand.parseAsync(['node', 'balance', validKey]);
    expect(state.horizonUrl).toBe('https://horizon.stellar.org');
  });

  it('sets exitCode 1 on unknown network or Horizon failure', async () => {
    await balanceCommand.parseAsync(['node', 'balance', validKey, '-n', 'bogus']);
    expect(errorSpy).toHaveBeenCalledWith(
      'Error fetching balance:',
      expect.stringContaining('Unknown network'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    state.callMock.mockRejectedValueOnce(new Error('Account not found'));
    await balanceCommand.parseAsync(['node', 'balance', validKey, '-n', 'testnet']);
    process.exitCode = undefined;
    state.callMock.mockRejectedValueOnce('raw string failure');
    await balanceCommand.parseAsync(['node', 'balance', validKey, '-n', 'testnet']);
    expect(errorSpy).toHaveBeenCalledWith('Error fetching balance:', 'raw string failure');
    expect(process.exitCode).toBe(1);
  });

  it('outputs clean parseable JSON with native, issued, and LP balances when --json is passed', async () => {
    const balances = [
      { asset_type: 'native', balance: '100.0000000' },
      {
        asset_type: 'credit_alphanum4',
        asset_code: 'USDC',
        asset_issuer: validIssuer,
        balance: '25.0000000',
        limit: '1000.0000000',
      },
      {
        asset_type: 'liquidity_pool_shares',
        liquidity_pool_id: 'abcdef1234567890abcdef',
        balance: '10.0000000',
      },
    ];
    state.callMock.mockResolvedValueOnce({ balances });

    await balanceCommand.parseAsync(['node', 'balance', validKey, '-n', 'testnet', '--json']);

    expect(logSpy).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(String(logSpy.mock.calls[0][0])) as {
      publicKey: string;
      network: string;
      balances: typeof balances;
    };
    expect(parsed).toEqual({
      publicKey: validKey,
      network: 'testnet',
      balances,
    });
    expect(process.exitCode).toBeUndefined();
  });
});
