import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { InputError, readTextInput } from '../input.js';

describe('readTextInput', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'loom-input-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it('trims positional input and strips a UTF-8 BOM', async () => {
    await expect(readTextInput({ positional: '\uFEFF  hello \n' })).resolves.toBe('hello');
  });

  it('rejects empty positional input and missing input', async () => {
    await expect(readTextInput({ positional: '   ' })).rejects.toThrow(InputError);
    await expect(readTextInput({})).rejects.toThrow('No input provided');
  });

  it('enforces a positive maxBytes and rejects oversized positional input', async () => {
    await expect(readTextInput({ positional: 'x', maxBytes: 0 })).rejects.toThrow(
      'maxBytes must be a positive number',
    );
    await expect(readTextInput({ positional: 'é', maxBytes: 1 })).rejects.toThrow(
      'exceeds the maximum size',
    );
  });

  it('reads and trims a file and rejects oversized or unreadable files', async () => {
    const path = join(directory, 'input.txt');
    await writeFile(path, '  file text \n');
    await expect(readTextInput({ filePath: path })).resolves.toBe('file text');

    const large = join(directory, 'large.txt');
    await writeFile(large, '123456');
    await expect(readTextInput({ filePath: large, maxBytes: 5 })).rejects.toThrow(
      'exceeds the maximum size',
    );

    await expect(readTextInput({ filePath: join(directory, 'missing.txt') })).rejects.toThrow(
      'Unable to read input file',
    );
  });

  it('rejects conflicting or multiple input sources', async () => {
    const path = join(directory, 'input.txt');
    await writeFile(path, 'x');
    await expect(readTextInput({ positional: 'x', filePath: path })).rejects.toThrow(
      'only one input source',
    );
    await expect(readTextInput({ positional: 'x', stdin: true })).rejects.toThrow(
      'only one input source',
    );
  });

  it('reads stdin from a supplied stream, trimming and handling buffer chunks', async () => {
    await expect(
      readTextInput({ stdin: Readable.from(['  hel', Buffer.from('lo\n')]) }),
    ).resolves.toBe('hello');
    await expect(readTextInput({ positional: '-', stdin: Readable.from(['dash']) })).resolves.toBe(
      'dash',
    );
  });

  it('handles empty, oversized, and failing stdin streams', async () => {
    await expect(readTextInput({ stdin: Readable.from([]) })).rejects.toThrow('Input is empty');
    await expect(readTextInput({ stdin: Readable.from(['123456']), maxBytes: 5 })).rejects.toThrow(
      'exceeds the maximum size',
    );

    const failing = new Readable({
      read() {
        this.destroy(new Error('stream boom'));
      },
    });
    await expect(readTextInput({ stdin: failing })).rejects.toThrow(
      'Unable to read stdin: stream boom',
    );
  });

  it('reads from process.stdin when stdin is true', async () => {
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(
      Readable.from(['from process stdin']) as unknown as typeof process.stdin,
    );
    await expect(readTextInput({ stdin: true })).resolves.toBe('from process stdin');
  });
});
