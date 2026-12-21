import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { StrKey, xdr } from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  rpcUrl: '',
  getWasmMock: vi.fn(),
  entries: [] as unknown[],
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
          state.rpcUrl = url;
        }
        getContractWasmByContractId(contractId: string) {
          return state.getWasmMock(contractId);
        }
      },
    },
    contract: {
      ...actual.contract,
      Spec: {
        fromWasm: () => ({ entries: state.entries }),
      },
    },
  };
});

import { bindingsFileName, sorobanBindingsCommand } from '../soroban-bindings.js';

const contractId = StrKey.encodeContract(Buffer.alloc(32, 5));
const specEntries = [
  xdr.ScSpecEntry.scSpecEntryFunctionV0(
    new xdr.ScSpecFunctionV0({
      doc: '',
      name: 'get_balance',
      inputs: [
        new xdr.ScSpecFunctionInputV0({
          doc: '',
          name: 'owner',
          type: xdr.ScSpecTypeDef.scSpecTypeAddress(),
        }),
      ],
      outputs: [xdr.ScSpecTypeDef.scSpecTypeI128()],
    }),
  ),
];

describe('soroban-bindings command', () => {
  let tempDir: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    tempDir = mkdtempSync(join(tmpdir(), 'loom-bindings-test-'));
    state.config = {};
    state.rpcUrl = '';
    state.entries = specEntries;
    process.exitCode = undefined;
    for (const name of ['wasm', 'rpcUrl', 'dryRun', 'force']) {
      sorobanBindingsCommand.setOptionValue(name, undefined);
    }
    sorobanBindingsCommand.setOptionValue('network', 'testnet');
    sorobanBindingsCommand.setOptionValueWithSource('network', 'testnet', 'default');
    sorobanBindingsCommand.setOptionValue('out', './bindings');
    sorobanBindingsCommand.setOptionValueWithSource('out', './bindings', 'default');
    sorobanBindingsCommand.setOptionValue('clientStyle', 'sdk');
    sorobanBindingsCommand.setOptionValueWithSource('clientStyle', 'sdk', 'default');
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('derives deterministic file names for contract IDs and wasm paths', () => {
    expect(bindingsFileName(contractId, true)).toBe(`${contractId}.ts`);
    expect(bindingsFileName('/tmp/foo/token.wasm', false)).toBe('token.ts');
    expect(bindingsFileName('/tmp/foo/My Token!.wasm', false)).toBe('My_Token_.ts');
    expect(bindingsFileName('/tmp/foo/.wasm', false)).toBe('contract.ts');
  });

  it('generates bindings from a local --wasm file and supports client styles', async () => {
    const wasmPath = join(tempDir, 'token.wasm');
    writeFileSync(wasmPath, Buffer.from('wasm-bytes'));
    const outDir = join(tempDir, 'generated');

    await sorobanBindingsCommand.parseAsync([
      'node',
      'soroban-bindings',
      '--wasm',
      wasmPath,
      '--out',
      outDir,
    ]);

    const outPath = join(outDir, 'token.ts');
    expect(existsSync(outPath)).toBe(true);
    const content = readFileSync(outPath, 'utf-8');
    expect(content).toContain('Client style: sdk');
    expect(content).toContain('async get_balance(');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Generated TypeScript bindings'));
    expect(process.exitCode).toBeUndefined();

    await sorobanBindingsCommand.parseAsync([
      'node',
      'soroban-bindings',
      '--wasm',
      wasmPath,
      '--out',
      outDir,
      '--client-style',
      'kit',
      '--force',
    ]);
    const kitContent = readFileSync(outPath, 'utf-8');
    expect(kitContent).toContain('Client style: kit');
    expect(kitContent).toContain('KitContractClient');
    expect(process.exitCode).toBeUndefined();
  });

  it('fetches WASM by contract ID using saved network defaults and rpc overrides', async () => {
    state.config = { network: 'mainnet', rpcUrl: 'https://saved.rpc.example' };
    state.getWasmMock.mockResolvedValueOnce(Buffer.from('wasm'));
    const outDir = join(tempDir, 'from-contract');
    await sorobanBindingsCommand.parseAsync([
      'node',
      'soroban-bindings',
      contractId,
      '--out',
      outDir,
    ]);
    expect(state.getWasmMock).toHaveBeenCalledWith(contractId);
    expect(state.rpcUrl).toBe('https://saved.rpc.example');
    expect(existsSync(join(outDir, `${contractId}.ts`))).toBe(true);

    state.getWasmMock.mockResolvedValueOnce(Buffer.from('wasm'));
    await sorobanBindingsCommand.parseAsync([
      'node',
      'soroban-bindings',
      contractId,
      '--out',
      outDir,
      '--force',
      '--rpc-url',
      'https://custom.rpc.example',
      '-n',
      'futurenet',
    ]);
    expect(state.rpcUrl).toBe('https://custom.rpc.example');
    expect(process.exitCode).toBeUndefined();
  });

  it('previews generated code with --dry-run without writing files', async () => {
    const wasmPath = join(tempDir, 'preview.wasm');
    writeFileSync(wasmPath, Buffer.from('wasm'));
    const outDir = join(tempDir, 'never-created');
    await sorobanBindingsCommand.parseAsync([
      'node',
      'soroban-bindings',
      '--wasm',
      wasmPath,
      '--out',
      outDir,
      '--dry-run',
    ]);
    expect(existsSync(outDir)).toBe(false);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('Generated by loom soroban-bindings'),
    );
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('async get_balance('));
    expect(process.exitCode).toBeUndefined();
  });

  it('protects existing files unless --force is passed', async () => {
    const wasmPath = join(tempDir, 'guard.wasm');
    writeFileSync(wasmPath, Buffer.from('wasm'));
    const outDir = join(tempDir, 'guarded');
    await sorobanBindingsCommand.parseAsync([
      'node',
      'soroban-bindings',
      '--wasm',
      wasmPath,
      '--out',
      outDir,
    ]);
    expect(process.exitCode).toBeUndefined();

    await sorobanBindingsCommand.parseAsync([
      'node',
      'soroban-bindings',
      '--wasm',
      wasmPath,
      '--out',
      outDir,
    ]);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('Refusing to overwrite existing file'),
    );
    expect(process.exitCode).toBe(1);
  });

  it('rejects invalid arguments, missing files, and RPC/spec failures', async () => {
    await sorobanBindingsCommand.parseAsync([
      'node',
      'soroban-bindings',
      contractId,
      '--wasm',
      'x.wasm',
    ]);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Specify either a <contractId> or --wasm'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await sorobanBindingsCommand.parseAsync(['node', 'soroban-bindings']);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Provide either a <contractId> or --wasm'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await sorobanBindingsCommand.parseAsync([
      'node',
      'soroban-bindings',
      '--wasm',
      'x.wasm',
      '--client-style',
      'bogus',
    ]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid --client-style'));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await sorobanBindingsCommand.parseAsync(['node', 'soroban-bindings', 'BAD_ID']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid Soroban contract ID'));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await sorobanBindingsCommand.parseAsync([
      'node',
      'soroban-bindings',
      '--wasm',
      join(tempDir, 'missing.wasm'),
    ]);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('WASM file not found'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.getWasmMock.mockRejectedValueOnce(new Error('RPC rejected'));
    await sorobanBindingsCommand.parseAsync(['node', 'soroban-bindings', contractId]);
    expect(errorSpy).toHaveBeenCalledWith('❌ Error:', 'RPC rejected');
    expect(process.exitCode).toBe(1);
  });
});
