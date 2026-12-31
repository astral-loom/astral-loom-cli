import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Asset, Keypair } from '@stellar/stellar-sdk';

const sdkState = vi.hoisted(() => ({
  serverArgs: [] as Array<{ url: string; options: unknown }>,
  defaultBuilder: null as unknown,
}));

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  return {
    ...actual,
    Horizon: {
      ...actual.Horizon,
      Server: class MockHorizonServer {
        constructor(url: string, options: unknown) {
          sdkState.serverArgs.push({ url, options });
        }
        claimableBalances() {
          return sdkState.defaultBuilder;
        }
      },
    },
  };
});

import {
  DEFAULT_CLAIMABLES_LIMIT,
  buildClaimableViews,
  claimablesCommand,
  createClaimableListCommand,
  fetchClaimableBalances,
  listClaimablesCommand,
  parseClaimablesLimit,
  renderClaimablesTable,
  type ClaimableBalanceRecord,
  type ClaimablesCallBuilder,
  type ClaimablesPage,
  type ClaimablesServer,
} from '../claimables.js';
import type { ClaimPredicateJson } from '../../xdr/predicate-eval.js';

const CLAIMANT = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const SPONSOR = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();

interface BuilderOptions {
  noSponsor?: boolean;
  noAsset?: boolean;
  noCursor?: boolean;
  noLimit?: boolean;
}

function makeServer(
  pages: Array<ClaimablesPage | (() => Promise<ClaimablesPage>)>,
  options: BuilderOptions = {},
) {
  const captured = {
    claimant: [] as string[],
    sponsor: [] as string[],
    asset: [] as Asset[],
    cursor: [] as string[],
    limit: [] as number[],
    calls: 0,
  };
  let pageIndex = 0;
  const builder: ClaimablesCallBuilder = {
    claimant(publicKey: string) {
      captured.claimant.push(publicKey);
      return builder;
    },
    call: async () => {
      captured.calls += 1;
      const next = pages[Math.min(pageIndex, pages.length - 1)];
      pageIndex += 1;
      if (typeof next === 'function') return next();
      return next ?? { records: [] };
    },
  };
  if (!options.noSponsor) {
    builder.sponsor = (publicKey: string) => {
      captured.sponsor.push(publicKey);
      return builder;
    };
  }
  if (!options.noAsset) {
    builder.asset = (asset: Asset) => {
      captured.asset.push(asset);
      return builder;
    };
  }
  if (!options.noCursor) {
    builder.cursor = (cursor: string) => {
      captured.cursor.push(cursor);
      return builder;
    };
  }
  if (!options.noLimit) {
    builder.limit = (limit: number) => {
      captured.limit.push(limit);
      return builder;
    };
  }
  const server: ClaimablesServer = {
    claimableBalances: () => builder,
  };
  return { server, captured };
}

function record(
  overrides: Partial<ClaimableBalanceRecord> & { predicate?: ClaimPredicateJson } = {},
): ClaimableBalanceRecord {
  const { predicate, ...rest } = overrides;
  return {
    id: 'balance-1',
    paging_token: 'token-1',
    asset: 'native',
    amount: '10.0000000',
    last_modified_time: '2026-01-01T00:00:00.000Z',
    claimants: [{ destination: CLAIMANT, predicate: predicate ?? { unconditional: true } }],
    ...rest,
  };
}

