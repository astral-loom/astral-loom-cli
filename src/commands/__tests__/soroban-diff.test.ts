import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { StrKey, xdr } from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  rpcUrls: [] as string[],
  wasmByContract: new Map<string, string>(),
  entriesByMarker: new Map<string, unknown[]>(),
}));

vi.mock('../config.js', () => ({
  readConfig: () => state.config,
}));

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      Server: class MockRpcServer {
        constructor(url: string) {
          state.rpcUrls.push(url);
        }
        getContractWasmByContractId(contractId: string) {
          const marker = state.wasmByContract.get(contractId);
          if (!marker) {
            return Promise.reject(new Error(`contract not found: ${contractId}`));
          }
          return Promise.resolve(Buffer.from(marker));
        }
      },
    },
    contract: {
      ...actual.contract,
      Spec: {
        fromWasm: (bytes: Uint8Array) => {
          const marker = Buffer.from(bytes).toString('utf-8');
          const entries = state.entriesByMarker.get(marker);
          if (!entries) {
            throw new Error(`no contractspecv0 section in ${marker}`);
          }
          return { entries };
        },
      },
    },
  };
});

import { parseDiffTarget, sorobanDiffCommand } from '../soroban-diff.js';

const contractA = StrKey.encodeContract(Buffer.alloc(32, 7));
const contractB = StrKey.encodeContract(Buffer.alloc(32, 9));

function funcEntry(name: string, output: xdr.ScSpecTypeDef): xdr.ScSpecEntry {
  return xdr.ScSpecEntry.scSpecEntryFunctionV0(
    new xdr.ScSpecFunctionV0({ doc: '', name, inputs: [], outputs: [output] }),
  );
}

const entriesV1 = [funcEntry('balance', xdr.ScSpecTypeDef.scSpecTypeI128())];
const entriesV2 = [
  funcEntry('balance', xdr.ScSpecTypeDef.scSpecTypeU128()),
  funcEntry('decimals', xdr.ScSpecTypeDef.scSpecTypeU32()),
];

describe('parseDiffTarget', () => {
  it('parses wasm paths, bare contract IDs, and network suffixes', () => {
    expect(parseDiffTarget('./build/token.wasm', 'testnet')).toEqual({
      kind: 'wasm',
      path: './build/token.wasm',
      label: './build/token.wasm',
    });
    expect(parseDiffTarget('TOKEN.WASM', 'testnet').kind).toBe('wasm');
    expect(parseDiffTarget(contractA, 'testnet')).toEqual({
      kind: 'contract',
      contractId: contractA,
      network: 'testnet',
      label: contractA,
    });
    expect(parseDiffTarget(`${contractA}@mainnet`, 'testnet')).toEqual({
      kind: 'contract',
      contractId: contractA,
      network: 'mainnet',
      label: `${contractA}@mainnet`,
    });
  });

  it('rejects bad targets and bad network suffixes', () => {
    expect(() => parseDiffTarget('not-a-target', 'testnet')).toThrow('Invalid diff target');
    expect(() => parseDiffTarget(`${contractA}@devnet`, 'testnet')).toThrow(
      'Unknown network "devnet"',
    );
  });
});

