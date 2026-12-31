import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_HORIZON_QUERY_TIMEOUT_MS,
  HorizonQueryError,
  buildHorizonUrl,
  createHorizonQueryCommand,
  executeHorizonQuery,
  horizonCommand,
  horizonQueryCommand,
  normalizeHorizonPath,
  parseHorizonParam,
  renderHorizonQueryResult,
  type HorizonQueryResult,
} from '../horizon-query.js';

function json(body: unknown, status = 200, statusText = 'OK'): Response {
  return new Response(JSON.stringify(body), { status, statusText });
}

function collection(
  records: unknown[],
  nextHref?: string,
  extra: Record<string, unknown> = {},
): unknown {
  return {
    _links: {
      self: { href: 'https://horizon.example/accounts' },
      ...(nextHref === undefined ? {} : { next: { href: nextHref } }),
    },
    _embedded: { records },
    ...extra,
  };
}

describe('Horizon path and parameter helpers', () => {
  it('normalizes relative paths, adds a slash and keeps queries', () => {
    expect(normalizeHorizonPath('/accounts/GABC/effects')).toBe('/accounts/GABC/effects');
    expect(normalizeHorizonPath('accounts/GABC')).toBe('/accounts/GABC');
    expect(normalizeHorizonPath(' /accounts/GABC?limit=5 ')).toBe('/accounts/GABC?limit=5');
    expect(normalizeHorizonPath('/accounts/GABC#fragment')).toBe('/accounts/GABC');
  });

  it('rejects absolute, protocol-relative and traversal paths', () => {
    for (const invalid of [
      '',
      '   ',
      '/',
      'https://evil.example/accounts',
      'http://evil.example',
      '//evil.example/accounts',
      '/accounts/../admin',
      '/accounts/%2e%2e/admin',
      '/accounts/%252e%252e/admin',
      '/accounts/%25252e%25252e/admin',
      '/accounts\\admin',
      '/accounts/%5cadmin',
      '/accounts/%ZZ',
      '/accounts/%252525252e%252525252e/admin',
      '/accounts/\u0000/effects',
      '/accounts/\u007f/effects',
    ]) {
      expect(() => normalizeHorizonPath(invalid)).toThrow();
    }
    expect(() => normalizeHorizonPath('/accounts/%ZZ')).toThrow(/invalid percent encoding/);
  });

  it('parses repeatable key=value params', () => {
    expect(parseHorizonParam('limit=10')).toEqual(['limit', '10']);
    expect(parseHorizonParam(' order = desc ')).toEqual(['order', ' desc ']);
    expect(parseHorizonParam('cursor=a=b')).toEqual(['cursor', 'a=b']);
    expect(parseHorizonParam('empty=')).toEqual(['empty', '']);
    expect(() => parseHorizonParam('missing')).toThrow(/Expected key=value/);
    expect(() => parseHorizonParam('=value')).toThrow(/Expected key=value/);
    expect(() => parseHorizonParam(' =value')).toThrow(/Parameter key cannot be empty/);
  });

  it('builds same-origin URLs with query parameters', () => {
    const url = buildHorizonUrl('https://horizon.example', '/accounts/GABC/effects', [
      'limit=5',
      'order=desc',
      'cursor=a=b',
    ]);
    expect(url.origin).toBe('https://horizon.example');
    expect(url.pathname).toBe('/accounts/GABC/effects');
    expect(url.searchParams.get('limit')).toBe('5');
    expect(url.searchParams.get('order')).toBe('desc');
    expect(url.searchParams.get('cursor')).toBe('a=b');

    expect(buildHorizonUrl('http://localhost:8000', '/fee_stats').toString()).toBe(
      'http://localhost:8000/fee_stats',
    );
    expect(() => buildHorizonUrl('http://example.com', '/fee_stats')).toThrow(/Insecure http/);
    expect(() => buildHorizonUrl('https://horizon.example', '/fee_stats', ['bad'])).toThrow(
      /Expected key=value/,
    );
  });
});

