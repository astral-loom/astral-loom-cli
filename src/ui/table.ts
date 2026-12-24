import Table from 'cli-table3';

/** Width used when stdout is not a terminal and `COLUMNS` is unset or invalid. */
export const DEFAULT_TERMINAL_WIDTH = 80;

/** Smallest column cli-table3 can draw: one character plus one space of padding each side. */
const MIN_COLUMN_WIDTH = 3;

/**
 * The terminal width to lay tables out for: `stdout.columns` when it is a TTY,
 * else a positive `COLUMNS` env value, else {@link DEFAULT_TERMINAL_WIDTH}.
 */
export function terminalWidth(
  stdout: { columns?: number } = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (typeof stdout.columns === 'number' && stdout.columns > 0) return stdout.columns;
  const fromEnv = Number.parseInt(env.COLUMNS ?? '', 10);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_TERMINAL_WIDTH;
}

/** Display width of the widest line in a cell, ignoring ANSI colour codes. */
function cellWidth(cell: string): number {
  // eslint-disable-next-line no-control-regex
  const plain = cell.replace(/\u001b\[[0-9;]*m/g, '');
  return Math.max(0, ...plain.split('\n').map((line) => [...line].length));
}

/**
 * Column widths (padding included, as cli-table3 expects) that fit `width`.
 *
 * Columns keep their natural width when everything fits. Otherwise the widest
 * columns are trimmed first, so short columns such as "Asset" stay intact and
 * only long ones (issuers, balances) wrap. A table never drops below
 * {@link MIN_COLUMN_WIDTH} per column, so on an absurdly narrow terminal it
 * overflows instead of drawing broken borders.
 */
export function fitColumnWidths(naturalWidths: number[], width: number): number[] {
  const columns = naturalWidths.length;
  const natural = naturalWidths.map((w) => Math.max(MIN_COLUMN_WIDTH, w));
  // A row is `│` + cells joined by `│` + `│`: columns + 1 border characters.
  const budget = Math.max(columns * MIN_COLUMN_WIDTH, width - (columns + 1));
  const total = natural.reduce((sum, w) => sum + w, 0);
  if (total <= budget) return natural;

  // Water-fill: find the largest cap such that sum(min(natural, cap)) <= budget.
  const sorted = [...natural].sort((a, b) => a - b);
  let remaining = budget;
  let cap = MIN_COLUMN_WIDTH;
  for (let i = 0; i < sorted.length; i++) {
    const share = Math.floor(remaining / (sorted.length - i));
    if (sorted[i] <= share) {
      remaining -= sorted[i];
      continue;
    }
    cap = Math.max(MIN_COLUMN_WIDTH, share);
    break;
  }
  const widths = natural.map((w) => Math.min(w, cap));
  // Hand out the rounding remainder one character at a time to trimmed columns.
  let spare = budget - widths.reduce((sum, w) => sum + w, 0);
  for (let i = 0; spare > 0 && i < widths.length; i++) {
    if (widths[i] < natural[i]) {
      widths[i]++;
      spare--;
    }
  }
  return widths;
}

/**
 * Wraps one cell to `width` characters per line: at spaces where possible, and
 * by hard-breaking any single word longer than the line (keys, hashes, long
 * balances), so no character is ever dropped or replaced by an ellipsis.
 */
export function wrapCell(text: string, width: number): string {
  const max = Math.max(1, width);
  const out: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (const word of paragraph.split(' ').filter((w) => w !== '')) {
      let rest = [...word];
      if (line !== '' && [...line].length + 1 + rest.length <= max) {
        line += ` ${word}`;
        continue;
      }
      if (line !== '') out.push(line);
      while (rest.length > max) {
        out.push(rest.slice(0, max).join(''));
        rest = rest.slice(max);
      }
      line = rest.join('');
    }
    out.push(line);
  }
  return out.join('\n');
}

export interface RenderTableOptions {
  /** Target width; defaults to {@link terminalWidth}. */
  width?: number;
  /** Colour the header row cyan (default). Set false for plain output. */
  colorHead?: boolean;
}

/**
 * Renders a bordered table that fits the terminal, wrapping long cells (see
 * {@link wrapCell}) instead of letting the terminal wrap lines and break the
 * borders, or letting cli-table3 cut values short with an ellipsis.
 */
export function renderTable(
  head: string[],
  rows: string[][],
  { width = terminalWidth(), colorHead = true }: RenderTableOptions = {},
): string {
  const natural = head.map(
    (h, col) => Math.max(cellWidth(h), ...rows.map((row) => cellWidth(row[col] ?? ''))) + 2,
  );
  const colWidths = fitColumnWidths(natural, width);
  // Cells are pre-wrapped to the content width (column minus 1 space padding
  // each side), so cli-table3 never needs to truncate anything.
  const wrap = (cell: string, col: number) => wrapCell(cell, colWidths[col] - 2);
  const table = new Table({
    head: head.map(wrap),
    colWidths,
    style: { head: colorHead ? ['cyan'] : [], border: [] },
  });
  table.push(...rows.map((row) => head.map((_, col) => wrap(row[col] ?? '', col))));
  return table.toString();
}
