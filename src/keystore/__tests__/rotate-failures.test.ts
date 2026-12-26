import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    writeFileSync: vi.fn(actual.writeFileSync),
    renameSync: vi.fn(actual.renameSync),
    unlinkSync: vi.fn(actual.unlinkSync),
  };
});

import * as fs from 'node:fs';
import { addKey, decryptSecret, rotateAllKeyPasswords, rotateKeyPassword } from '../store.js';

const OLD_PASSPHRASE = 'old correct horse battery staple';
const NEW_PASSPHRASE = 'new correct horse battery staple';

describe('keystore password rotation failure handling', () => {
  let dir: string;
  let keypair: Keypair;
  let second: Keypair;
  let actualFs: typeof import('node:fs');

  beforeEach(async () => {
    actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.mocked(fs.writeFileSync).mockImplementation(actualFs.writeFileSync);
    vi.mocked(fs.renameSync).mockImplementation(actualFs.renameSync);
    vi.mocked(fs.unlinkSync).mockImplementation(actualFs.unlinkSync);
    dir = mkdtempSync(join(tmpdir(), 'loom-keystore-rotate-fail-'));
    rmSync(dir, { recursive: true, force: true });
    keypair = Keypair.random();
    second = Keypair.random();
  });

  afterEach(() => {
    vi.clearAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  function tempFiles(): string[] {
    return readdirSync(dir).filter((file) => file.endsWith('.tmp'));
  }

  it('discards the temp file and preserves the original when verification fails', () => {
    addKey('alice', keypair.secret(), OLD_PASSPHRASE, dir);
    const path = join(dir, 'alice.json');
    const originalRaw = readFileSync(path, 'utf8');
    vi.mocked(fs.writeFileSync).mockImplementationOnce((target, _data, options) => {
      return actualFs.writeFileSync(target, '{"corrupt":true}', options);
    });

    expect(() => rotateKeyPassword('alice', OLD_PASSPHRASE, NEW_PASSPHRASE, dir)).toThrow(
      /corrupted: unexpected shape/,
    );
    expect(readFileSync(path, 'utf8')).toBe(originalRaw);
    expect(decryptSecret('alice', OLD_PASSPHRASE, dir)).toBe(keypair.secret());
    expect(tempFiles()).toEqual([]);
  });

  it('discards a verified temp file whose plaintext does not match the original', () => {
    addKey('alice', keypair.secret(), OLD_PASSPHRASE, dir);
    const path = join(dir, 'alice.json');
    const originalRaw = readFileSync(path, 'utf8');
    const otherDir = mkdtempSync(join(tmpdir(), 'loom-keystore-rotate-other-'));
    try {
      addKey('alice', Keypair.random().secret(), NEW_PASSPHRASE, otherDir);
      const wrongStoredRaw = readFileSync(join(otherDir, 'alice.json'), 'utf8');
      vi.mocked(fs.writeFileSync).mockImplementationOnce((target, _data, options) => {
        return actualFs.writeFileSync(target, wrongStoredRaw, options);
      });
    } finally {
      rmSync(otherDir, { recursive: true, force: true });
    }

    expect(() => rotateKeyPassword('alice', OLD_PASSPHRASE, NEW_PASSPHRASE, dir)).toThrow(
      /did not decrypt correctly/,
    );
    expect(readFileSync(path, 'utf8')).toBe(originalRaw);
    expect(decryptSecret('alice', OLD_PASSPHRASE, dir)).toBe(keypair.secret());
    expect(tempFiles()).toEqual([]);
  });

  it('preserves the original when writing the temporary file fails', () => {
    addKey('alice', keypair.secret(), OLD_PASSPHRASE, dir);
    const path = join(dir, 'alice.json');
    const originalRaw = readFileSync(path, 'utf8');
    vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
      throw new Error('disk full');
    });

    expect(() => rotateKeyPassword('alice', OLD_PASSPHRASE, NEW_PASSPHRASE, dir)).toThrow(
      /Could not write temporary keystore file for key "alice": disk full/,
    );
    expect(readFileSync(path, 'utf8')).toBe(originalRaw);
    expect(decryptSecret('alice', OLD_PASSPHRASE, dir)).toBe(keypair.secret());
    expect(tempFiles()).toEqual([]);
  });

  it('preserves the original when the final rename fails', () => {
    addKey('alice', keypair.secret(), OLD_PASSPHRASE, dir);
    const path = join(dir, 'alice.json');
    const originalRaw = readFileSync(path, 'utf8');
    vi.mocked(fs.renameSync).mockImplementationOnce(() => {
      throw new Error('rename failed');
    });

    expect(() => rotateKeyPassword('alice', OLD_PASSPHRASE, NEW_PASSPHRASE, dir)).toThrow(
      /Could not replace keystore file for key "alice": rename failed/,
    );
    expect(readFileSync(path, 'utf8')).toBe(originalRaw);
    expect(decryptSecret('alice', OLD_PASSPHRASE, dir)).toBe(keypair.secret());
    expect(tempFiles()).toEqual([]);
  });

  it('rolls back already-committed keys when --all fails partway through', () => {
    addKey('alice', keypair.secret(), OLD_PASSPHRASE, dir);
    addKey('bob', second.secret(), OLD_PASSPHRASE, dir);
    const aliceRaw = readFileSync(join(dir, 'alice.json'), 'utf8');
    const bobRaw = readFileSync(join(dir, 'bob.json'), 'utf8');
    vi.mocked(fs.renameSync)
      .mockImplementationOnce(actualFs.renameSync)
      .mockImplementationOnce(() => {
        throw new Error('rename failed');
      });

    expect(() => rotateAllKeyPasswords(OLD_PASSPHRASE, NEW_PASSPHRASE, dir)).toThrow(
      /Could not rotate all keys: rename failed; original keyfiles were restored/,
    );
    expect(readFileSync(join(dir, 'alice.json'), 'utf8')).toBe(aliceRaw);
    expect(readFileSync(join(dir, 'bob.json'), 'utf8')).toBe(bobRaw);
    expect(decryptSecret('alice', OLD_PASSPHRASE, dir)).toBe(keypair.secret());
    expect(decryptSecret('bob', OLD_PASSPHRASE, dir)).toBe(second.secret());
    expect(() => decryptSecret('alice', NEW_PASSPHRASE, dir)).toThrow(/wrong passphrase/);
    expect(tempFiles()).toEqual([]);
  });

  it('reports rollback failures while still cleaning temporary files', () => {
    addKey('alice', keypair.secret(), OLD_PASSPHRASE, dir);
    addKey('bob', second.secret(), OLD_PASSPHRASE, dir);
    const bobRaw = readFileSync(join(dir, 'bob.json'), 'utf8');
    vi.mocked(fs.renameSync)
      .mockImplementationOnce(actualFs.renameSync)
      .mockImplementationOnce(() => {
        throw new Error('rename failed');
      })
      .mockImplementationOnce(() => {
        throw new Error('rollback rename failed');
      });

    expect(() => rotateAllKeyPasswords(OLD_PASSPHRASE, NEW_PASSPHRASE, dir)).toThrow(
      /Could not rotate all keys: rename failed; rollback failed for alice: rollback rename failed/,
    );
    expect(readFileSync(join(dir, 'bob.json'), 'utf8')).toBe(bobRaw);
    expect(decryptSecret('alice', NEW_PASSPHRASE, dir)).toBe(keypair.secret());
    expect(decryptSecret('bob', OLD_PASSPHRASE, dir)).toBe(second.secret());
    expect(tempFiles()).toEqual([]);
  });
});
