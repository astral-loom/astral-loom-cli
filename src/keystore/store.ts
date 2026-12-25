import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Keypair, StrKey } from '@stellar/stellar-sdk';

/** Environment variable that overrides the keystore directory (mainly for tests). */
export const KEYSTORE_DIR_ENV = 'LOOM_KEYS_DIR';

/** On-disk keystore format version written by this module. */
export const KEYSTORE_VERSION = 1;

const KEY_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SCRYPT_PARAMS = { N: 32768, r: 8, p: 1, keyLength: 32 } as const;
const SCRYPT_MAXMEM = 128 * 1024 * 1024;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

export class KeystoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeystoreError';
  }
}

/** Public metadata for a stored key. Never carries secret material. */
export interface KeystoreEntry {
  name: string;
  publicKey: string;
  createdAt: string;
}

interface StoredKeystore extends KeystoreEntry {
  version: number;
  kdf: {
    name: string;
    N: number;
    r: number;
    p: number;
    keyLength: number;
    salt: string;
  };
  cipher: {
    name: string;
    iv: string;
    authTag: string;
    ciphertext: string;
  };
}

/** Directory holding one `<name>.json` file per key: `~/.loom/keys` by default. */
export function resolveKeystoreDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[KEYSTORE_DIR_ENV]?.trim();
  if (override) return override;
  return join(homedir(), '.loom', 'keys');
}

/**
 * Reject alias names that could escape the keystore directory or confuse the
 * filesystem. Names are a single path segment: letters, digits, dot, dash and
 * underscore, starting with a letter or digit, with no `..` sequence.
 */
export function validateKeyName(name: string): string {
  if (!KEY_NAME_PATTERN.test(name) || name.includes('..') || name.endsWith('.')) {
    throw new KeystoreError(
      `Invalid key name "${name}". Use 1-64 letters, digits, dots, dashes or underscores, ` +
        'starting with a letter or digit.',
    );
  }
  return name;
}

function keystorePath(name: string, dir: string): string {
  return join(dir, `${validateKeyName(name)}.json`);
}

function assertPassphrase(passphrase: string): void {
  if (passphrase.length === 0) {
    throw new KeystoreError(
      'A non-empty passphrase is required. Keys are never stored unencrypted.',
    );
  }
}

function parseSecret(secret: string): Keypair {
  try {
    return Keypair.fromSecret(secret.trim());
  } catch {
    throw new KeystoreError('The provided secret is not a valid Stellar secret seed (S...).');
  }
}

function additionalData(name: string, publicKey: string): Buffer {
  // Bind the ciphertext to the alias and public key, so swapping either field
  // in the file makes decryption fail instead of silently re-labelling a key.
  return Buffer.from(`loom-keystore:v${KEYSTORE_VERSION}:${name}:${publicKey}`, 'utf8');
}

function deriveKey(
  passphrase: string,
  salt: Buffer,
  params: { N: number; r: number; p: number; keyLength: number },
): Buffer {
  return scryptSync(passphrase, salt, params.keyLength, {
    N: params.N,
    r: params.r,
    p: params.p,
    maxmem: SCRYPT_MAXMEM,
  });
}

function encryptSecret(
  name: string,
  keypair: Keypair,
  passphrase: string,
  createdAt: string = new Date().toISOString(),
): StoredKeystore {
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = deriveKey(passphrase, salt, SCRYPT_PARAMS);
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: AUTH_TAG_BYTES });
    cipher.setAAD(additionalData(name, keypair.publicKey()));
    const ciphertext = Buffer.concat([cipher.update(keypair.secret(), 'utf8'), cipher.final()]);
    return {
      version: KEYSTORE_VERSION,
      name,
      publicKey: keypair.publicKey(),
      createdAt,
      kdf: {
        name: 'scrypt',
        ...SCRYPT_PARAMS,
        salt: salt.toString('base64'),
      },
      cipher: {
        name: 'aes-256-gcm',
        iv: iv.toString('base64'),
        authTag: cipher.getAuthTag().toString('base64'),
        ciphertext: ciphertext.toString('base64'),
      },
    };
  } finally {
    key.fill(0);
  }
}

function ensureKeystoreDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Tighten a pre-existing directory too: it holds encrypted secret keys.
  chmodSync(dir, 0o700);
}

function toEntry(stored: StoredKeystore): KeystoreEntry {
  return { name: stored.name, publicKey: stored.publicKey, createdAt: stored.createdAt };
}

