import { existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { Keypair } from '@stellar/stellar-sdk';
import { InputError } from '../io/input.js';
import { errorSafe } from '../utils/logger.js';
import type { VanityWorkerData, VanityWorkerMessage } from '../workers/vanity-worker.js';

export interface VanityOptions {
  prefix?: string;
  suffix?: string;
  threads?: string;
  maxAttempts?: string;
  revealSecret?: boolean;
  json?: boolean;
}

export interface VanitySearchResult {
  status: 'found' | 'exhausted' | 'cancelled';
  attempts: number;
  elapsedMs: number;
  publicKey?: string;
  secretKey?: string;
}

const BASE32_PATTERN = /^[A-Z2-7]+$/;
const PUBLIC_KEY_LENGTH = 56;
const MAX_THREADS = 128;
/** Conventional exit code for a process stopped by SIGINT (128 + 2). */
const SIGINT_EXIT_CODE = 130;

export function validateVanityPattern(prefix: string, suffix: string): void {
  if (!prefix && !suffix) {
    throw new InputError('Provide at least one of --prefix or --suffix.');
  }
  for (const [flag, value] of [
    ['--prefix', prefix],
    ['--suffix', suffix],
  ]) {
    if (value && !BASE32_PATTERN.test(value)) {
      throw new InputError(
        `Invalid ${flag} "${value}". Stellar keys only contain Base32 characters: A-Z and 2-7 (uppercase; no 0, 1, 8 or 9).`,
      );
    }
  }
  if (prefix && !prefix.startsWith('G')) {
    throw new InputError(
      `Impossible --prefix "${prefix}". Stellar public keys always start with "G" (e.g. GAST).`,
    );
  }
  if (prefix.length > 1 && !'ABCD'.includes(prefix[1])) {
    throw new InputError(
      `Impossible --prefix "${prefix}". The second character of a Stellar public key is always A, B, C or D.`,
    );
  }
  if (prefix.length + suffix.length > PUBLIC_KEY_LENGTH) {
    throw new InputError(
      `--prefix and --suffix together cannot exceed ${PUBLIC_KEY_LENGTH} characters.`,
    );
  }
}

function parsePositiveInteger(raw: string, flag: string, max: number): number {
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new InputError(`Invalid ${flag} "${raw}". Expected an integer from 1 to ${max}.`);
  }
  return value;
}

/** Leave one CPU free for the rest of the system. */
export function defaultThreadCount(cpus = availableParallelism()): number {
  return Math.min(MAX_THREADS, Math.max(1, cpus - 1));
}

function spawnVanityWorker(workerData: VanityWorkerData): Worker {
  // Built: this code is in dist/index.js, next to dist/workers/.
  const built = join(__dirname, 'workers', 'vanity-worker.js');
  if (existsSync(built)) {
    return new Worker(built, { workerData });
  }
  // From source (`npm run dev`, tests): load the TypeScript file through tsx.
  return new Worker(join(__dirname, '..', 'workers', 'vanity-worker.ts'), {
    workerData,
    execArgv: ['--import', 'tsx'],
  });
}

/** Share `total` attempts between `threads` workers so that they add up exactly. */
export function splitAttempts(total: number, threads: number): number[] {
  const base = Math.floor(total / threads);
  const extra = total % threads;
  return Array.from({ length: threads }, (_, i) => base + (i < extra ? 1 : 0));
}