describe('soroban-diff command', () => {
  let tempDir: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    tempDir = mkdtempSync(join(tmpdir(), 'loom-diff-test-'));
    state.config = {};
    state.rpcUrls = [];
    state.wasmByContract = new Map([
      [contractA, 'v1'],
      [contractB, 'v2'],
    ]);
    state.entriesByMarker = new Map<string, unknown[]>([
      ['v1', entriesV1],
      ['v2', entriesV2],
    ]);
    process.exitCode = undefined;
    for (const name of ['rpcUrl', 'json', 'exitCode']) {
      sorobanDiffCommand.setOptionValue(name, undefined);
    }
    sorobanDiffCommand.setOptionValue('network', 'testnet');
    sorobanDiffCommand.setOptionValueWithSource('network', 'testnet', 'default');
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function writeWasm(name: string, marker: string): string {
    const path = join(tempDir, name);
    writeFileSync(path, Buffer.from(marker));
    return path;
  }

  it('compares two local wasm files with grouped output', async () => {
    const a = writeWasm('old.wasm', 'v1');
    const b = writeWasm('new.wasm', 'v2');
    await sorobanDiffCommand.parseAsync(['node', 'soroban-diff', a, b]);
    const output = logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(output).toContain('Functions:');
    expect(output).toContain('+ decimals (added)');
    expect(output).toContain('return type changed from i128 to u128');
    expect(output).toContain('2 differences: 1 added, 0 removed, 1 changed.');
    expect(process.exitCode).toBeUndefined();
  });

  it('compares contract to file across networks and honours --exit-code', async () => {
    const b = writeWasm('new.wasm', 'v2');
    await sorobanDiffCommand.parseAsync([
      'node',
      'soroban-diff',
      `${contractA}@mainnet`,
      b,
      '--exit-code',
    ]);
    expect(state.rpcUrls).toEqual(['https://mainnet.sorobanrpc.com']);
    expect(process.exitCode).toBe(1);
  });

  it('compares contract to contract with deterministic JSON output', async () => {
    await sorobanDiffCommand.parseAsync([
      'node',
      'soroban-diff',
      contractA,
      `${contractB}@testnet`,
      '--json',
    ]);
    expect(state.rpcUrls).toEqual([
      'https://soroban-testnet.stellar.org',
      'https://soroban-testnet.stellar.org',
    ]);
    const parsed = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(parsed.sourceA).toBe(contractA);
    expect(parsed.sourceB).toBe(`${contractB}@testnet`);
    expect(parsed.hasDifferences).toBe(true);
    expect(parsed.summary).toEqual({ added: 1, removed: 0, changed: 1, total: 2 });
    expect(parsed.changes.map((change: { name: string }) => change.name)).toEqual([
      'balance',
      'decimals',
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it('reports matching specs and keeps exit code clean with --exit-code', async () => {
    const a = writeWasm('a.wasm', 'v1');
    const b = writeWasm('b.wasm', 'v1');
    await sorobanDiffCommand.parseAsync(['node', 'soroban-diff', a, b, '--exit-code']);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('No differences'));
    expect(process.exitCode).toBeUndefined();
  });

  it('uses saved network and rpc defaults, with --rpc-url winning', async () => {
    state.config = { network: 'mainnet', rpcUrl: 'https://saved.rpc.example' };
    const b = writeWasm('new.wasm', 'v2');
    await sorobanDiffCommand.parseAsync(['node', 'soroban-diff', contractA, b]);
    expect(state.rpcUrls).toEqual(['https://saved.rpc.example']);

    state.rpcUrls = [];
    await sorobanDiffCommand.parseAsync([
      'node',
      'soroban-diff',
      contractA,
      b,
      '--rpc-url',
      'https://custom.rpc.example',
    ]);
    expect(state.rpcUrls).toEqual(['https://custom.rpc.example']);
    expect(process.exitCode).toBeUndefined();
  });

  it('does not reuse a saved rpc URL for a different network suffix', async () => {
    state.config = { network: 'mainnet', rpcUrl: 'https://saved.rpc.example' };
    const b = writeWasm('new.wasm', 'v2');
    await sorobanDiffCommand.parseAsync(['node', 'soroban-diff', `${contractA}@testnet`, b]);
    expect(state.rpcUrls).toEqual(['https://soroban-testnet.stellar.org']);
  });

  it('rejects invalid targets, missing files, bad networks, and RPC failures', async () => {
    const b = writeWasm('new.wasm', 'v2');

    await sorobanDiffCommand.parseAsync(['node', 'soroban-diff', 'BAD', b]);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('Invalid diff target'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await sorobanDiffCommand.parseAsync(['node', 'soroban-diff', join(tempDir, 'missing.wasm'), b]);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('WASM file not found'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await sorobanDiffCommand.parseAsync(['node', 'soroban-diff', contractA, b, '-n', 'devnet']);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('Unknown network "devnet"'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.wasmByContract.delete(contractA);
    await sorobanDiffCommand.parseAsync(['node', 'soroban-diff', contractA, b]);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('contract not found'),
    );
    expect(process.exitCode).toBe(1);
  });
});
