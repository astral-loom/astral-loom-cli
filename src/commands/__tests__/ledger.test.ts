import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  /** Swapped per test so the command actions, which build their own
   *  Horizon.Server, can be driven without opening a socket. */
  ledgers: null as null | (() => unknown),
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
        ledgers(): unknown {
          if (!state.ledgers) throw new Error('No Horizon stub installed for this test.');
          return state.ledgers();
        }
      },
    },
  };
});

import {
  fetchLedger,
  formatLedgerLine,
  formatLedgerTable,
  ledgerCommand,
  normalizeLedger,
  parseLedgerSequence,
  watchLedgers,
  type LedgerSummary,
} from '../ledger.js';

/** A Horizon ledger record as the API actually returns it. */
const record = {
  sequence: 1234,
  hash: 'abc123',
  closed_at: '2026-01-01T00:00:00Z',
  successful_transaction_count: 7,
  failed_transaction_count: 2,
  operation_count: 11,
  protocol_version: 21,
  base_fee_in_stroops: 100,
  base_reserve_in_stroops: 5000000,
};

type StreamHandlers = { onmessage: (r: unknown) => void; onerror: (e: unknown) => void };

/** A Horizon double whose ledger calls are all stubbed. */
function fakeServer(
  overrides: {
    ledgerCall?: () => Promise<unknown>;
    pageCall?: () => Promise<unknown>;
    stream?: (handlers: StreamHandlers) => () => void;
  } = {},
) {
  const builder = {
    ledger: (seq: number) => ({
      call:
        overrides.ledgerCall ??
        ((): Promise<unknown> => Promise.resolve({ ...record, sequence: seq })),
    }),
    order: () => builder,
    limit: () => builder,
    cursor: () => builder,
    call: overrides.pageCall ?? ((): Promise<unknown> => Promise.resolve({ records: [record] })),
    stream: overrides.stream ?? ((): (() => void) => (): void => {}),
  };
  return { server: { ledgers: () => builder } };
}

