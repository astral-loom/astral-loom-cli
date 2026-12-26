import { describe, it, expect } from 'vitest';
import { Command } from 'commander';
import {
  addFormatOption,
  bigintReplacer,
  cellText,
  columnsOf,
  escapeCsvField,
  formatCsv,
  formatOutput,
  formatTable,
  isOutputFormat,
  resolveOutputFormat,
  sortKeysDeep,
  stringifyBigIntSafe,
  toRows,
} from '../index.js';

const BIG = 123456789012345678901234567890n;

describe('BigInt-safe serialization', () => {
  it('writes BigInt as a decimal string and leaves other values alone', () => {
    expect(bigintReplacer('k', 5n)).toBe('5');
    expect(bigintReplacer('k', 'x')).toBe('x');
    expect(JSON.parse(stringifyBigIntSafe({ a: BIG, b: [1n] }))).toEqual({
      a: BIG.toString(),
      b: ['1'],
    });
  });

  it('keeps insertion order by default so existing --json output is unchanged', () => {
    expect(stringifyBigIntSafe({ b: 1, a: 2 })).toBe('{"b":1,"a":2}');
    expect(stringifyBigIntSafe({ b: 1, a: 2 }, { space: 2 })).toBe('{\n  "b": 1,\n  "a": 2\n}');
  });

  it('sorts keys deeply when asked, including inside arrays', () => {
    expect(
      stringifyBigIntSafe({ b: { z: 1, y: 2 }, a: [{ d: 1, c: 2 }] }, { sortKeys: true }),
    ).toBe('{"a":[{"c":2,"d":1}],"b":{"y":2,"z":1}}');
  });

  it('returns "null" for undefined instead of undefined', () => {
    expect(stringifyBigIntSafe(undefined)).toBe('null');
  });

  it('uses toJSON when sorting (dates)', () => {
    expect(sortKeysDeep({ at: new Date('2026-01-01T00:00:00.000Z') })).toEqual({
      at: '2026-01-01T00:00:00.000Z',
    });
  });
});

describe('rows and cells', () => {
  it('normalizes scalars, objects and arrays into rows', () => {
    expect(toRows([{ a: 1 }, { b: 2 }])).toEqual([{ a: 1 }, { b: 2 }]);
    expect(toRows({ a: 1 })).toEqual([{ a: 1 }]);
    expect(toRows([1, 'x', null, [2]])).toEqual([
      { value: 1 },
      { value: 'x' },
      { value: null },
      { value: [2] },
    ]);
    expect(toRows(undefined)).toEqual([]);
    expect(toRows([])).toEqual([]);
  });

  it('orders columns by the explicit list or by the sorted key union', () => {
    expect(columnsOf([{ b: 1 }, { a: 2, b: 3 }])).toEqual(['a', 'b']);
    expect(columnsOf([{ b: 1 }], ['z', 'b'])).toEqual(['z', 'b']);
  });

  it('renders cell text for every value kind', () => {
    expect(cellText(undefined)).toBe('');
    expect(cellText(null)).toBe('');
    expect(cellText('s')).toBe('s');
    expect(cellText(BIG)).toBe(BIG.toString());
    expect(cellText(true)).toBe('true');
    expect(cellText(7)).toBe('7');
    expect(cellText({ b: 1n, a: [2] })).toBe('{"a":[2],"b":"1"}');
  });
});

