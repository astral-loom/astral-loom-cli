import { describe, it, expect } from 'vitest';
import { Command } from 'commander';
import {
  VALID_OUTPUT_FORMATS,
  addFormatOption,
  escapeCsvCell,
  formatCsv,
  formatNdjson,
  formatOutput,
  formatTable,
  isOutputFormat,
  parseOutputFormat,
  serializeBigIntSafe,
} from '../index.js';

describe('Unified output formatting engine (#129)', () => {
  it('validates output format strings and wires --format onto Commander commands', () => {
    expect(VALID_OUTPUT_FORMATS).toEqual(['table', 'json', 'compact-json', 'csv', 'ndjson']);
    expect(isOutputFormat('json')).toBe(true);
    expect(isOutputFormat('xml')).toBe(false);

    expect(parseOutputFormat(undefined)).toBe('table');
    expect(parseOutputFormat('CSV')).toBe('csv');
    expect(parseOutputFormat('ndjson')).toBe('ndjson');
    expect(() => parseOutputFormat('yaml')).toThrow(/Unsupported output format/);

    const cmd = addFormatOption(new Command('demo'), 'json');
    cmd.parse(['node', 'demo', '--format', 'csv']);
    expect(cmd.opts<{ format: string }>().format).toBe('csv');
  });

  it('serializes BigInt, undefined, toJSON objects, and deterministic key ordering cleanly', () => {
    const input = {
      z: 999999999999999999999n,
      a: { y: 2, x: 1n, omitted: undefined },
      arr: [1n, { toJSON: () => ({ b: 2n, a: 1 }) }],
    };

    const pretty = serializeBigIntSafe(input, { pretty: true, deterministicKeys: true });
    expect(pretty).toBe(
      JSON.stringify(
        {
          a: { x: '1', y: 2 },
          arr: ['1', { a: 1, b: '2' }],
          z: '999999999999999999999',
        },
        null,
        2,
      ),
    );

    const compact = formatOutput({ b: 2n, a: 1 }, 'compact-json', { deterministicKeys: true });
    expect(compact).toBe('{"a":1,"b":"2"}');

    expect(serializeBigIntSafe(undefined)).toBe('null');
    expect(serializeBigIntSafe(undefined, { deterministicKeys: true })).toBe('null');
    expect(formatOutput({ amount: 42n }, 'json')).toBe('{\n  "amount": "42"\n}');
  });

  it('formats RFC-4180 CSV with commas, quotes, newlines, BigInt, nested objects, and empty arrays', () => {
    expect(escapeCsvCell(null)).toBe('');
    expect(escapeCsvCell(undefined)).toBe('');
    expect(escapeCsvCell(123n)).toBe('123');
    expect(escapeCsvCell(true)).toBe('true');
    expect(escapeCsvCell('hello, "world"\nnext')).toBe('"hello, ""world""\nnext"');
    expect(escapeCsvCell({ b: 2n, a: 1 }, true)).toBe('"{""a"":1,""b"":""2""}"');

    const csv = formatOutput(
      [
        { asset: 'XLM', balance: 100n, note: 'a, "b"\nc', meta: { ok: true } },
        { asset: 'USDC', balance: 50n, note: undefined, meta: null },
      ],
      'csv',
      {
        columns: ['asset', 'balance', 'note', 'meta'],
        headers: ['Asset', 'Balance', 'Note', 'Meta'],
      },
    );
    expect(csv).toBe(
      ['Asset,Balance,Note,Meta', 'XLM,100,"a, ""b""\nc","{""ok"":true}"', 'USDC,50,,'].join('\n'),
    );

    expect(formatCsv([])).toBe('');
    expect(formatCsv([], { columns: ['a', 'b'] })).toBe('a,b');
    expect(formatCsv([], { headers: ['A', 'B'] })).toBe('A,B');
    expect(formatCsv({ b: 2, a: 1 }, { deterministicKeys: true })).toBe('a,b\n1,2');
    expect(formatCsv('scalar')).toBe('value\nscalar');
    expect(formatCsv([1, 2])).toBe('value\n1\n2');
  });

  it('formats NDJSON for arrays, objects, and empty arrays', () => {
    expect(formatOutput([], 'ndjson')).toBe('');
    expect(
      formatOutput(
        [
          { b: 2n, a: 1 },
          { b: 4n, a: 3 },
        ],
        'ndjson',
        { deterministicKeys: true },
      ),
    ).toBe('{"a":1,"b":"2"}\n{"a":3,"b":"4"}');
    expect(formatNdjson({ id: 7n })).toBe('{"id":"7"}');
  });

  it('formats tables cleanly for records, empty arrays, and noColor mode', () => {
    const out = formatOutput(
      [
        { asset: 'XLM', amount: 100n },
        { asset: 'USDC', amount: 25n },
      ],
      'table',
      { headers: ['Asset', 'Amount'], columns: ['asset', 'amount'], noColor: true },
    );
    expect(out).toContain('Asset');
    expect(out).toContain('XLM');
    expect(out).toContain('100');
    expect(out).not.toContain('\u001B[');

    expect(formatTable([], { noColor: true })).toBe('');
    const emptyWithHead = formatTable([], { columns: ['A', 'B'], noColor: true });
    expect(emptyWithHead).toContain('A');

    const colored = formatTable({ k: 'v' }, { noColor: false });
    expect(colored).toContain('k');
    expect(colored).toContain('v');
  });
});