beforeEach(() => {
  state.config = {};
  state.ledgers = null;
  process.exitCode = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe('normalizeLedger', () => {
  it('maps Horizon snake_case onto the reported fields', () => {
    expect(normalizeLedger(record)).toEqual<LedgerSummary>({
      sequence: 1234,
      hash: 'abc123',
      closedAt: '2026-01-01T00:00:00Z',
      successfulTransactionCount: 7,
      failedTransactionCount: 2,
      operationCount: 11,
      protocolVersion: 21,
      baseFeeInStroops: 100,
      baseReserveInStroops: 5000000,
    });
  });

  it('coerces numeric fields Horizon has encoded as strings', () => {
    const normalized = normalizeLedger({
      ...record,
      base_fee_in_stroops: '100' as unknown as number,
      operation_count: '11' as unknown as number,
    });

    expect(normalized.baseFeeInStroops).toBe(100);
    expect(normalized.operationCount).toBe(11);
  });

  it('falls back rather than emitting NaN or undefined for absent fields', () => {
    const normalized = normalizeLedger({});

    expect(normalized).toMatchObject({ sequence: 0, hash: '', closedAt: '', operationCount: 0 });
    expect(Number.isNaN(normalized.baseFeeInStroops)).toBe(false);
  });
});

describe('parseLedgerSequence', () => {
  it.each(['0', '-1', '1.5', 'abc', '', ' '])('rejects %o', (input) => {
    expect(() => parseLedgerSequence(input)).toThrow(/Invalid ledger sequence/);
  });

  it('accepts a positive integer, ignoring surrounding whitespace', () => {
    expect(parseLedgerSequence(' 42 ')).toBe(42);
  });

  it('rejects a value beyond safe integer range instead of silently rounding', () => {
    expect(() => parseLedgerSequence('9007199254740993')).toThrow(/Invalid ledger sequence/);
  });
});

describe('formatting', () => {
  it('renders every reported metric in the table', () => {
    const output = formatLedgerTable(normalizeLedger(record));

    expect(output).toContain('1234');
    expect(output).toContain('7/2');
    expect(output).toContain('21');
    expect(output).toContain('5000000');
  });

  it('shows a placeholder rather than an empty cell for missing values', () => {
    expect(formatLedgerTable(normalizeLedger({}))).toContain('-');
  });

  it('renders a compact single line for watch output', () => {
    const line = formatLedgerLine(normalizeLedger(record));

    expect(line).toContain('#1234');
    expect(line).toContain('tx 7/2');
    expect(line).toContain('protocol 21');
  });

  it('keeps the line readable when the close time is absent', () => {
    expect(formatLedgerLine(normalizeLedger({ sequence: 1 }))).toContain('-');
  });
});

describe('fetchLedger', () => {
  it('reads the requested ledger when a sequence is given', async () => {
    const { server } = fakeServer();

    const ledger = await fetchLedger(99, { createServer: () => server as never }, true);

    expect(ledger.sequence).toBe(99);
  });

  it('reads the newest record when no sequence is given', async () => {
    const { server } = fakeServer();

    const ledger = await fetchLedger(undefined, { createServer: () => server as never }, true);

    // Horizon has no "latest ledger" route, so the newest record of a
    // descending page is the only way to get it.
    expect(ledger.sequence).toBe(1234);
  });

  it('fails loudly when Horizon returns an empty page', async () => {
    const { server } = fakeServer({ pageCall: () => Promise.resolve({ records: [] }) });

    await expect(
      fetchLedger(undefined, { createServer: () => server as never }, true),
    ).rejects.toThrow(/no ledgers/i);
  });

  it('prefers the saved config horizon URL over the network default', async () => {
    state.config = { horizonUrl: 'https://saved.example/horizon' };
    const seen: string[] = [];
    const { server } = fakeServer();

    await fetchLedger(
      1,
      {
        createServer: (url) => {
          seen.push(url);
          return server as never;
        },
      },
      true,
    );

    expect(seen).toEqual(['https://saved.example/horizon']);
  });

  it('uses the saved network when --network was not passed on the command line', async () => {
    state.config = { network: 'mainnet' };
    const seen: string[] = [];
    const { server } = fakeServer();

    await fetchLedger(
      1,
      {
        network: 'testnet',
        createServer: (url) => {
          seen.push(url);
          return server as never;
        },
      },
      false,
    );

    expect(seen[0]).toContain('horizon.stellar.org');
  });

  it('defaults to testnet when no network reaches it at all', async () => {
    const seen: string[] = [];
    const { server } = fakeServer();

    await fetchLedger(
      1,
      {
        createServer: (url) => {
          seen.push(url);
          return server as never;
        },
      },
      true,
    );

    expect(seen[0]).toContain('horizon-testnet.stellar.org');
  });
});

describe('watchLedgers', () => {
  it('stops after --max-ledgers and closes the stream', async () => {
    let closes = 0;
    const emitted: number[] = [];
    const { server } = fakeServer({
      stream: (handlers) => {
        queueMicrotask(() => {
          handlers.onmessage({ ...record, sequence: 1 });
          handlers.onmessage({ ...record, sequence: 2 });
          handlers.onmessage({ ...record, sequence: 3 });
        });
        return () => {
          closes += 1;
        };
      },
    });

    const count = await watchLedgers({
      maxLedgers: 2,
      createServer: () => server as never,
      onLedger: (l) => emitted.push(l.sequence),
    });

    expect(count).toBe(2);
    // A third message arrived after the limit; it must not be delivered.
    expect(emitted).toEqual([1, 2]);
    expect(closes).toBe(1);
  });

  it('stops and closes the stream when the signal aborts', async () => {
    let closes = 0;
    const controller = new AbortController();
    const { server } = fakeServer({
      stream: (handlers) => {
        queueMicrotask(() => {
          handlers.onmessage(record);
          controller.abort();
        });
        return () => {
          closes += 1;
        };
      },
    });

    const count = await watchLedgers({
      signal: controller.signal,
      createServer: () => server as never,
    });

    expect(count).toBe(1);
    expect(closes).toBe(1);
  });

  it('returns immediately when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const { server } = fakeServer();

    await expect(
      watchLedgers({ signal: controller.signal, createServer: () => server as never }),
    ).resolves.toBe(0);
  });

  it('rejects and still closes the stream when Horizon errors', async () => {
    let closes = 0;
    const { server } = fakeServer({
      stream: (handlers) => {
        queueMicrotask(() => handlers.onerror(new Error('stream died')));
        return () => {
          closes += 1;
        };
      },
    });

    await expect(watchLedgers({ createServer: () => server as never })).rejects.toThrow(
      'stream died',
    );
    expect(closes).toBe(1);
  });

  it('wraps a non-Error stream failure so the message is never "[object Object]"', async () => {
    const { server } = fakeServer({
      stream: (handlers) => {
        queueMicrotask(() => handlers.onerror({ nope: true }));
        return (): void => {};
      },
    });

    await expect(watchLedgers({ createServer: () => server as never })).rejects.toThrow(
      /Horizon ledger stream failed/,
    );
  });

  it('survives a stream handle that throws when closed', async () => {
    const { server } = fakeServer({
      stream: (handlers) => {
        queueMicrotask(() => handlers.onmessage(record));
        return () => {
          throw new Error('already closed');
        };
      },
    });

    // A close failure must not mask the real outcome.
    await expect(
      watchLedgers({ maxLedgers: 1, createServer: () => server as never }),
    ).resolves.toBe(1);
  });

  it('ignores messages that arrive after the stream has settled', async () => {
    const emitted: number[] = [];
    const { server } = fakeServer({
      stream: (handlers) => {
        queueMicrotask(() => {
          handlers.onmessage({ ...record, sequence: 1 });
          handlers.onmessage({ ...record, sequence: 2 });
          handlers.onerror(new Error('late error'));
        });
        return (): void => {};
      },
    });

    const count = await watchLedgers({
      maxLedgers: 1,
      createServer: () => server as never,
      onLedger: (l) => emitted.push(l.sequence),
    });

    expect(count).toBe(1);
    expect(emitted).toEqual([1]);
  });
});

describe('command wiring', () => {
  it('exposes info and watch subcommands', () => {
    expect(ledgerCommand.commands.map((c) => c.name()).sort()).toEqual(['info', 'watch']);
  });

  it('sets a failing exit code on an invalid sequence argument', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await ledgerCommand.parseAsync(['node', 'loom', 'info', 'not-a-number']);

    expect(process.exitCode).toBe(1);
    expect(errorSpy.mock.calls.flat().join(' ')).toMatch(/Invalid ledger sequence/);
  });

  it('reports an invalid sequence as JSON when --json is set', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await ledgerCommand.parseAsync(['node', 'loom', 'info', 'bad', '--json']);

    expect(process.exitCode).toBe(1);
    expect(JSON.parse(errorSpy.mock.calls[0]?.[0] as string)).toHaveProperty('error');
  });

  it('rejects a non-numeric --max-ledgers before opening a stream', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await ledgerCommand.parseAsync(['node', 'loom', 'watch', '--max-ledgers', 'lots']);

    expect(process.exitCode).toBe(1);
    expect(errorSpy.mock.calls.flat().join(' ')).toMatch(/Invalid ledger sequence/);
  });
});

