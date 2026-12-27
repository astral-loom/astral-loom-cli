import { EventEmitter } from 'node:events';
import type { Worker } from 'node:worker_threads';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';
import { createProgram } from '../../program.js';
import { accountCommand } from '../account.js';
import {
  defaultThreadCount,
  searchVanityKey,
  splitAttempts,
  validateVanityPattern,
} from '../../handlers/account-vanity.js';

class FakeWorker extends EventEmitter {
  terminate = vi.fn(async () => 1);
}

function fakePool() {
  const workers: FakeWorker[] = [];
  const spawn = vi.fn(() => {
    const worker = new FakeWorker();
    workers.push(worker);
    return worker as unknown as Worker;
  });
  return { workers, spawn };
}

const PATTERN = { prefix: 'GA', suffix: '' };

describe('account vanity', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  const run = async (...args: string[]) => {
    await accountCommand.parseAsync(['node', 'account', 'vanity', ...args]);
  };
  const output = (spy: ReturnType<typeof vi.spyOn>) =>
    spy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');

  it('finds a key with real worker threads and prints it as JSON', async () => {
    await run('--suffix', 'Q', '--threads', '2', '--json');
    const result = JSON.parse(output(logSpy));
    expect(result.publicKey).toMatch(/^G.*Q$/);
    expect(Keypair.fromSecret(result.secretKey).publicKey()).toBe(result.publicKey);
    expect(result.attempts).toBeGreaterThan(0);
    expect(process.exitCode).toBeUndefined();
  }, 60_000);

  it('masks the secret by default and prints the rate and elapsed time', async () => {
    await run('--prefix', 'GA', '--threads', '1');
    expect(output(logSpy)).toMatch(/Checked \d+ keys in [\d.]+s \(\d+ keys\/sec\)/);
    expect(output(logSpy)).toContain('[hidden]');
    expect(output(logSpy)).not.toMatch(/S[A-Z2-7]{55}/);
  }, 60_000);

  it('reveals the secret with --reveal-secret', async () => {
    await run('--prefix', 'G', '--suffix', '', '--threads', '1', '--reveal-secret');
    expect(output(logSpy)).toMatch(/Secret Key: S[A-Z2-7]{55}/);
  }, 60_000);

  it('exits 1 when --max-attempts runs out', async () => {
    await run('--suffix', 'LOOMLOOMLOOM', '--max-attempts', '3', '--threads', '2');
    expect(output(errorSpy)).toContain('No match found within 3 attempts');
    expect(process.exitCode).toBe(1);
  }, 60_000);

  it.each([
    [[], 'at least one of'],
    [['--suffix', 'L00M'], 'Base32'],
    [['--suffix', 'loom'], 'Base32'],
    [['--prefix', 'AST'], 'always start with "G"'],
    [['--prefix', 'GE'], 'A, B, C or D'],
    [['--prefix', 'GA', '--threads', '0'], 'Invalid --threads'],
    [['--prefix', 'GA', '--threads', '129'], 'Invalid --threads'],
    [['--prefix', 'GA', '--max-attempts', '1.5'], 'Invalid --max-attempts'],
  ])('rejects %j before searching', async (args, message) => {
    await run(...args, '--json');
    expect(JSON.parse(output(errorSpy)).error).toContain(message);
    expect(process.exitCode).toBe(1);
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('rejects patterns longer than a key', () => {
    expect(() => validateVanityPattern('GA', 'A'.repeat(55))).toThrow('cannot exceed 56');
  });

  it('terminates every worker on the first match and adds up attempts', async () => {
    const { workers, spawn } = fakePool();
    const search = searchVanityKey(PATTERN, 3, undefined, spawn);
    workers[0].emit('message', { type: 'progress', attempts: 500 });
    workers[1].emit('message', { type: 'match', attempts: 7, publicKey: 'G', secretKey: 'S' });
    expect(await search).toMatchObject({ status: 'found', attempts: 507, publicKey: 'G' });
    for (const worker of workers) expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it('is cancelled by SIGINT, terminates workers and removes its listener', async () => {
    const before = process.listeners('SIGINT');
    const { workers, spawn } = fakePool();
    const search = searchVanityKey(PATTERN, 2, undefined, spawn);
    const added = process.listeners('SIGINT').filter((l) => !before.includes(l));
    expect(added).toHaveLength(1);
    added[0]('SIGINT');
    expect((await search).status).toBe('cancelled');
    for (const worker of workers) expect(worker.terminate).toHaveBeenCalledOnce();
    expect(process.listeners('SIGINT')).toEqual(before);
  });

  it('waits for all workers to use up their share of the attempts', async () => {
    const { workers, spawn } = fakePool();
    const search = searchVanityKey(PATTERN, 8, 2, spawn);
    expect(spawn).toHaveBeenCalledTimes(2);
    for (const worker of workers) {
      worker.emit('message', { type: 'progress', attempts: 1 });
      worker.emit('message', { type: 'exhausted', attempts: 0 });
      worker.emit('exit', 0);
    }
    expect(await search).toMatchObject({ status: 'exhausted', attempts: 2 });
  });

  it('fails and cleans up when a worker crashes', async () => {
    for (const [event, value, message] of [
      ['error', new Error('boom'), 'boom'],
      ['exit', 3, 'exit code 3'],
    ] as const) {
      const { workers, spawn } = fakePool();
      const search = searchVanityKey(PATTERN, 2, undefined, spawn);
      workers[0].emit(event, value);
      await expect(search).rejects.toThrow(message);
      expect(workers[1].terminate).toHaveBeenCalledOnce();
    }
  });

  it('splits attempts exactly and leaves one CPU free', () => {
    expect(splitAttempts(10, 3)).toEqual([4, 3, 3]);
    expect(defaultThreadCount(8)).toBe(7);
    expect(defaultThreadCount(1)).toBe(1);
  });

  it('is registered on the program', () => {
    const account = createProgram().commands.find((c) => c.name() === 'account');
    expect(account?.commands.map((c) => c.name())).toContain('vanity');
  });
});
