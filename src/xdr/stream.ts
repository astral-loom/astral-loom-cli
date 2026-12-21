import { once } from 'node:events';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { redactSecrets } from '../security/redact.js';
import { DEFAULT_XDR_TYPE, decodeXdr, resolveXdrType } from './codec.js';

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);
const VALID_PATH_SEGMENT = /^(?:[A-Za-z_$][A-Za-z0-9_$]*|0|[1-9]\d*)$/;

export interface StreamXdrOptions {
  /** Readable containing one base64 XDR value per line. */
  input: Readable;
  /** Destination for decoded NDJSON records. */
  output: Writable;
  /** Destination for the first error when fail-fast mode is enabled. */
  errorOutput: Writable;
  /** XDR type to decode (defaults to TransactionEnvelope). */
  type?: string;
  /** Emit structured { line, error } records and continue after malformed lines. */
  continueOnError?: boolean;
  /** Optional dot-separated path to project from each decoded value. */
  select?: string;
}

export interface StreamXdrResult {
  /** Number of physical input lines read, including ignored blank lines. */
  linesRead: number;
  /** Number of XDR values successfully decoded and written. */
  decodedLines: number;
  /** Number of non-empty lines that failed to decode or project. */
  failedLines: number;
  /** True when fail-fast mode stopped at the first bad line. */
  aborted: boolean;
}

function errorMessage(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error));
}

function parseFieldPath(path: string): string[] {
  const segments = path.split('.');
  if (
    path.length === 0 ||
    segments.some(
      (segment) =>
        !VALID_PATH_SEGMENT.test(segment) || FORBIDDEN_PATH_SEGMENTS.has(segment),
    )
  ) {
    throw new Error(
      'Invalid --select field path "' + path + '". Use dot-separated property names or array indexes.',
    );
  }
  return segments;
}

function selectField(value: unknown, segments: readonly string[], path: string): unknown {
  let current = value;
  for (const segment of segments) {
    if (
      current === null ||
      (typeof current !== 'object' && typeof current !== 'string')
    ) {
      throw new Error('Field path "' + path + '" cannot be resolved at "' + segment + '".');
    }

    const container = Object(current) as Record<string, unknown>;
    if (!Object.hasOwn(container, segment)) {
      throw new Error('Field path "' + path + '" does not exist (missing "' + segment + '").');
    }
    current = container[segment];
  }

  return current;
}

async function writeLine(destination: Writable, line: string): Promise<void> {
  if (!destination.write(line + '\n')) {
    await once(destination, 'drain');
  }
}

/**
 * Decode a line-delimited XDR stream into compact NDJSON.
 * The input is consumed incrementally with readline and output backpressure is
 * respected, so the complete input is never buffered in memory.
 */
export async function streamDecodeXdr(options: StreamXdrOptions): Promise<StreamXdrResult> {
  const type = resolveXdrType(options.type ?? DEFAULT_XDR_TYPE);
  const selectPath = options.select;
  const selectedSegments =
    selectPath === undefined ? undefined : parseFieldPath(selectPath);
  const lines = createInterface({ input: options.input, crlfDelay: Infinity });
  let linesRead = 0;
  let decodedLines = 0;
  let failedLines = 0;
  let aborted = false;

  try {
    for await (const sourceLine of lines) {
      linesRead += 1;
      const inputLine = sourceLine.trim();
      if (inputLine.length === 0) continue;

      let outputValue: unknown;
      try {
        const decoded = decodeXdr(inputLine, type);
        outputValue =
          selectedSegments === undefined
            ? decoded.value
            : selectField(decoded.value, selectedSegments, selectPath ?? '');
      } catch (error: unknown) {
        failedLines += 1;
        const message = errorMessage(error);
        if (options.continueOnError) {
          await writeLine(options.output, JSON.stringify({ line: linesRead, error: message }));
          continue;
        }

        await writeLine(options.errorOutput, 'Line ' + linesRead + ': ' + message);
        aborted = true;
        break;
      }

      const serialized = JSON.stringify(
        outputValue,
        (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
      ) as string;
      await writeLine(options.output, redactSecrets(serialized));
      decodedLines += 1;
    }
  } finally {
    lines.close();
  }

  return { linesRead, decodedLines, failedLines, aborted };
}
