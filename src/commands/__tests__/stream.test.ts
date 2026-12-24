import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Keypair } from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  payments: null as null | (() => unknown),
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
        payments(): unknown {
          if (!state.payments) throw new Error('No Horizon stub installed for this test.');
          return state.payments();
        }
      },
    },
  };
});

import {
  DEFAULT_RECONNECT_BASE_MS,
  MAX_RECONNECT_DELAY_MS,
  formatPaymentLine,
  matchesFilters,
  normalizePayment,
  parseCountOption,
  parseDirection,
  readCursorFile,
  reconnectDelayMs,
  streamCommand,
  streamPayments,
  writeCursorFile,
  type PaymentSummary,
} from '../stream.js';

const ACCOUNT = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();

type StreamHandlers = { onmessage: (r: unknown) => void; onerror: (e: unknown) => void };

function paymentRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: '1',
    paging_token: '1000',
    type: 'payment',
    created_at: '2026-01-01T00:00:00Z',
    from: OTHER,
    to: ACCOUNT,
    amount: '25.0000000',
    asset_type: 'native',
    transaction_hash: 'hash1',
    ...overrides,
  };
}

/**
 * A Horizon payments double. `sessions` supplies one handler script per
 * connection, so a reconnect can be scripted distinctly from the first open.
 */
function fakeServer(sessions: Array<(handlers: StreamHandlers) => () => void>) {
  const cursors: string[] = [];
  let opened = 0;
  const builder = {
    forAccount: () => builder,
    cursor: (c: string) => {
      cursors.push(c);
      return builder;
    },
    stream: (handlers: StreamHandlers) => {
      const session = sessions[Math.min(opened, sessions.length - 1)];
      opened += 1;
      return session ? session(handlers) : (): void => {};
    },
  };
  return {
    server: { payments: () => builder },
    cursors,
    get opened() {
      return opened;
    },
  };
}

let tempDir: string;

