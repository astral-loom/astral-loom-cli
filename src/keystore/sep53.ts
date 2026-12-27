import { createHash } from 'node:crypto';
import { Keypair, StrKey } from '@stellar/stellar-sdk';

export type Sep53Message = string | Uint8Array;

export const SEP53_PREFIX = 'Stellar Signed Message:\n';
export const SEP53_PREFIX_BYTES = Buffer.from(SEP53_PREFIX, 'utf8');

export function messageBytes(message: Sep53Message): Buffer {
  if (typeof message === 'string') return Buffer.from(message, 'utf8');
  if (message instanceof Uint8Array) return Buffer.from(message);
  throw new TypeError('Message must be a string or Uint8Array.');
}

export function hashMessage(message: Sep53Message): Buffer {
  return createHash('sha256').update(SEP53_PREFIX_BYTES).update(messageBytes(message)).digest();
}

export function signMessage(signer: Keypair | string, message: Sep53Message): Buffer {
  const keypair =
    typeof signer === 'string'
      ? (() => {
          if (!StrKey.isValidEd25519SecretSeed(signer)) {
            throw new Error('Invalid Stellar secret seed.');
          }
          return Keypair.fromSecret(signer);
        })()
      : signer;
  return Buffer.from(keypair.sign(hashMessage(message)));
}

export function decodeSignatureBase64(signatureBase64: string): Buffer {
  if (typeof signatureBase64 !== 'string') {
    throw new TypeError('Signature must be a base64 string.');
  }
  const trimmed = signatureBase64.trim();
  if (trimmed.length === 0) {
    throw new Error('Signature must be a non-empty base64 string.');
  }
  const decoded = Buffer.from(trimmed, 'base64');
  if (decoded.toString('base64') !== trimmed) {
    throw new Error('Signature is not valid base64.');
  }
  if (decoded.length !== 64) {
    throw new Error(`Signature must decode to 64 bytes, got ${decoded.length}.`);
  }
  return decoded;
}

export function verifyMessage(
  publicKey: Keypair | string,
  message: Sep53Message,
  signature: Uint8Array | string,
): boolean {
  let keypair: Keypair;
  if (typeof publicKey === 'string') {
    if (!StrKey.isValidEd25519PublicKey(publicKey)) {
      throw new Error(`Invalid Stellar public key: "${publicKey}".`);
    }
    keypair = Keypair.fromPublicKey(publicKey);
  } else {
    keypair = publicKey;
  }
  let signatureBytes: Buffer;
  if (typeof signature === 'string') {
    signatureBytes = decodeSignatureBase64(signature);
  } else if (signature instanceof Uint8Array) {
    if (signature.length !== 64) {
      throw new Error(`Signature must be 64 bytes, got ${signature.length}.`);
    }
    signatureBytes = Buffer.from(signature);
  } else {
    throw new TypeError('Signature must be a string or Uint8Array.');
  }
  return keypair.verify(hashMessage(message), signatureBytes);
}

export const hashSep53Message = hashMessage;
export const signSep53Message = signMessage;
export const verifySep53Message = verifyMessage;