describe('claimables helpers', () => {
  it('parses limits and validates them', () => {
    expect(DEFAULT_CLAIMABLES_LIMIT).toBe(200);
    expect(parseClaimablesLimit(undefined)).toBe(200);
    expect(parseClaimablesLimit('5')).toBe(5);
    expect(parseClaimablesLimit(' 25 ')).toBe(25);
    for (const invalid of ['0', '-1', 'abc', '1.5', '9007199254740993']) {
      expect(() => parseClaimablesLimit(invalid)).toThrow(/Invalid --limit/);
    }
    try {
      parseClaimablesLimit('0');
    } catch (error: unknown) {
      expect((error as { exitCode?: number }).exitCode).toBe(2);
    }
  });

  it('builds views for Now, Locked and Expired balances', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    try {
      const records: ClaimableBalanceRecord[] = [
        record({
          id: 'now',
          asset: 'USDC:ISSUER',
          amount: '5.5',
          sponsor: SPONSOR,
          predicate: { abs_before: '2026-01-02T00:00:00.000Z' },
        }),
        record({
          id: 'locked',
          paging_token: 'token-locked',
          predicate: { not: { abs_before: '2026-01-03T00:00:00.000Z' } },
          claimants: [
            { destination: SPONSOR, predicate: { unconditional: true } },
            {
              destination: CLAIMANT,
              predicate: { not: { abs_before: '2026-01-03T00:00:00.000Z' } },
            },
          ],
        }),
        record({
          id: 'expired',
          last_modified_time: '',
          predicate: { abs_before: '2025-01-01T00:00:00.000Z' },
        }),
      ];
      const views = buildClaimableViews(records, CLAIMANT);
      expect(views).toHaveLength(3);
      expect(views[0]).toEqual({
        id: 'now',
        asset: 'USDC:ISSUER',
        amount: '5.5',
        sponsor: SPONSOR,
        status: 'Now',
        claimable: true,
        nextUnlock: null,
        nextExpiry: '2026-01-02T00:00:00.000Z',
        nextTimestamp: '2026-01-02T00:00:00.000Z',
      });
      expect(views[1]).toMatchObject({
        status: 'Locked',
        claimable: false,
        sponsor: null,
        nextUnlock: '2026-01-03T00:00:00.000Z',
      });
      expect(views[2]).toMatchObject({ status: 'Expired', claimable: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it('handles missing fields, missing claimants and missing predicates', () => {
    const views = buildClaimableViews(
      [
        {},
        { claimants: [] },
        { claimants: [{ destination: CLAIMANT }] },
        {
          claimants: [{ destination: SPONSOR, predicate: { unconditional: true } }],
        },
      ],
      CLAIMANT,
      new Date('2026-01-01T00:00:00.000Z'),
    );
    expect(views[0]).toEqual({
      id: '',
      asset: 'unknown',
      amount: '0',
      sponsor: null,
      status: 'Expired',
      claimable: false,
      nextUnlock: null,
      nextExpiry: null,
      nextTimestamp: null,
    });
    expect(views[1].status).toBe('Expired');
    expect(views[2].status).toBe('Expired');
    // Falls back to the first claimant when no destination matches.
    expect(views[3].status).toBe('Now');
  });

  it('renders empty and populated tables', () => {
    expect(renderClaimablesTable([])).toBe('No claimable balances found.');
    const table = renderClaimablesTable([
      {
        id: 'abc',
        asset: 'native',
        amount: '1.0',
        sponsor: null,
        status: 'Locked',
        claimable: false,
        nextUnlock: '2026-01-02T00:00:00.000Z',
        nextExpiry: null,
        nextTimestamp: '2026-01-02T00:00:00.000Z',
      },
    ]);
    expect(table).toContain('Balance ID');
    expect(table).toContain('Locked');
    expect(table).toContain('2026-01-02T00:00:00.000Z');
  });

  it('fetches multiple pages, applies filters and deduplicates records', async () => {
    const { server, captured } = makeServer([
      {
        records: [
          record({ id: 'a', paging_token: 'cursor-a', claimants: [] }),
          record({ id: 'b', paging_token: 'cursor-b', claimants: [] }),
          record({ id: 'b', paging_token: 'cursor-b2', claimants: [] }),
        ],
      },
      {
        records: [
          record({ id: 'b', paging_token: 'cursor-b2', claimants: [] }),
          record({ id: 'c', paging_token: 'cursor-c', claimants: [] }),
        ],
      },
    ]);
    const records = await fetchClaimableBalances({
      horizonUrl: 'https://horizon.example',
      publicKey: CLAIMANT,
      sponsor: SPONSOR,
      asset: `USDC:${ISSUER}`,
      limit: 3,
      allowHttp: true,
      createServer: () => server,
    });
    expect(records.map((entry) => entry.id)).toEqual(['a', 'b', 'c']);
    expect(captured.claimant).toEqual([CLAIMANT, CLAIMANT]);
    expect(captured.sponsor).toEqual([SPONSOR, SPONSOR]);
    expect(captured.cursor).toEqual(['cursor-b2']);
    expect(captured.limit).toEqual([3, 1]);
    expect(captured.asset).toHaveLength(2);
    expect(captured.asset[0].isNative()).toBe(false);
    expect(captured.asset[0].getCode()).toBe('USDC');
    expect(captured.asset[0].getIssuer()).toBe(ISSUER);
  });

  it('supports native XLM asset filtering and falls back to id cursors', async () => {
    const { server, captured } = makeServer([{ records: [record()] }]);
    const records = await fetchClaimableBalances({
      horizonUrl: 'https://horizon.example',
      publicKey: CLAIMANT,
      asset: 'xlm',
      limit: 10,
      createServer: () => server,
    });
    expect(records).toHaveLength(1);
    expect(captured.asset[0].isNative()).toBe(true);
  });

  it('uses paging_token cursors and handles builders without optional methods', async () => {
    const first = makeServer(
      [
        {
          records: [
            record({ id: 'a', paging_token: 'token-a' }),
            record({ id: 'a', paging_token: 'token-b' }),
            record({ id: 'b', paging_token: 'token-b2' }),
          ],
        },
        {
          records: [
            record({ id: 'b', paging_token: 'token-b2' }),
            record({ id: 'c', paging_token: 'token-c' }),
          ],
        },
      ],
      { noSponsor: true, noAsset: true, noLimit: true },
    );
    const records = await fetchClaimableBalances({
      horizonUrl: 'https://horizon.example',
      publicKey: CLAIMANT,
      sponsor: SPONSOR,
      asset: 'XLM',
      limit: 3,
      createServer: () => first.server,
    });
    expect(records.map((entry) => entry.id)).toEqual(['a', 'b', 'c']);
    expect(first.captured.cursor).toEqual(['token-b2']);

    const noCursor = makeServer(
      [
        {
          records: [
            record({ id: 'a', paging_token: 'token-a' }),
            record({ id: 'a', paging_token: 'token-b' }),
            record({ id: 'b', paging_token: 'token-b2' }),
          ],
        },
      ],
      { noCursor: true },
    );
    const onlyFirst = await fetchClaimableBalances({
      horizonUrl: 'https://horizon.example',
      publicKey: CLAIMANT,
      limit: 3,
      createServer: () => noCursor.server,
    });
    expect(onlyFirst.map((entry) => entry.id)).toEqual(['a', 'b']);
    expect(noCursor.captured.calls).toBe(1);
  });

  it('stops on empty pages, missing records, duplicate cursors and missing cursors', async () => {
    const empty = makeServer([{ records: [] }]);
    expect(
      await fetchClaimableBalances({
        horizonUrl: 'https://horizon.example',
        publicKey: CLAIMANT,
        limit: 5,
        createServer: () => empty.server,
      }),
    ).toEqual([]);

    const noRecords = makeServer([undefined as unknown as ClaimablesPage]);
    expect(
      await fetchClaimableBalances({
        horizonUrl: 'https://horizon.example',
        publicKey: CLAIMANT,
        limit: 5,
        createServer: () => noRecords.server,
      }),
    ).toEqual([]);

    const noTokenServer = makeServer([{ records: [{ id: 'only-id', claimants: [] }] }]);
    expect(
      await fetchClaimableBalances({
        horizonUrl: 'https://horizon.example',
        publicKey: CLAIMANT,
        limit: 5,
        createServer: () => noTokenServer.server,
      }),
    ).toHaveLength(1);

    const duplicatePage = Array.from({ length: 5 }, () =>
      record({ id: 'a', paging_token: 'same' }),
    );
    const secondPage = [
      record({ id: 'b', paging_token: 'same' }),
      ...Array.from({ length: 3 }, () => record({ id: 'b', paging_token: 'same' })),
    ];
    const repeated = makeServer([{ records: duplicatePage }, { records: secondPage }], {
      noLimit: true,
    });
    const repeatedResult = await fetchClaimableBalances({
      horizonUrl: 'https://horizon.example',
      publicKey: CLAIMANT,
      limit: 5,
      createServer: () => repeated.server,
    });
    expect(repeatedResult.map((entry) => entry.id)).toEqual(['a', 'b']);
    expect(repeated.captured.cursor).toEqual(['same']);

    const duplicateOnly = makeServer([
      { records: duplicatePage },
      { records: secondPage.map((entry) => ({ ...entry, id: 'a' })) },
    ]);
    const noNew = await fetchClaimableBalances({
      horizonUrl: 'https://horizon.example',
      publicKey: CLAIMANT,
      limit: 5,
      createServer: () => duplicateOnly.server,
    });
    expect(noNew.map((entry) => entry.id)).toEqual(['a']);
    expect(duplicateOnly.captured.calls).toBe(2);
  });

  it('slices a page that contains more records than the remaining limit', async () => {
    const many = Array.from({ length: 4 }, (_, index) =>
      record({ id: `id-${index}`, paging_token: `token-${index}` }),
    );
    const { server, captured } = makeServer([{ records: many }]);
    const records = await fetchClaimableBalances({
      horizonUrl: 'https://horizon.example',
      publicKey: CLAIMANT,
      limit: 2,
      createServer: () => server,
    });
    expect(records.map((entry) => entry.id)).toEqual(['id-0', 'id-1']);
    expect(captured.limit).toEqual([2]);
  });

  it('pages at Horizon maximum page size for large limits', async () => {
    const firstPage = Array.from({ length: 200 }, (_, index) =>
      record({ id: `a-${index}`, paging_token: `a-${index}` }),
    );
    const secondPage = Array.from({ length: 50 }, (_, index) =>
      record({ id: `b-${index}`, paging_token: `b-${index}` }),
    );
    const { server, captured } = makeServer([{ records: firstPage }, { records: secondPage }]);
    const records = await fetchClaimableBalances({
      horizonUrl: 'https://horizon.example',
      publicKey: CLAIMANT,
      limit: 250,
      createServer: () => server,
    });
    expect(records).toHaveLength(250);
    expect(captured.limit).toEqual([200, 50]);
  });

  it('uses the default Horizon server factory when none is injected', async () => {
    const { server, captured } = makeServer([{ records: [record()] }]);
    sdkState.serverArgs = [];
    sdkState.defaultBuilder = server.claimableBalances();
    const records = await fetchClaimableBalances({
      horizonUrl: 'https://horizon.example',
      publicKey: CLAIMANT,
      limit: 1,
      allowHttp: true,
    });
    expect(records).toHaveLength(1);
    expect(sdkState.serverArgs).toEqual([
      { url: 'https://horizon.example', options: { allowHttp: true } },
    ]);
    expect(captured.claimant).toEqual([CLAIMANT]);
  });

  it('rejects invalid asset specs', async () => {
    const { server } = makeServer([{ records: [] }]);
    await expect(
      fetchClaimableBalances({
        horizonUrl: 'https://horizon.example',
        publicKey: CLAIMANT,
        asset: 'bad-asset',
        limit: 1,
        createServer: () => server,
      }),
    ).rejects.toThrow(/Invalid asset/);
  });
});

describe('claimables command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.exitCode = undefined;
    sdkState.serverArgs = [];
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('exports the registered claimables group and list subcommand', () => {
    expect(claimablesCommand.name()).toBe('claimables');
    expect(listClaimablesCommand?.name()).toBe('list');
  });

  it('lists balances as JSON using saved config and filters', async () => {
    const { server, captured } = makeServer([
      {
        records: [
          record({ id: 'claimable', predicate: { unconditional: true } }),
          record({
            id: 'expired',
            paging_token: 'token-2',
            predicate: { abs_before: '2025-01-01T00:00:00.000Z' },
          }),
        ],
      },
    ]);
    const command = createClaimableListCommand({
      createServer: () => server,
      readConfig: () => ({ network: 'mainnet', horizonUrl: 'https://horizon.example' }),
    });
    await command.parseAsync([
      'node',
      'list',
      CLAIMANT,
      '--sponsor',
      SPONSOR,
      '--asset',
      'XLM',
      '--claimable-only',
      '--limit',
      '10',
      '--json',
    ]);
    expect(captured.claimant).toEqual([CLAIMANT]);
    expect(captured.sponsor).toEqual([SPONSOR]);
    expect(captured.asset[0].isNative()).toBe(true);
    expect(captured.limit).toEqual([10]);
    const views = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({ id: 'claimable', status: 'Now', claimable: true });
    expect(process.exitCode).toBeUndefined();
  });

  it('prints a table and handles empty results', async () => {
    const populated = makeServer([
      {
        records: [
          record({
            id: 'balance-id',
            predicate: { not: { abs_before: '2026-01-02T00:00:00.000Z' } },
          }),
        ],
      },
    ]);
    const populatedCommand = createClaimableListCommand({
      createServer: () => populated.server,
      readConfig: () => ({}),
    });
    await populatedCommand.parseAsync(['node', 'list', CLAIMANT]);
    expect(String(logSpy.mock.calls[0][0])).toBe(`Claimable balances for ${CLAIMANT} on testnet\n`);
    const table = String(logSpy.mock.calls[1][0]);
    expect(table).toContain('balance-id');
    expect(table).toContain('Locked');

    logSpy.mockClear();
    const empty = makeServer([{ records: [] }]);
    const emptyCommand = createClaimableListCommand({
      createServer: () => empty.server,
      readConfig: () => ({}),
    });
    await emptyCommand.parseAsync(['node', 'list', CLAIMANT]);
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(String(logSpy.mock.calls[0][0])).toBe('No claimable balances found.');

    logSpy.mockClear();
    const emptyJson = createClaimableListCommand({
      createServer: () => empty.server,
      readConfig: () => ({}),
    });
    await emptyJson.parseAsync(['node', 'list', CLAIMANT, '--json']);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual([]);
  });

  it('lets CLI network and horizon flags override saved config, including local http', async () => {
    const { server } = makeServer([{ records: [] }]);
    const createServer = vi.fn().mockReturnValue(server);
    const command = createClaimableListCommand({
      createServer,
      readConfig: () => ({
        network: 'mainnet',
        horizonUrl: 'https://saved.example',
      }),
    });
    await command.parseAsync([
      'node',
      'list',
      CLAIMANT,
      '-n',
      'futurenet',
      '--horizon-url',
      'http://localhost:8000',
      '--allow-http',
    ]);
    expect(createServer).toHaveBeenCalledWith('http://localhost:8000', { allowHttp: true });
  });

  it('uses CLI network default when no saved config exists', async () => {
    const { server } = makeServer([{ records: [] }]);
    const createServer = vi.fn().mockReturnValue(server);
    const command = createClaimableListCommand({
      createServer,
      readConfig: () => ({}),
    });
    await command.parseAsync(['node', 'list', CLAIMANT, '-n', 'mainnet']);
    expect(createServer).toHaveBeenCalledWith('https://horizon.stellar.org', { allowHttp: false });
  });

  it('reports validation and network errors in text and JSON', async () => {
    const readConfig = () => ({ network: 'testnet' });
    const invalidKey = createClaimableListCommand({ readConfig });
    await invalidKey.parseAsync(['node', 'list', 'not-a-key']);
    expect(String(errorSpy.mock.calls.join('\n'))).toContain('Invalid claimant Stellar public key');
    expect(process.exitCode).toBe(2);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await createClaimableListCommand({ readConfig }).parseAsync([
      'node',
      'list',
      CLAIMANT,
      '--sponsor',
      'bad-sponsor',
    ]);
    expect(String(errorSpy.mock.calls.join('\n'))).toContain('Invalid sponsor Stellar public key');
    expect(process.exitCode).toBe(2);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await createClaimableListCommand({ readConfig }).parseAsync([
      'node',
      'list',
      CLAIMANT,
      '--json',
      '--limit',
      'zero',
    ]);
    const jsonError = JSON.parse(String(errorSpy.mock.calls.at(-1)?.[0]));
    expect(jsonError.error).toContain('Invalid --limit');
    expect(Array.isArray(jsonError.hint)).toBe(true);
    expect(process.exitCode).toBe(2);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await createClaimableListCommand({ readConfig }).parseAsync([
      'node',
      'list',
      CLAIMANT,
      '--horizon-url',
      'http://example.com',
    ]);
    expect(String(errorSpy.mock.calls.join('\n'))).toContain('Insecure http://');
    expect(process.exitCode).toBe(2);

    process.exitCode = undefined;
    errorSpy.mockClear();
    const failingServer = makeServer([() => Promise.reject(new Error('network down'))]);
    await createClaimableListCommand({
      createServer: () => failingServer.server,
      readConfig,
    }).parseAsync(['node', 'list', CLAIMANT]);
    expect(String(errorSpy.mock.calls.join('\n'))).toContain('network down');
    expect(process.exitCode).toBe(3);
  });

  it('reports non-Error failures as text', async () => {
    const readConfig = () => ({ network: 'testnet' });
    const failing = makeServer([() => Promise.reject('socket hang up')]);
    await createClaimableListCommand({
      createServer: () => failing.server,
      readConfig,
    }).parseAsync(['node', 'list', CLAIMANT, '--json']);
    const payload = JSON.parse(String(errorSpy.mock.calls.at(-1)?.[0]));
    expect(payload.error).toContain('socket hang up');
  });
});
