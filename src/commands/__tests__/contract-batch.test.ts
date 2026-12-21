import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StrKey, nativeToScVal } from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  rpcUrl: '',
  simulateMock: vi.fn(),
}));

vi.mock('../config.js', () => ({ readConfig: () => state.config }));

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      Api: {
        ...actual.rpc.Api,
        isSimulationSuccess: (value: { kind?: string }) => value.kind === 'success',
        isSimulationError: (value: { kind?: string }) => value.kind === 'error',
        isSimulationRestore: (value: { kind?: string }) => value.kind === 'restore',
      },
      Server: class MockRpcServer {
        constructor(url: string) {
          state.rpcUrl = url;
        }
        simulateTransaction(tx: unknown) {
          return state.simulateMock(tx);
        }
      },
    },
  };
});

import { contractBatchCommand, runBounded } from '../contract-batch.js';

const contractId = StrKey.encodeContract(Buffer.alloc(32, 8));
let directory: string;
let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

async function manifest(calls: unknown): Promise<string> {
  const path = join(directory, 'calls.json');
  await writeFile(path, JSON.stringify(calls));
  return path;
}

function success(value = 12n, fee = '42') {
  return {
    kind: 'success',
    minResourceFee: fee,
    result: { retval: nativeToScVal(value, { type: 'i128' }) },
  };
}

describe('contract-batch command', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    state.config = {};
    state.rpcUrl = '';
    process.exitCode = undefined;
    directory = await mkdtemp(join(tmpdir(), 'loom-batch-'));
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it('runs no workers for empty input and rejects invalid concurrency', async () => {
    const worker = vi.fn();
    await runBounded([], 5, worker);
    expect(worker).not.toHaveBeenCalled();
    await expect(runBounded([], 0, worker)).rejects.toThrow('positive integer');
  });

  it('bounds active work and keeps the original result ordering', async () => {
    const calls = Array.from({ length: 5 }, (_, index) => ({
      id: String(index),
      contractId,
      method: `call${index}`,
      args: [],
    }));
    let active = 0;
    let maximum = 0;
    state.simulateMock.mockImplementation(async () => {
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      const current = active;
      active -= 1;
      return success(BigInt(10 - current));
    });
    const path = await manifest(calls);
    await contractBatchCommand.parseAsync([
      'node',
      'contract-batch',
      '--file',
      path,
      '--concurrency',
      '2',
      '--json',
    ]);
    const results = JSON.parse(String(logSpy.mock.calls[0][0])) as Array<{ id: string }>;
    expect(maximum).toBe(2);
    expect(results.map((result) => result.id)).toEqual(['0', '1', '2', '3', '4']);
    expect(results[0]).toHaveProperty('returnValue');
    expect(state.rpcUrl).toBe('https://soroban-testnet.stellar.org');
  });

  it('isolates simulation errors and restore results, with partial-failure control', async () => {
    const calls = ['ok', 'bad', 'archive', 'incomplete'].map((method) => ({
      contractId,
      method,
      args: [],
    }));
    state.simulateMock
      .mockResolvedValueOnce(success())
      .mockResolvedValueOnce({ kind: 'error', error: 'contract failed' })
      .mockResolvedValueOnce({ kind: 'restore', restorePreamble: { minResourceFee: '77' } })
      .mockResolvedValueOnce({ kind: 'unknown' });
    await contractBatchCommand.parseAsync([
      'node',
      'contract-batch',
      '--file',
      await manifest(calls),
      '--json',
      '--allow-partial',
    ]);
    const results = JSON.parse(String(logSpy.mock.calls[0][0])) as Array<{ status: string }>;
    expect(results.map((result) => result.status)).toEqual([
      'success',
      'error',
      'restore',
      'error',
    ]);
    expect(results[2]).toMatchObject({ restoreMinResourceFee: '77' });
    expect(process.exitCode).toBeUndefined();

    process.exitCode = undefined;
    state.simulateMock.mockReset();
    state.simulateMock.mockResolvedValueOnce({ kind: 'error', error: 'bad call' });
    await contractBatchCommand.parseAsync([
      'node',
      'contract-batch',
      '--file',
      await manifest([calls[1]]),
      '--json',
    ]);
    expect(process.exitCode).toBe(1);
  });

  it('uses configured network and custom RPC URL, and renders a table', async () => {
    state.config = { network: 'mainnet', rpcUrl: 'https://saved.example' };
    state.simulateMock.mockResolvedValueOnce(success());
    await contractBatchCommand.parseAsync([
      'node',
      'contract-batch',
      '--file',
      await manifest([{ contractId, method: 'balance' }]),
      '--rpc-url',
      'https://custom.example',
    ]);
    expect(state.rpcUrl).toBe('https://custom.example');
    expect(String(logSpy.mock.calls[0][0])).toContain('Min Resource Fee');
    expect(process.exitCode).toBeUndefined();
  });

  it('reports thrown calls as individual errors without rejecting the batch', async () => {
    state.simulateMock.mockRejectedValueOnce(new Error('RPC timeout'));
    await contractBatchCommand.parseAsync([
      'node',
      'contract-batch',
      '--file',
      await manifest([{ contractId, method: 'read' }]),
      '--json',
    ]);
    const [result] = JSON.parse(String(logSpy.mock.calls[0][0])) as Array<{ error: string }>;
    expect(result.error).toBe('RPC timeout');
    expect(process.exitCode).toBe(1);
  });

  it.each([['not-json', 'Unexpected token']])(
    'rejects malformed input (%s)',
    async (contents, _message) => {
      const path = join(directory, 'invalid.json');
      await writeFile(path, contents);
      await contractBatchCommand.parseAsync(['node', 'contract-batch', '--file', path, '--json']);
      expect(errorSpy).toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    },
  );

  it('rejects non-object calls and non-string contract IDs', async () => {
    for (const value of [
      JSON.stringify([null]),
      JSON.stringify([{ contractId: 3, method: 'm' }]),
    ]) {
      const path = join(directory, 'invalid.json');
      await writeFile(path, value);
      await contractBatchCommand.parseAsync(['node', 'contract-batch', '--file', path]);
      expect(process.exitCode).toBe(1);
      process.exitCode = undefined;
    }
  });

  it.each([
    [JSON.stringify({}), 'JSON array'],
    [JSON.stringify([{ contractId: 'bad', method: 'm' }]), 'invalid contractId'],
    [JSON.stringify([{ contractId, method: '' }]), 'non-empty method'],
    [JSON.stringify([{ contractId, method: 'm', args: 'bad' }]), 'args must be an array'],
    [JSON.stringify([{ contractId, method: 'm', id: 3 }]), 'id must be a string'],
  ])('rejects invalid manifest %s', async (contents) => {
    const path = join(directory, 'invalid.json');
    await writeFile(path, contents);
    await contractBatchCommand.parseAsync(['node', 'contract-batch', '--file', path]);
    expect(process.exitCode).toBe(1);
  });

  it('rejects non-positive concurrency before reading calls', async () => {
    await contractBatchCommand.parseAsync([
      'node',
      'contract-batch',
      '--file',
      join(directory, 'missing.json'),
      '--concurrency',
      '0',
    ]);
    expect(process.exitCode).toBe(1);
  });
});
