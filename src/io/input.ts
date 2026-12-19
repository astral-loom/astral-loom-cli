import { readFile } from 'node:fs/promises';
import type { Readable } from 'node:stream';

/** Default maximum input size: 1 MiB. */
export const DEFAULT_MAX_INPUT_BYTES = 1024 * 1024;

export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InputError';
  }
}

export interface ReadTextInputOptions {
  /** Positional CLI value. The literal `-` also means stdin. */
  positional?: string;
  /** Path supplied with `--file` or `--xdr-file`. */
  filePath?: string;
  /** Read from stdin when true, or from the supplied readable stream. */
  stdin?: boolean | Readable;
  /** Maximum accepted input size in bytes (default: 1 MiB). */
  maxBytes?: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeText(text: string): string {
  return text.replace(/^\uFEFF/, '').trim();
}

function assertWithinLimit(bytes: number, maxBytes: number): void {
  if (bytes > maxBytes) {
    throw new InputError(`Input exceeds the maximum size of ${maxBytes} bytes.`);
  }
}

function assertNotEmpty(text: string): string {
  if (text.length === 0) {
    throw new InputError(
      'Input is empty. Pass a value, --file <path>, or pipe data to - for stdin.',
    );
  }
  return text;
}

/**
 * Resolve text from a positional argument, a file, or stdin.
 * Input is trimmed, checked for emptiness, and capped at `maxBytes`.
 */
export async function readTextInput(options: ReadTextInputOptions = {}): Promise<string> {
  const { positional, filePath, maxBytes = DEFAULT_MAX_INPUT_BYTES } = options;
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new InputError('maxBytes must be a positive number.');
  }

  const stdinStream =
    options.stdin !== undefined && typeof options.stdin === 'object' ? options.stdin : undefined;
  const stdinRequested = options.stdin === true || stdinStream !== undefined || positional === '-';
  const hasPositional = positional !== undefined && positional !== '-';
  const sources = [hasPositional, filePath !== undefined, stdinRequested].filter(Boolean).length;

  if (sources === 0) {
    throw new InputError(
      'No input provided. Pass a value, --file <path>, or pipe data to - for stdin.',
    );
  }
  if (sources > 1) {
    throw new InputError(
      'Provide only one input source: a positional value, --file <path>, or - for stdin.',
    );
  }

  if (filePath !== undefined) {
    let data: Buffer;
    try {
      data = await readFile(filePath);
    } catch (error) {
      throw new InputError(`Unable to read input file "${filePath}": ${errorMessage(error)}`);
    }
    assertWithinLimit(data.length, maxBytes);
    return assertNotEmpty(normalizeText(data.toString('utf8')));
  }

  if (hasPositional) {
    assertWithinLimit(Buffer.byteLength(positional, 'utf8'), maxBytes);
    return assertNotEmpty(normalizeText(positional));
  }

  const stream: Readable = stdinStream ?? process.stdin;
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of stream) {
      const buffer =
        typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk as Uint8Array);
      total += buffer.length;
      assertWithinLimit(total, maxBytes);
      chunks.push(buffer);
    }
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError(`Unable to read stdin: ${errorMessage(error)}`);
  }
  return assertNotEmpty(normalizeText(Buffer.concat(chunks).toString('utf8')));
}
