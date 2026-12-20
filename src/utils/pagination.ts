import { Command } from 'commander';

/** Default safety cap for `--all` auto-pagination. */
export const DEFAULT_MAX_ITEMS = 500;
/** Default page size when `--limit` is not provided. */
export const DEFAULT_LIMIT = 10;
/** Horizon rejects page sizes above this value. */
export const MAX_PAGE_LIMIT = 200;

export class PaginationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PaginationError';
  }
}

export interface PaginationOptions {
  limit: number;
  cursor?: string;
  all: boolean;
  maxItems: number;
}

export interface RawPaginationOptions {
  limit?: string | number;
  cursor?: string;
  all?: boolean;
  maxItems?: string | number;
}

export interface Page<T> {
  records: T[];
  /** Cursor for the page after this one, when the API provides one. */
  nextCursor?: string;
}

export type PageFetcher<T> = (cursor: string | undefined, limit: number) => Promise<Page<T>>;

export type StopReason = 'single-page' | 'exhausted' | 'repeated-cursor' | 'max-items';

export interface PaginatedResult<T> {
  records: T[];
  /** Pass to `--cursor` to continue. Absent when there is nothing more to fetch. */
  nextCursor?: string;
  stopReason: StopReason;
  /** Total records seen, including ones streamed but not retained. */
  count: number;
  pages: number;
}

export interface CollectOptions<T> extends PaginationOptions {
  /** Called for every record in order, as soon as its page arrives (e.g. to emit NDJSON). */
  onRecord?: (record: T) => void | Promise<void>;
  /** Called after each page has been processed. */
  onPage?: (page: Page<T>, pageNumber: number) => void | Promise<void>;
  /** Set to false to stream only and keep `records` empty (bounded memory). Default true. */
  retain?: boolean;
  /**
   * Cursor of a given record. Only used when a fetcher returns more records than
   * requested and the result must be cut mid-page, so the resume cursor stays exact.
   */
  recordCursor?: (record: T) => string | undefined;
}

function parsePositiveInt(
  name: string,
  value: string | number | undefined,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  const text = String(value).trim();
  if (!/^\d+$/.test(text) || Number(text) < 1 || !Number.isSafeInteger(Number(text))) {
    throw new PaginationError(`${name} must be a positive integer (received "${text}").`);
  }
  return Number(text);
}

/** Validate raw commander values into usable pagination options. */
export function resolvePaginationOptions(raw: RawPaginationOptions): PaginationOptions {
  const limit = parsePositiveInt('--limit', raw.limit, DEFAULT_LIMIT);
  if (limit > MAX_PAGE_LIMIT) {
    throw new PaginationError(`--limit cannot exceed ${MAX_PAGE_LIMIT} (received ${limit}).`);
  }
  const maxItems = parsePositiveInt('--max-items', raw.maxItems, DEFAULT_MAX_ITEMS);
  const cursor = raw.cursor?.trim() ? raw.cursor.trim() : undefined;
  return { limit, cursor, all: raw.all === true, maxItems };
}

/** Add `--limit`, `--cursor`, `--all` and `--max-items` to a list command. */
export function addPaginationOptions(cmd: Command): Command {
  return cmd
    .option('--limit <n>', `Records per page (1-${MAX_PAGE_LIMIT})`, String(DEFAULT_LIMIT))
    .option(
      '--cursor <cursor>',
      'Resume from this cursor (printed as "next cursor" by a previous run)',
    )
    .option('--all', 'Fetch every page until exhausted or --max-items is reached')
    .option(
      '--max-items <n>',
      'Safety cap on records fetched with --all, to prevent runaway API loops',
      String(DEFAULT_MAX_ITEMS),
    );
}

/**
 * Fetch one page, or with `all` keep following cursors. Stops when records are
 * exhausted, a cursor repeats, or `maxItems` is reached.
 */
export async function collectPaginated<T>(
  fetchPage: PageFetcher<T>,
  options: CollectOptions<T>,
): Promise<PaginatedResult<T>> {
  const retain = options.retain !== false;
  const records: T[] = [];
  const seenCursors = new Set<string>();
  let cursor = options.cursor;
  let count = 0;
  let pages = 0;

  if (cursor !== undefined) seenCursors.add(cursor);

  for (;;) {
    const remaining = options.all ? options.maxItems - count : Infinity;
    const pageLimit = Math.min(options.limit, remaining);
    const page = await fetchPage(cursor, pageLimit);
    pages += 1;

    let pageRecords = page.records;
    let nextCursor = page.nextCursor || undefined;
    let cut = false;
    if (pageRecords.length > remaining) {
      // Misbehaving fetcher returned more than asked for: never exceed the cap.
      pageRecords = pageRecords.slice(0, remaining);
      const last = pageRecords[pageRecords.length - 1];
      nextCursor = (last !== undefined && options.recordCursor?.(last)) || cursor;
      cut = true;
    }

    for (const record of pageRecords) {
      count += 1;
      if (retain) records.push(record);
      await options.onRecord?.(record);
    }
    await options.onPage?.({ records: pageRecords, nextCursor }, pages);

    const finish = (stopReason: StopReason, resume?: string): PaginatedResult<T> => ({
      records,
      nextCursor: resume,
      stopReason,
      count,
      pages,
    });

    if (!options.all) return finish('single-page', pageRecords.length > 0 ? nextCursor : undefined);
    if (pageRecords.length === 0 && !cut) return finish('exhausted');
    if (!nextCursor) return finish('exhausted');
    if (count >= options.maxItems) return finish('max-items', nextCursor);
    if (seenCursors.has(nextCursor)) return finish('repeated-cursor');

    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
}

/** Footer line for table output, or undefined when there is nothing more to page. */
export function formatNextCursorFooter(
  result: Pick<PaginatedResult<unknown>, 'nextCursor' | 'stopReason'>,
): string | undefined {
  if (!result.nextCursor) return undefined;
  const note = result.stopReason === 'max-items' ? ' (stopped at --max-items)' : '';
  return `Next cursor: ${result.nextCursor}${note}  (continue with --cursor ${result.nextCursor})`;
}

export interface PaginationEnvelope<T> {
  records: T[];
  pagination: {
    count: number;
    pages: number;
    nextCursor: string | null;
    hasMore: boolean;
    stopReason: StopReason;
  };
}

/** `--json` envelope carrying next-cursor metadata alongside the records. */
export function buildPaginationEnvelope<T>(result: PaginatedResult<T>): PaginationEnvelope<T> {
  return {
    records: result.records,
    pagination: {
      count: result.count,
      pages: result.pages,
      nextCursor: result.nextCursor ?? null,
      hasMore: result.nextCursor !== undefined,
      stopReason: result.stopReason,
    },
  };
}

/** One NDJSON line (with trailing newline) for incremental exports. */
export function toNdjsonLine(record: unknown): string {
  return `${JSON.stringify(record)}\n`;
}
