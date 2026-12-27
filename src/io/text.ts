import { readFileSync } from 'node:fs';

/** Converts Windows (`\r\n`) and old Mac (`\r`) line endings to `\n`. */
export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/** Removes a leading UTF-8 byte-order mark, which Windows editors such as Notepad add. */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Reads a UTF-8 text file the same way on every platform: BOM stripped and
 * line endings normalised to `\n`. A BOM would otherwise make `JSON.parse`
 * reject a config file that was saved on Windows.
 */
export function readTextFile(filePath: string): string {
  return normalizeLineEndings(stripBom(readFileSync(filePath, 'utf-8')));
}

/** Splits text into lines on `\n`, `\r\n` or `\r`, dropping one trailing empty line. */
export function splitLines(text: string): string[] {
  const lines = normalizeLineEndings(text).split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}
