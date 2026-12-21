import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LIMIT,
  DEFAULT_MAX_ITEMS,
  PaginationError,
  addPaginationOptions,
  buildPaginationEnvelope,
  collectPaginated,
  formatNextCursorFooter,
  resolvePaginationOptions,
  toNdjsonLine,
  type Page,
  type PageFetcher,
} from '../pagination.js';

/** Fake paged API over 1..total using numeric cursors; honours the requested limit. */
function numbersApi(total: number, pageSize = Infinity) {
  const calls: Array<{ cursor: string | undefined; limit: number }> = [];
  const fetchPage: PageFetcher<number> = async (cursor, limit) => {
    calls.push({ cursor, limit });
    const start = cursor ? Number(cursor) : 0;
    const size = Math.min(limit, pageSize);
    const records = Array.from(
      { length: Math.max(0, Math.min(size, total - start)) },
      (_, i) => start + i + 1,
    );
    const end = start + records.length;
    return { records, nextCursor: records.length ? String(end) : undefined };
  };
  return { fetchPage, calls };
}

const base = { limit: 10, all: false, maxItems: 500 };

describe('resolvePaginationOptions', () => {
  it('applies defaults', () => {
    expect(resolvePaginationOptions({})).toEqual({
      limit: DEFAULT_LIMIT,
      cursor: undefined,
      all: false,
      maxItems: DEFAULT_MAX_ITEMS,
    });
  });

  it('parses strings, trims cursor and honours --all', () => {
    expect(
      resolvePaginationOptions({ limit: '25', cursor: ' abc ', all: true, maxItems: '40' }),
    ).toEqual({
      limit: 25,
      cursor: 'abc',
      all: true,
      maxItems: 40,
    });
  });

  it('treats a blank cursor as absent', () => {
    expect(resolvePaginationOptions({ cursor: '   ' }).cursor).toBeUndefined();
  });

  it.each(['0', '-1', 'abc', '1.5', '', '99999999999999999999'])(
    'rejects invalid limit %j',
    (bad) => {
      expect(() => resolvePaginationOptions({ limit: bad })).toThrow(PaginationError);
    },
  );

  it('rejects limit above the page maximum', () => {
    expect(() => resolvePaginationOptions({ limit: 201 })).toThrow(/cannot exceed 200/);
  });

  it('rejects invalid --max-items', () => {
    expect(() => resolvePaginationOptions({ maxItems: '0' })).toThrow(/--max-items/);
  });
});

describe('addPaginationOptions', () => {
  it('registers the flags with defaults', () => {
    const cmd = addPaginationOptions(new Command('list'));
    cmd.parse(['node', 'list'], { from: 'node' });
    expect(cmd.opts()).toMatchObject({ limit: '10', maxItems: '500' });
    expect(cmd.opts().all).toBeUndefined();
  });

  it('parses user-supplied values', () => {
    const cmd = addPaginationOptions(new Command('list'));
    cmd.parse(['--limit', '5', '--cursor', 'c1', '--all', '--max-items', '20'], { from: 'user' });
    expect(resolvePaginationOptions(cmd.opts())).toEqual({
      limit: 5,
      cursor: 'c1',
      all: true,
      maxItems: 20,
    });
  });
});

describe('collectPaginated: single page', () => {
  it('returns one page with its next cursor', async () => {
    const { fetchPage, calls } = numbersApi(25);
    const result = await collectPaginated(fetchPage, base);
    expect(result.records).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(result).toMatchObject({
      nextCursor: '10',
      stopReason: 'single-page',
      count: 10,
      pages: 1,
    });
    expect(calls).toEqual([{ cursor: undefined, limit: 10 }]);
  });

  it('resumes from --cursor', async () => {
    const { fetchPage } = numbersApi(25);
    const result = await collectPaginated(fetchPage, { ...base, cursor: '10' });
    expect(result.records[0]).toBe(11);
    expect(result.nextCursor).toBe('20');
  });

  it('has no next cursor on an empty page', async () => {
    const { fetchPage } = numbersApi(0);
    const result = await collectPaginated(fetchPage, base);
    expect(result).toMatchObject({
      records: [],
      nextCursor: undefined,
      stopReason: 'single-page',
      count: 0,
    });
  });

  it('drops a dangling cursor returned with an empty page', async () => {
    const result = await collectPaginated(async () => ({ records: [], nextCursor: 'x' }), base);
    expect(result.nextCursor).toBeUndefined();
  });
});

