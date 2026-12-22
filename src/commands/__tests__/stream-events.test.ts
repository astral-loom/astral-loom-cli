import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StrKey, nativeToScVal, xdr } from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  getEvents: null as null | ((request: unknown) => unknown),
  latestLedger: 500,
}));

vi.mock('../config.js', () => ({
  readConfig: () => state.config,
}));

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      Server: class MockRpcServer {
        getLatestLedger(): Promise<{ sequence: number }> {
          return Promise.resolve({ sequence: state.latestLedger });
        }
        getEvents(request: unknown): unknown {
          if (!state.getEvents) throw new Error('No RPC stub installed for this test.');
          return state.getEvents(request);
        }
      },
    },
  };
});

import {
  DEFAULT_POLL_INTERVAL_MS,
  MIN_POLL_INTERVAL_MS,
  collectTopicOption,
  eventMatchesTopics,
  formatEventLine,
  parseContractIdOption,
  parsePollInterval,
  streamCommand,
  streamEvents,
} from '../stream.js';
import { normalizeEvent } from '../soroban-events.js';

const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 1));
const CONTRACT_B = StrKey.encodeContract(Buffer.alloc(32, 2));

/** A raw RPC event as the SDK hands it over, before normalisation. */
function rawEvent(overrides: Record<string, unknown> = {}): never {
  return {
    id: '0000000001-0000000001',
    ledger: 100,
    ledgerClosedAt: '2026-01-01T00:00:00Z',
    contractId: CONTRACT,
    type: 'contract',
    txHash: 'hash',
    transactionIndex: 1,
    operationIndex: 0,
    topic: [nativeToScVal('transfer', { type: 'symbol' }), nativeToScVal(42)],
    value: nativeToScVal('ok', { type: 'symbol' }),
    ...overrides,
  } as never;
}

/** A getEvents stub that returns one scripted page per call. */
function pages(responses: Array<{ events?: unknown[]; cursor?: string; latestLedger?: number }>) {
  const requests: unknown[] = [];
  let call = 0;
  return {
    requests,
    stub: (request: unknown): unknown => {
      requests.push(request);
      const response = responses[Math.min(call, responses.length - 1)];
      call += 1;
      return Promise.resolve(response ?? { events: [] });
    },
    get calls() {
      return call;
    },
  };
}

