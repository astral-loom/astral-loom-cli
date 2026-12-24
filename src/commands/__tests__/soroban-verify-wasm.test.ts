import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { StrKey, xdr } from '@stellar/stellar-sdk';

type Executable = 'wasm' | 'sac' | 'external' | 'missing';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  rpcUrls: [] as string[],
  executable: 'wasm' as Executable,
  onChainWasm: Buffer.from('') as Buffer,
  wasmByHashCalls: [] as Array<[string, string | undefined]>,
  wasmByHashError: null as unknown,
  entriesByMarker: new Map<string, unknown[]>(),
}));

vi.mock('../config.js', () => ({
  readConfig: () => state.config,
}));

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  const hashOf = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest();
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      Server: class MockRpcServer {
        constructor(url: string) {
          state.rpcUrls.push(url);
        }
        getContractInstance(contractId: string) {
          const { xdr: x, Address: A } = actual;
          switch (state.executable) {
            case 'missing':
              // The real client rejects with a plain object, not an Error.
              return Promise.reject({
                code: 404,
                message: 'Could not obtain contract instance from server',
              });
            case 'sac':
              return Promise.resolve(
                new x.ScContractInstance({
                  executable: x.ContractExecutable.contractExecutableStellarAsset(),
                  storage: null,
                }),
              );
            case 'external':
              return Promise.resolve(
                new x.ScContractInstance({
                  executable: x.ContractExecutable.contractExecutableExternalRef(
                    new x.ContractExecutableExternalRef({
                      executableOwner: A.fromString(contractId).toScAddress(),
                      tag: 'v1',
                    }),
                  ),
                  storage: null,
                }),
              );
            default:
              return Promise.resolve(
                new x.ScContractInstance({
                  executable: x.ContractExecutable.contractExecutableWasm(
                    hashOf(state.onChainWasm),
                  ),
                  storage: null,
                }),
              );
          }
        }
        getExternalRefWasmHash() {
          return Promise.resolve(hashOf(state.onChainWasm));
        }
        getContractWasmByHash(hash: string, format?: string) {
          state.wasmByHashCalls.push([hash, format]);
          if (state.wasmByHashError) return Promise.reject(state.wasmByHashError);
          return Promise.resolve(state.onChainWasm);
        }
      },
    },
    contract: {
      ...actual.contract,
      Spec: {
        fromWasm: (bytes: Uint8Array) => {
          const marker = Buffer.from(bytes).toString('utf-8');
          const entries = state.entriesByMarker.get(marker);
          if (!entries) throw new Error(`no contractspecv0 section in ${marker}`);
          return { entries };
        },
      },
    },
  };
});

import {
  describeRpcError,
  formatVerifyReport,
  sha256Hex,
  sorobanVerifyWasmCommand,
  type VerifyWasmResult,
} from '../soroban-verify-wasm.js';

const contractId = StrKey.encodeContract(Buffer.alloc(32, 7));
const sha = (s: string) => createHash('sha256').update(Buffer.from(s)).digest('hex');

function funcEntry(name: string, output: xdr.ScSpecTypeDef): xdr.ScSpecEntry {
  return xdr.ScSpecEntry.scSpecEntryFunctionV0(
    new xdr.ScSpecFunctionV0({ doc: '', name, inputs: [], outputs: [output] }),
  );
}

const entriesV1 = [funcEntry('balance', xdr.ScSpecTypeDef.scSpecTypeI128())];
const entriesV2 = [
  funcEntry('balance', xdr.ScSpecTypeDef.scSpecTypeI128()),
  funcEntry('decimals', xdr.ScSpecTypeDef.scSpecTypeU32()),
];

