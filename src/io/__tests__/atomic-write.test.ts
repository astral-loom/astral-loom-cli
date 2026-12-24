import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Wrap the real fs calls so single steps can be made to fail on demand.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: vi.fn(actual.openSync),
    writeSync: vi.fn(actual.writeSync),
    fsyncSync: vi.fn(actual.fsyncSync),
    closeSync: vi.fn(actual.closeSync),
    renameSync: vi.fn(actual.renameSync),
  };
});

import { checkFilePermissions, writeFileAtomic } from '../atomic-write.js';

let dir: string;
let target: string;
const ORIGINAL = '{\n  "network": "testnet"\n}';

const tempFiles = () => fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
const boom = (step: string) => () => {
  throw Object.assign(new Error(`simulated ${step} failure`), { code: 'EIO' });
};

beforeEach(() => {
  vi.clearAllMocks();
  dir = fs.mkdtempSync(join(tmpdir(), 'loom atomic '));
  target = join(dir, '.loomrc.json');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('writeFileAtomic', () => {
  it('creates the file with the requested content and owner-only mode', () => {
    writeFileAtomic(target, ORIGINAL);
    expect(fs.readFileSync(target, 'utf-8')).toBe(ORIGINAL);
    if (process.platform !== 'win32') {
      expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    }
    expect(tempFiles()).toEqual([]);
  });

  it('honours an explicit mode', () => {
    writeFileAtomic(target, 'x', { mode: 0o640 });
    if (process.platform !== 'win32') {
      // umask can only remove bits, never add group-write or other access.
      expect(fs.statSync(target).mode & 0o707).toBe(0o600);
    }
  });

  it('writes through a sibling temp file that is fsynced before the rename', () => {
    writeFileAtomic(target, ORIGINAL);
    const tempPath = vi.mocked(fs.openSync).mock.calls[0][0] as string;
    // Hidden sibling: "." + target name + pid + random suffix.
    expect(tempPath.startsWith(join(dir, '..loomrc.json.'))).toBe(true);
    expect(tempPath.endsWith('.tmp')).toBe(true);
    expect(vi.mocked(fs.openSync).mock.calls[0][1]).toBe('wx');
    expect(vi.mocked(fs.fsyncSync)).toHaveBeenCalledTimes(1);
    const fsyncOrder = vi.mocked(fs.fsyncSync).mock.invocationCallOrder[0];
    const renameOrder = vi.mocked(fs.renameSync).mock.invocationCallOrder[0];
    expect(fsyncOrder).toBeLessThan(renameOrder);
    expect(vi.mocked(fs.renameSync)).toHaveBeenCalledWith(tempPath, target);
  });

  it('replaces an existing file in one step', () => {
    fs.writeFileSync(target, ORIGINAL);
    writeFileAtomic(target, '{"network":"mainnet"}');
    expect(fs.readFileSync(target, 'utf-8')).toBe('{"network":"mainnet"}');
    expect(tempFiles()).toEqual([]);
  });

  it.each([
    ['writeSync', () => vi.mocked(fs.writeSync)],
    ['fsyncSync', () => vi.mocked(fs.fsyncSync)],
    ['renameSync', () => vi.mocked(fs.renameSync)],
  ] as const)(
    'keeps the existing file intact and removes the temp file when %s fails',
    (step, mocked) => {
      fs.writeFileSync(target, ORIGINAL);
      mocked().mockImplementationOnce(boom(step));
      expect(() => writeFileAtomic(target, '{"network":"mainnet","truncat')).toThrow(
        `simulated ${step} failure`,
      );
      expect(fs.readFileSync(target, 'utf-8')).toBe(ORIGINAL);
      expect(tempFiles()).toEqual([]);
    },
  );

  it('still removes the temp file and reports the first error when close also fails', () => {
    fs.writeFileSync(target, ORIGINAL);
    vi.mocked(fs.writeSync).mockImplementationOnce(boom('writeSync'));
    vi.mocked(fs.closeSync).mockImplementationOnce(boom('closeSync'));
    expect(() => writeFileAtomic(target, 'new')).toThrow('simulated writeSync failure');
    expect(fs.readFileSync(target, 'utf-8')).toBe(ORIGINAL);
    expect(tempFiles()).toEqual([]);
  });

  it('rethrows when the temp file cannot be created at all', () => {
    const missingDir = join(dir, 'does-not-exist', '.loomrc.json');
    expect(() => writeFileAtomic(missingDir, 'x')).toThrow(/ENOENT/);
    expect(tempFiles()).toEqual([]);
  });
});

describe('checkFilePermissions', () => {
  it('returns null for a missing file', () => {
    expect(checkFilePermissions(join(dir, 'nope'), 'linux')).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('accepts owner-only files on POSIX', () => {
    fs.writeFileSync(target, ORIGINAL);
    fs.chmodSync(target, 0o600);
    expect(checkFilePermissions(target, 'linux')).toBeNull();
    fs.chmodSync(target, 0o400);
    expect(checkFilePermissions(target, 'darwin')).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('warns when group or other bits are set on POSIX', () => {
    fs.writeFileSync(target, ORIGINAL);
    for (const [mode, shown] of [
      [0o644, '644'],
      [0o640, '640'],
      [0o604, '604'],
      [0o660, '660'],
    ] as const) {
      fs.chmodSync(target, mode);
      const warning = checkFilePermissions(target, 'linux');
      expect(warning).toContain(`permissions ${shown}`);
      expect(warning).toContain(`chmod 600 ${target}`);
    }
  });

  it('never warns on Windows, where mode bits do not describe ACLs', () => {
    fs.writeFileSync(target, ORIGINAL);
    if (process.platform !== 'win32') fs.chmodSync(target, 0o666);
    expect(checkFilePermissions(target, 'win32')).toBeNull();
  });

  it('defaults to the current platform', () => {
    fs.writeFileSync(target, ORIGINAL);
    if (process.platform !== 'win32') fs.chmodSync(target, 0o600);
    expect(checkFilePermissions(target)).toBeNull();
  });
});
