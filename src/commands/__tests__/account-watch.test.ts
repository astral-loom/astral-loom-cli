import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Keypair, NotFoundError } from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  targets: [] as { url: string; options: unknown }[],
  call: vi.fn(),
}));

vi.mock('../config.js', () => ({ readConfig: () => state.config }));

vi.mock('../../network-clients.js', () => ({
  createHorizonServer: (url: string, options: unknown) => {
    state.targets.push({ url, options });
    return { accounts: () => ({ accountId: () => ({ call: state.call }) }) };
  },
}));

import { Command } from 'commander';
import {
  diffSnapshots,
  formatChange,
  runWatchBalance,
  takeSnapshot,
  type WatchBalanceOptions,
} from '../../handlers/account-watch.js';
import { accountCommand } from '../account.js';

const ACCOUNT = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();
const USDC = `USDC:${ISSUER}`;

const xlm = (balance: string) => ({ asset_type: 'native', balance });
const usdc = (balance: string) => ({
  asset_type: 'credit_alphanum4',
  asset_code: 'USDC',
  asset_issuer: ISSUER,
  balance,
});
const pool = (balance: string) => ({
  asset_type: 'liquidity_pool_shares',
  liquidity_pool_id: 'abc123',
  balance,
});
type AccountLike = Parameters<typeof takeSnapshot>[0];
const account = (balances: unknown[], subentries = 0, extra: object = {}) =>
  ({ balances, subentry_count: subentries, ...extra }) as unknown as AccountLike;

describe('balance snapshots', () => {
  it('reads native, issued and pool balances and the minimum reserve', () => {
    const snapshot = takeSnapshot(
      account([usdc('5.5000000'), pool('2.0000000'), xlm('100.0000000')], 3, {
        num_sponsoring: 2,
        num_sponsored: 1,
      }),
    );
    expect([...snapshot.balances]).toEqual([
      [USDC, 55_000_000n],
      ['pool:abc123', 20_000_000n],
      ['XLM', 1_000_000_000n],
    ]);
    // (2 + 3 + 2 - 1) * 0.5 XLM
    expect(snapshot.reserve).toBe(30_000_000n);
  });

  it('reports nothing when nothing changed', () => {
    const snapshot = takeSnapshot(account([xlm('1.0000000')]));
    expect(diffSnapshots(snapshot, snapshot)).toEqual([]);
  });

  it('reports increases and decreases exactly, down to one stroop', () => {
    const before = takeSnapshot(account([usdc('922337203685.4775806'), xlm('100.0000000')], 1));
    const after = takeSnapshot(account([usdc('922337203685.4775807'), xlm('90.0000000')], 1));
    expect(diffSnapshots(before, after)).toEqual([
      {
        change: 'increase',
        asset: USDC,
        previous: '922337203685.4775806',
        current: '922337203685.4775807',
        delta: '+0.0000001',
      },
      {
        change: 'decrease',
        asset: 'XLM',
        previous: '100.0000000',
        current: '90.0000000',
        delta: '-10.0000000',
      },
    ]);
  });

  it('reports added and removed trustlines, empty ones included, with the reserve change', () => {
    const without = takeSnapshot(account([xlm('10.0000000')], 0));
    const withEmpty = takeSnapshot(account([usdc('0.0000000'), xlm('10.0000000')], 1));
    expect(diffSnapshots(without, withEmpty)).toEqual([
      { change: 'added', asset: USDC, previous: null, current: '0.0000000', delta: '0.0000000' },
      {
        change: 'reserve',
        asset: 'XLM',
        previous: '1.0000000',
        current: '1.5000000',
        delta: '+0.5000000',
      },
    ]);
    expect(diffSnapshots(withEmpty, without).map((c) => [c.change, c.delta])).toEqual([
      ['removed', '0.0000000'],
      ['reserve', '-0.5000000'],
    ]);
  });

  it('formats each kind of change, colouring gains and losses only', () => {
    const base = { asset: 'XLM', previous: '1.0000000', current: '2.0000000' };
    expect(formatChange({ ...base, change: 'increase', delta: '+1.0000000' }, false)).toBe(
      '+1.0000000 XLM (1.0000000 -> 2.0000000)',
    );
    expect(formatChange({ ...base, change: 'increase', delta: '+1.0000000' }, true)).toContain(
      '\u001b[32m+1.0000000 XLM\u001b[0m',
    );
    expect(formatChange({ ...base, change: 'decrease', delta: '-1.0000000' }, true)).toContain(
      '\u001b[31m-1.0000000 XLM\u001b[0m',
    );
    expect(formatChange({ ...base, change: 'added', delta: '+2.0000000' }, false)).toContain(
      'trustline added, balance 2.0000000',
    );
    expect(formatChange({ ...base, change: 'removed', delta: '-1.0000000' }, false)).toContain(
      'trustline removed, balance was 1.0000000',
    );
    expect(formatChange({ ...base, change: 'reserve', delta: '+0.5000000' }, true)).toBe(
      '+0.5000000 XLM minimum reserve (1.0000000 -> 2.0000000)',
    );
  });
});

