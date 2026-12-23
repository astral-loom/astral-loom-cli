import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Keypair, StrKey, xdr } from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  rpcUrl: '',
  getLedgerEntriesMock: vi.fn(),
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
        getLedgerEntries(...keys: xdr.LedgerKey[]) {
          return state.getLedgerEntriesMock(...keys);
        }
      },
    },
  };
});

import {
  extractWasmBytes,
  extractWasmHash,
  fetchContractWasm,
  renderInspectTable,
  sorobanInspectCommand,
} from '../soroban-inspect.js';
import { normalizeContractSpec, parseContractSpecFromWasm } from '../../soroban/spec-parser.js';

const contractId = StrKey.encodeContract(Buffer.alloc(32, 5));
const wasmHash = Buffer.alloc(32, 9);

function encodeVarUint32(value: number): number[] {
  let remaining = value >>> 0;
  const bytes: number[] = [];
  do {
    let byte = remaining & 0x7f;
    remaining >>>= 7;
    if (remaining !== 0) {
      byte |= 0x80;
    }
    bytes.push(byte);
  } while (remaining !== 0);
  return bytes;
}

function buildWasmWithSpec(entries: xdr.ScSpecEntry[]): Uint8Array {
  const specBytes = Buffer.concat(entries.map((entry) => Buffer.from(entry.toXdr())));
  const nameBytes = Array.from(Buffer.from('contractspecv0', 'utf8'));
  const payload = [...encodeVarUint32(nameBytes.length), ...nameBytes, ...Array.from(specBytes)];
  return Uint8Array.from([
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0x00,
    0x00,
    0x00,
    0,
    ...encodeVarUint32(payload.length),
    ...payload,
  ]);
}

const u32 = xdr.ScSpecTypeDef.scSpecTypeU32();
const i128 = xdr.ScSpecTypeDef.scSpecTypeI128();
const specEntries = [
  xdr.ScSpecEntry.scSpecEntryFunctionV0(
    new xdr.ScSpecFunctionV0({
      doc: 'Transfer tokens',
      name: 'transfer',
      inputs: [
        new xdr.ScSpecFunctionInputV0({
          doc: '',
          name: 'from',
          type: xdr.ScSpecTypeDef.scSpecTypeAddress(),
        }),
        new xdr.ScSpecFunctionInputV0({ doc: '', name: 'amount', type: i128 }),
      ],
      outputs: [u32],
    }),
  ),
  xdr.ScSpecEntry.scSpecEntryUdtErrorEnumV0(
    new xdr.ScSpecUdtErrorEnumV0({
      doc: '',
      lib: '',
      name: 'ContractError',
      cases: [new xdr.ScSpecUdtErrorEnumCaseV0({ doc: '', name: 'Unauthorized', value: 1 })],
    }),
  ),
];

const wasmBytes = buildWasmWithSpec(specEntries);

function makeInstanceEntry(executable: unknown): { val: unknown } {
  return {
    val: {
      type: 'contractData',
      contractData: {
        val: {
          type: 'scvContractInstance',
          instance: { executable, storage: [] },
        },
      },
    },
  };
}

function makeCodeEntry(code: Uint8Array): { val: unknown } {
  return {
    val: {
      type: 'contractCode',
      contractCode: { hash: wasmHash, code },
    },
  };
}

describe('soroban-inspect helpers', () => {
  it('extracts WASM hashes and bytecode from ledger entries', () => {
    expect(
      Buffer.from(
        extractWasmHash(makeInstanceEntry({ type: 'contractExecutableWasm', wasmHash }) as never)!,
      ).equals(wasmHash),
    ).toBe(true);
    expect(
      extractWasmHash(
        makeInstanceEntry({
          type: 'contractExecutableWasm',
          wasmHash: { value: wasmHash },
        }) as never,
      ),
    ).toEqual(wasmHash);
    expect(extractWasmHash({ val: { type: 'contractCode' } })).toBeUndefined();
    expect(extractWasmHash({ val: { type: 'contractData', contractData: {} } })).toBeUndefined();
    expect(extractWasmHash({})).toBeUndefined();
    expect(
      extractWasmHash(makeInstanceEntry({ type: 'contractExecutableStellarAsset' }) as never),
    ).toBeUndefined();
    expect(
      extractWasmHash(
        makeInstanceEntry({ type: 'contractExecutableWasm', wasmHash: 'bad' }) as never,
      ),
    ).toBeUndefined();

    expect(extractWasmBytes(makeCodeEntry(wasmBytes) as never)).toEqual(wasmBytes);
    expect(extractWasmBytes({ val: { type: 'contractCode', contractCode: {} } })).toBeUndefined();
    expect(extractWasmBytes({ val: { type: 'contractData' } })).toBeUndefined();
    expect(extractWasmBytes({})).toBeUndefined();
  });

  it('renders a table from normalized spec and handles empty function lists', () => {
    const spec = normalizeContractSpec(parseContractSpecFromWasm(wasmBytes));
    const table = renderInspectTable(spec);
    expect(table).toContain('transfer');
    expect(table).toContain('from: address, amount: i128');
    expect(table).toContain('Signature');
    expect(renderInspectTable({ ...spec, functions: [] })).toContain('Function');
  });

  it('renders decoded entries including defaults for extra branches', () => {
    const spec = normalizeContractSpec(
      parseContractSpecFromWasm(
        buildWasmWithSpec([
          xdr.ScSpecEntry.scSpecEntryFunctionV0(
            new xdr.ScSpecFunctionV0({
              doc: '',
              name: 'one',
              inputs: [],
              outputs: [i128],
            }),
          ),
        ]),
      ),
    );
    expect(spec.functions[0].signature).toBe('one() -> i128');
  });
});

