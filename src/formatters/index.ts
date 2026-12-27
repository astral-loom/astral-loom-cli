import { renderTable } from '../ui/table.js';
import { type OutputFormat } from './options.js';

export * from './options.js';
export * from './serialize.js';
import { stringifyBigIntSafe } from './serialize.js';

type Row = Record<string, unknown>;

/** Normalizes any value into table rows: arrays of objects as-is, one object as one row. */
export function toRows(data: unknown): Row[] {
  const items = Array.isArray(data) ? data : [data];
  return items
    .filter((item) => item !== undefined)
    .map((item) =>
      item !== null && typeof item === 'object' && !Array.isArray(item)
        ? (item as Row)
        : { value: item },
    );
}

/** Columns in the order given, or the sorted union of every row's keys. */
export function columnsOf(rows: Row[], explicit?: readonly string[]): string[] {
  if (explicit) return [...explicit];
  return [...new Set(rows.flatMap((row) => Object.keys(row)))].sort();
}

/** One cell's text: missing values are empty, nested values are compact sorted JSON. */
export function cellText(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') return stringifyBigIntSafe(value, { sortKeys: true });
  return String(value);
}

/** RFC 4180 field escaping: quote when a field has a comma, quote, CR or LF. */
export function escapeCsvField(field: string): string {
  return /[",\r\n]/.test(field) ? `"${field.replace(/"/g, '""')}"` : field;
}

export function formatCsv(data: unknown, columns?: readonly string[]): string {
  const rows = toRows(data);
  const cols = columnsOf(rows, columns);
  if (cols.length === 0) return '';
  const lines = [cols.map(escapeCsvField).join(',')];
  for (const row of rows) {
    lines.push(cols.map((col) => escapeCsvField(cellText(row[col]))).join(','));
  }
  return lines.join('\r\n');
}

export function formatTable(data: unknown, columns?: readonly string[]): string {
  const rows = toRows(data);
  const cols = columnsOf(rows, columns);
  if (cols.length === 0) return '';
  return renderTable(
    cols,
    rows.map((row) => cols.map((col) => cellText(row[col]))),
  );
}

export interface FormatOutputOptions {
  /** Column order for `table` and `csv`; defaults to the sorted union of keys. */
  columns?: readonly string[];
}

/**
 * Renders `data` in one of the shared output formats. JSON-family formats sort
 * keys and write BigInts as strings; `csv` is RFC 4180 (CRLF, quoted fields);
 * `ndjson` writes one compact JSON document per array element.
 */
export function formatOutput(
  data: unknown,
  format: OutputFormat,
  options: FormatOutputOptions = {},
): string {
  switch (format) {
    case 'json':
      return stringifyBigIntSafe(data, { space: 2, sortKeys: true });
    case 'compact-json':
      return stringifyBigIntSafe(data, { sortKeys: true });
    case 'ndjson': {
      const items = Array.isArray(data) ? data : [data];
      return items.map((item) => stringifyBigIntSafe(item, { sortKeys: true })).join('\n');
    }
    case 'csv':
      return formatCsv(data, options.columns);
    case 'table':
      return formatTable(data, options.columns);
  }
}