describe('command success paths', () => {
  it('prints a table for the latest ledger', async () => {
    const { server } = fakeServer();
    state.ledgers = () => server.ledgers();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await ledgerCommand.parseAsync(['node', 'loom', 'info']);

    expect(process.exitCode).toBeUndefined();
    expect(logSpy.mock.calls.flat().join('\n')).toContain('1234');
  });

  it('prints JSON for a named ledger when --json is set', async () => {
    const { server } = fakeServer();
    state.ledgers = () => server.ledgers();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await ledgerCommand.parseAsync(['node', 'loom', 'info', '77', '--json']);

    expect(JSON.parse(logSpy.mock.calls[0]?.[0] as string)).toMatchObject({ sequence: 77 });
  });

  it('reports a Horizon failure with a failing exit code', async () => {
    const { server } = fakeServer({ pageCall: () => Promise.reject(new Error('horizon down')) });
    state.ledgers = () => server.ledgers();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await ledgerCommand.parseAsync(['node', 'loom', 'info']);

    expect(process.exitCode).toBe(1);
    expect(errorSpy.mock.calls.flat().join(' ')).toContain('horizon down');
  });

  it('reports a thrown non-Error without rendering it as [object Object]', async () => {
    // A bare string rejection, as some HTTP layers produce.
    const { server } = fakeServer({ pageCall: () => Promise.reject('horizon exploded') });
    state.ledgers = () => server.ledgers();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await ledgerCommand.parseAsync(['node', 'loom', 'info']);

    expect(process.exitCode).toBe(1);
    expect(errorSpy.mock.calls.flat().join(' ')).toContain('horizon exploded');
  });

  it('streams NDJSON and stops at --max-ledgers', async () => {
    const { server } = fakeServer({
      stream: (handlers) => {
        queueMicrotask(() => handlers.onmessage(record));
        return (): void => {};
      },
    });
    state.ledgers = () => server.ledgers();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await ledgerCommand.parseAsync(['node', 'loom', 'watch', '--max-ledgers', '1', '--json']);

    const lines = logSpy.mock.calls.flat() as string[];
    expect(JSON.parse(lines[0] as string)).toMatchObject({ sequence: 1234 });
    // NDJSON mode must stay machine-readable: no trailing summary line.
    expect(lines).toHaveLength(1);
  });

  it('prints a human summary after watching without --json', async () => {
    const { server } = fakeServer({
      stream: (handlers) => {
        queueMicrotask(() => handlers.onmessage(record));
        return (): void => {};
      },
    });
    state.ledgers = () => server.ledgers();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await ledgerCommand.parseAsync(['node', 'loom', 'watch', '--max-ledgers', '1']);

    const output = logSpy.mock.calls.flat().join('\n');
    expect(output).toContain('#1234');
    expect(output).toContain('Stopped after 1 ledger(s).');
  });

  it('reports a stream failure with a failing exit code', async () => {
    const { server } = fakeServer({
      stream: (handlers) => {
        queueMicrotask(() => handlers.onerror(new Error('sse broke')));
        return (): void => {};
      },
    });
    state.ledgers = () => server.ledgers();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await ledgerCommand.parseAsync(['node', 'loom', 'watch']);

    expect(process.exitCode).toBe(1);
    expect(errorSpy.mock.calls.flat().join(' ')).toContain('sse broke');
  });

  it('removes its SIGINT listener so repeated runs do not leak handlers', async () => {
    const { server } = fakeServer({
      stream: (handlers) => {
        queueMicrotask(() => handlers.onmessage(record));
        return (): void => {};
      },
    });
    state.ledgers = () => server.ledgers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const before = process.listenerCount('SIGINT');

    await ledgerCommand.parseAsync(['node', 'loom', 'watch', '--max-ledgers', '1']);

    expect(process.listenerCount('SIGINT')).toBe(before);
  });
});
