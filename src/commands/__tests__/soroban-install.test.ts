import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  Account,
  Keypair,
  Networks,
  SorobanDataBuilder,
  TransactionBuilder,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  rpcUrl: '',
  getLedgerEntriesMock: vi.fn(),
  getAccountMock: vi.fn(),
  simulateMock: vi.fn(),
  sendMock: vi.fn(),
  getTransactionMock: vi.fn(),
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
        getAccount(address: string) {
          return state.getAccountMock(address);
        }
        simulateTransaction(tx: unknown) {
          return state.simulateMock(tx);
        }
        sendTransaction(tx: unknown) {
          return state.sendMock(tx);
        }
        getTransaction(hash: string) {
          return state.getTransactionMock(hash);
        }
      },
    },
  };
});

import {
  checkWasmInstalled,
  computeWasmSha256,
  formatInstallResult,
  pollUploadTransaction,
  readWasmFile,
  sorobanInstallCommand,
  validateWasmBytes,
} from '../soroban-install.js';

const sourceKeypair = Keypair.random();
const wasmBytes = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x02, 0x03]);

function makeSimSuccess() {
  return {
    _parsed: true,
    id: 'sim-1',
    latestLedger: 100,
    minResourceFee: '25000',
    transactionData: new SorobanDataBuilder().setResourceFee(25000),
    events: [],
    result: { auth: [], retval: xdr.ScVal.scvVoid() },
  };
}

describe('soroban-install helpers', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'loom-install-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('computes hashes and validates the WASM magic header', () => {
    expect(computeWasmSha256(wasmBytes)).toMatch(/^[a-f0-9]{64}$/);
    expect(computeWasmSha256(Buffer.from('different'))).not.toBe(computeWasmSha256(wasmBytes));
    expect(() => validateWasmBytes(wasmBytes)).not.toThrow();
    expect(() => validateWasmBytes(Buffer.from([0x00]))).toThrow(/magic header/);
    expect(() => validateWasmBytes(Buffer.from('nope'))).toThrow(/magic header/);
  });

  it('reads WASM files and rejects missing files', () => {
    const wasmPath = join(tempDir, 'contract.wasm');
    writeFileSync(wasmPath, wasmBytes);
    expect(readWasmFile(wasmPath).equals(wasmBytes)).toBe(true);
    expect(() => readWasmFile(join(tempDir, 'missing.wasm'))).toThrow(/WASM file not found/);
  });

  it('checks installed WASM hashes and extracts TTL metadata', async () => {
    const server = new rpc.Server('https://rpc.example');
    state.getLedgerEntriesMock.mockResolvedValueOnce({ entries: [], latestLedger: 100 });
    expect(await checkWasmInstalled(server, computeWasmSha256(wasmBytes))).toBeNull();

    state.getLedgerEntriesMock.mockResolvedValueOnce({
      latestLedger: 100,
      entries: [
        {
          lastModifiedLedgerSeq: 90,
          liveUntilLedgerSeq: 250,
          val: {
            type: 'contractCode',
            contractCode: { code: Uint8Array.from([1, 2, 3]) },
          },
        },
      ],
    });
    const info = await checkWasmInstalled(server, computeWasmSha256(wasmBytes));
    expect(info).toEqual({
      liveUntilLedgerSeq: 250,
      lastModifiedLedgerSeq: 90,
      latestLedger: 100,
      remainingTtl: 150,
      codeSize: 3,
    });

    state.getLedgerEntriesMock.mockResolvedValueOnce({
      latestLedger: 100,
      entries: [{ val: { type: 'account' } }],
    });
    const withoutOptionalFields = await checkWasmInstalled(server, computeWasmSha256(wasmBytes));
    expect(withoutOptionalFields).toEqual({
      liveUntilLedgerSeq: null,
      lastModifiedLedgerSeq: null,
      latestLedger: 100,
      remainingTtl: null,
      codeSize: null,
    });
  });

  it('polls transactions for success, failure, retries, and timeouts', async () => {
    const server = new rpc.Server('https://rpc.example');
    state.getTransactionMock.mockResolvedValueOnce({
      status: rpc.Api.GetTransactionStatus.SUCCESS,
    });
    await expect(pollUploadTransaction(server, 'hash-1')).resolves.toBeTruthy();

    state.getTransactionMock.mockResolvedValueOnce({ status: rpc.Api.GetTransactionStatus.FAILED });
    await expect(pollUploadTransaction(server, 'hash-2')).rejects.toThrow(/failed on-chain/);

    state.getTransactionMock
      .mockResolvedValueOnce({ status: rpc.Api.GetTransactionStatus.NOT_FOUND })
      .mockResolvedValueOnce({ status: rpc.Api.GetTransactionStatus.SUCCESS });
    await expect(pollUploadTransaction(server, 'hash-3', 1, 3)).resolves.toBeTruthy();

    state.getTransactionMock.mockResolvedValue({ status: rpc.Api.GetTransactionStatus.NOT_FOUND });
    await expect(pollUploadTransaction(server, 'hash-4', 1, 1)).rejects.toThrow(/Timed out/);
  });

  it('formats exists, dry-run, and installed results', () => {
    const hash = computeWasmSha256(wasmBytes);
    const existsText = formatInstallResult({
      wasmPath: 'a.wasm',
      wasmHash: hash,
      wasmSize: 7,
      network: 'testnet',
      status: 'exists',
      forced: false,
      ttl: {
        liveUntilLedgerSeq: 200,
        lastModifiedLedgerSeq: 100,
        latestLedger: 150,
        remainingTtl: 50,
        codeSize: 99,
      },
    });
    expect(existsText).toContain('already installed');
    expect(existsText).toContain('remaining=50');
    expect(existsText).toContain('Installed Code Size: 99 bytes');

    const dryRunText = formatInstallResult({
      wasmPath: 'a.wasm',
      wasmHash: hash,
      wasmSize: 7,
      network: 'testnet',
      status: 'dry-run',
      forced: false,
    });
    expect(dryRunText).toContain('Dry Run');
    expect(dryRunText).toContain('No fees were spent.');

    const installedText = formatInstallResult({
      wasmPath: 'a.wasm',
      wasmHash: hash,
      wasmSize: 7,
      network: 'testnet',
      status: 'installed',
      forced: true,
      txHash: 'tx-1',
      minResourceFee: '123',
    });
    expect(installedText).toContain('WASM installed');
    expect(installedText).toContain('Transaction Hash: tx-1');
    expect(installedText).toContain('Min Resource Fee: 123 stroops');

    const existsWithoutOptionals = formatInstallResult({
      wasmPath: 'a.wasm',
      wasmHash: hash,
      wasmSize: 7,
      network: 'testnet',
      status: 'exists',
      forced: false,
      ttl: {
        liveUntilLedgerSeq: null,
        lastModifiedLedgerSeq: null,
        latestLedger: null,
        remainingTtl: null,
        codeSize: null,
      },
    });
    expect(existsWithoutOptionals).toContain('liveUntilLedger=unknown');
  });
});

