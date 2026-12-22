import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeLineEndings, readTextFile, splitLines, stripBom } from '../io/text.js';
import { homeFile, resolveHomeDir } from '../io/paths.js';
import { DEFAULT_TERMINAL_WIDTH, renderTable, terminalWidth } from '../ui/table.js';

const ISSUER = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H';
const HEAD = ['Asset', 'Issuer', 'Balance', 'Limit'];
const ROWS = [
  ['XLM', 'Native', '10000.0000000', 'Unlimited'],
  ['USDC', ISSUER, '25.0000000', '922337203685.4775807'],
  ['LP Shares', 'pool abcdef1234567890 with a long description', '10.0000000', 'Unlimited'],
];

// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, '');
const width = (line: string) => [...line].length;

/** Indexes of the vertical borders in a rendered table line. */
function borderColumns(line: string): number[] {
  return [...line].flatMap((ch, i) => ('┌┬┐│├┼┤└┴┘'.includes(ch) ? [i] : []));
}

/** The text of column `col` for each data row, re-joined across wrapped lines. */
function columnValues(table: string, col: number): string[] {
  const lines = stripAnsi(table).split('\n');
  const edges = borderColumns(lines[0]);
  const rows: string[] = [];
  let current: string[] = [];
  for (const line of lines.slice(1, -1)) {
    if (line.startsWith('├')) {
      rows.push(current.join(' '));
      current = [];
      continue;
    }
    const chars = [...line];
    const cell = chars
      .slice(edges[col] + 1, edges[col + 1])
      .join('')
      .trim();
    if (cell) current.push(cell);
  }
  rows.push(current.join(' '));
  return rows;
}

describe('cross-platform terminal rendering', () => {
  it.each([60, 80, 140, 160])('draws an unbroken table at %i columns', (columns) => {
    const out = stripAnsi(renderTable(HEAD, ROWS, { width: columns }));
    const lines = out.split('\n');
    const expected = borderColumns(lines[0]);
    expect(expected).toHaveLength(HEAD.length + 1);
    for (const line of lines) {
      expect(width(line)).toBeLessThanOrEqual(columns);
      expect(width(line)).toBe(width(lines[0]));
      // Every row, wrapped continuation lines included, puts its borders in the same place.
      expect(borderColumns(line)).toEqual(expected);
    }
  });

  it.each([60, 80, 140])('keeps every character of every cell at %i columns', (columns) => {
    const out = renderTable(HEAD, ROWS, { width: columns, colorHead: false });
    // Joining wrapped pieces with spaces; long words were hard-broken, so drop them to compare.
    const squash = (s: string) => s.replace(/\s+/g, '');
    for (let col = 0; col < HEAD.length; col++) {
      const values = columnValues(out, col).map(squash);
      expect(values).toEqual([HEAD[col], ...ROWS.map((r) => r[col])].map(squash));
    }
  });

  it('uses natural widths when the table already fits', () => {
    const narrow = renderTable(['A', 'B'], [['x', 'y']], { width: 160, colorHead: false });
    expect(narrow.split('\n')[0]).toBe('┌───┬───┐');
  });

  it('falls back to COLUMNS, then 80, when stdout is not a terminal', () => {
    expect(terminalWidth({ columns: 132 }, {})).toBe(132);
    expect(terminalWidth({ columns: undefined }, { COLUMNS: '100' })).toBe(100);
    expect(terminalWidth({}, { COLUMNS: 'wide' })).toBe(DEFAULT_TERMINAL_WIDTH);
    expect(terminalWidth({ columns: 0 }, { COLUMNS: '-5' })).toBe(DEFAULT_TERMINAL_WIDTH);
    expect(terminalWidth({}, {})).toBe(80);
    expect(typeof terminalWidth()).toBe('number');
  });

  it('measures colour codes as zero width', () => {
    const coloured = renderTable(['\u001b[31mred\u001b[39m'], [['x']], { width: 80 });
    expect(stripAnsi(coloured).split('\n')[0]).toBe('┌─────┐');
  });
});