describe('account watch-balance', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let listeners: number[];

  const countListeners = () => [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')];
  const printed = (spy: ReturnType<typeof vi.spyOn>) =>
    spy.mock.calls.map((call: unknown[]) => call.join(' '));

  /** Starts a watch; the returned promise settles when the watch ends. */
  function watch(
    options: Partial<WatchBalanceOptions> = {},
    { key = ACCOUNT, source = 'default' }: { key?: string; source?: string } = {},
  ): Promise<void> {
    const command = new Command().option('-n, --network <network>');
    command.setOptionValueWithSource('network', options.network ?? 'testnet', source as 'cli');
    return runWatchBalance(key, { network: 'testnet', interval: '1000', ...options }, command);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv('NO_COLOR', '1');
    state.config = {};
    state.targets = [];
    state.call.mockReset();
    process.exitCode = undefined;
    listeners = countListeners();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    // Whatever the outcome, a watch leaves no timer and no signal handler.
    expect(vi.getTimerCount()).toBe(0);
    expect(countListeners()).toEqual(listeners);
    process.exitCode = undefined;
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('prints the starting balances, then each change, and stops at --max-updates', async () => {
    state.call
      .mockResolvedValueOnce(account([xlm('100.0000000')]))
      .mockResolvedValueOnce(account([xlm('100.0000000')]))
      .mockResolvedValueOnce(account([xlm('110.0000000')]));
    const done = watch({ maxUpdates: '1' });
    await vi.advanceTimersByTimeAsync(2000);
    await done;

    const lines = printed(logSpy);
    expect(lines[0]).toBe(`Watching ${ACCOUNT} on testnet every 1000 ms (Ctrl+C to stop)`);
    expect(lines[1]).toBe('  100.0000000 XLM');
    expect(lines[2]).toBe('  Minimum reserve: 1.0000000 XLM');
    expect(lines).toHaveLength(4);
    expect(lines[3]).toMatch(/Z {2}\+10\.0000000 XLM \(100\.0000000 -> 110\.0000000\)$/);
    expect(state.call).toHaveBeenCalledTimes(3);
    expect(process.exitCode).toBeUndefined();
  });

  it('prints only NDJSON with --json and counts each change, not each poll', async () => {
    state.call
      .mockResolvedValueOnce(account([xlm('10.0000000')]))
      .mockResolvedValueOnce(account([usdc('3.0000000'), xlm('9.0000000')], 1));
    const done = watch({ json: true, maxUpdates: '2' });
    await vi.advanceTimersByTimeAsync(1000);
    await done;

    const events = printed(logSpy).map(
      (line: string) => JSON.parse(line) as Record<string, unknown>,
    );
    expect(events).toHaveLength(2); // the reserve change would have been the third
    expect(events[0]).toEqual({
      timestamp: expect.any(String),
      network: 'testnet',
      account: ACCOUNT,
      change: 'added',
      asset: USDC,
      previous: null,
      current: '3.0000000',
      delta: '+3.0000000',
    });
    expect(events[1]).toMatchObject({ change: 'decrease', asset: 'XLM', delta: '-1.0000000' });
  });

  it.each(['SIGINT', 'SIGTERM'] as const)('stops on %s while waiting', async (name) => {
    state.call.mockResolvedValue(account([xlm('1.0000000')]));
    const done = watch();
    await vi.advanceTimersByTimeAsync(1500);
    process.emit(name);
    await done;
    expect(state.call).toHaveBeenCalledTimes(2);
    expect(process.exitCode).toBeUndefined();
  });

  it('stops on a signal while a request is in flight, first or later', async () => {
    state.call.mockReturnValue(new Promise(() => {}));
    const first = watch();
    await vi.advanceTimersByTimeAsync(0);
    process.emit('SIGINT');
    await first;
    expect(logSpy).not.toHaveBeenCalled();

    state.call.mockReset();
    state.call
      .mockResolvedValueOnce(account([xlm('1.0000000')]))
      .mockReturnValue(new Promise(() => {}));
    const later = watch();
    await vi.advanceTimersByTimeAsync(1000);
    process.emit('SIGINT');
    await later;
    expect(process.exitCode).toBeUndefined();
  });

  it('survives a failed poll without losing the change behind it', async () => {
    state.call
      .mockResolvedValueOnce(account([xlm('1.0000000')]))
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockResolvedValueOnce(account([xlm('4.0000000')]));
    const done = watch({ json: true, maxUpdates: '1' });
    await vi.advanceTimersByTimeAsync(2000);
    await done;
    expect(printed(errorSpy).join('\n')).toContain(
      'Poll failed, retrying in 1000 ms: fetch failed',
    );
    expect(JSON.parse(printed(logSpy)[0])).toMatchObject({ delta: '+3.0000000' });
  });

  it('ends with an error when the account disappears', async () => {
    state.call
      .mockResolvedValueOnce(account([xlm('1.0000000')]))
      .mockRejectedValueOnce(new NotFoundError('Not Found', {} as never));
    const done = watch();
    await vi.advanceTimersByTimeAsync(1000);
    await done;
    expect(process.exitCode).toBe(1);
    expect(printed(errorSpy).join('\n')).toContain('no longer exists on testnet');
  });

  it('fails at once when the first request fails', async () => {
    state.call.mockRejectedValue(new Error('fetch failed'));
    await watch();
    expect(process.exitCode).toBe(3);
    expect(printed(errorSpy).join('\n')).toContain('Error watching balance: fetch failed');

    await watch({ json: true });
    expect(JSON.parse(printed(errorSpy).at(-1) as string)).toMatchObject({ error: 'fetch failed' });
    expect(state.call).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['public key', {}, { key: 'GNOTAKEY' }, 'Invalid Stellar public key'],
    ['network', { network: 'nope' }, { source: 'cli' }, 'Unknown network "nope"'],
    ['short interval', { interval: '999' }, {}, 'Invalid --interval "999"'],
    ['non-numeric interval', { interval: '5s' }, {}, 'Invalid --interval "5s"'],
    ['interval beyond the timer limit', { interval: '2147483648' }, {}, 'Invalid --interval'],
    ['zero --max-updates', { maxUpdates: '0' }, {}, 'Invalid --max-updates "0"'],
    ['plain http endpoint', { horizonUrl: 'http://localhost:8000' }, {}, 'Insecure http://'],
  ])('rejects an invalid %s before any request', async (_label, options, extra, message) => {
    await watch(options, extra);
    expect(process.exitCode).toBe(2);
    expect(printed(errorSpy).join('\n')).toContain(message);
    expect(state.targets).toEqual([]);
  });

  it('uses the saved network, the saved Horizon URL and --allow-http', async () => {
    state.call.mockRejectedValue(new Error('stop'));
    state.config = { network: 'futurenet' };
    await watch();
    state.config = { horizonUrl: 'https://horizon.example.org' };
    await watch();
    await watch({ horizonUrl: 'http://localhost:8000', allowHttp: true });
    expect(state.targets).toEqual([
      { url: 'https://horizon-futurenet.stellar.org', options: { allowHttp: false } },
      { url: 'https://horizon.example.org', options: { allowHttp: false } },
      { url: 'http://localhost:8000', options: { allowHttp: true } },
    ]);
  });

  it('is registered under loom account', async () => {
    await accountCommand.parseAsync(['node', 'account', 'watch-balance', 'GNOTAKEY']);
    expect(process.exitCode).toBe(2);
    expect(printed(errorSpy).join('\n')).toContain('Invalid Stellar public key: "GNOTAKEY"');
  });
});