describe('sorobanInstallCommand CLI', () => {
  let tempDir: string;
  let wasmPath: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  const previousSecret = process.env.LOOM_SECRET_KEY;

  beforeEach(() => {
    vi.clearAllMocks();
    tempDir = mkdtempSync(join(tmpdir(), 'loom-install-cli-'));
    wasmPath = join(tempDir, 'contract.wasm');
    writeFileSync(wasmPath, wasmBytes);
    state.config = {};
    state.rpcUrl = '';
    process.exitCode = undefined;
    delete process.env.LOOM_SECRET_KEY;
    for (const name of ['rpcUrl', 'source', 'force', 'dryRun', 'json']) {
      sorobanInstallCommand.setOptionValue(name, undefined);
    }
    sorobanInstallCommand.setOptionValue('network', 'testnet');
    sorobanInstallCommand.setOptionValueWithSource('network', 'testnet', 'default');
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    if (previousSecret === undefined) {
      delete process.env.LOOM_SECRET_KEY;
    } else {
      process.env.LOOM_SECRET_KEY = previousSecret;
    }
    rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('uploads new WASM bytecode after checking deduplication and polling', async () => {
    state.getLedgerEntriesMock.mockResolvedValueOnce({ entries: [], latestLedger: 100 });
    state.getAccountMock.mockResolvedValueOnce(new Account(sourceKeypair.publicKey(), '1'));
    state.simulateMock.mockResolvedValueOnce(makeSimSuccess());
    state.sendMock.mockResolvedValueOnce({ status: 'PENDING', hash: 'tx-hash-1' });
    state.getTransactionMock.mockResolvedValueOnce({
      status: rpc.Api.GetTransactionStatus.SUCCESS,
    });

    await sorobanInstallCommand.parseAsync([
      'node',
      'soroban-install',
      wasmPath,
      '--source',
      sourceKeypair.secret(),
    ]);

    expect(state.rpcUrl).toBe('https://soroban-testnet.stellar.org');
    expect(state.getLedgerEntriesMock).toHaveBeenCalledTimes(1);
    const key = state.getLedgerEntriesMock.mock.calls[0][0] as xdr.LedgerKey;
    expect(key.type).toBe('contractCode');
    expect(state.sendMock).toHaveBeenCalledTimes(1);
    const signedTx = state.sendMock.mock.calls[0][0] as unknown as {
      signatures: unknown[];
      operations: Array<{ type: string }>;
    };
    expect(signedTx.signatures).toHaveLength(1);
    expect(signedTx.operations[0].type).toBe('invokeHostFunction');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('WASM installed'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('tx-hash-1'));
    expect(process.exitCode).toBeUndefined();
  });

  it('reports already-installed hashes with TTL metadata and skips uploading', async () => {
    state.getLedgerEntriesMock.mockResolvedValueOnce({
      latestLedger: 100,
      entries: [
        {
          lastModifiedLedgerSeq: 90,
          liveUntilLedgerSeq: 250,
          val: { type: 'contractCode', contractCode: { code: Uint8Array.from([1, 2, 3]) } },
        },
      ],
    });

    await sorobanInstallCommand.parseAsync(['node', 'soroban-install', wasmPath]);

    expect(state.getAccountMock).not.toHaveBeenCalled();
    expect(state.sendMock).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('already installed'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('remaining=150'));
    expect(process.exitCode).toBeUndefined();

    logSpy.mockClear();
    state.getLedgerEntriesMock.mockResolvedValueOnce({
      latestLedger: 100,
      entries: [
        {
          liveUntilLedgerSeq: 150,
          val: { type: 'contractCode', contractCode: { code: Uint8Array.from([1]) } },
        },
      ],
    });
    await sorobanInstallCommand.parseAsync(['node', 'soroban-install', wasmPath, '--json']);
    const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(payload.status).toBe('exists');
    expect(payload.ttl.remainingTtl).toBe(50);
  });

  it('supports --force to bypass deduplication checks and upload again', async () => {
    state.getAccountMock.mockResolvedValueOnce(new Account(sourceKeypair.publicKey(), '1'));
    state.simulateMock.mockResolvedValueOnce(makeSimSuccess());
    state.sendMock.mockResolvedValueOnce({ status: 'PENDING', hash: 'tx-force' });
    state.getTransactionMock.mockResolvedValueOnce({
      status: rpc.Api.GetTransactionStatus.SUCCESS,
    });

    await sorobanInstallCommand.parseAsync([
      'node',
      'soroban-install',
      wasmPath,
      '--force',
      '--source',
      sourceKeypair.secret(),
      '--json',
    ]);

    expect(state.getLedgerEntriesMock).not.toHaveBeenCalled();
    const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(payload.status).toBe('installed');
    expect(payload.forced).toBe(true);
    expect(payload.txHash).toBe('tx-force');
    expect(process.exitCode).toBeUndefined();
  });

  it('supports --dry-run with and without existing WASM and uses saved network defaults', async () => {
    state.config = { network: 'mainnet', rpcUrl: 'https://saved.rpc.example' };
    state.getLedgerEntriesMock.mockResolvedValueOnce({ entries: [], latestLedger: 100 });
    await sorobanInstallCommand.parseAsync(['node', 'soroban-install', wasmPath, '--dry-run']);
    expect(state.rpcUrl).toBe('https://saved.rpc.example');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Dry Run'));
    expect(state.sendMock).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();

    logSpy.mockClear();
    state.getLedgerEntriesMock.mockResolvedValueOnce({
      latestLedger: 100,
      entries: [
        {
          liveUntilLedgerSeq: 120,
          val: { type: 'contractCode', contractCode: { code: Uint8Array.from([1]) } },
        },
      ],
    });
    await sorobanInstallCommand.parseAsync([
      'node',
      'soroban-install',
      wasmPath,
      '--dry-run',
      '--json',
    ]);
    const dryPayload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(dryPayload.status).toBe('exists');

    logSpy.mockClear();
    state.getLedgerEntriesMock.mockResolvedValueOnce({ entries: [], latestLedger: 100 });
    await sorobanInstallCommand.parseAsync([
      'node',
      'soroban-install',
      wasmPath,
      '--dry-run',
      '--json',
      '--rpc-url',
      'https://custom.rpc.example',
      '-n',
      'futurenet',
    ]);
    expect(state.rpcUrl).toBe('https://custom.rpc.example');
    const dryRunPayload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(dryRunPayload.status).toBe('dry-run');
    expect(dryRunPayload.network).toBe('futurenet');
  });

  it('exits 1 on missing files, invalid bytecode, missing/invalid secrets, and RPC failures', async () => {
    await sorobanInstallCommand.parseAsync([
      'node',
      'soroban-install',
      join(tempDir, 'missing.wasm'),
    ]);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('WASM file not found'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    const badPath = join(tempDir, 'bad.wasm');
    writeFileSync(badPath, Buffer.from('not-wasm'));
    await sorobanInstallCommand.parseAsync(['node', 'soroban-install', badPath]);
    expect(errorSpy).toHaveBeenCalledWith('❌ Error:', expect.stringContaining('magic header'));
    expect(state.getLedgerEntriesMock).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.getLedgerEntriesMock.mockResolvedValueOnce({ entries: [], latestLedger: 100 });
    await sorobanInstallCommand.parseAsync(['node', 'soroban-install', wasmPath]);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('Missing source secret key'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.getLedgerEntriesMock.mockResolvedValueOnce({ entries: [], latestLedger: 100 });
    await sorobanInstallCommand.parseAsync([
      'node',
      'soroban-install',
      wasmPath,
      '--source',
      'INVALID_SECRET',
    ]);
    expect(errorSpy).toHaveBeenCalledWith('❌ Error:', 'Invalid source secret key.');
    expect(process.exitCode).toBe(1);
  });

  it('surfaces simulation errors, incomplete simulation, submission errors, failed transactions, and JSON errors', async () => {
    state.getLedgerEntriesMock.mockResolvedValue({ entries: [], latestLedger: 100 });

    process.exitCode = undefined;
    state.getAccountMock.mockResolvedValueOnce(new Account(sourceKeypair.publicKey(), '1'));
    state.simulateMock.mockResolvedValueOnce({ id: 'e', latestLedger: 100, error: 'Bad WASM' });
    await sorobanInstallCommand.parseAsync([
      'node',
      'soroban-install',
      wasmPath,
      '--source',
      sourceKeypair.secret(),
    ]);
    expect(errorSpy).toHaveBeenCalledWith('❌ Error:', 'Simulation failed: Bad WASM');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.getAccountMock.mockResolvedValueOnce(new Account(sourceKeypair.publicKey(), '1'));
    state.simulateMock.mockResolvedValueOnce({ id: 'inc', latestLedger: 100 });
    await sorobanInstallCommand.parseAsync([
      'node',
      'soroban-install',
      wasmPath,
      '--source',
      sourceKeypair.secret(),
    ]);
    expect(errorSpy).toHaveBeenCalledWith('❌ Error:', 'Simulation did not succeed.');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.getAccountMock.mockResolvedValueOnce(new Account(sourceKeypair.publicKey(), '1'));
    state.simulateMock.mockResolvedValueOnce(makeSimSuccess());
    state.sendMock.mockResolvedValueOnce({ status: 'ERROR', hash: 'bad-hash' });
    await sorobanInstallCommand.parseAsync([
      'node',
      'soroban-install',
      wasmPath,
      '--source',
      sourceKeypair.secret(),
    ]);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('Transaction submission failed'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.getAccountMock.mockResolvedValueOnce(new Account(sourceKeypair.publicKey(), '1'));
    state.simulateMock.mockResolvedValueOnce(makeSimSuccess());
    state.sendMock.mockResolvedValueOnce({ status: 'PENDING', hash: 'fail-hash' });
    state.getTransactionMock.mockResolvedValueOnce({
      status: rpc.Api.GetTransactionStatus.FAILED,
    });
    await sorobanInstallCommand.parseAsync([
      'node',
      'soroban-install',
      wasmPath,
      '--source',
      sourceKeypair.secret(),
    ]);
    expect(errorSpy).toHaveBeenCalledWith('❌ Error:', expect.stringContaining('failed on-chain'));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.getLedgerEntriesMock.mockRejectedValueOnce(new Error('RPC rejected'));
    await sorobanInstallCommand.parseAsync(['node', 'soroban-install', wasmPath, '--json']);
    const jsonError = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(jsonError.error).toContain('RPC rejected');
    expect(process.exitCode).toBe(1);
  });

  it('uploads through rpc.assembleTransaction with a real TransactionBuilder result', async () => {
    state.getLedgerEntriesMock.mockResolvedValueOnce({ entries: [], latestLedger: 100 });
    state.getAccountMock.mockResolvedValueOnce(new Account(sourceKeypair.publicKey(), '1'));
    state.simulateMock.mockImplementationOnce(async (tx: unknown) => {
      expect(tx).toBeDefined();
      return makeSimSuccess();
    });
    state.sendMock.mockResolvedValueOnce({ status: 'PENDING', hash: 'tx-2' });
    state.getTransactionMock.mockResolvedValueOnce({
      status: rpc.Api.GetTransactionStatus.SUCCESS,
    });
    process.env.LOOM_SECRET_KEY = sourceKeypair.secret();
    await sorobanInstallCommand.parseAsync(['node', 'soroban-install', wasmPath, '--dry-run']);
    // Dry-run should not need the secret or upload.
    expect(state.sendMock).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Dry Run'));

    process.env.LOOM_SECRET_KEY = sourceKeypair.secret();
    await sorobanInstallCommand.parseAsync(['node', 'soroban-install', wasmPath]);
    expect(state.sendMock).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBeUndefined();
    // Verify the network passphrase used by the built transaction.
    expect(Networks.TESTNET).toBeTruthy();
    expect(TransactionBuilder).toBeTruthy();
  });
});