/**
 * Encrypt `secret` under `passphrase` and store it as `<name>.json` with
 * `0600` permissions. Refuses to overwrite an existing key.
 */
export function addKey(
  name: string,
  secret: string,
  passphrase: string,
  dir: string = resolveKeystoreDir(),
): KeystoreEntry {
  const path = keystorePath(name, dir);
  assertPassphrase(passphrase);
  const keypair = parseSecret(secret);
  if (existsSync(path)) {
    throw new KeystoreError(
      `A key named "${name}" already exists. Remove it first if you want to replace it.`,
    );
  }
  const stored = encryptSecret(name, keypair, passphrase);
  ensureKeystoreDir(dir);
  try {
    writeFileSync(path, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new KeystoreError(
        `A key named "${name}" already exists. Remove it first if you want to replace it.`,
      );
    }
    throw error;
  }
  chmodSync(path, 0o600);
  return toEntry(stored);
}

/**
 * Generate a fresh keypair and store it encrypted under `passphrase`. The
 * secret is never returned or printed; only the public entry comes back.
 */
export function generateKey(
  name: string,
  passphrase: string,
  dir: string = resolveKeystoreDir(),
): KeystoreEntry {
  return addKey(name, Keypair.random().secret(), passphrase, dir);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeBase64(value: unknown, field: string, fileName: string): Buffer {
  if (typeof value !== 'string' || value.length === 0) {
    throw new KeystoreError(`Keystore file "${fileName}" is corrupted: missing ${field}.`);
  }
  const decoded = Buffer.from(value, 'base64');
  if (decoded.length === 0 || decoded.toString('base64') !== value) {
    throw new KeystoreError(`Keystore file "${fileName}" is corrupted: invalid ${field}.`);
  }
  return decoded;
}

function validateScryptParams(
  kdf: Record<string, unknown>,
  fileName: string,
): { N: number; r: number; p: number; keyLength: number } {
  const { N, r, p, keyLength } = kdf as Record<string, unknown>;
  const valid =
    kdf.name === 'scrypt' &&
    Number.isInteger(N) &&
    (N as number) >= 1024 &&
    (N as number) <= 1048576 &&
    ((N as number) & ((N as number) - 1)) === 0 &&
    Number.isInteger(r) &&
    (r as number) >= 1 &&
    (r as number) <= 32 &&
    Number.isInteger(p) &&
    (p as number) >= 1 &&
    (p as number) <= 16 &&
    keyLength === 32;
  if (!valid) {
    throw new KeystoreError(
      `Keystore file "${fileName}" is corrupted: unsupported key derivation parameters.`,
    );
  }
  return { N: N as number, r: r as number, p: p as number, keyLength: 32 };
}

function parseStoredKeystore(name: string, path: string, fileName: string): StoredKeystore {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new KeystoreError(`Keystore file "${fileName}" is corrupted: not valid JSON.`);
  }
  if (!isRecord(parsed) || !isRecord(parsed.kdf) || !isRecord(parsed.cipher)) {
    throw new KeystoreError(`Keystore file "${fileName}" is corrupted: unexpected shape.`);
  }
  const stored = parsed as unknown as StoredKeystore;
  if (stored.version !== KEYSTORE_VERSION) {
    throw new KeystoreError(
      `Keystore file "${fileName}" has unsupported version ${String(stored.version)}.`,
    );
  }
  if (stored.name !== name) {
    throw new KeystoreError(
      `Keystore file "${fileName}" is corrupted: it belongs to key "${String(stored.name)}".`,
    );
  }
  if (
    typeof stored.publicKey !== 'string' ||
    !StrKey.isValidEd25519PublicKey(stored.publicKey) ||
    typeof stored.createdAt !== 'string' ||
    stored.cipher.name !== 'aes-256-gcm'
  ) {
    throw new KeystoreError(`Keystore file "${fileName}" is corrupted: unexpected shape.`);
  }
  // Validate the encrypted fields now so list/address also surface a damaged
  // file, even though they never decrypt it.
  validateScryptParams(parsed.kdf, fileName);
  if (decodeBase64(parsed.kdf.salt, 'salt', fileName).length < SALT_BYTES) {
    throw new KeystoreError(`Keystore file "${fileName}" is corrupted: salt is too short.`);
  }
  if (decodeBase64(parsed.cipher.iv, 'iv', fileName).length !== IV_BYTES) {
    throw new KeystoreError(`Keystore file "${fileName}" is corrupted: invalid iv length.`);
  }
  if (decodeBase64(parsed.cipher.authTag, 'authTag', fileName).length !== AUTH_TAG_BYTES) {
    throw new KeystoreError(`Keystore file "${fileName}" is corrupted: invalid authTag length.`);
  }
  decodeBase64(parsed.cipher.ciphertext, 'ciphertext', fileName);
  return stored;
}

