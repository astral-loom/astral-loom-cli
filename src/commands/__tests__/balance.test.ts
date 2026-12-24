import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Horizon, Keypair } from '@stellar/stellar-sdk';
import { createHorizonAccountResponse } from '../../testing/fixtures.js';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  horizonUrl: '',
  horizonAllowHttp: false,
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
        constructor(url: string, options?: { allowHttp?: boolean }) {
          state.horizonUrl = url;
          state.horizonAllowHttp = options?.allowHttp === true;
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
    state.horizonAllowHttp = false;
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('rejects invalid Stellar public keys with validation exit code 2', async () => {
    await balanceCommand.parseAsync(['node', 'balance', 'NOT_A_VALID_KEY']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid Stellar public key'));
    expect(process.exitCode).toBe(2);
    expect(state.callMock).not.toHaveBeenCalled();
  });

  it('displays native, issued, and liquidity pool balances on testnet and mainnet', async () => {
    state.callMock.mockResolvedValueOnce(
      createHorizonAccountResponse({
        accountId: validKey,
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
        ] as unknown as Horizon.HorizonApi.BalanceLine[],
      }),
    );

    await balanceCommand.parseAsync(['node', 'balance', validKey]);
    expect(state.horizonUrl).toBe('https://horizon-testnet.stellar.org');
    expect(state.horizonAllowHttp).toBe(false);
    const output = logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
    expect(output).toContain('XLM');
    expect(output).toContain('USDC');
    expect(output).toContain('LP Shares');
    expect(process.exitCode).toBeUndefined();

    state.config = { network: 'mainnet' };
    state.callMock.mockResolvedValueOnce(
      createHorizonAccountResponse({
        balances: [
          {
            asset_type: 'native',
            balance: '50.0000000',
            buying_liabilities: '0.0000000',
            selling_liabilities: '0.0000000',
          },
        ],
      }),
    );
    await balanceCommand.parseAsync(['node', 'balance', validKey]);
    expect(state.horizonUrl).toBe('https://horizon.stellar.org');
  });

  it('maps unknown networks to validation, transport failures to network/general, and timeouts to timeout', async () => {
    await balanceCommand.parseAsync(['node', 'balance', validKey, '-n', 'bogus']);
    expect(errorSpy).toHaveBeenCalledWith(
      'Error fetching balance:',
      expect.stringContaining('Unknown network'),
    );
    expect(process.exitCode).toBe(2);

    process.exitCode = undefined;
    state.callMock.mockRejectedValueOnce(new Error('Account not found'));
    await balanceCommand.parseAsync(['node', 'balance', validKey, '-n', 'testnet']);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    state.callMock.mockRejectedValueOnce('raw string failure');
    await balanceCommand.parseAsync(['node', 'balance', validKey, '-n', 'testnet']);
    expect(errorSpy).toHaveBeenCalledWith('Error fetching balance:', 'raw string failure');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    state.callMock.mockRejectedValueOnce({ status: 504, message: 'gateway timeout' });
    await balanceCommand.parseAsync(['node', 'balance', validKey, '-n', 'testnet']);
    expect(process.exitCode).toBe(7);
  });

  it('prints a 404 hint with network exit code and embeds hints in --json mode', async () => {
    const notFound = { response: { status: 404 }, message: 'Request failed with status code 404' };
    state.callMock.mockRejectedValueOnce(notFound);
    await balanceCommand.parseAsync(['node', 'balance', validKey, '-n', 'testnet']);
    const printed = errorSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
    expect(printed).toContain('Hint (http_404)');
    expect(printed).toContain('loom account create');
    expect(process.exitCode).toBe(3);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.callMock.mockRejectedValueOnce(notFound);
    await balanceCommand.parseAsync(['node', 'balance', validKey, '--json']);
    const payload = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(payload.hint[0].code).toBe('http_404');
    expect(process.exitCode).toBe(3);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await balanceCommand.parseAsync(['node', 'balance', 'NOT_A_VALID_KEY', '--json']);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0])).hint).toEqual([]);
    expect(process.exitCode).toBe(2);

    process.exitCode = undefined;
    state.callMock.mockResolvedValueOnce(
      createHorizonAccountResponse({
        balances: [
          {
            asset_type: 'native',
            balance: '5.0000000',
            buying_liabilities: '0.0000000',
            selling_liabilities: '0.0000000',
          },
        ],
      }),
    );
    await balanceCommand.parseAsync(['node', 'balance', validKey, '--json']);
    const ok = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(ok.account).toBe(validKey);
    expect(ok.balances[0].balance).toBe('5.0000000');
    expect(process.exitCode).toBeUndefined();
  });

  it('validates custom --horizon-url and stored config endpoints', async () => {
    await balanceCommand.parseAsync([
      'node',
      'balance',
      validKey,
      '--horizon-url',
      'http://horizon.example.com',
    ]);
    expect(process.exitCode).toBe(2);
    expect(errorSpy).toHaveBeenCalledWith(
      'Error fetching balance:',
      expect.stringContaining('http://'),
    );

    process.exitCode = undefined;
    errorSpy.mockClear();
    await balanceCommand.parseAsync([
      'node',
      'balance',
      validKey,
      '--horizon-url',
      'http://127.0.0.1:3000',
    ]);
    expect(process.exitCode).toBe(2);

    process.exitCode = undefined;
    state.callMock.mockResolvedValueOnce(createHorizonAccountResponse());
    await balanceCommand.parseAsync([
      'node',
      'balance',
      validKey,
      '--horizon-url',
      'http://127.0.0.1:3000',
      '--allow-http',
    ]);
    expect(state.horizonUrl).toBe('http://127.0.0.1:3000');
    expect(state.horizonAllowHttp).toBe(true);
    expect(process.exitCode).toBeUndefined();

    process.exitCode = undefined;
    state.config = { horizonUrl: 'https://169.254.169.254/latest' };
    await balanceCommand.parseAsync(['node', 'balance', validKey]);
    expect(process.exitCode).toBe(2);
    expect(errorSpy).toHaveBeenCalledWith(
      'Error fetching balance:',
      expect.stringContaining('metadata'),
    );
  });
});