beforeEach(() => {
  state.config = {};
  state.payments = null;
  process.exitCode = undefined;
  tempDir = mkdtempSync(join(tmpdir(), 'loom-stream-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  rmSync(tempDir, { recursive: true, force: true });
});

describe('normalizePayment', () => {
  it('flattens a native payment and labels it incoming', () => {
    expect(normalizePayment(paymentRecord(), ACCOUNT)).toEqual<PaymentSummary>({
      id: '1',
      pagingToken: '1000',
      type: 'payment',
      createdAt: '2026-01-01T00:00:00Z',
      from: OTHER,
      to: ACCOUNT,
      amount: '25.0000000',
      assetCode: 'XLM',
      assetIssuer: null,
      direction: 'in',
      transactionHash: 'hash1',
    });
  });

  it('labels a payment leaving the account as outgoing', () => {
    const payment = normalizePayment(paymentRecord({ from: ACCOUNT, to: OTHER }), ACCOUNT);

    expect(payment.direction).toBe('out');
  });

  it('carries the code and issuer of a credit asset', () => {
    const payment = normalizePayment(
      paymentRecord({ asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: OTHER }),
      ACCOUNT,
    );

    expect(payment).toMatchObject({ assetCode: 'USDC', assetIssuer: OTHER });
  });

  it('maps create_account onto the common shape', () => {
    // Horizon names these funder/account and starting_balance, so without
    // mapping, every downstream filter would need a special case.
    const payment = normalizePayment(
      {
        id: '2',
        paging_token: '2000',
        type: 'create_account',
        created_at: '2026-01-02T00:00:00Z',
        funder: OTHER,
        account: ACCOUNT,
        starting_balance: '100.0000000',
        transaction_hash: 'hash2',
      },
      ACCOUNT,
    );

    expect(payment).toMatchObject({
      from: OTHER,
      to: ACCOUNT,
      amount: '100.0000000',
      assetCode: 'XLM',
      direction: 'in',
    });
  });

  it('marks a payment touching neither side as unknown rather than guessing', () => {
    const payment = normalizePayment(paymentRecord({ from: OTHER, to: OTHER }), ACCOUNT);

    expect(payment.direction).toBe('unknown');
  });

  it('tolerates a record with fields missing entirely', () => {
    const payment = normalizePayment({}, ACCOUNT);

    expect(payment).toMatchObject({ id: '', amount: '', direction: 'unknown' });
  });
});

describe('matchesFilters', () => {
  const incoming = normalizePayment(paymentRecord(), ACCOUNT);
  const outgoing = normalizePayment(paymentRecord({ from: ACCOUNT, to: OTHER }), ACCOUNT);
  const usdc = normalizePayment(
    paymentRecord({ asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: OTHER }),
    ACCOUNT,
  );

  it('passes everything when no filter is set', () => {
    expect(matchesFilters(incoming, { direction: 'all' })).toBe(true);
    expect(matchesFilters(outgoing, { direction: 'all' })).toBe(true);
  });

  it('filters by direction', () => {
    expect(matchesFilters(incoming, { direction: 'in' })).toBe(true);
    expect(matchesFilters(outgoing, { direction: 'in' })).toBe(false);
    expect(matchesFilters(outgoing, { direction: 'out' })).toBe(true);
  });

  it('filters by asset code, ignoring case', () => {
    expect(matchesFilters(usdc, { direction: 'all', assetCode: 'usdc' })).toBe(true);
    expect(matchesFilters(incoming, { direction: 'all', assetCode: 'USDC' })).toBe(false);
  });

  it('never surfaces an unattributable payment under a direction filter', () => {
    const unknown = normalizePayment(paymentRecord({ from: OTHER, to: OTHER }), ACCOUNT);

    expect(matchesFilters(unknown, { direction: 'in' })).toBe(false);
    expect(matchesFilters(unknown, { direction: 'out' })).toBe(false);
    expect(matchesFilters(unknown, { direction: 'all' })).toBe(true);
  });
});

describe('formatPaymentLine', () => {
  it('shows the counterparty and an arrow for direction', () => {
    expect(formatPaymentLine(normalizePayment(paymentRecord(), ACCOUNT))).toContain(
      `← 25.0000000 XLM`,
    );
    expect(
      formatPaymentLine(normalizePayment(paymentRecord({ from: ACCOUNT, to: OTHER }), ACCOUNT)),
    ).toContain('→');
  });

  it('falls back to a neutral marker for an unattributable payment', () => {
    const line = formatPaymentLine(
      normalizePayment(paymentRecord({ from: OTHER, to: OTHER }), ACCOUNT),
    );

    expect(line).toContain('·');
  });

  it('stays readable when amount and timestamp are missing', () => {
    expect(formatPaymentLine(normalizePayment({}, ACCOUNT))).toContain('0');
  });
});

describe('cursor files', () => {
  it('returns undefined when the file does not exist', () => {
    expect(readCursorFile(join(tempDir, 'absent'))).toBeUndefined();
  });

  it('round-trips a cursor', () => {
    const file = join(tempDir, 'nested', 'cursor.txt');

    writeCursorFile(file, '12345');

    expect(readCursorFile(file)).toBe('12345');
    expect(readFileSync(file, 'utf8')).toBe('12345\n');
  });

  it('treats an empty file as no cursor', () => {
    const file = join(tempDir, 'empty');
    writeFileSync(file, '   \n');

    expect(readCursorFile(file)).toBeUndefined();
  });
});

describe('reconnectDelayMs', () => {
  it('backs off exponentially from the base delay', () => {
    expect(reconnectDelayMs(1)).toBe(DEFAULT_RECONNECT_BASE_MS);
    expect(reconnectDelayMs(2)).toBe(DEFAULT_RECONNECT_BASE_MS * 2);
    expect(reconnectDelayMs(3)).toBe(DEFAULT_RECONNECT_BASE_MS * 4);
  });

  it('caps the delay so a long outage still retries promptly', () => {
    expect(reconnectDelayMs(50)).toBe(MAX_RECONNECT_DELAY_MS);
  });

  it('treats a zero or negative attempt as the first', () => {
    expect(reconnectDelayMs(0)).toBe(DEFAULT_RECONNECT_BASE_MS);
  });
});

describe('option parsing', () => {
  it.each(['0', '-2', 'abc', '1.5', ''])('rejects %o as a count', (input) => {
    expect(() => parseCountOption(input, '--max-events')).toThrow(/Invalid --max-events/);
  });

  it('accepts a positive integer count', () => {
    expect(parseCountOption(' 7 ', '--max-events')).toBe(7);
  });

  it('rejects a count beyond safe integer range', () => {
    expect(() => parseCountOption('9007199254740993', '--max-events')).toThrow();
  });

  it.each(['in', 'OUT', ' all '])('accepts direction %o', (input) => {
    expect(['in', 'out', 'all']).toContain(parseDirection(input));
  });

  it('rejects an unknown direction', () => {
    expect(() => parseDirection('sideways')).toThrow(/Invalid --direction/);
  });
});

describe('streamPayments', () => {
  it('emits matching payments and stops at --max-events', async () => {
    const emitted: string[] = [];
    const { server } = fakeServer([
      (handlers) => {
        queueMicrotask(() => {
          handlers.onmessage(paymentRecord({ paging_token: '1' }));
          handlers.onmessage(paymentRecord({ paging_token: '2' }));
          handlers.onmessage(paymentRecord({ paging_token: '3' }));
        });
        return (): void => {};
      },
    ]);

    const count = await streamPayments({
      account: ACCOUNT,
      maxEvents: 2,
      createServer: () => server as never,
      onPayment: (p) => emitted.push(p.pagingToken),
    });

    expect(count).toBe(2);
    expect(emitted).toEqual(['1', '2']);
  });

  it('applies direction and asset filters without counting them', async () => {
    const emitted: string[] = [];
    const { server } = fakeServer([
      (handlers) => {
        queueMicrotask(() => {
          handlers.onmessage(paymentRecord({ paging_token: '1' }));
          handlers.onmessage(paymentRecord({ paging_token: '2', from: ACCOUNT, to: OTHER }));
          handlers.onmessage(
            paymentRecord({
              paging_token: '3',
              asset_type: 'credit_alphanum4',
              asset_code: 'USDC',
              asset_issuer: OTHER,
            }),
          );
        });
        return (): void => {};
      },
    ]);

    const count = await streamPayments({
      account: ACCOUNT,
      direction: 'in',
      assetCode: 'USDC',
      maxEvents: 1,
      createServer: () => server as never,
      onPayment: (p) => emitted.push(p.pagingToken),
    });

    expect(count).toBe(1);
    expect(emitted).toEqual(['3']);
  });

  it('reconnects from the last token, not from now, so nothing is lost', async () => {
    const emitted: string[] = [];
    const fake = fakeServer([
      (handlers) => {
        queueMicrotask(() => {
          handlers.onmessage(paymentRecord({ paging_token: '100' }));
          handlers.onerror(new Error('sse dropped'));
        });
        return (): void => {};
      },
      (handlers) => {
        queueMicrotask(() => handlers.onmessage(paymentRecord({ paging_token: '101' })));
        return (): void => {};
      },
    ]);

    const count = await streamPayments({
      account: ACCOUNT,
      maxEvents: 2,
      createServer: () => fake.server as never,
      sleep: () => Promise.resolve(),
      onPayment: (p) => emitted.push(p.pagingToken),
    });

    expect(count).toBe(2);
    // Resuming from "now" would silently drop whatever landed during the gap.
    expect(fake.cursors).toEqual(['now', '100']);
    expect(emitted).toEqual(['100', '101']);
  });

  it('reports each reconnect with a growing backoff', async () => {
    const attempts: Array<{ attempt: number; delayMs: number }> = [];
    const fake = fakeServer([
      (handlers) => {
        queueMicrotask(() => handlers.onerror(new Error('drop 1')));
        return (): void => {};
      },
      (handlers) => {
        queueMicrotask(() => handlers.onerror(new Error('drop 2')));
        return (): void => {};
      },
      (handlers) => {
        queueMicrotask(() => handlers.onmessage(paymentRecord()));
        return (): void => {};
      },
    ]);

    await streamPayments({
      account: ACCOUNT,
      maxEvents: 1,
      createServer: () => fake.server as never,
      sleep: () => Promise.resolve(),
      onReconnect: (attempt, delayMs) => attempts.push({ attempt, delayMs }),
    });

    expect(attempts).toEqual([
      { attempt: 1, delayMs: DEFAULT_RECONNECT_BASE_MS },
      { attempt: 2, delayMs: DEFAULT_RECONNECT_BASE_MS * 2 },
    ]);
  });

  it('resets the backoff after a successful message', async () => {
    const attempts: number[] = [];
    const fake = fakeServer([
      (handlers) => {
        queueMicrotask(() => handlers.onerror(new Error('drop')));
        return (): void => {};
      },
      (handlers) => {
        queueMicrotask(() => {
          handlers.onmessage(paymentRecord({ paging_token: '10' }));
          handlers.onerror(new Error('drop again'));
        });
        return (): void => {};
      },
      (handlers) => {
        queueMicrotask(() => handlers.onmessage(paymentRecord({ paging_token: '11' })));
        return (): void => {};
      },
    ]);

    await streamPayments({
      account: ACCOUNT,
      maxEvents: 2,
      createServer: () => fake.server as never,
      sleep: () => Promise.resolve(),
      onReconnect: (attempt) => attempts.push(attempt),
    });

    // A healthy message means the next drop is a fresh outage, not a
    // continuing one, so the delay must not keep climbing.
    expect(attempts).toEqual([1, 1]);
  });

  it('never delivers the same paging token twice', async () => {
    const emitted: string[] = [];
    const fake = fakeServer([
      (handlers) => {
        queueMicrotask(() => {
          handlers.onmessage(paymentRecord({ paging_token: '100' }));
          handlers.onerror(new Error('drop'));
        });
        return (): void => {};
      },
      (handlers) => {
        queueMicrotask(() => {
          // Horizon treats a resumed cursor as inclusive, so it replays this one.
          handlers.onmessage(paymentRecord({ paging_token: '100' }));
          handlers.onmessage(paymentRecord({ paging_token: '101' }));
        });
        return (): void => {};
      },
    ]);

    const count = await streamPayments({
      account: ACCOUNT,
      maxEvents: 2,
      createServer: () => fake.server as never,
      sleep: () => Promise.resolve(),
      onPayment: (p) => emitted.push(p.pagingToken),
    });

    expect(count).toBe(2);
    expect(emitted).toEqual(['100', '101']);
  });

  it('resumes from a saved cursor file across restarts', async () => {
    const file = join(tempDir, 'cursor.txt');
    writeCursorFile(file, '555');
    const fake = fakeServer([
      (handlers) => {
        queueMicrotask(() => handlers.onmessage(paymentRecord({ paging_token: '556' })));
        return (): void => {};
      },
    ]);

    await streamPayments({
      account: ACCOUNT,
      maxEvents: 1,
      saveCursorPath: file,
      createServer: () => fake.server as never,
    });

    expect(fake.cursors[0]).toBe('555');
    expect(readCursorFile(file)).toBe('556');
  });

  it('prefers an explicit --cursor over the saved file', async () => {
    const file = join(tempDir, 'cursor.txt');
    writeCursorFile(file, '555');
    const fake = fakeServer([
      (handlers) => {
        queueMicrotask(() => handlers.onmessage(paymentRecord({ paging_token: '900' })));
        return (): void => {};
      },
    ]);

    await streamPayments({
      account: ACCOUNT,
      cursor: '800',
      maxEvents: 1,
      saveCursorPath: file,
      createServer: () => fake.server as never,
    });

    expect(fake.cursors[0]).toBe('800');
  });

  it('does not advance the saved cursor past a filtered-out payment it never showed', async () => {
    const file = join(tempDir, 'cursor.txt');
    const fake = fakeServer([
      (handlers) => {
        queueMicrotask(() => {
          handlers.onmessage(paymentRecord({ paging_token: '1', from: ACCOUNT, to: OTHER }));
          handlers.onmessage(paymentRecord({ paging_token: '2' }));
        });
        return (): void => {};
      },
    ]);

    await streamPayments({
      account: ACCOUNT,
      direction: 'in',
      maxEvents: 1,
      saveCursorPath: file,
      createServer: () => fake.server as never,
    });

    // Only a delivered payment is worth resuming from.
    expect(readCursorFile(file)).toBe('2');
  });

  it('stops when the signal aborts', async () => {
    const controller = new AbortController();
    let closes = 0;
    const fake = fakeServer([
      (handlers) => {
        queueMicrotask(() => {
          handlers.onmessage(paymentRecord());
          controller.abort();
        });
        return () => {
          closes += 1;
        };
      },
    ]);

    const count = await streamPayments({
      account: ACCOUNT,
      signal: controller.signal,
      createServer: () => fake.server as never,
    });

    expect(count).toBe(1);
    expect(closes).toBe(1);
  });

  it('does not open a stream when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const fake = fakeServer([
      () => {
        throw new Error('must not open');
      },
    ]);

    await expect(
      streamPayments({
        account: ACCOUNT,
        signal: controller.signal,
        createServer: () => fake.server as never,
      }),
    ).resolves.toBe(0);
    expect(fake.opened).toBe(0);
  });

  it('survives a stream handle that throws when closed', async () => {
    const fake = fakeServer([
      (handlers) => {
        queueMicrotask(() => handlers.onmessage(paymentRecord()));
        return () => {
          throw new Error('already closed');
        };
      },
    ]);

    await expect(
      streamPayments({ account: ACCOUNT, maxEvents: 1, createServer: () => fake.server as never }),
    ).resolves.toBe(1);
  });

  it('ignores a record with no paging token rather than corrupting the cursor', async () => {
    const file = join(tempDir, 'cursor.txt');
    const fake = fakeServer([
      (handlers) => {
        queueMicrotask(() => {
          handlers.onmessage(paymentRecord({ paging_token: undefined }));
        });
        return (): void => {};
      },
    ]);

    const count = await streamPayments({
      account: ACCOUNT,
      maxEvents: 1,
      saveCursorPath: file,
      createServer: () => fake.server as never,
    });

    expect(count).toBe(1);
    expect(readCursorFile(file)).toBeUndefined();
  });

  it('uses the saved network when --network was not given on the command line', async () => {
    state.config = { network: 'mainnet' };
    const seen: string[] = [];
    const fake = fakeServer([
      (handlers) => {
        queueMicrotask(() => handlers.onmessage(paymentRecord()));
        return (): void => {};
      },
    ]);

    await streamPayments({
      account: ACCOUNT,
      network: 'testnet',
      networkFromCli: false,
      maxEvents: 1,
      createServer: (url) => {
        seen.push(url);
        return fake.server as never;
      },
    });

    expect(seen[0]).toContain('horizon.stellar.org');
  });

  it('prefers a saved horizon URL over the network default', async () => {
    state.config = { horizonUrl: 'https://saved.example/horizon' };
    const seen: string[] = [];
    const fake = fakeServer([
      (handlers) => {
        queueMicrotask(() => handlers.onmessage(paymentRecord()));
        return (): void => {};
      },
    ]);

    await streamPayments({
      account: ACCOUNT,
      maxEvents: 1,
      createServer: (url) => {
        seen.push(url);
        return fake.server as never;
      },
    });

    expect(seen[0]).toBe('https://saved.example/horizon');
  });
});