describe('Horizon query execution', () => {
  it('fetches a single resource with params and headers', async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({ sequence: 5 }));
    const result = await executeHorizonQuery({
      horizonUrl: 'https://horizon.example',
      path: '/accounts/GABC',
      params: ['limit=1'],
      timeoutMs: 500,
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect(result).toMatchObject({
      kind: 'resource',
      pages: 1,
      data: { sequence: 5 },
    });
    expect(result.url).toBe('https://horizon.example/accounts/GABC?limit=1');
    const [requestUrl, init] = fetchMock.mock.calls[0];
    expect(requestUrl).toBe('https://horizon.example/accounts/GABC?limit=1');
    expect(init).toMatchObject({
      headers: { Accept: 'application/json' },
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('returns a collection page and summarizes it', async () => {
    const body = collection([{ id: 1 }, { id: 2 }], 'https://horizon.example/accounts?cursor=2');
    const fetchMock = vi.fn().mockResolvedValue(json(body));
    const result = await executeHorizonQuery({
      horizonUrl: 'https://horizon.example',
      path: '/accounts',
      maxPages: 1,
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect(result).toMatchObject({
      kind: 'collection',
      pages: 1,
      records: [{ id: 1 }, { id: 2 }],
      next: 'https://horizon.example/accounts?cursor=2',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const compact = renderHorizonQueryResult(result, true);
    expect(compact).not.toContain('\n');
    const parsed = JSON.parse(compact);
    expect(parsed._embedded.records).toEqual([{ id: 1 }, { id: 2 }]);
    expect(parsed.records).toEqual([{ id: 1 }, { id: 2 }]);
    expect(parsed.pages).toBe(1);
    expect(parsed._links.next.href).toBe('https://horizon.example/accounts?cursor=2');

    const pretty = renderHorizonQueryResult(result, false);
    expect(pretty).toContain('\n  ');
    expect(JSON.parse(pretty)).toEqual(parsed);
  });

  it('renders resources and collection results with missing links or data', () => {
    const resource: HorizonQueryResult = {
      kind: 'resource',
      url: 'https://horizon.example/fee_stats',
      pages: 1,
      data: { last_ledger: '1' },
    };
    expect(renderHorizonQueryResult(resource, true)).toBe('{"last_ledger":"1"}');
    expect(renderHorizonQueryResult(resource, false)).toContain('\n  "last_ledger": "1"');

    const noData: HorizonQueryResult = {
      kind: 'collection',
      url: '',
      pages: 2,
      data: null,
      records: [1],
    };
    const parsed = JSON.parse(renderHorizonQueryResult(noData, true));
    expect(parsed._links).toEqual({});
    expect(parsed._embedded.records).toEqual([1]);
    expect(parsed.pages).toBe(2);
  });

  it('follows HAL next links up to maxPages and merges records', async () => {
    const first = collection([{ id: 1 }], '/accounts?cursor=2');
    const second = collection([{ id: 2 }], 'https://horizon.example/accounts?cursor=3');
    const third = collection([{ id: 3 }]);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(first))
      .mockResolvedValueOnce(json(second))
      .mockResolvedValueOnce(json(third));
    const result = await executeHorizonQuery({
      horizonUrl: 'https://horizon.example',
      path: '/accounts',
      maxPages: 3,
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect(result.pages).toBe(3);
    expect(result.records).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(result.next).toBeNull();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://horizon.example/accounts',
      'https://horizon.example/accounts?cursor=2',
      'https://horizon.example/accounts?cursor=3',
    ]);
  });

  it('accepts protocol-relative same-origin and query-only next links', async () => {
    const first = collection([{ id: 1 }], '//horizon.example/accounts?cursor=2');
    const second = collection([{ id: 2 }], '?cursor=3');
    const third = collection([{ id: 3 }]);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(first))
      .mockResolvedValueOnce(json(second))
      .mockResolvedValueOnce(json(third));
    const result = await executeHorizonQuery({
      horizonUrl: 'https://horizon.example',
      path: '/accounts',
      maxPages: 4,
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect(result.records).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://horizon.example/accounts',
      'https://horizon.example/accounts?cursor=2',
      'https://horizon.example/accounts?cursor=3',
    ]);
  });

  it('rejects external, unsafe, credentialed and repeated pagination links', async () => {
    const runWithNext = async (href: string, maxPages = 2) => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json(collection([{ id: 1 }], href)))
        .mockResolvedValue(json(collection([{ id: 2 }])));
      return executeHorizonQuery({
        horizonUrl: 'https://horizon.example',
        path: '/accounts',
        maxPages,
        fetch: fetchMock as unknown as typeof fetch,
      });
    };

    await expect(runWithNext('https://evil.example/accounts')).rejects.toThrow(
      /leave the configured Horizon origin/,
    );
    await expect(runWithNext('//evil.example/accounts')).rejects.toThrow(
      /leave the configured Horizon origin/,
    );
    await expect(runWithNext('ftp://horizon.example/accounts')).rejects.toThrow(
      /unsupported URL scheme/,
    );
    await expect(runWithNext('https://user:pass@horizon.example/accounts')).rejects.toThrow(
      /must not include credentials/,
    );
    await expect(runWithNext('/accounts/../admin')).rejects.toThrow(/traversal/);
    await expect(runWithNext('/accounts/%2e%2e/admin')).rejects.toThrow(/traversal/);
    await expect(runWithNext('/accounts')).rejects.toThrow(/repeated next link/);
  });

  it('rejects a pagination link that returns a non-collection document', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(collection([{ id: 1 }], '/resource')))
      .mockResolvedValueOnce(json({ not: 'a collection' }));
    await expect(
      executeHorizonQuery({
        horizonUrl: 'https://horizon.example',
        path: '/accounts',
        maxPages: 2,
        fetch: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/did not return a collection page/);
  });

  it('treats non-collection or incomplete embedded shapes as resources', async () => {
    const bodies = [
      null,
      {},
      { _embedded: null },
      { _embedded: { records: 'not-an-array' } },
      { _links: null },
      { _links: { next: null } },
      { _links: { next: { href: '' } } },
      { _links: { next: { href: 42 } } },
    ];
    for (const body of bodies) {
      const fetchMock = vi.fn().mockResolvedValue(json(body));
      const result = await executeHorizonQuery({
        horizonUrl: 'https://horizon.example',
        path: '/something',
        fetch: fetchMock as unknown as typeof fetch,
      });
      expect(result.kind).toBe('resource');
      expect(result.pages).toBe(1);
    }
  });

  it('wraps fetch failures including non-Error rejections', async () => {
    const errorFetch = vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED'));
    await expect(
      executeHorizonQuery({
        horizonUrl: 'https://horizon.example',
        path: '/accounts',
        fetch: errorFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/Horizon request to https:\/\/horizon.example failed: connect ECONNREFUSED/);

    const stringFetch = vi.fn().mockRejectedValue('boom');
    await expect(
      executeHorizonQuery({
        horizonUrl: 'https://horizon.example',
        path: '/accounts',
        fetch: stringFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/failed: boom/);
  });

  it('times out hung Horizon requests', async () => {
    const fetchMock = vi.fn().mockReturnValue(new Promise<Response>(() => {}));
    await expect(
      executeHorizonQuery({
        horizonUrl: 'https://horizon.example',
        path: '/accounts',
        timeoutMs: 10,
        fetch: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/timed out after 10 ms/);
  });

  it('surfaces HTTP status and detail for JSON, text and empty error responses', async () => {
    const runWithResponse = (response: Response) =>
      executeHorizonQuery({
        horizonUrl: 'https://horizon.example',
        path: '/accounts/missing',
        fetch: vi.fn().mockResolvedValue(response) as unknown as typeof fetch,
      });

    await expect(
      runWithResponse(json({ detail: 'Account not found' }, 404, 'Not Found')),
    ).rejects.toMatchObject({
      name: 'HorizonQueryError',
      status: 404,
      detail: 'Account not found',
    });
    await expect(runWithResponse(json({ message: 'message detail' }, 400))).rejects.toMatchObject({
      detail: 'message detail',
    });
    await expect(runWithResponse(json({ title: 'title detail' }, 400))).rejects.toMatchObject({
      detail: 'title detail',
    });
    await expect(
      runWithResponse(new Response('plain failure', { status: 500 })),
    ).rejects.toMatchObject({ status: 500, detail: 'plain failure' });
    await expect(
      runWithResponse(new Response('', { status: 500, statusText: 'Server Error' })),
    ).rejects.toMatchObject({ detail: 'Server Error' });
    await expect(runWithResponse(new Response('', { status: 500 }))).rejects.toMatchObject({
      detail: 'Unknown error',
    });
    await expect(runWithResponse(json(['array'], 400, 'Bad Request'))).rejects.toMatchObject({
      detail: '["array"]',
    });

    try {
      await runWithResponse(json({ detail: 'bad' }, 422));
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(HorizonQueryError);
      expect(String(error)).toContain('Horizon returned HTTP 422: bad');
    }
  });

  it('rejects successful responses that are empty or not valid JSON', async () => {
    const runWithResponse = (response: Response) =>
      executeHorizonQuery({
        horizonUrl: 'https://horizon.example',
        path: '/accounts',
        fetch: vi.fn().mockResolvedValue(response) as unknown as typeof fetch,
      });
    await expect(runWithResponse(new Response('', { status: 200 }))).rejects.toThrow(
      /empty response/,
    );
    await expect(runWithResponse(new Response('not json', { status: 200 }))).rejects.toThrow(
      /invalid JSON/,
    );
  });

  it('falls back to response.json when reading response text fails', async () => {
    const fakeResponse = {
      ok: true,
      status: 200,
      statusText: 'OK',
      text: vi.fn().mockRejectedValue(new Error('text unavailable')),
      json: vi.fn().mockResolvedValue({ from: 'json' }),
    } as unknown as Response;
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse);
    const result = await executeHorizonQuery({
      horizonUrl: 'https://horizon.example',
      path: '/accounts',
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect(result.data).toEqual({ from: 'json' });

    const brokenResponse = {
      ok: true,
      status: 200,
      statusText: 'OK',
      text: vi.fn().mockRejectedValue(new Error('text unavailable')),
      json: vi.fn().mockRejectedValue(new Error('json unavailable')),
    } as unknown as Response;
    const brokenFetch = vi.fn().mockResolvedValue(brokenResponse);
    await expect(
      executeHorizonQuery({
        horizonUrl: 'https://horizon.example',
        path: '/accounts',
        fetch: brokenFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/empty response/);
  });
});

describe('horizon query command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('uses saved config, repeatable params and pagination', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(collection([{ id: 1 }], '/accounts?cursor=2')))
      .mockResolvedValueOnce(json(collection([{ id: 2 }])));
    const command = createHorizonQueryCommand({
      fetch: fetchMock as unknown as typeof fetch,
      readConfig: () => ({
        network: 'mainnet',
        horizonUrl: 'https://horizon.example',
      }),
    });
    await command.parseAsync([
      'node',
      'query',
      '/accounts',
      '--param',
      'limit=5',
      '--param',
      'order=desc',
      '--paginate',
      '2',
      '--json',
    ]);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://horizon.example/accounts?limit=5&order=desc',
      'https://horizon.example/accounts?cursor=2',
    ]);
    const output = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(output.records).toEqual([{ id: 1 }, { id: 2 }]);
    expect(output.pages).toBe(2);
    expect(process.exitCode).toBeUndefined();
  });

  it('prints pretty JSON by default for resources', async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({ ledger: 7 }));
    const command = createHorizonQueryCommand({
      fetch: fetchMock as unknown as typeof fetch,
      readConfig: () => ({}),
    });
    await command.parseAsync(['node', 'query', '/ledgers/latest']);
    const printed = String(logSpy.mock.calls[0][0]);
    expect(printed).toContain('\n  "ledger": 7');
    expect(JSON.parse(printed)).toEqual({ ledger: 7 });
  });

  it('lets CLI network and URL flags override saved config, including local http', async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({ fee: 100 }));
    const command = createHorizonQueryCommand({
      fetch: fetchMock as unknown as typeof fetch,
      readConfig: () => ({ network: 'mainnet', horizonUrl: 'https://saved.example' }),
    });
    await command.parseAsync([
      'node',
      'query',
      '/fee_stats',
      '-n',
      'futurenet',
      '--horizon-url',
      'http://localhost:8000',
      '--allow-http',
    ]);
    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:8000/fee_stats');

    const defaultCommand = createHorizonQueryCommand({
      fetch: fetchMock as unknown as typeof fetch,
      readConfig: () => ({}),
    });
    await defaultCommand.parseAsync(['node', 'query', '/fee_stats', '-n', 'mainnet']);
    expect(fetchMock.mock.calls[1][0]).toBe('https://horizon.stellar.org/fee_stats');
  });

  it('reports validation errors with exit code 1', async () => {
    const readConfig = () => ({ network: 'testnet' });
    const cases: Array<{ args: string[]; pattern: RegExp }> = [
      {
        args: ['/accounts', '--timeout', '0'],
        pattern: /--timeout must be a positive whole number/,
      },
      {
        args: ['/accounts', '--timeout', 'abc'],
        pattern: /--timeout must be a positive whole number/,
      },
      {
        args: ['/accounts', '--paginate', 'zero'],
        pattern: /--paginate must be a positive whole number/,
      },
      { args: ['/accounts', '--param', 'bad'], pattern: /Expected key=value/ },
      { args: ['https://evil.example/accounts'], pattern: /Absolute URLs are not allowed/ },
      {
        args: ['/accounts', '--horizon-url', 'http://remote.example'],
        pattern: /Insecure http:\/\//,
      },
    ];
    for (const testCase of cases) {
      process.exitCode = undefined;
      errorSpy.mockClear();
      const command = createHorizonQueryCommand({
        readConfig,
        fetch: vi.fn() as unknown as typeof fetch,
      });
      await command.parseAsync(['node', 'query', ...testCase.args]);
      expect(String(errorSpy.mock.calls.join('\n'))).toContain('Horizon query failed:');
      expect(String(errorSpy.mock.calls.join('\n'))).toMatch(testCase.pattern);
      expect(process.exitCode).toBe(1);
    }
  });

  it('surfaces Horizon HTTP status and detail in text and JSON errors', async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation(async () => json({ detail: 'nope' }, 404, 'Not Found'));
    const command = createHorizonQueryCommand({
      fetch: fetchMock as unknown as typeof fetch,
      readConfig: () => ({}),
    });
    await command.parseAsync(['node', 'query', '/missing']);
    expect(String(errorSpy.mock.calls.join('\n'))).toContain('HTTP 404: nope');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    const jsonCommand = createHorizonQueryCommand({
      fetch: fetchMock as unknown as typeof fetch,
      readConfig: () => ({}),
    });
    await jsonCommand.parseAsync(['node', 'query', '/missing', '--json']);
    const payload = JSON.parse(String(errorSpy.mock.calls.at(-1)?.[0]));
    expect(payload).toMatchObject({ status: 404, detail: 'nope' });
    expect(payload.error).toContain('HTTP 404');

    process.exitCode = undefined;
    errorSpy.mockClear();
    const failingFetch = vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED'));
    const genericCommand = createHorizonQueryCommand({
      fetch: failingFetch as unknown as typeof fetch,
      readConfig: () => ({}),
    });
    await genericCommand.parseAsync(['node', 'query', '/accounts', '--json']);
    const genericPayload = JSON.parse(String(errorSpy.mock.calls.at(-1)?.[0]));
    expect(genericPayload.error).toContain('connect ECONNREFUSED');
    expect(genericPayload.status).toBeUndefined();
    expect(process.exitCode).toBe(1);
  });

  it('exports the horizon group and singleton query command', () => {
    expect(horizonCommand.name()).toBe('horizon');
    expect(horizonCommand.commands.map((command) => command.name())).toEqual(['query']);
    expect(horizonQueryCommand.name()).toBe('query');
    expect(DEFAULT_HORIZON_QUERY_TIMEOUT_MS).toBe(10_000);
  });
});
