import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import {
  addKey,
  decryptSecret,
  getKeyEntry,
  rotateAllKeyPasswords,
  rotateKeyPassword,
} from '../store.js';

const OLD_PASSPHRASE = 'old correct horse battery staple';
const NEW_PASSPHRASE = 'new correct horse battery staple';

interface StoredShape {
  version: number;
  name: string;
  publicKey: string;
  createdAt: string;
  kdf: { name: string; N: number; r: number; p: number; keyLength: number; salt: string };
  cipher: { name: string; iv: string; authTag: string; ciphertext: string };
}

describe('keystore password rotation', () => {
  let dir: string;
  let keypair: Keypair;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'loom-keystore-rotate-'));
    rmSync(dir, { recursive: true, force: true });
    keypair = Keypair.random();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function readStored(name: string): StoredShape {
    return JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8'));
  }

  function tempFiles(): string[] {
    return readdirSync(dir).filter((file) => file.endsWith('.tmp'));
  }

  it('rotates one key with fresh salt, IV and ciphertext while preserving identity', () => {
    addKey('alice', keypair.secret(), OLD_PASSPHRASE, dir);
    const before = readStored('alice');
    const beforeRaw = readFileSync(join(dir, 'alice.json'), 'utf8');

    const rotated = rotateKeyPassword('alice', OLD_PASSPHRASE, NEW_PASSPHRASE, dir);
    const after = readStored('alice');

    expect(rotated).toEqual({
      name: 'alice',
      publicKey: keypair.publicKey(),
      createdAt: before.createdAt,
    });
    expect(rotated).toEqual(getKeyEntry('alice', dir));
    expect(after.publicKey).toBe(before.publicKey);
    expect(after.createdAt).toBe(before.createdAt);
    expect(after.kdf.salt).not.toBe(before.kdf.salt);
    expect(after.cipher.iv).not.toBe(before.cipher.iv);
    expect(after.cipher.authTag).not.toBe(before.cipher.authTag);
    expect(after.cipher.ciphertext).not.toBe(before.cipher.ciphertext);
    expect(readFileSync(join(dir, 'alice.json'), 'utf8')).not.toBe(beforeRaw);
    expect(decryptSecret('alice', NEW_PASSPHRASE, dir)).toBe(keypair.secret());
    expect(() => decryptSecret('alice', OLD_PASSPHRASE, dir)).toThrow(/wrong passphrase/);
    expect(statSync(join(dir, 'alice.json')).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(tempFiles()).toEqual([]);
  });

  it('leaves the original file untouched on validation or old passphrase failures', () => {
    addKey('alice', keypair.secret(), OLD_PASSPHRASE, dir);
    const path = join(dir, 'alice.json');
    const originalRaw = readFileSync(path, 'utf8');

    expect(() => rotateKeyPassword('alice', 'wrong', NEW_PASSPHRASE, dir)).toThrow(
      /wrong passphrase/,
    );
    expect(readFileSync(path, 'utf8')).toBe(originalRaw);

    expect(() => rotateKeyPassword('alice', '', NEW_PASSPHRASE, dir)).toThrow(
      /never stored unencrypted/,
    );
    expect(() => rotateKeyPassword('alice', OLD_PASSPHRASE, '', dir)).toThrow(
      /never stored unencrypted/,
    );
    expect(() => rotateKeyPassword('../alice', OLD_PASSPHRASE, NEW_PASSPHRASE, dir)).toThrow(
      /Invalid key name/,
    );
    expect(() => rotateKeyPassword('missing', OLD_PASSPHRASE, NEW_PASSPHRASE, dir)).toThrow(
      /No key named "missing"/,
    );

    expect(readFileSync(path, 'utf8')).toBe(originalRaw);
    expect(decryptSecret('alice', OLD_PASSPHRASE, dir)).toBe(keypair.secret());
    expect(tempFiles()).toEqual([]);
  });

  it('rotates every key with --all and ignores unrelated files', () => {
    const second = Keypair.random();
    addKey('alice', keypair.secret(), OLD_PASSPHRASE, dir);
    addKey('bob', second.secret(), OLD_PASSPHRASE, dir);
    writeFileSync(join(dir, 'notes.txt'), 'keep me');
    const beforeAlice = readStored('alice');
    const beforeBob = readStored('bob');

    const entries = rotateAllKeyPasswords(OLD_PASSPHRASE, NEW_PASSPHRASE, dir);
    const afterAlice = readStored('alice');
    const afterBob = readStored('bob');

    expect(entries).toEqual([
      { name: 'alice', publicKey: keypair.publicKey(), createdAt: beforeAlice.createdAt },
      { name: 'bob', publicKey: second.publicKey(), createdAt: beforeBob.createdAt },
    ]);
    for (const [before, after] of [
      [beforeAlice, afterAlice],
      [beforeBob, afterBob],
    ]) {
      expect(after.kdf.salt).not.toBe(before.kdf.salt);
      expect(after.cipher.iv).not.toBe(before.cipher.iv);
      expect(after.cipher.ciphertext).not.toBe(before.cipher.ciphertext);
      expect(after.publicKey).toBe(before.publicKey);
      expect(after.createdAt).toBe(before.createdAt);
    }
    expect(decryptSecret('alice', NEW_PASSPHRASE, dir)).toBe(keypair.secret());
    expect(decryptSecret('bob', NEW_PASSPHRASE, dir)).toBe(second.secret());
    expect(() => decryptSecret('alice', OLD_PASSPHRASE, dir)).toThrow(/wrong passphrase/);
    expect(() => decryptSecret('bob', OLD_PASSPHRASE, dir)).toThrow(/wrong passphrase/);
    expect(readFileSync(join(dir, 'notes.txt'), 'utf8')).toBe('keep me');
    expect(tempFiles()).toEqual([]);
  });

  it('returns an empty list when the keystore directory or key set is empty', () => {
    const missingDir = join(dir, 'missing');
    expect(rotateAllKeyPasswords(OLD_PASSPHRASE, NEW_PASSPHRASE, missingDir)).toEqual([]);
    expect(existsSync(missingDir)).toBe(false);

    mkdirSync(dir);
    writeFileSync(join(dir, 'notes.txt'), 'not a key');
    expect(rotateAllKeyPasswords(OLD_PASSPHRASE, NEW_PASSPHRASE, dir)).toEqual([]);
    expect(tempFiles()).toEqual([]);
  });

  it('rejects empty passphrases for --all before touching any key', () => {
    addKey('alice', keypair.secret(), OLD_PASSPHRASE, dir);
    const originalRaw = readFileSync(join(dir, 'alice.json'), 'utf8');

    expect(() => rotateAllKeyPasswords('', NEW_PASSPHRASE, dir)).toThrow(
      /never stored unencrypted/,
    );
    expect(() => rotateAllKeyPasswords(OLD_PASSPHRASE, '', dir)).toThrow(
      /never stored unencrypted/,
    );
    expect(readFileSync(join(dir, 'alice.json'), 'utf8')).toBe(originalRaw);
    expect(tempFiles()).toEqual([]);
  });

  it('leaves every original intact when one key in --all cannot be decrypted', () => {
    const second = Keypair.random();
    addKey('alice', keypair.secret(), OLD_PASSPHRASE, dir);
    addKey('bob', second.secret(), 'different passphrase', dir);
    const aliceRaw = readFileSync(join(dir, 'alice.json'), 'utf8');
    const bobRaw = readFileSync(join(dir, 'bob.json'), 'utf8');

    expect(() => rotateAllKeyPasswords(OLD_PASSPHRASE, NEW_PASSPHRASE, dir)).toThrow(
      /wrong passphrase/,
    );
    expect(readFileSync(join(dir, 'alice.json'), 'utf8')).toBe(aliceRaw);
    expect(readFileSync(join(dir, 'bob.json'), 'utf8')).toBe(bobRaw);
    expect(decryptSecret('alice', OLD_PASSPHRASE, dir)).toBe(keypair.secret());
    expect(decryptSecret('bob', 'different passphrase', dir)).toBe(second.secret());
    expect(tempFiles()).toEqual([]);
  });
});