describe('cross-platform file input', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'loom input '));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('normalises CRLF, CR and LF line endings', () => {
    expect(normalizeLineEndings('a\r\nb\rc\nd')).toBe('a\nb\nc\nd');
    expect(splitLines('one\r\ntwo\r\n')).toEqual(['one', 'two']);
    expect(splitLines('one\ntwo\n')).toEqual(['one', 'two']);
    expect(splitLines('one\ntwo')).toEqual(['one', 'two']);
    expect(splitLines('one\r\n\r\nthree')).toEqual(['one', '', 'three']);
    expect(splitLines('')).toEqual([]);
  });

  it('strips a UTF-8 BOM only at the start', () => {
    expect(stripBom('\uFEFF{"a":1}')).toBe('{"a":1}');
    expect(stripBom('{"a":"\uFEFF"}')).toBe('{"a":"\uFEFF"}');
  });

  it('reads CRLF + BOM and LF files to the same text', () => {
    const windows = join(dir, 'windows file.json');
    const posix = join(dir, 'posix file.json');
    writeFileSync(windows, '\uFEFF{\r\n  "network": "testnet"\r\n}\r\n');
    writeFileSync(posix, '{\n  "network": "testnet"\n}\n');
    expect(readTextFile(windows)).toBe(readTextFile(posix));
    expect(JSON.parse(readTextFile(windows))).toEqual({ network: 'testnet' });
  });
});

describe('cross-platform home directory resolution', () => {
  const noOs = () => '';

  it('keeps spaces in POSIX and Windows home paths', () => {
    expect(homeFile('.loomrc.json', { env: { HOME: '/home/jane doe' }, platform: 'linux' })).toBe(
      '/home/jane doe/.loomrc.json',
    );
    expect(
      homeFile('.loomrc.json', {
        env: { USERPROFILE: 'C:\\Users\\Jane Doe' },
        platform: 'win32',
      }),
    ).toBe('C:\\Users\\Jane Doe\\.loomrc.json');
  });

  it('prefers USERPROFILE, then HOMEDRIVE+HOMEPATH, then HOME on Windows', () => {
    const env = {
      USERPROFILE: 'C:\\Users\\a',
      HOMEDRIVE: 'D:',
      HOMEPATH: '\\Users\\b',
      HOME: '/c/Users/c',
    };
    expect(resolveHomeDir({ env, platform: 'win32', homedir: noOs })).toBe('C:\\Users\\a');
    expect(resolveHomeDir({ env: { ...env, USERPROFILE: '' }, platform: 'win32' })).toBe(
      'D:\\Users\\b',
    );
    expect(
      resolveHomeDir({ env: { HOMEDRIVE: 'D:', HOME: '/c/Users/c' }, platform: 'win32' }),
    ).toBe('/c/Users/c');
  });

  it('ignores USERPROFILE on POSIX', () => {
    expect(
      resolveHomeDir({
        env: { USERPROFILE: 'C:\\Users\\a', HOME: '/home/a' },
        platform: 'darwin',
      }),
    ).toBe('/home/a');
  });

  it('falls back to os.homedir() when HOME and USERPROFILE are missing or blank', () => {
    expect(resolveHomeDir({ env: {}, platform: 'linux', homedir: () => '/var/lib/loom' })).toBe(
      '/var/lib/loom',
    );
    expect(
      resolveHomeDir({
        env: { HOME: '  ', USERPROFILE: '' },
        platform: 'win32',
        homedir: () => 'C:\\svc',
      }),
    ).toBe('C:\\svc');
  });

  it('falls back to the working directory instead of throwing', () => {
    const throwing = () => {
      throw new Error('ENOENT: no passwd entry');
    };
    expect(
      resolveHomeDir({ env: {}, platform: 'linux', homedir: throwing, cwd: () => '/work dir' }),
    ).toBe('/work dir');
    expect(resolveHomeDir({ env: {}, platform: 'win32', homedir: noOs, cwd: () => 'C:\\w' })).toBe(
      'C:\\w',
    );
  });

  it('uses the real environment by default', () => {
    expect(resolveHomeDir().length).toBeGreaterThan(0);
    expect(homeFile('x').endsWith('x')).toBe(true);
  });
});