/** Run the search and resolve only after every worker has terminated. */
export async function searchVanityKey(
  pattern: { prefix: string; suffix: string },
  threads: number,
  maxAttempts?: number,
  spawn: (data: VanityWorkerData) => Worker = spawnVanityWorker,
): Promise<VanitySearchResult> {
  const threadCount = maxAttempts === undefined ? threads : Math.min(threads, maxAttempts);
  const budgets = maxAttempts === undefined ? undefined : splitAttempts(maxAttempts, threadCount);
  const workers: Worker[] = [];
  const startedAt = performance.now();
  let attempts = 0;
  let onSigint: (() => void) | undefined;

  try {
    const outcome = await new Promise<Omit<VanitySearchResult, 'attempts' | 'elapsedMs'>>(
      (resolve, reject) => {
        onSigint = () => resolve({ status: 'cancelled' });
        process.once('SIGINT', onSigint);

        let active = threadCount;
        for (let i = 0; i < threadCount; i++) {
          const worker = spawn({ ...pattern, maxAttempts: budgets?.[i] });
          workers.push(worker);
          worker.on('message', (message: VanityWorkerMessage) => {
            attempts += message.attempts;
            if (message.type === 'match') {
              const { publicKey, secretKey } = message;
              resolve({ status: 'found', publicKey, secretKey });
            } else if (message.type === 'exhausted' && --active === 0) {
              resolve({ status: 'exhausted' });
            }
          });
          worker.on('error', reject);
          // A no-op after a normal finish, because the promise is settled by then.
          worker.on('exit', (code) => {
            if (code !== 0) reject(new Error(`Vanity worker stopped with exit code ${code}.`));
          });
        }
      },
    );
    return { ...outcome, attempts, elapsedMs: performance.now() - startedAt };
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
    // Removed last, so that a second Ctrl+C cannot interrupt the clean-up.
    if (onSigint) process.removeListener('SIGINT', onSigint);
  }
}

export async function runAccountVanity(options: VanityOptions): Promise<void> {
  const fail = (message: string, exitCode = 1): void => {
    errorSafe(options.json ? JSON.stringify({ error: message, hint: [] }) : message);
    process.exitCode = exitCode;
  };

  try {
    const prefix = options.prefix ?? '';
    const suffix = options.suffix ?? '';
    validateVanityPattern(prefix, suffix);
    const threads =
      options.threads === undefined
        ? defaultThreadCount()
        : parsePositiveInteger(options.threads, '--threads', MAX_THREADS);
    const maxAttempts =
      options.maxAttempts === undefined
        ? undefined
        : parsePositiveInteger(options.maxAttempts, '--max-attempts', Number.MAX_SAFE_INTEGER);

    if (!options.json) {
      const wanted = [prefix && `prefix "${prefix}"`, suffix && `suffix "${suffix}"`];
      console.log(
        `Searching for ${wanted.filter(Boolean).join(' and ')} with ${threads} thread(s). Press Ctrl+C to stop.`,
      );
    }

    const result = await searchVanityKey({ prefix, suffix }, threads, maxAttempts);
    const { attempts, publicKey, secretKey } = result;
    const elapsedMs = Math.round(result.elapsedMs);
    const keysPerSecond = Math.round(attempts / (Math.max(result.elapsedMs, 1) / 1000));

    if (!options.json) {
      console.log(
        `Checked ${attempts} keys in ${(elapsedMs / 1000).toFixed(2)}s (${keysPerSecond} keys/sec)`,
      );
    }
    if (result.status === 'cancelled') {
      fail('Search cancelled.', SIGINT_EXIT_CODE);
      return;
    }
    if (publicKey === undefined || secretKey === undefined) {
      fail(
        `No match found within ${attempts} attempts. Raise --max-attempts or shorten the pattern.`,
      );
      return;
    }
    // The worker derives keys with node:crypto; confirm that the SDK agrees before showing them.
    if (Keypair.fromSecret(secretKey).publicKey() !== publicKey) {
      throw new Error('Generated secret key does not match the public key.');
    }

    if (options.json) {
      console.log(
        JSON.stringify({ publicKey, secretKey, attempts, elapsedMs, keysPerSecond }, null, 2),
      );
      return;
    }
    console.log(`Public Key: ${publicKey}`);
    if (options.revealSecret) {
      console.log(`Secret Key: ${secretKey}`);
      console.log(
        '⚠️  Anyone with this secret key controls the account. Never share it or commit it.',
      );
    } else {
      console.log(
        'Secret Key: [hidden]  This key is not saved. Run again with --reveal-secret to get a usable keypair.',
      );
    }
  } catch (error: unknown) {
    fail(error instanceof Error ? error.message : String(error));
  }
}