describe('RFC 4180 CSV', () => {
  it('quotes commas, quotes, CR and LF and doubles embedded quotes', () => {
    expect(escapeCsvField('plain')).toBe('plain');
    expect(escapeCsvField('a,b')).toBe('"a,b"');
    expect(escapeCsvField('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCsvField('line1\nline2')).toBe('"line1\nline2"');
    expect(escapeCsvField('cr\rhere')).toBe('"cr\rhere"');
  });

  it('writes a header and CRLF-separated rows with sorted columns', () => {
    expect(formatCsv([{ b: 'x,y', a: 1 }, { a: 2n }])).toBe('a,b\r\n1,"x,y"\r\n2,');
  });

  it('honours an explicit column order', () => {
    expect(formatCsv([{ a: 1, b: 2 }], ['b', 'a'])).toBe('b,a\r\n2,1');
  });

  it('returns an empty string for no data, and just a header for an empty array with columns', () => {
    expect(formatCsv([])).toBe('');
    expect(formatCsv(undefined)).toBe('');
    expect(formatCsv([], ['a', 'b'])).toBe('a,b');
  });
});

describe('formatOutput', () => {
  const data = [
    { name: 'x', amount: BIG, extra: undefined },
    { name: 'y', amount: 2n, nested: { z: 1, a: 2 } },
  ];

  it('json: pretty, sorted, BigInt as string', () => {
    const out = formatOutput(data, 'json');
    expect(out).toContain('\n  {');
    expect(JSON.parse(out)).toEqual([
      { amount: BIG.toString(), name: 'x' },
      { amount: '2', name: 'y', nested: { a: 2, z: 1 } },
    ]);
  });

  it('compact-json: a single line', () => {
    expect(formatOutput({ b: 1n, a: 2 }, 'compact-json')).toBe('{"a":2,"b":"1"}');
  });

  it('ndjson: one compact document per element', () => {
    expect(formatOutput(data, 'ndjson').split('\n')).toEqual([
      `{"amount":"${BIG}","name":"x"}`,
      '{"amount":"2","name":"y","nested":{"a":2,"z":1}}',
    ]);
    expect(formatOutput({ a: 1 }, 'ndjson')).toBe('{"a":1}');
    expect(formatOutput([], 'ndjson')).toBe('');
  });

  it('csv and table cover the same rows', () => {
    expect(formatOutput(data, 'csv').split('\r\n')[0]).toBe('amount,extra,name,nested');
    const table = formatOutput(data, 'table');
    expect(table).toContain('amount');
    expect(table).toContain(BIG.toString());
    expect(formatTable([])).toBe('');
    expect(formatOutput([{ a: 1 }], 'table', { columns: ['a'] })).toContain('a');
  });

  it('formats empty arrays without throwing in every mode', () => {
    for (const format of ['table', 'json', 'compact-json', 'csv', 'ndjson'] as const) {
      expect(() => formatOutput([], format)).not.toThrow();
    }
    expect(formatOutput([], 'json')).toBe('[]');
  });
});

describe('--format option helpers', () => {
  it('recognizes the supported formats', () => {
    expect(isOutputFormat('csv')).toBe(true);
    expect(isOutputFormat('xml')).toBe(false);
    expect(isOutputFormat(3)).toBe(false);
  });

  it('adds the shared --format option listing the allowed formats', () => {
    const command = addFormatOption(new Command('x'), ['table', 'csv']);
    expect(command.options.find((o) => o.long === '--format')?.description).toContain('table, csv');
    const defaults = addFormatOption(new Command('y'));
    expect(defaults.options.find((o) => o.long === '--format')?.description).toContain('json');
  });

  it('resolves explicit format, --json, and the fallback', () => {
    expect(resolveOutputFormat({ format: 'csv' })).toBe('csv');
    expect(resolveOutputFormat({ json: true })).toBe('compact-json');
    expect(resolveOutputFormat({})).toBe('table');
    expect(resolveOutputFormat({}, 'json')).toBe('json');
    expect(resolveOutputFormat({ format: 'json', json: true })).toBe('json');
  });

  it('rejects an unknown or disallowed format with a validation error', () => {
    expect(() => resolveOutputFormat({ format: 'xml' })).toThrow('Unsupported --format "xml"');
    expect(() => resolveOutputFormat({ format: 'csv' }, 'table', ['table', 'json'])).toThrow(
      'Use one of: table, json',
    );
  });
});
