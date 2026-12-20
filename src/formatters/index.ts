import Table from 'cli-table3';
import type { Command } from 'commander';

export type OutputFormat = 'table' | 'json' | 'compact-json' | 'csv' | 'ndjson';

export const VALID_OUTPUT_FORMATS: readonly OutputFormat[] = [
  'table',
  'json',
  'compact-json',
  'csv',
  'ndjson',
] as const;

export interface FormatOptions {
  columns?: string[];
  headers?: string[];
  deterministicKeys?: boolean;
  noColor?: boolean;
}

export function isOutputFormat(value: string): value is OutputFormat {
  return (VALID_OUTPUT_FORMATS as readonly string[]).includes(value);
}

export function parseOutputFormat(
  value: string | undefined,
  fallback: OutputFormat = 'table',
): OutputFormat {
  if (!value) return fallback;
  const normalized = value.trim().toLowerCase();
  if (!isOutputFormat(normalized)) {
    throw new Error(
      `Unsupported output format "${value}". Valid formats: ${VALID_OUTPUT_FORMATS.join(', ')}`,
    );
  }
  return normalized;
}

export function addFormatOption(command: Command, defaultFormat: OutputFormat = 'table'): Command {
  return command.option(
    '--format <format>',
    `Output format (${VALID_OUTPUT_FORMATS.join(', ')})`,
    defaultFormat,
  );
}

function normalizeValue(value: unknown, sortKeys: boolean): unknown {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    const jsonVal = (value as { toJSON: () => unknown }).toJSON();
    return normalizeValue(jsonVal, sortKeys);
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeValue(item, sortKeys));
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (sortKeys) {
    keys.sort();
  }
  const normalized: Record<string, unknown> = {};
  for (const key of keys) {
    const child = record[key];
    if (child !== undefined) {
      normalized[key] = normalizeValue(child, sortKeys);
    }
  }
  return normalized;
}

export function serializeBigIntSafe(
  value: unknown,
  options: { pretty?: boolean; deterministicKeys?: boolean } = {},
): string {
  const spacing = options.pretty === false ? undefined : 2;
  if (options.deterministicKeys) {
    const normalized = normalizeValue(value, true);
    return JSON.stringify(normalized, null, spacing) ?? 'null';
  }
  return (
    JSON.stringify(
      value,
      (_key, val: unknown) => (typeof val === 'bigint' ? val.toString() : val),
      spacing,
    ) ?? 'null'
  );
}

function toRecordRows(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) {
    return data.map((item) =>
      item !== null && typeof item === 'object' && !Array.isArray(item)
        ? (item as Record<string, unknown>)
        : { value: item },
    );
  }
  if (data !== null && typeof data === 'object') {
    return [data as Record<string, unknown>];
  }
  return [{ value: data }];
}

function resolveColumns(
  rows: Record<string, unknown>[],
  explicitColumns?: string[],
  deterministicKeys = false,
): string[] {
  if (explicitColumns && explicitColumns.length > 0) {
    return [...explicitColumns];
  }
  const seen = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      seen.add(key);
    }
  }
  const cols = Array.from(seen);
  if (deterministicKeys) {
    cols.sort();
  }
  return cols;
}

function cellToString(value: unknown, deterministicKeys = false): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return serializeBigIntSafe(value, { pretty: false, deterministicKeys });
}

export function escapeCsvCell(value: unknown, deterministicKeys = false): string {
  const str = cellToString(value, deterministicKeys);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function formatCsv(data: unknown, options: FormatOptions = {}): string {
  if (Array.isArray(data) && data.length === 0) {
    if (options.headers && options.headers.length > 0) {
      return options.headers.map((h) => escapeCsvCell(h)).join(',');
    }
    if (options.columns && options.columns.length > 0) {
      return options.columns.map((c) => escapeCsvCell(c)).join(',');
    }
    return '';
  }

  const rows = toRecordRows(data);
  const columns = resolveColumns(rows, options.columns, options.deterministicKeys);
  const headerLabels =
    options.headers && options.headers.length === columns.length ? options.headers : columns;

  const lines = [headerLabels.map((h) => escapeCsvCell(h)).join(',')];
  for (const row of rows) {
    lines.push(
      columns.map((col) => escapeCsvCell(row[col], Boolean(options.deterministicKeys))).join(','),
    );
  }
  return lines.join('\n');
}

export function formatNdjson(
  data: unknown,
  options: Pick<FormatOptions, 'deterministicKeys'> = {},
): string {
  if (Array.isArray(data)) {
    if (data.length === 0) return '';
    return data
      .map((item) =>
        serializeBigIntSafe(item, {
          pretty: false,
          deterministicKeys: options.deterministicKeys,
        }),
      )
      .join('\n');
  }
  return serializeBigIntSafe(data, {
    pretty: false,
    deterministicKeys: options.deterministicKeys,
  });
}

export function formatTable(data: unknown, options: FormatOptions = {}): string {
  const colorDisabled =
    options.noColor === true || (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '');
  const style = colorDisabled ? { head: [], border: [] } : { head: ['cyan'] };

  if (Array.isArray(data) && data.length === 0) {
    const emptyHeaders = options.headers ?? options.columns;
    if (!emptyHeaders || emptyHeaders.length === 0) {
      return '';
    }
    const table = new Table({ head: emptyHeaders, style });
    return table.toString();
  }

  const rows = toRecordRows(data);
  const columns = resolveColumns(rows, options.columns, options.deterministicKeys);
  const headers =
    options.headers && options.headers.length === columns.length ? options.headers : columns;

  const table = new Table({ head: headers, style });
  for (const row of rows) {
    table.push(columns.map((col) => cellToString(row[col], Boolean(options.deterministicKeys))));
  }
  return table.toString();
}

export function formatOutput(
  data: unknown,
  format: OutputFormat,
  options: FormatOptions = {},
): string {
  switch (format) {
    case 'json':
      return serializeBigIntSafe(data, {
        pretty: true,
        deterministicKeys: options.deterministicKeys,
      });
    case 'compact-json':
      return serializeBigIntSafe(data, {
        pretty: false,
        deterministicKeys: options.deterministicKeys,
      });
    case 'csv':
      return formatCsv(data, options);
    case 'ndjson':
      return formatNdjson(data, options);
    case 'table':
      return formatTable(data, options);
  }
}
