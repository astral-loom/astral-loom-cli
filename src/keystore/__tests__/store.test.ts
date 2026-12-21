import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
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
  generateKey,
  getKeyEntry,
  keyExists,
  KeystoreError,
  listKeys,
  removeKey,
  resolveKeystoreDir,
  validateKeyName,
} from '../store.js';

const PASSPHRASE = 'correct horse battery staple';

describe('keystore store', () => {
  let dir: string;
  let keypair: Keypair;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'loom-keystore-'));
    rmSync(dir, { recursive: true, force: true });
    keypair = Keypair.random();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  interface StoredShape {
    version: number;
    name: string;
    publicKey: string;
    createdAt: string;
    kdf: { name: string; N: number; r: number; p: number; keyLength: number; salt: string };
    cipher: { name: string; iv: string; authTag: string; ciphertext?: string };
  }

  function readStored(name: string): StoredShape {
    return JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8'));
  }

  function writeStored(name: string, stored: unknown): void {
    writeFileSync(join(dir, `${name}.json`), JSON.stringify(stored));
  }

  it('encrypts and decrypts a secret key accurately', () => {
    const entry = addKey('alice', keypair.secret(), PASSPHRASE, dir);
    expect(entry).toEqual({
      name: 'alice',
      publicKey: keypair.publicKey(),
      createdAt: expect.any(String),
    });
    expect(decryptSecret('alice', PASSPHRASE, dir)).toBe(keypair.secret());
    expect(getKeyEntry('alice', dir)).toEqual(entry);
    expect(keyExists('alice', dir)).toBe(true);
    expect(keyExists('bob', dir)).toBe(false);
  });

  it('stores only ciphertext, with scrypt and aes-256-gcm parameters recorded', () => {
    addKey('alice', keypair.secret(), PASSPHRASE, dir);
    const raw = readFileSync(join(dir, 'alice.json'), 'utf8');
    expect(raw).not.toContain(keypair.secret());
    expect(raw).not.toContain(PASSPHRASE);
    const stored = JSON.parse(raw);
    expect(stored.version).toBe(1);
    expect(stored.kdf.name).toBe('scrypt');
    expect(stored.kdf.N).toBeGreaterThanOrEqual(16384);
    expect(Buffer.from(stored.kdf.salt, 'base64')).toHaveLength(16);
    expect(stored.cipher.name).toBe('aes-256-gcm');
    expect(Buffer.from(stored.cipher.iv, 'base64')).toHaveLength(12);
    expect(Buffer.from(stored.cipher.authTag, 'base64')).toHaveLength(16);
    expect(stored.cipher.ciphertext).not.toContain(keypair.secret());
  });

  it('uses a fresh random salt and IV for every key', () => {
    addKey('alice', keypair.secret(), PASSPHRASE, dir);
    addKey('alice-copy', keypair.secret(), PASSPHRASE, dir);
    const first = readStored('alice');
    const second = readStored('alice-copy');
    expect(first.kdf.salt).not.toBe(second.kdf.salt);
    expect(first.cipher.iv).not.toBe(second.cipher.iv);
    expect(first.cipher.ciphertext).not.toBe(second.cipher.ciphertext);
  });

  it('writes key files with 0600 permissions inside a 0700 directory', () => {
    addKey('alice', keypair.secret(), PASSPHRASE, dir);
    expect(statSync(join(dir, 'alice.json')).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    // A pre-existing loose directory is tightened on the next write.
    chmodSync(dir, 0o755);
    addKey('bob', Keypair.random().secret(), PASSPHRASE, dir);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'bob.json')).mode & 0o777).toBe(0o600);
  });

  it('rejects a wrong passphrase without revealing anything', () => {
    addKey('alice', keypair.secret(), PASSPHRASE, dir);
    expect(() => decryptSecret('alice', 'wrong passphrase', dir)).toThrow(
      /wrong passphrase or the keystore file was tampered with/,
    );
    expect(() => decryptSecret('alice', '', dir)).toThrow(/never stored unencrypted/);
  });

  it('rejects tampered ciphertext, auth tag, public key and kdf parameters', () => {
    addKey('alice', keypair.secret(), PASSPHRASE, dir);
    const original = readStored('alice');

    const flip = (value: string | undefined): string => {
      if (value === undefined) throw new Error('expected a stored value');
      const bytes = Buffer.from(value, 'base64');
      bytes[0] ^= 0xff;
      return bytes.toString('base64');
    };

    const tamperedCiphertext = structuredClone(original);
    tamperedCiphertext.cipher.ciphertext = flip(original.cipher.ciphertext);
    writeStored('alice', tamperedCiphertext);
    expect(() => decryptSecret('alice', PASSPHRASE, dir)).toThrow(/tampered/);

    const tamperedTag = structuredClone(original);
    tamperedTag.cipher.authTag = flip(original.cipher.authTag);
    writeStored('alice', tamperedTag);
    expect(() => decryptSecret('alice', PASSPHRASE, dir)).toThrow(/tampered/);

    const tamperedPublicKey = structuredClone(original);
    tamperedPublicKey.publicKey = Keypair.random().publicKey();
    writeStored('alice', tamperedPublicKey);
    expect(() => decryptSecret('alice', PASSPHRASE, dir)).toThrow(/tampered/);

    const tamperedKdf = structuredClone(original);
    tamperedKdf.kdf.N = 2 ** 30;
    writeStored('alice', tamperedKdf);
    expect(() => decryptSecret('alice', PASSPHRASE, dir)).toThrow(/corrupted/);

    writeStored('alice', original);
    expect(decryptSecret('alice', PASSPHRASE, dir)).toBe(keypair.secret());
  });

  it('sanitises alias names against path traversal', () => {
    const badNames = [
      '',
      '.',
      '..',
      '../alice',
      'a/b',
      'a\\b',
      'a..b',
      '-alice',
      '.alice',
      'alice.',
      'alice bob',
      'alice!',
      'a'.repeat(65),
    ];
    for (const name of badNames) {
      expect(() => validateKeyName(name), name).toThrow(KeystoreError);
      expect(() => addKey(name, keypair.secret(), PASSPHRASE, dir), name).toThrow(KeystoreError);
    }
    expect(existsSync(dir)).toBe(false);
    for (const name of ['alice', 'alice-1', 'alice_1', 'alice.v2', 'A1']) {
      expect(validateKeyName(name)).toBe(name);
    }
  });

  it('refuses to overwrite an existing key or store invalid input', () => {
    addKey('alice', keypair.secret(), PASSPHRASE, dir);
    expect(() => addKey('alice', Keypair.random().secret(), PASSPHRASE, dir)).toThrow(
      /already exists/,
    );
    expect(decryptSecret('alice', PASSPHRASE, dir)).toBe(keypair.secret());

    expect(() => addKey('bob', 'not-a-secret', PASSPHRASE, dir)).toThrow(
      /not a valid Stellar secret seed/,
    );
    expect(keyExists('bob', dir)).toBe(false);
    expect(() => addKey('bob', keypair.secret(), '', dir)).toThrow(/never stored unencrypted/);
    expect(keyExists('bob', dir)).toBe(false);
    expect(() => generateKey('alice', PASSPHRASE, dir)).toThrow(/already exists/);
  });

  it('generates a keypair whose secret only exists encrypted', () => {
    const entry = generateKey('fresh', PASSPHRASE, dir);
    const secret = decryptSecret('fresh', PASSPHRASE, dir);
    expect(Keypair.fromSecret(secret).publicKey()).toBe(entry.publicKey);
    expect(readFileSync(join(dir, 'fresh.json'), 'utf8')).not.toContain(secret);
  });

  it('lists keys sorted by name and handles a missing directory', () => {
    expect(listKeys(dir)).toEqual([]);
    addKey('zoe', Keypair.random().secret(), PASSPHRASE, dir);
    addKey('alice', keypair.secret(), PASSPHRASE, dir);
    writeFileSync(join(dir, 'notes.txt'), 'not a key');
    const entries = listKeys(dir);
    expect(entries.map((entry) => entry.name)).toEqual(['alice', 'zoe']);
    expect(entries[0].publicKey).toBe(keypair.publicKey());
    expect(JSON.stringify(entries)).not.toContain(keypair.secret());
  });

  it('removes keys and reports missing ones', () => {
    addKey('alice', keypair.secret(), PASSPHRASE, dir);
    const removed = removeKey('alice', dir);
    expect(removed.publicKey).toBe(keypair.publicKey());
    expect(keyExists('alice', dir)).toBe(false);
    expect(() => removeKey('alice', dir)).toThrow(/No key named "alice"/);
    expect(() => getKeyEntry('alice', dir)).toThrow(/No key named "alice"/);
    expect(() => decryptSecret('alice', PASSPHRASE, dir)).toThrow(/No key named "alice"/);
  });

  it('surfaces corrupted keystore files instead of guessing', () => {
    addKey('alice', keypair.secret(), PASSPHRASE, dir);
    const original = readStored('alice');

    writeFileSync(join(dir, 'alice.json'), '{not json');
    expect(() => getKeyEntry('alice', dir)).toThrow(/not valid JSON/);
    expect(() => listKeys(dir)).toThrow(/not valid JSON/);

    writeStored('alice', { hello: 'world' });
    expect(() => getKeyEntry('alice', dir)).toThrow(/unexpected shape/);

    writeStored('alice', { ...original, version: 99 });
    expect(() => getKeyEntry('alice', dir)).toThrow(/unsupported version 99/);

    writeStored('alice', { ...original, name: 'mallory' });
    expect(() => getKeyEntry('alice', dir)).toThrow(/belongs to key "mallory"/);

    writeStored('alice', { ...original, publicKey: 'not-a-public-key' });
    expect(() => getKeyEntry('alice', dir)).toThrow(/unexpected shape/);

    const shortSalt = structuredClone(original);
    shortSalt.kdf.salt = Buffer.from('tiny').toString('base64');
    writeStored('alice', shortSalt);
    expect(() => getKeyEntry('alice', dir)).toThrow(/salt is too short/);

    const badIv = structuredClone(original);
    badIv.cipher.iv = Buffer.from('short').toString('base64');
    writeStored('alice', badIv);
    expect(() => getKeyEntry('alice', dir)).toThrow(/invalid iv length/);

    const badTag = structuredClone(original);
    badTag.cipher.authTag = Buffer.from('short').toString('base64');
    writeStored('alice', badTag);
    expect(() => getKeyEntry('alice', dir)).toThrow(/invalid authTag length/);

    const missingCiphertext = structuredClone(original);
    delete missingCiphertext.cipher.ciphertext;
    writeStored('alice', missingCiphertext);
    expect(() => getKeyEntry('alice', dir)).toThrow(/missing ciphertext/);

    const badBase64 = structuredClone(original);
    badBase64.cipher.ciphertext = '!!!not-base64!!!';
    writeStored('alice', badBase64);
    expect(() => getKeyEntry('alice', dir)).toThrow(/invalid ciphertext/);
  });

  it('resolves the keystore directory from the environment or the home directory', () => {
    expect(resolveKeystoreDir({ LOOM_KEYS_DIR: '/tmp/custom-keys' })).toBe('/tmp/custom-keys');
    expect(resolveKeystoreDir({ LOOM_KEYS_DIR: '  ' })).toMatch(/\.loom[/\\]keys$/);
    expect(resolveKeystoreDir({})).toMatch(/\.loom[/\\]keys$/);
  });
});
