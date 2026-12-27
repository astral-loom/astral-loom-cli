/**
 * Vanity key search. Runs inside `worker_threads`, one instance per thread.
 *
 * Keep this file free of relative imports: it is built as its own entry point
 * (`dist/workers/vanity-worker.js`) and loaded by path. It also avoids the Stellar
 * SDK, which would take longer to load in every thread than most searches need.
 */
import { generateKeyPairSync } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';

export interface VanityWorkerData {
  prefix: string;
  suffix: string;
  /** Attempts this worker may make; unlimited when omitted. */
  maxAttempts?: number;
}

export type VanityWorkerMessage =
  | { type: 'progress'; attempts: number }
  | { type: 'exhausted'; attempts: number }
  | { type: 'match'; attempts: number; publicKey: string; secretKey: string };

/** Keys tried between two progress messages. */
export const VANITY_BATCH_SIZE = 500;

/** Raw Ed25519 keys are the last 32 bytes of their DER encodings. */
const RAW_KEY_BYTES = 32;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
/** StrKey version bytes, which produce the leading "G" and "S". */
const PUBLIC_KEY_VERSION = 6 << 3;
const SECRET_SEED_VERSION = 18 << 3;

/** Minimal StrKey encoder: version byte + key + CRC16-XModem (little-endian), in Base32. */
function encodeStrKey(version: number, rawKey: Uint8Array): string {
  const bytes = [version, ...rawKey];
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
    }
  }
  bytes.push(crc & 0xff, crc >> 8);

  // 35 bytes are exactly 56 Base32 characters, so there is never any padding.
  let encoded = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = ((buffer << 8) | byte) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      encoded += BASE32_ALPHABET[(buffer >> bits) & 31];
    }
  }
  return encoded;
}

/**
 * Try up to `limit` random keypairs. Uses the native Ed25519 generator, and
 * encodes the secret seed only for a match.
 */
export function searchBatch(prefix: string, suffix: string, limit: number): VanityWorkerMessage {
  for (let attempts = 1; attempts <= limit; attempts++) {
    const pair = generateKeyPairSync('ed25519');
    const rawPublic = pair.publicKey.export({ type: 'spki', format: 'der' });
    const publicKey = encodeStrKey(PUBLIC_KEY_VERSION, rawPublic.subarray(-RAW_KEY_BYTES));
    if (publicKey.startsWith(prefix) && publicKey.endsWith(suffix)) {
      const rawSeed = pair.privateKey.export({ type: 'pkcs8', format: 'der' });
      const secretKey = encodeStrKey(SECRET_SEED_VERSION, rawSeed.subarray(-RAW_KEY_BYTES));
      return { type: 'match', attempts, publicKey, secretKey };
    }
  }
  return { type: 'progress', attempts: limit };
}

/** Search until a match or until the budget is spent. `attempts` are per message, not totals. */
export function runVanitySearch(
  data: VanityWorkerData,
  post: (message: VanityWorkerMessage) => void,
): void {
  let remaining = data.maxAttempts ?? Infinity;
  while (remaining > 0) {
    const result = searchBatch(data.prefix, data.suffix, Math.min(VANITY_BATCH_SIZE, remaining));
    post(result);
    if (result.type === 'match') return;
    remaining -= result.attempts;
  }
  post({ type: 'exhausted', attempts: 0 });
}

const port = parentPort;
const data = workerData as Partial<VanityWorkerData> | null;
if (port && typeof data?.prefix === 'string' && typeof data.suffix === 'string') {
  runVanitySearch(data as VanityWorkerData, (message) => port.postMessage(message));
}
