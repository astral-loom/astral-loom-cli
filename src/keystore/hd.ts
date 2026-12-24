import { createHash, createHmac, pbkdf2Sync } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { BIP39_ENGLISH_WORDS } from './bip39-wordlist.js';
import { KeystoreError } from './store.js';

export const HARDENED_OFFSET = 0x80000000;
export const MAX_INDEX = 0x7fffffff;
export const STELLAR_COIN_TYPE = 148;
export const STELLAR_PURPOSE = 44;

export interface Slip10Node {
  privateKey: Buffer;
  chainCode: Buffer;
}

const BIP39_WORD_INDEX = new Map<string, number>(
  BIP39_ENGLISH_WORDS.map((word, index) => [word, index]),
);

function mnemonicWords(mnemonic: string): string[] {
  if (typeof mnemonic !== 'string') {
    throw new KeystoreError('Invalid mnemonic.');
  }
  const trimmed = mnemonic.trim().toLowerCase();
  if (trimmed.length === 0) return [];
  return trimmed.split(/\s+/);
}

export function assertValidMnemonic(mnemonic: string): string[] {
  const words = mnemonicWords(mnemonic);
  if (words.length !== 12 && words.length !== 24) {
    throw new KeystoreError(`Invalid mnemonic: expected 12 or 24 words, got ${words.length}.`);
  }
  const indices = words.map((word) => {
    const index = BIP39_WORD_INDEX.get(word);
    if (index === undefined) {
      throw new KeystoreError('Invalid mnemonic: word is not in the BIP-39 English word list.');
    }
    return index;
  });
  const bits = indices.map((index) => index.toString(2).padStart(11, '0')).join('');
  const checksumLength = bits.length / 33;
  const entropyBits = bits.slice(0, bits.length - checksumLength);
  const checksumBits = bits.slice(bits.length - checksumLength);
  const entropy = Buffer.alloc(entropyBits.length / 8);
  for (let offset = 0; offset < entropy.length; offset += 1) {
    entropy[offset] = Number.parseInt(entropyBits.slice(offset * 8, offset * 8 + 8), 2);
  }
  const expectedChecksumBits = createHash('sha256')
    .update(entropy)
    .digest()[0]
    .toString(2)
    .padStart(8, '0')
    .slice(0, checksumLength);
  if (checksumBits !== expectedChecksumBits) {
    throw new KeystoreError('Invalid mnemonic checksum.');
  }
  return words;
}

export function validateMnemonic(mnemonic: string): boolean {
  try {
    assertValidMnemonic(mnemonic);
    return true;
  } catch {
    return false;
  }
}

export function normalizeBip39Passphrase(passphrase = ''): string {
  if (typeof passphrase !== 'string') {
    throw new KeystoreError('Malformed BIP-39 passphrase.');
  }
  for (let index = 0; index < passphrase.length; index += 1) {
    const code = passphrase.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      throw new KeystoreError('Malformed BIP-39 passphrase: control characters are not allowed.');
    }
  }
  return passphrase.normalize('NFKD');
}

export function mnemonicToSeed(mnemonic: string, passphrase = ''): Buffer {
  const words = assertValidMnemonic(mnemonic);
  const normalizedPassphrase = normalizeBip39Passphrase(passphrase);
  const normalizedMnemonic = words.join(' ').normalize('NFKD');
  return pbkdf2Sync(
    Buffer.from(normalizedMnemonic, 'utf8'),
    Buffer.from(`mnemonic${normalizedPassphrase}`, 'utf8'),
    2048,
    64,
    'sha512',
  );
}

function assertValidIndex(index: number): void {
  if (!Number.isInteger(index) || index < 0 || index > MAX_INDEX) {
    throw new KeystoreError(
      `Invalid derivation index: expected an integer from 0 to ${MAX_INDEX}.`,
    );
  }
}

function hmacSha512(key: Buffer, data: Buffer): Buffer {
  return createHmac('sha512', key).update(data).digest();
}

export function deriveMasterKey(seed: string | Uint8Array): Slip10Node {
  const seedBytes = typeof seed === 'string' ? Buffer.from(seed, 'utf8') : Buffer.from(seed);
  const digest = hmacSha512(Buffer.from('ed25519 seed', 'utf8'), seedBytes);
  return {
    privateKey: Buffer.from(digest.subarray(0, 32)),
    chainCode: Buffer.from(digest.subarray(32)),
  };
}

export function deriveChildKey(parent: Slip10Node, index: number): Slip10Node {
  assertValidIndex(index);
  const data = Buffer.alloc(37);
  data[0] = 0;
  parent.privateKey.copy(data, 1);
  data.writeUInt32BE(index + HARDENED_OFFSET, 33);
  const digest = hmacSha512(parent.chainCode, data);
  return {
    privateKey: Buffer.from(digest.subarray(0, 32)),
    chainCode: Buffer.from(digest.subarray(32)),
  };
}

export function deriveSlip10Path(seed: string | Uint8Array, path: readonly number[]): Slip10Node {
  let node = deriveMasterKey(seed);
  for (const index of path) {
    node = deriveChildKey(node, index);
  }
  return node;
}

export function deriveSep5Node(seed: string | Uint8Array, index = 0): Slip10Node {
  assertValidIndex(index);
  return deriveSlip10Path(seed, [STELLAR_PURPOSE, STELLAR_COIN_TYPE, index]);
}

export function deriveSep5Keypair(mnemonic: string, index = 0, passphrase = ''): Keypair {
  assertValidIndex(index);
  const seed = mnemonicToSeed(mnemonic, passphrase);
  const node = deriveSep5Node(seed, index);
  return Keypair.fromRawEd25519Seed(node.privateKey);
}