describe('soroban-inspect command', () => {
  let tempDir: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    tempDir = mkdtempSync(join(tmpdir(), 'loom-inspect-test-'));
    state.config = {};
    state.rpcUrl = '';
    state.getLedgerEntriesMock.mockReset();
    process.exitCode = undefined;
    for (const name of ['wasm', 'rpcUrl', 'json']) {
      sorobanInspectCommand.setOptionValue(name, undefined);
    }
    sorobanInspectCommand.setOptionValue('network', 'testnet');
    sorobanInspectCommand.setOptionValueWithSource('network', 'testnet', 'default');
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('inspects a local --wasm file and prints a typed function table', async () => {
    const wasmPath = join(tempDir, 'token.wasm');
    writeFileSync(wasmPath, Buffer.from(wasmBytes));

    await sorobanInspectCommand.parseAsync(['node', 'soroban-inspect', '--wasm', wasmPath]);

    expect(process.exitCode).toBeUndefined();
    expect(state.getLedgerEntriesMock).not.toHaveBeenCalled();
    const output = logSpy.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n');
    expect(output).toContain('Functions: 1');
    expect(output).toContain('transfer');
    expect(output).toContain('(from: address, amount: i128) -> u32');
  });

  it('outputs the full normalized ABI schema with --json', async () => {
    const wasmPath = join(tempDir, 'token.wasm');
    writeFileSync(wasmPath, Buffer.from(wasmBytes));

    await sorobanInspectCommand.parseAsync([
      'node',
      'soroban-inspect',
      '--wasm',
      wasmPath,
      '--json',
    ]);

    expect(process.exitCode).toBeUndefined();
    const parsed = JSON.parse(String(logSpy.mock.calls[0][0])) as {
      functions: Array<{ name: string; signature: string }>;
      errors: Array<{ name: string }>;
      structs: unknown[];
      unions: unknown[];
      enums: unknown[];
      events: unknown[];
    };
    expect(parsed.functions[0].name).toBe('transfer');
    expect(parsed.functions[0].signature).toBe('transfer(from: address, amount: i128) -> u32');
    expect(parsed.errors[0].name).toBe('ContractError');
    expect(parsed.structs).toEqual([]);
    expect(parsed.unions).toEqual([]);
    expect(parsed.enums).toEqual([]);
    expect(parsed.events).toEqual([]);
  });

  it('fetches the contract instance and linked WASM from RPC for a C... contract ID', async () => {
    state.getLedgerEntriesMock
      .mockResolvedValueOnce({
        entries: [
          makeInstanceEntry({
            type: 'contractExecutableWasm',
            wasmHash: { value: wasmHash },
          }),
        ],
        latestLedger: 100,
      })
      .mockResolvedValueOnce({ entries: [makeCodeEntry(wasmBytes)], latestLedger: 100 });

    await sorobanInspectCommand.parseAsync([
      'node',
      'soroban-inspect',
      contractId,
      '--network',
      'mainnet',
      '--rpc-url',
      'https://example.invalid',
      '--json',
    ]);

    expect(process.exitCode).toBeUndefined();
    expect(state.rpcUrl).toBe('https://example.invalid');
    expect(state.getLedgerEntriesMock).toHaveBeenCalledTimes(2);
    const instanceKey = state.getLedgerEntriesMock.mock.calls[0][0] as unknown as {
      type: string;
      contractData: { key: xdr.ScVal };
    };
    expect(instanceKey.type).toBe('contractData');
    expect(instanceKey.contractData.key.type).toBe('scvLedgerKeyContractInstance');
    const codeKey = state.getLedgerEntriesMock.mock.calls[1][0] as unknown as {
      type: string;
      contractCode: { hash: { value: Uint8Array } | Uint8Array };
    };
    expect(codeKey.type).toBe('contractCode');
    const hashValue =
      codeKey.contractCode.hash instanceof Uint8Array
        ? codeKey.contractCode.hash
        : codeKey.contractCode.hash.value;
    expect(Buffer.from(hashValue).equals(wasmHash)).toBe(true);
    const parsed = JSON.parse(String(logSpy.mock.calls[0][0])) as {
      functions: Array<{ name: string }>;
    };
    expect(parsed.functions[0].name).toBe('transfer');
  });

  it('uses saved config network and RPC URL when CLI options are not passed', async () => {
    state.config = { network: 'futurenet', rpcUrl: 'https://saved.invalid' };
    state.getLedgerEntriesMock
      .mockResolvedValueOnce({
        entries: [makeInstanceEntry({ type: 'contractExecutableWasm', wasmHash })],
        latestLedger: 100,
      })
      .mockResolvedValueOnce({ entries: [makeCodeEntry(wasmBytes)], latestLedger: 100 });

    await sorobanInspectCommand.parseAsync(['node', 'soroban-inspect', contractId]);

    expect(process.exitCode).toBeUndefined();
    expect(state.rpcUrl).toBe('https://saved.invalid');
  });

  it('fails with actionable errors for missing, non-WASM, and missing-code contracts', async () => {
    state.getLedgerEntriesMock.mockResolvedValueOnce({ entries: [], latestLedger: 100 });
    await sorobanInspectCommand.parseAsync(['node', 'soroban-inspect', contractId]);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining(`Contract ${contractId} was not found on testnet`),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.getLedgerEntriesMock.mockResolvedValueOnce({
      entries: [makeInstanceEntry({ type: 'contractExecutableStellarAsset' })],
      latestLedger: 100,
    });
    await sorobanInspectCommand.parseAsync(['node', 'soroban-inspect', contractId]);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('does not use a WASM executable'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.getLedgerEntriesMock
      .mockResolvedValueOnce({
        entries: [makeInstanceEntry({ type: 'contractExecutableWasm', wasmHash })],
        latestLedger: 100,
      })
      .mockResolvedValueOnce({ entries: [{}], latestLedger: 100 });
    await sorobanInspectCommand.parseAsync(['node', 'soroban-inspect', contractId]);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('does not contain WASM bytecode'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.getLedgerEntriesMock
      .mockResolvedValueOnce({
        entries: [makeInstanceEntry({ type: 'contractExecutableWasm', wasmHash })],
        latestLedger: 100,
      })
      .mockResolvedValueOnce({ entries: [], latestLedger: 100 });
    await sorobanInspectCommand.parseAsync(['node', 'soroban-inspect', contractId]);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('WASM bytecode for contract'),
    );
    expect(process.exitCode).toBe(1);
  });

  it('rejects bad arguments, missing files, missing contractspecv0, and RPC failures', async () => {
    await sorobanInspectCommand.parseAsync(['node', 'soroban-inspect']);
    expect(errorSpy).toHaveBeenCalledWith('❌ Provide either a <contractId> or --wasm <path>.');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await sorobanInspectCommand.parseAsync([
      'node',
      'soroban-inspect',
      contractId,
      '--wasm',
      'token.wasm',
    ]);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Specify either a <contractId> or --wasm <path>, not both.',
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await sorobanInspectCommand.parseAsync(['node', 'soroban-inspect', 'not-a-contract']);
    expect(errorSpy).toHaveBeenCalledWith('❌ Invalid Soroban contract ID: "not-a-contract"');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await sorobanInspectCommand.parseAsync([
      'node',
      'soroban-inspect',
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
    const noSpecPath = join(tempDir, 'empty.wasm');
    writeFileSync(noSpecPath, Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
    await sorobanInspectCommand.parseAsync(['node', 'soroban-inspect', '--wasm', noSpecPath]);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining("No 'contractspecv0' custom section found"),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.getLedgerEntriesMock.mockRejectedValueOnce(new Error('RPC connection refused'));
    await sorobanInspectCommand.parseAsync(['node', 'soroban-inspect', contractId]);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('RPC connection refused'),
    );
    expect(process.exitCode).toBe(1);
  });

  it('fetchContractWasm rejects non-Error RPC values through normal command handling', async () => {
    const server = {
      getLedgerEntries: vi.fn().mockRejectedValueOnce('boom'),
    } as unknown as Parameters<typeof fetchContractWasm>[0];
    await expect(fetchContractWasm(server, contractId, 'testnet')).rejects.toBe('boom');

    const secret = Keypair.random().secret();
    state.getLedgerEntriesMock.mockRejectedValueOnce(new Error(`failed with ${secret}`));
    await sorobanInspectCommand.parseAsync(['node', 'soroban-inspect', contractId]);
    expect(process.exitCode).toBe(1);
    const output = errorSpy.mock.calls.map((args: unknown[]) => args.join(' ')).join(' ');
    expect(output).not.toContain(secret);
  });
});