function readStoredKeystore(name: string, dir: string): StoredKeystore {
  const path = keystorePath(name, dir);
  if (!existsSync(path)) {
    throw new KeystoreError(`No key named "${name}" in the keystore.`);
  }
  return parseStoredKeystore(name, path, `${name}.json`);
}

/** True when a key file already exists under this name. */
export function keyExists(name: string, dir: string = resolveKeystoreDir()): boolean {
  return existsSync(keystorePath(name, dir));
}

/** Public metadata for one key, read without decrypting anything. */
export function getKeyEntry(name: string, dir: string = resolveKeystoreDir()): KeystoreEntry {
  return toEntry(readStoredKeystore(name, dir));
}

/** All stored keys, sorted by name. Reads metadata only, never decrypts. */
export function listKeys(dir: string = resolveKeystoreDir()): KeystoreEntry[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .map((file) => file.slice(0, -'.json'.length))
    .sort()
    .map((name) => getKeyEntry(name, dir));
}

/** Delete a stored key file and return the entry that was removed. */
export function removeKey(name: string, dir: string = resolveKeystoreDir()): KeystoreEntry {
  const entry = getKeyEntry(name, dir);
  unlinkSync(keystorePath(name, dir));
  return entry;
}

function decryptParsedKeystore(name: string, stored: StoredKeystore, passphrase: string): string {
  const fileName = `${name}.json`;
  const params = validateScryptParams(stored.kdf as unknown as Record<string, unknown>, fileName);
  const key = deriveKey(passphrase, Buffer.from(stored.kdf.salt, 'base64'), params);
  let secret: string;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(stored.cipher.iv, 'base64'), {
      authTagLength: AUTH_TAG_BYTES,
    });
    decipher.setAAD(additionalData(stored.name, stored.publicKey));
    decipher.setAuthTag(Buffer.from(stored.cipher.authTag, 'base64'));
    secret = Buffer.concat([
      decipher.update(Buffer.from(stored.cipher.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw new KeystoreError(
      `Could not decrypt key "${name}": wrong passphrase or the keystore file was tampered with.`,
    );
  } finally {
    key.fill(0);
  }
  const keypair = parseSecret(secret);
  const expected = Buffer.from(stored.publicKey, 'utf8');
  const actual = Buffer.from(keypair.publicKey(), 'utf8');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    throw new KeystoreError(
      `Could not decrypt key "${name}": wrong passphrase or the keystore file was tampered with.`,
    );
  }
  return secret;
}

/**
 * Decrypt a stored secret in memory, for signing. A wrong passphrase and a
 * tampered file fail the same way, so the error gives nothing away. Callers
 * must never print or log the returned secret.
 */
export function decryptSecret(
  name: string,
  passphrase: string,
  dir: string = resolveKeystoreDir(),
): string {
  assertPassphrase(passphrase);
  const stored = readStoredKeystore(name, dir);
  return decryptParsedKeystore(name, stored, passphrase);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function removeFile(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    void error;
  }
}

function cleanupTempFiles(paths: string[]): void {
  for (const path of paths) {
    removeFile(path);
  }
}

function tempPathFor(name: string, dir: string): string {
  return join(dir, `.${name}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
}

function writeTempStored(name: string, dir: string, stored: StoredKeystore): string {
  const tempPath = tempPathFor(name, dir);
  try {
    writeFileSync(tempPath, `${JSON.stringify(stored, null, 2)}\n`, {
      mode: 0o600,
      flag: 'wx',
    });
    chmodSync(tempPath, 0o600);
    return tempPath;
  } catch (error) {
    removeFile(tempPath);
    throw new KeystoreError(
      `Could not write temporary keystore file for key "${name}": ${errorMessage(error)}`,
    );
  }
}

function verifyTempKeystore(
  name: string,
  tempPath: string,
  expectedSecret: string,
  newPassphrase: string,
): void {
  const stored = parseStoredKeystore(name, tempPath, tempPath);
  const decrypted = decryptParsedKeystore(name, stored, newPassphrase);
  if (decrypted !== expectedSecret) {
    throw new KeystoreError(`Temporary keystore file for key "${name}" did not decrypt correctly.`);
  }
}

function encryptRotatedSecret(
  name: string,
  keypair: Keypair,
  passphrase: string,
  previous: StoredKeystore,
): StoredKeystore {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = encryptSecret(name, keypair, passphrase, previous.createdAt);
    if (candidate.kdf.salt !== previous.kdf.salt && candidate.cipher.iv !== previous.cipher.iv) {
      return candidate;
    }
  }
  throw new KeystoreError(`Could not generate fresh salt and IV metadata for key "${name}".`);
}

interface RotationPlan {
  name: string;
  dir: string;
  path: string;
  original: Buffer;
  tempPath: string;
  entry: KeystoreEntry;
}

function prepareRotation(
  name: string,
  dir: string,
  oldPassphrase: string,
  newPassphrase: string,
): RotationPlan {
  const stored = readStoredKeystore(name, dir);
  const path = keystorePath(name, dir);
  const original = readFileSync(path);
  const secret = decryptParsedKeystore(name, stored, oldPassphrase);
  const keypair = parseSecret(secret);
  const rotated = encryptRotatedSecret(name, keypair, newPassphrase, stored);
  const tempPath = writeTempStored(name, dir, rotated);
  try {
    verifyTempKeystore(name, tempPath, secret, newPassphrase);
  } catch (error) {
    removeFile(tempPath);
    throw error;
  }
  return {
    name,
    dir,
    path,
    original,
    tempPath,
    entry: { name: rotated.name, publicKey: rotated.publicKey, createdAt: rotated.createdAt },
  };
}

function restoreOriginal(plan: RotationPlan): void {
  const restorePath = tempPathFor(plan.name, plan.dir);
  try {
    writeFileSync(restorePath, plan.original, { mode: 0o600, flag: 'wx' });
    chmodSync(restorePath, 0o600);
    renameSync(restorePath, plan.path);
  } catch (error) {
    removeFile(restorePath);
    throw error;
  }
}

export function rotateKeyPassword(
  name: string,
  oldPassphrase: string,
  newPassphrase: string,
  dir: string = resolveKeystoreDir(),
): KeystoreEntry {
  validateKeyName(name);
  assertPassphrase(oldPassphrase);
  assertPassphrase(newPassphrase);
  const plan = prepareRotation(name, dir, oldPassphrase, newPassphrase);
  try {
    renameSync(plan.tempPath, plan.path);
  } catch (error) {
    removeFile(plan.tempPath);
    throw new KeystoreError(
      `Could not replace keystore file for key "${name}": ${errorMessage(error)}`,
    );
  }
  return plan.entry;
}

export function rotateAllKeyPasswords(
  oldPassphrase: string,
  newPassphrase: string,
  dir: string = resolveKeystoreDir(),
): KeystoreEntry[] {
  assertPassphrase(oldPassphrase);
  assertPassphrase(newPassphrase);
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .map((file) => file.slice(0, -'.json'.length))
    .sort();
  if (names.length === 0) return [];
  const plans: RotationPlan[] = [];
  try {
    for (const name of names) {
      plans.push(prepareRotation(name, dir, oldPassphrase, newPassphrase));
    }
  } catch (error) {
    cleanupTempFiles(plans.map((plan) => plan.tempPath));
    throw error;
  }
  const committed: RotationPlan[] = [];
  try {
    for (const plan of plans) {
      renameSync(plan.tempPath, plan.path);
      committed.push(plan);
    }
  } catch (error) {
    const rollbackErrors: string[] = [];
    for (const plan of committed) {
      try {
        restoreOriginal(plan);
      } catch (rollbackError) {
        rollbackErrors.push(`${plan.name}: ${errorMessage(rollbackError)}`);
      }
    }
    cleanupTempFiles(plans.map((plan) => plan.tempPath));
    if (rollbackErrors.length > 0) {
      throw new KeystoreError(
        `Could not rotate all keys: ${errorMessage(error)}; rollback failed for ${rollbackErrors.join(', ')}.`,
      );
    }
    throw new KeystoreError(
      `Could not rotate all keys: ${errorMessage(error)}; original keyfiles were restored.`,
    );
  }
  return plans.map((plan) => plan.entry);
}