describe('helpers', () => {
  it('sha256Hex returns the lowercase hex digest', () => {
    expect(sha256Hex(Buffer.from('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('describeRpcError reads Errors, plain {message} objects, and anything else', () => {
    expect(describeRpcError(new Error('boom'))).toBe('boom');
    expect(describeRpcError({ code: 404, message: 'gone' })).toBe('gone');
    expect(describeRpcError('raw')).toBe('raw');
    expect(describeRpcError(null)).toBe('null');
  });

  it('formatVerifyReport says when sizes match but hashes differ', () => {
    const result: VerifyWasmResult = {
      verified: false,
      contractId,
      network: 'testnet',
      executable: 'wasm',
      localHash: 'a'.repeat(64),
      onChainHash: 'b'.repeat(64),
      localBytes: 10,
      onChainBytes: 10,
    };
    expect(formatVerifyReport(result, 'x.wasm', null)).toContain('10 bytes (same size)');
  });
});

describe('soroban-verify-wasm command', () => {
  let tempDir: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    tempDir = mkdtempSync(join(tmpdir(), 'loom-verify-wasm-test-'));
    state.config = {};
    state.rpcUrls = [];
    state.executable = 'wasm';
    state.onChainWasm = Buffer.from('v1');
    state.wasmByHashCalls = [];
    state.wasmByHashError = null;
    state.entriesByMarker = new Map<string, unknown[]>([
      ['v1', entriesV1],
      ['v2-longer', entriesV2],
      ['v1-rebuilt', entriesV1],
    ]);
    process.exitCode = undefined;
    for (const name of ['rpcUrl', 'json', 'wasm']) {
      sorobanVerifyWasmCommand.setOptionValue(name, undefined);
    }
    sorobanVerifyWasmCommand.setOptionValue('fetchBytecode', true);
    sorobanVerifyWasmCommand.setOptionValueWithSource('network', 'testnet', 'default');
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function writeWasm(name: string, contents: string): string {
    const path = join(tempDir, name);
    writeFileSync(path, Buffer.from(contents));
    return path;
  }

  const run = (...args: string[]) =>
    sorobanVerifyWasmCommand.parseAsync(['node', 'soroban-verify-wasm', ...args]);
  const logged = () => logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
  const errored = () =>
    errorSpy.mock.calls.map((c: unknown[]) => c.map(String).join(' ')).join('\n');
  const json = () => JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));

  it('exits 0 and reports the SHA-256 on an exact match', async () => {
    const wasm = writeWasm('token.wasm', 'v1');
    await run(contractId, '--wasm', wasm);

    expect(logged()).toContain('✅ Verified');
    expect(logged()).toContain(`SHA-256: ${sha('v1')}`);
    expect(logged()).toContain('Size:    2 bytes');
    expect(process.exitCode).toBeUndefined();
    expect(state.rpcUrls).toEqual(['https://soroban-testnet.stellar.org']);
    // A match needs no bytecode download.
    expect(state.wasmByHashCalls).toEqual([]);
  });

  it('returns the documented JSON shape on a match', async () => {
    const wasm = writeWasm('token.wasm', 'v1');
    await run(contractId, '--wasm', wasm, '--json');

    expect(json()).toEqual({
      verified: true,
      contractId,
      network: 'testnet',
      executable: 'wasm',
      localHash: sha('v1'),
      onChainHash: sha('v1'),
      localBytes: 2,
      onChainBytes: 2,
    });
    expect(process.exitCode).toBeUndefined();
  });

  it('exits 1 on a mismatch and reports sizes and the spec delta', async () => {
    const wasm = writeWasm('token.wasm', 'v2-longer');
    await run(contractId, '--wasm', wasm);

    const out = logged();
    expect(out).toContain('❌ Mismatch');
    expect(out).toContain(`Local SHA-256:    ${sha('v2-longer')}`);
    expect(out).toContain(`On-chain SHA-256: ${sha('v1')}`);
    expect(out).toContain('On-chain size:    2 bytes (+7 bytes vs on-chain)');
    expect(out).toContain('+ decimals (added)');
    expect(state.wasmByHashCalls).toEqual([[sha('v1'), 'hex']]);
    expect(process.exitCode).toBe(1);
  });

  it('includes byte counts and the spec summary in mismatch JSON', async () => {
    const wasm = writeWasm('token.wasm', 'v2-longer');
    await run(contractId, '--wasm', wasm, '--json');

    const result = json();
    expect(result).toMatchObject({
      verified: false,
      localHash: sha('v2-longer'),
      onChainHash: sha('v1'),
      localBytes: 9,
      onChainBytes: 2,
    });
    expect(result.specDiff.hasDifferences).toBe(true);
    expect(result.specDiff.summary.added).toBe(1);
    expect(process.exitCode).toBe(1);
  });

  it('says the interface is unchanged when only the code differs', async () => {
    const wasm = writeWasm('token.wasm', 'v1-rebuilt');
    await run(contractId, '--wasm', wasm);

    expect(logged()).toContain('Exported spec is identical');
    expect(process.exitCode).toBe(1);
  });

  it('omits the spec delta when a module has no parsable spec', async () => {
    const wasm = writeWasm('token.wasm', 'no-spec');
    await run(contractId, '--wasm', wasm, '--json');

    expect(json()).toMatchObject({ verified: false, onChainBytes: 2, specDiff: null });
  });

  it('still fails with a note when the bytecode download fails', async () => {
    state.wasmByHashError = { code: 404, message: 'wasm entry archived' };
    const wasm = writeWasm('token.wasm', 'v2-longer');
    await run(contractId, '--wasm', wasm);

    expect(logged()).toContain('❌ Mismatch');
    expect(logged()).toContain('Note: Could not fetch on-chain bytecode');
    expect(logged()).toContain('wasm entry archived');
    expect(process.exitCode).toBe(1);
  });

  it('skips the bytecode download with --no-fetch-bytecode', async () => {
    const wasm = writeWasm('token.wasm', 'v2-longer');
    await run(contractId, '--wasm', wasm, '--no-fetch-bytecode', '--json');

    expect(state.wasmByHashCalls).toEqual([]);
    expect(json()).toMatchObject({ verified: false, onChainBytes: null, specDiff: null });
    expect(process.exitCode).toBe(1);
  });

  it('explains that a Stellar Asset Contract has no Wasm to verify', async () => {
    state.executable = 'sac';
    const wasm = writeWasm('token.wasm', 'v1');
    await run(contractId, '--wasm', wasm);

    expect(logged()).toContain('Cannot verify');
    expect(logged()).toContain('Stellar Asset Contract (SAC)');
    expect(logged()).toContain(`Local SHA-256:    ${sha('v1')}`);
    expect(process.exitCode).toBe(1);
  });

  it('reports a SAC in JSON with null on-chain fields', async () => {
    state.executable = 'sac';
    const wasm = writeWasm('token.wasm', 'v1');
    await run(contractId, '--wasm', wasm, '--json');

    expect(json()).toMatchObject({
      verified: false,
      executable: 'stellar_asset',
      onChainHash: null,
      onChainBytes: null,
    });
    expect(json().reason).toContain('Stellar Asset Contract');
  });

  it('resolves an external executable reference to its Wasm hash', async () => {
    state.executable = 'external';
    const wasm = writeWasm('token.wasm', 'v1');
    await run(contractId, '--wasm', wasm, '--json');

    expect(json()).toMatchObject({ verified: true, onChainHash: sha('v1') });
  });

  it('honours --network, --rpc-url and the saved config', async () => {
    const wasm = writeWasm('token.wasm', 'v1');
    await run(contractId, '--wasm', wasm, '-n', 'mainnet');
    expect(state.rpcUrls.at(-1)).toBe('https://mainnet.sorobanrpc.com');

    await run(contractId, '--wasm', wasm, '--rpc-url', 'https://rpc.example.test');
    expect(state.rpcUrls.at(-1)).toBe('https://rpc.example.test');

    sorobanVerifyWasmCommand.setOptionValue('rpcUrl', undefined);
    sorobanVerifyWasmCommand.setOptionValueWithSource('network', 'testnet', 'default');
    state.config = { network: 'testnet', rpcUrl: 'https://saved.example.test' };
    await run(contractId, '--wasm', wasm);
    expect(state.rpcUrls.at(-1)).toBe('https://saved.example.test');

    // A saved RPC URL for another network is not reused.
    sorobanVerifyWasmCommand.setOptionValueWithSource('network', 'testnet', 'default');
    state.config = { network: 'mainnet', rpcUrl: 'https://saved-mainnet.example.test' };
    await run(contractId, '--wasm', wasm, '-n', 'testnet');
    expect(state.rpcUrls.at(-1)).toBe('https://soroban-testnet.stellar.org');
  });

  it('rejects an invalid contract ID before any RPC call', async () => {
    const wasm = writeWasm('token.wasm', 'v1');
    await run('not-a-contract', '--wasm', wasm);

    expect(errored()).toContain('Invalid contract ID');
    expect(state.rpcUrls).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it('rejects a missing wasm file', async () => {
    await run(contractId, '--wasm', join(tempDir, 'absent.wasm'));

    expect(errored()).toContain('WASM file not found');
    expect(process.exitCode).toBe(1);
  });

  it('rejects an unknown network', async () => {
    const wasm = writeWasm('token.wasm', 'v1');
    await run(contractId, '--wasm', wasm, '-n', 'devnet');

    expect(errored()).toContain('Unknown network "devnet"');
    expect(process.exitCode).toBe(1);
  });

  it('explains a contract that cannot be found', async () => {
    state.executable = 'missing';
    const wasm = writeWasm('token.wasm', 'v1');
    await run(contractId, '--wasm', wasm);

    expect(errored()).toContain(`Could not read the contract instance for ${contractId}`);
    expect(errored()).toContain('Could not obtain contract instance from server');
    expect(process.exitCode).toBe(1);
  });
});