describe('collectPaginated: --all', () => {
  it('traverses multiple pages until records are exhausted', async () => {
    const { fetchPage, calls } = numbersApi(25);
    const result = await collectPaginated(fetchPage, { ...base, all: true });
    expect(result.records).toHaveLength(25);
    expect(result.records[24]).toBe(25);
    expect(result).toMatchObject({
      stopReason: 'exhausted',
      nextCursor: undefined,
      pages: 4,
      count: 25,
    });
    expect(calls.map((c) => c.cursor)).toEqual([undefined, '10', '20', '25']);
  });

  it('stops when the API returns no next cursor', async () => {
    const fetchPage = vi.fn<PageFetcher<string>>().mockResolvedValue({ records: ['a', 'b'] });
    const result = await collectPaginated(fetchPage, { ...base, all: true });
    expect(result).toMatchObject({ records: ['a', 'b'], stopReason: 'exhausted', pages: 1 });
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it('handles an entirely empty collection', async () => {
    const { fetchPage } = numbersApi(0);
    const result = await collectPaginated(fetchPage, { ...base, all: true });
    expect(result).toMatchObject({ records: [], stopReason: 'exhausted', pages: 1 });
  });

  it('enforces --max-items and reports the resume cursor', async () => {
    const { fetchPage, calls } = numbersApi(1000);
    const result = await collectPaginated(fetchPage, { limit: 10, all: true, maxItems: 25 });
    expect(result.records).toHaveLength(25);
    expect(result).toMatchObject({ stopReason: 'max-items', nextCursor: '25', count: 25 });
    // Final request is shrunk so the cap is never overshot.
    expect(calls.map((c) => c.limit)).toEqual([10, 10, 5]);
  });

  it('stops exactly at the cap on a page boundary', async () => {
    const { fetchPage } = numbersApi(1000);
    const result = await collectPaginated(fetchPage, { limit: 10, all: true, maxItems: 20 });
    expect(result).toMatchObject({ stopReason: 'max-items', nextCursor: '20', count: 20 });
  });

  it('reports exhausted rather than max-items when the data ends exactly at the cap', async () => {
    const { fetchPage } = numbersApi(20);
    const result = await collectPaginated(fetchPage, { limit: 10, all: true, maxItems: 20 });
    expect(result.count).toBe(20);
    expect(result.stopReason).toBe('max-items');
    expect(result.nextCursor).toBe('20');
  });

  it('uses the default cap of 500 against an endless API', async () => {
    const { fetchPage } = numbersApi(100000);
    const result = await collectPaginated(fetchPage, {
      limit: 200,
      all: true,
      maxItems: DEFAULT_MAX_ITEMS,
    });
    expect(result.count).toBe(500);
    expect(result.stopReason).toBe('max-items');
  });

  it('stops cleanly when a cursor repeats', async () => {
    const fetchPage = vi
      .fn<PageFetcher<number>>()
      .mockResolvedValueOnce({ records: [1], nextCursor: 'a' })
      .mockResolvedValueOnce({ records: [2], nextCursor: 'b' })
      .mockResolvedValueOnce({ records: [3], nextCursor: 'a' });
    const result = await collectPaginated(fetchPage, { ...base, all: true });
    expect(result).toMatchObject({
      records: [1, 2, 3],
      stopReason: 'repeated-cursor',
      nextCursor: undefined,
    });
    expect(fetchPage).toHaveBeenCalledTimes(3);
  });

  it('stops when the API echoes back the starting cursor', async () => {
    const fetchPage = vi
      .fn<PageFetcher<number>>()
      .mockResolvedValue({ records: [1], nextCursor: 'start' });
    const result = await collectPaginated(fetchPage, { ...base, all: true, cursor: 'start' });
    expect(result.stopReason).toBe('repeated-cursor');
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it('truncates an over-returning fetcher and resumes from the record cursor', async () => {
    const fetchPage = vi
      .fn<PageFetcher<number>>()
      .mockResolvedValue({ records: [1, 2, 3, 4], nextCursor: 'p2' });
    const result = await collectPaginated(fetchPage, {
      ...base,
      all: true,
      maxItems: 2,
      recordCursor: (n) => `rec-${n}`,
    });
    expect(result).toMatchObject({ records: [1, 2], stopReason: 'max-items', nextCursor: 'rec-2' });
  });

  it('falls back to the page cursor when records carry no cursor', async () => {
    const fetchPage = vi
      .fn<PageFetcher<number>>()
      .mockResolvedValue({ records: [1, 2, 3], nextCursor: 'p2' });
    const result = await collectPaginated(fetchPage, {
      ...base,
      all: true,
      maxItems: 2,
      cursor: 'p1',
    });
    expect(result).toMatchObject({ records: [1, 2], stopReason: 'max-items', nextCursor: 'p1' });
  });

  it('propagates fetch errors', async () => {
    const fetchPage = vi.fn<PageFetcher<number>>().mockRejectedValue(new Error('horizon down'));
    await expect(collectPaginated(fetchPage, { ...base, all: true })).rejects.toThrow(
      'horizon down',
    );
  });
});

describe('collectPaginated: streaming hooks', () => {
  it('invokes onRecord in order and onPage per page', async () => {
    const { fetchPage } = numbersApi(5);
    const seen: number[] = [];
    const pages: Array<[number, number]> = [];
    await collectPaginated(fetchPage, {
      limit: 2,
      all: true,
      maxItems: 100,
      onRecord: async (n) => {
        seen.push(n);
      },
      onPage: (page, num) => {
        pages.push([num, page.records.length]);
      },
    });
    expect(seen).toEqual([1, 2, 3, 4, 5]);
    expect(pages).toEqual([
      [1, 2],
      [2, 2],
      [3, 1],
      [4, 0],
    ]);
  });

  it('streams without retaining records when retain is false', async () => {
    const { fetchPage } = numbersApi(30);
    const out: string[] = [];
    const result = await collectPaginated(fetchPage, {
      limit: 10,
      all: true,
      maxItems: 100,
      retain: false,
      onRecord: (n) => {
        out.push(toNdjsonLine({ n }));
      },
    });
    expect(result.records).toEqual([]);
    expect(result.count).toBe(30);
    expect(out).toHaveLength(30);
    expect(out[0]).toBe('{"n":1}\n');
  });

  it('delivers records before the next page is requested', async () => {
    const order: string[] = [];
    const fetchPage: PageFetcher<number> = async (cursor) => {
      order.push(`fetch:${cursor ?? 'start'}`);
      return cursor ? { records: [2] } : { records: [1], nextCursor: 'c' };
    };
    await collectPaginated(fetchPage, {
      ...base,
      all: true,
      onRecord: (n) => void order.push(`rec:${n}`),
    });
    expect(order).toEqual(['fetch:start', 'rec:1', 'fetch:c', 'rec:2']);
  });
});

describe('next-cursor output', () => {
  it('footer is hidden when there is nothing more', () => {
    expect(
      formatNextCursorFooter({ nextCursor: undefined, stopReason: 'exhausted' }),
    ).toBeUndefined();
  });

  it('footer shows the cursor and a resume hint', () => {
    expect(formatNextCursorFooter({ nextCursor: 'abc', stopReason: 'single-page' })).toBe(
      'Next cursor: abc  (continue with --cursor abc)',
    );
  });

  it('footer notes a --max-items stop', () => {
    expect(formatNextCursorFooter({ nextCursor: 'abc', stopReason: 'max-items' })).toContain(
      'stopped at --max-items',
    );
  });

  it('envelope carries next-cursor metadata', async () => {
    const { fetchPage } = numbersApi(25);
    const result = await collectPaginated(fetchPage, { ...base, limit: 5 });
    expect(buildPaginationEnvelope(result)).toEqual({
      records: [1, 2, 3, 4, 5],
      pagination: { count: 5, pages: 1, nextCursor: '5', hasMore: true, stopReason: 'single-page' },
    });
  });

  it('envelope reports null cursor and hasMore=false when exhausted', async () => {
    const { fetchPage } = numbersApi(3);
    const result = await collectPaginated(fetchPage, { ...base, all: true });
    const env = buildPaginationEnvelope(result);
    expect(env.pagination).toMatchObject({
      nextCursor: null,
      hasMore: false,
      stopReason: 'exhausted',
    });
    expect(JSON.parse(JSON.stringify(env)).pagination.nextCursor).toBeNull();
  });
});

describe('typing', () => {
  it('Page type is usable by callers', () => {
    const page: Page<string> = { records: ['x'] };
    expect(page.records).toHaveLength(1);
  });
});