beforeEach(() => {
  state.config = {};
  state.getEvents = null;
  state.latestLedger = 500;
  process.exitCode = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe('eventMatchesTopics', () => {
  const event = normalizeEvent(rawEvent());

  it('passes everything when no pattern is given', () => {
    expect(eventMatchesTopics(event, [])).toBe(true);
  });

  it('matches a decoded symbol topic by text', () => {
    expect(eventMatchesTopics(event, ['transfer'])).toBe(true);
    expect(eventMatchesTopics(event, ['burn'])).toBe(false);
  });

  it('treats * as matching any single topic', () => {
    expect(eventMatchesTopics(event, ['*'])).toBe(true);
    expect(eventMatchesTopics(event, ['*', '42'])).toBe(true);
    expect(eventMatchesTopics(event, ['*', '43'])).toBe(false);
  });

  it('matches positionally, so patterns align with topic order', () => {
    expect(eventMatchesTopics(event, ['transfer', '42'])).toBe(true);
    // "42" is the second topic, not the first.
    expect(eventMatchesTopics(event, ['42'])).toBe(false);
  });

  it('cannot be satisfied by an event with fewer topics than patterns', () => {
    const shallow = normalizeEvent(
      rawEvent({ topic: [nativeToScVal('transfer', { type: 'symbol' })] }),
    );

    expect(eventMatchesTopics(shallow, ['transfer', '*'])).toBe(false);
  });

  it('does not match a null topic against a concrete pattern', () => {
    const withNull = normalizeEvent(rawEvent({ topic: [nativeToScVal(null) as xdr.ScVal] }));

    expect(eventMatchesTopics(withNull, ['transfer'])).toBe(false);
    expect(eventMatchesTopics(withNull, ['*'])).toBe(true);
  });
});

describe('formatEventLine', () => {
  it('shows ledger, contract, topics and value on one line', () => {
    const line = formatEventLine(normalizeEvent(rawEvent()));

    expect(line).toContain('#100');
    expect(line).toContain(CONTRACT);
    expect(line).toContain('transfer');
    expect(line).toContain('ok');
  });

  it('renders a contract-less event without crashing', () => {
    expect(formatEventLine(normalizeEvent(rawEvent({ contractId: undefined })))).toContain('-');
  });
});

describe('option parsing', () => {
  it('accumulates repeated contract ids', () => {
    expect(parseContractIdOption(CONTRACT_B, parseContractIdOption(CONTRACT, []))).toEqual([
      CONTRACT,
      CONTRACT_B,
    ]);
  });

  it('rejects an invalid contract id', () => {
    expect(() => parseContractIdOption('nope')).toThrow(/Invalid Soroban contract ID/);
  });

  it('accumulates repeated topics in order', () => {
    expect(collectTopicOption('b', collectTopicOption('a', []))).toEqual(['a', 'b']);
  });

  it('rejects a poll interval below the floor', () => {
    expect(() => parsePollInterval('10')).toThrow(/Minimum is/);
  });

  it('accepts a poll interval at or above the floor', () => {
    expect(parsePollInterval(String(MIN_POLL_INTERVAL_MS))).toBe(MIN_POLL_INTERVAL_MS);
  });

  it('rejects a non-numeric poll interval', () => {
    expect(() => parsePollInterval('soon')).toThrow(/Invalid --poll-interval/);
  });
});

describe('streamEvents', () => {
  it('emits events and stops at maxEvents', async () => {
    const emitted: string[] = [];
    const page = pages([
      { events: [rawEvent({ id: 'a' }), rawEvent({ id: 'b' }), rawEvent({ id: 'c' })] },
    ]);

    const count = await streamEvents({
      maxEvents: 2,
      createServer: () =>
        ({
          getEvents: page.stub,
          getLatestLedger: () => Promise.resolve({ sequence: 1 }),
        }) as never,
      sleep: () => Promise.resolve(),
      onEvent: (e) => emitted.push(e.id),
    });

    expect(count).toBe(2);
    expect(emitted).toEqual(['a', 'b']);
  });

  it('never emits the same event twice across overlapping windows', async () => {
    const emitted: string[] = [];
    const page = pages([
      { events: [rawEvent({ id: 'a' })], cursor: 'cursor-1' },
      // Soroban's cursor is inclusive, so the boundary event comes back.
      { events: [rawEvent({ id: 'a' }), rawEvent({ id: 'b' })], cursor: 'cursor-2' },
    ]);

    const count = await streamEvents({
      maxEvents: 2,
      createServer: () =>
        ({
          getEvents: page.stub,
          getLatestLedger: () => Promise.resolve({ sequence: 1 }),
        }) as never,
      sleep: () => Promise.resolve(),
      onEvent: (e) => emitted.push(e.id),
    });

    expect(count).toBe(2);
    expect(emitted).toEqual(['a', 'b']);
  });

  it('follows the returned cursor on the next poll', async () => {
    const page = pages([
      { events: [rawEvent({ id: 'a' })], cursor: 'cursor-1' },
      { events: [rawEvent({ id: 'b' })], cursor: 'cursor-2' },
    ]);

    await streamEvents({
      maxEvents: 2,
      startLedger: 10,
      createServer: () =>
        ({
          getEvents: page.stub,
          getLatestLedger: () => Promise.resolve({ sequence: 1 }),
        }) as never,
      sleep: () => Promise.resolve(),
    });

    expect(page.requests[0]).toMatchObject({ startLedger: 10 });
    expect(page.requests[1]).toMatchObject({ cursor: 'cursor-1' });
  });

  it('advances the ledger window when no cursor is returned', async () => {
    const page = pages([
      { events: [], latestLedger: 120 },
      { events: [rawEvent({ id: 'a' })], latestLedger: 121 },
    ]);

    await streamEvents({
      maxEvents: 1,
      startLedger: 100,
      createServer: () =>
        ({
          getEvents: page.stub,
          getLatestLedger: () => Promise.resolve({ sequence: 1 }),
        }) as never,
      sleep: () => Promise.resolve(),
    });

    expect(page.requests[0]).toMatchObject({ startLedger: 100 });
    // Re-requesting ledger 100 would rescan what was already drained.
    expect(page.requests[1]).toMatchObject({ startLedger: 121 });
  });

  it('starts at the current ledger when none is given', async () => {
    const page = pages([{ events: [rawEvent({ id: 'a' })] }]);

    await streamEvents({
      maxEvents: 1,
      createServer: () =>
        ({
          getEvents: page.stub,
          getLatestLedger: () => Promise.resolve({ sequence: 777 }),
        }) as never,
      sleep: () => Promise.resolve(),
    });

    // Starting at ledger 1 would replay the whole chain before going live.
    expect(page.requests[0]).toMatchObject({ startLedger: 777 });
  });

  it('passes contract filters through to the RPC request', async () => {
    const page = pages([{ events: [rawEvent({ id: 'a' })] }]);

    await streamEvents({
      contractIds: [CONTRACT, CONTRACT_B],
      maxEvents: 1,
      createServer: () =>
        ({
          getEvents: page.stub,
          getLatestLedger: () => Promise.resolve({ sequence: 1 }),
        }) as never,
      sleep: () => Promise.resolve(),
    });

    expect(page.requests[0]).toMatchObject({
      filters: [{ type: 'contract', contractIds: [CONTRACT, CONTRACT_B] }],
    });
  });

  it('applies topic filters without counting filtered events', async () => {
    const emitted: string[] = [];
    const page = pages([
      {
        events: [
          rawEvent({ id: 'a', topic: [nativeToScVal('burn', { type: 'symbol' })] }),
          rawEvent({ id: 'b' }),
        ],
      },
    ]);

    const count = await streamEvents({
      topics: ['transfer'],
      maxEvents: 1,
      createServer: () =>
        ({
          getEvents: page.stub,
          getLatestLedger: () => Promise.resolve({ sequence: 1 }),
        }) as never,
      sleep: () => Promise.resolve(),
      onEvent: (e) => emitted.push(e.id),
    });

    expect(count).toBe(1);
    expect(emitted).toEqual(['b']);
  });

  it('reports a failed poll and keeps tailing', async () => {
    const errors: string[] = [];
    let call = 0;
    const stub = (): unknown => {
      call += 1;
      if (call === 1) return Promise.reject(new Error('rpc blip'));
      return Promise.resolve({ events: [rawEvent({ id: 'a' })] });
    };

    const count = await streamEvents({
      maxEvents: 1,
      createServer: () =>
        ({ getEvents: stub, getLatestLedger: () => Promise.resolve({ sequence: 1 }) }) as never,
      sleep: () => Promise.resolve(),
      onPollError: (e) => errors.push(e.message),
    });

    // A tailer that dies on one transient blip is of little use.
    expect(errors).toEqual(['rpc blip']);
    expect(count).toBe(1);
  });

  it('wraps a non-Error poll failure', async () => {
    const errors: string[] = [];
    let call = 0;
    const stub = (): unknown => {
      call += 1;
      if (call === 1) return Promise.reject('plain string');
      return Promise.resolve({ events: [rawEvent({ id: 'a' })] });
    };

    await streamEvents({
      maxEvents: 1,
      createServer: () =>
        ({ getEvents: stub, getLatestLedger: () => Promise.resolve({ sequence: 1 }) }) as never,
      sleep: () => Promise.resolve(),
      onPollError: (e) => errors.push(e.message),
    });

    expect(errors).toEqual(['plain string']);
  });

  it('stops when the signal aborts', async () => {
    const controller = new AbortController();
    const page = pages([{ events: [rawEvent({ id: 'a' })] }]);

    const count = await streamEvents({
      signal: controller.signal,
      createServer: () =>
        ({
          getEvents: page.stub,
          getLatestLedger: () => Promise.resolve({ sequence: 1 }),
        }) as never,
      sleep: () => {
        controller.abort();
        return Promise.resolve();
      },
      onEvent: () => {},
    });

    expect(count).toBe(1);
  });

  it('does not poll at all when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const page = pages([{ events: [rawEvent({ id: 'a' })] }]);

    const count = await streamEvents({
      signal: controller.signal,
      createServer: () =>
        ({
          getEvents: page.stub,
          getLatestLedger: () => Promise.resolve({ sequence: 1 }),
        }) as never,
      sleep: () => Promise.resolve(),
    });

    expect(count).toBe(0);
    expect(page.calls).toBe(0);
  });

  it('uses an explicit --rpc-url over the network default', async () => {
    const seen: string[] = [];
    const page = pages([{ events: [rawEvent({ id: 'a' })] }]);

    await streamEvents({
      rpcUrl: 'https://custom.example/rpc',
      maxEvents: 1,
      createServer: (url) => {
        seen.push(url);
        return {
          getEvents: page.stub,
          getLatestLedger: () => Promise.resolve({ sequence: 1 }),
        } as never;
      },
      sleep: () => Promise.resolve(),
    });

    expect(seen[0]).toBe('https://custom.example/rpc');
  });

  it('uses the saved network when --network was not given on the command line', async () => {
    state.config = { network: 'mainnet' };
    const seen: string[] = [];
    const page = pages([{ events: [rawEvent({ id: 'a' })] }]);

    await streamEvents({
      network: 'testnet',
      networkFromCli: false,
      maxEvents: 1,
      createServer: (url) => {
        seen.push(url);
        return {
          getEvents: page.stub,
          getLatestLedger: () => Promise.resolve({ sequence: 1 }),
        } as never;
      },
      sleep: () => Promise.resolve(),
    });

    expect(seen[0]).not.toContain('testnet');
  });
});

describe('events command wiring', () => {
  it('is registered as a stream subcommand', () => {
    expect(streamCommand.commands.map((c) => c.name()).sort()).toEqual(['events', 'payments']);
  });

  it('defaults the poll interval', () => {
    expect(DEFAULT_POLL_INTERVAL_MS).toBe(3000);
  });

  it('rejects an invalid --contract with a failing exit code', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      streamCommand.parseAsync(['node', 'loom', 'events', '--contract', 'nope']),
    ).rejects.toThrow();

    errorSpy.mockRestore();
  });

  it('rejects a non-numeric --start-ledger', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await streamCommand.parseAsync(['node', 'loom', 'events', '--start-ledger', 'soon']);

    expect(process.exitCode).toBe(1);
    expect(errorSpy.mock.calls.flat().join(' ')).toMatch(/Invalid --start-ledger/);
  });

  it('emits NDJSON with no summary line under --json', async () => {
    state.getEvents = () => Promise.resolve({ events: [rawEvent({ id: 'a' })] });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await streamCommand.parseAsync([
      'node',
      'loom',
      'events',
      '--max-events',
      '1',
      '--json',
      '--poll-interval',
      '250',
    ]);

    const lines = logSpy.mock.calls.flat() as string[];
    expect(JSON.parse(lines[0] as string)).toMatchObject({ id: 'a' });
    expect(lines).toHaveLength(1);
  });

  it('prints a human summary without --json', async () => {
    state.getEvents = () => Promise.resolve({ events: [rawEvent({ id: 'a' })] });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await streamCommand.parseAsync(['node', 'loom', 'events', '--max-events', '1']);

    expect(logSpy.mock.calls.flat().join('\n')).toContain('Stopped after 1 event(s).');
  });

  it('removes its SIGINT listener so repeated runs do not leak handlers', async () => {
    state.getEvents = () => Promise.resolve({ events: [rawEvent({ id: 'a' })] });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const before = process.listenerCount('SIGINT');

    await streamCommand.parseAsync(['node', 'loom', 'events', '--max-events', '1']);

    expect(process.listenerCount('SIGINT')).toBe(before);
  });
});