describe('command wiring', () => {
  it('rejects an invalid public key with a failing exit code', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await streamCommand.parseAsync(['node', 'loom', 'payments', 'not-a-key']);

    expect(process.exitCode).toBe(1);
    expect(errorSpy.mock.calls.flat().join(' ')).toMatch(/Invalid Stellar public key/);
  });

  it('rejects an unknown --direction before opening a stream', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await streamCommand.parseAsync([
      'node',
      'loom',
      'payments',
      ACCOUNT,
      '--direction',
      'sideways',
    ]);

    expect(process.exitCode).toBe(1);
    expect(errorSpy.mock.calls.flat().join(' ')).toMatch(/Invalid --direction/);
  });

  it('rejects a non-numeric --max-events', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await streamCommand.parseAsync(['node', 'loom', 'payments', ACCOUNT, '--max-events', 'lots']);

    expect(process.exitCode).toBe(1);
    expect(errorSpy.mock.calls.flat().join(' ')).toMatch(/Invalid --max-events/);
  });

  it('emits NDJSON and no summary line under --json', async () => {
    const fake = fakeServer([
      (handlers) => {
        queueMicrotask(() => handlers.onmessage(paymentRecord()));
        return (): void => {};
      },
    ]);
    state.payments = () => fake.server.payments();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await streamCommand.parseAsync([
      'node',
      'loom',
      'payments',
      ACCOUNT,
      '--max-events',
      '1',
      '--json',
    ]);

    const lines = logSpy.mock.calls.flat() as string[];
    expect(JSON.parse(lines[0] as string)).toMatchObject({ pagingToken: '1000' });
    expect(lines).toHaveLength(1);
  });

  it('prints a human summary without --json', async () => {
    const fake = fakeServer([
      (handlers) => {
        queueMicrotask(() => handlers.onmessage(paymentRecord()));
        return (): void => {};
      },
    ]);
    state.payments = () => fake.server.payments();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await streamCommand.parseAsync(['node', 'loom', 'payments', ACCOUNT, '--max-events', '1']);

    expect(logSpy.mock.calls.flat().join('\n')).toContain('Stopped after 1 payment(s).');
  });

  it('warns about a reconnect on stderr so NDJSON on stdout stays clean', async () => {
    const fake = fakeServer([
      (handlers) => {
        queueMicrotask(() => handlers.onerror(new Error('drop')));
        return (): void => {};
      },
      (handlers) => {
        queueMicrotask(() => handlers.onmessage(paymentRecord()));
        return (): void => {};
      },
    ]);
    state.payments = () => fake.server.payments();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await streamCommand.parseAsync(['node', 'loom', 'payments', ACCOUNT, '--max-events', '1']);

    expect(errorSpy.mock.calls.flat().join(' ')).toMatch(/reconnecting in/);
  });

  it('removes its SIGINT listener so repeated runs do not leak handlers', async () => {
    const fake = fakeServer([
      (handlers) => {
        queueMicrotask(() => handlers.onmessage(paymentRecord()));
        return (): void => {};
      },
    ]);
    state.payments = () => fake.server.payments();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const before = process.listenerCount('SIGINT');

    await streamCommand.parseAsync(['node', 'loom', 'payments', ACCOUNT, '--max-events', '1']);

    expect(process.listenerCount('SIGINT')).toBe(before);
  });
});
