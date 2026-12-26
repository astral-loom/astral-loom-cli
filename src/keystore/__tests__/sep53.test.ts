import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import {
  SEP53_PREFIX,
  SEP53_PREFIX_BYTES,
  decodeSignatureBase64,
  hashMessage,
  hashSep53Message,
  messageBytes,
  signMessage,
  signSep53Message,
  verifyMessage,
  verifySep53Message,
} from '../sep53.js';

const SEED = 'SAKICEVQLYWGSOJS4WW7HZJWAHZVEEBS527LHK5V4MLJALYKICQCJXMW';
const PUBLIC_KEY = 'GBXFXNDLV4LSWA4VB7YIL5GBD7BVNR22SGBTDKMO2SBZZHDXSKZYCP7L';
const HELLO_SIGNATURE =
  'fO5dbYhXUhBMhe6kId/cuVq/AfEnHRHEvsP8vXh03M1uLpi5e46yO2Q8rEBzu3feXQewcQE5GArp88u6ePK6BA==';
const JAPANESE_SIGNATURE =
  'CDU265Xs8y3OWbB/56H9jPgUss5G9A0qFuTqH2zs2YDgTm+++dIfmAEceFqB7bhfN3am59lCtDXrCtwH2k1GBA==';
const BINARY_MESSAGE = Buffer.from('2zZDP1sa1BVBfLP7TeeMk3sUbaxAkUhBhDiNdrksaFo=', 'base64');
const BINARY_SIGNATURE =
  'VA1+7hefNwv2NKScH6n+Sljj15kLAge+M2wE7fzFOf+L0MMbssA1mwfJZRyyrhBORQRle10X1Dxpx+UOI4EbDQ==';

describe('SEP-0053 utilities', () => {
  it('uses the canonical prefix and hashes UTF-8 string messages', () => {
    expect(SEP53_PREFIX).toBe('Stellar Signed Message:\n');
    expect(SEP53_PREFIX_BYTES).toEqual(Buffer.from('Stellar Signed Message:\n', 'utf8'));
    const expected = createHash('sha256')
      .update('Stellar Signed Message:\n')
      .update('Hello, World!', 'utf8')
      .digest();
    expect(hashMessage('Hello, World!')).toEqual(expected);
    expect(hashSep53Message).toBe(hashMessage);
  });

  it('preserves raw bytes for binary messages', () => {
    expect(messageBytes(BINARY_MESSAGE)).toEqual(BINARY_MESSAGE);
    expect(messageBytes('こんにちは、世界！')).toEqual(Buffer.from('こんにちは、世界！', 'utf8'));
    const expected = createHash('sha256')
      .update(Buffer.from('Stellar Signed Message:\n', 'utf8'))
      .update(BINARY_MESSAGE)
      .digest();
    expect(hashMessage(BINARY_MESSAGE)).toEqual(expected);
  });

  it('rejects non-string and non-byte message inputs', () => {
    expect(() => messageBytes(42 as unknown as string)).toThrow(TypeError);
    expect(() => hashMessage(null as unknown as string)).toThrow(TypeError);
  });

  it('matches the SEP-0053 test vectors for ASCII, Japanese and binary messages', () => {
    const keypair = Keypair.fromSecret(SEED);
    expect(keypair.publicKey()).toBe(PUBLIC_KEY);

    expect(signMessage(SEED, 'Hello, World!').toString('base64')).toBe(HELLO_SIGNATURE);
    expect(signMessage(keypair, 'こんにちは、世界！').toString('base64')).toBe(JAPANESE_SIGNATURE);
    expect(signMessage(SEED, BINARY_MESSAGE).toString('base64')).toBe(BINARY_SIGNATURE);

    expect(verifyMessage(PUBLIC_KEY, 'Hello, World!', HELLO_SIGNATURE)).toBe(true);
    expect(
      verifyMessage(keypair, 'こんにちは、世界！', Buffer.from(JAPANESE_SIGNATURE, 'base64')),
    ).toBe(true);
    expect(verifyMessage(PUBLIC_KEY, BINARY_MESSAGE, BINARY_SIGNATURE)).toBe(true);
  });

  it('is cross-compatible with @stellar/stellar-sdk Keypair signMessage and verifyMessage', () => {
    const keypair = Keypair.fromSecret(SEED);
    const message = 'cross-compatible message';
    const ours = signMessage(SEED, message);
    expect(Buffer.from(keypair.signMessage(message))).toEqual(ours);
    expect(keypair.verifyMessage(message, ours)).toBe(true);
    expect(verifyMessage(PUBLIC_KEY, message, keypair.signMessage(message))).toBe(true);

    const sdkSignature = Buffer.from(keypair.signMessage(BINARY_MESSAGE));
    expect(verifyMessage(PUBLIC_KEY, BINARY_MESSAGE, sdkSignature)).toBe(true);
  });

  it('returns false for a well-formed signature over a different message or from another key', () => {
    const keypair = Keypair.fromSecret(SEED);
    const other = Keypair.random();
    const signature = signMessage(keypair, 'original');
    expect(verifyMessage(keypair.publicKey(), 'tampered', signature)).toBe(false);

    const otherSignature = signMessage(other, 'original');
    expect(verifyMessage(keypair.publicKey(), 'original', otherSignature)).toBe(false);
  });

  it('rejects invalid secret seeds and public keys', () => {
    expect(() => signMessage('not-a-seed', 'hello')).toThrow('Invalid Stellar secret seed');
    expect(() => verifyMessage('not-a-public-key', 'hello', Buffer.alloc(64))).toThrow(
      'Invalid Stellar public key',
    );
  });

  it('strictly decodes base64 signatures and requires 64 bytes', () => {
    const keypair = Keypair.fromSecret(SEED);
    const signature = signMessage(keypair, 'hello');
    const encoded = signature.toString('base64');
    expect(decodeSignatureBase64(`  ${encoded}\n`)).toEqual(signature);
    expect(() => decodeSignatureBase64('')).toThrow('non-empty base64');
    expect(() => decodeSignatureBase64('@@@')).toThrow('not valid base64');
    expect(() => decodeSignatureBase64(Buffer.alloc(10).toString('base64'))).toThrow(
      'must decode to 64 bytes',
    );
    expect(() => decodeSignatureBase64(42 as unknown as string)).toThrow(TypeError);
    expect(() => verifyMessage(keypair.publicKey(), 'hello', '')).toThrow();
  });

  it('rejects non-64-byte raw signatures and non-signature values', () => {
    const keypair = Keypair.fromSecret(SEED);
    expect(() => verifyMessage(keypair.publicKey(), 'hello', Buffer.alloc(10))).toThrow(
      'Signature must be 64 bytes',
    );
    expect(() => verifyMessage(keypair.publicKey(), 'hello', 42 as unknown as Uint8Array)).toThrow(
      TypeError,
    );
  });

  it('exports SEP-53 aliases', () => {
    expect(signSep53Message).toBe(signMessage);
    expect(verifySep53Message).toBe(verifyMessage);
  });
});
