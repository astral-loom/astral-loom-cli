import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, type FSWatcher } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  Account,
  Address,
  Keypair,
  Networks,
  SorobanDataBuilder,
  StrKey,
  nativeToScVal,
  rpc,
} from '@stellar/stellar-sdk';
import {
  LOCAL_DEFAULT_RPC_URL,
  computeWasmSha256,
  contractWatchCommand,
  formatCycleOutput,
  resolveWatchNetwork,
  runDeployCycle,
  watchContract,
  type DeployCycleResult,
} from '../contract-watch.js';

const TEST_KEYPAIR = Keypair.random();
const TEST_SECRET = TEST_KEYPAIR.secret();
const TEST_CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 7));

function makeSimSuccess() {
  return {
    id: 'sim-1',
    latestLedger: 100,
    minResourceFee: '25000',
    transactionData: new SorobanDataBuilder().setResourceFee(25000).build().toXDR('base64'),
    result: {
      auth: [],
      retval: nativeToScVal('ok'),
    },
    results: [
      {
        auth: [],
        xdr: nativeToScVal('ok').toXDR('base64'),
      },
    ],
    events: [],
  };
}

function makeMockServer(overrides: Partial<rpc.Server> = {}): rpc.Server {
  const defaultAccount = new Account(TEST_KEYPAIR.publicKey(), '1');
  const contractAddressScVal = Address.fromString(TEST_CONTRACT_ID).toScVal();

  const mock = {
    getAccount: vi.fn().mockResolvedValue(defaultAccount),
    simulateTransaction: vi.fn().mockResolvedValue(makeSimSuccess()),
    sendTransaction: vi.fn().mockResolvedValue({
      status: 'PENDING',
      hash: 'txhash123',
      latestLedger: 100,
      latestLedgerCloseTime: 1700000000,
    }),
    getTransaction: vi.fn().mockResolvedValue({
      status: rpc.Api.GetTransactionStatus.SUCCESS,
      returnValue: contractAddressScVal,
    }),
    ...overrides,
  };

  return mock as unknown as rpc.Server;
}

describe('contract-watch helpers', () => {
  it('computes deterministic SHA-256 hex digest for WASM bytes', () => {
    const hash1 = computeWasmSha256(Buffer.from('wasm-v1'));
    const hash2 = computeWasmSha256(Buffer.from('wasm-v1'));
    const hash3 = computeWasmSha256(Buffer.from('wasm-v2'));
    expect(hash1).toBe(hash2);
    expect(hash1).not.toBe(hash3);
    expect(hash1).toMatch(/^[a-f0-9]{64}$/);
  });

  describe('resolveWatchNetwork', () => {
    it('explicitly refuses mainnet and public networks', () => {
      expect(() => resolveWatchNetwork('mainnet')).toThrow(/Refusing to run contract-watch/);
      expect(() => resolveWatchNetwork('MAINNET')).toThrow(/Refusing to run contract-watch/);
      expect(() => resolveWatchNetwork('public')).toThrow(/Refusing to run contract-watch/);
    });

    it('explicitly refuses mainnet network passphrase', () => {
      expect(() => resolveWatchNetwork('local', undefined, Networks.PUBLIC)).toThrow(
        /mainnet network passphrase/,
      );
    });

    it('resolves local network with default and custom options', () => {
      const def = resolveWatchNetwork('local');
      expect(def).toEqual({
        name: 'local',
        rpcUrl: LOCAL_DEFAULT_RPC_URL,
        networkPassphrase: Networks.STANDALONE,
      });

      const custom = resolveWatchNetwork('local', 'http://127.0.0.1:9000/rpc', 'Custom Pass');
      expect(custom).toEqual({
        name: 'local',
        rpcUrl: 'http://127.0.0.1:9000/rpc',
        networkPassphrase: 'Custom Pass',
      });
    });

    it('resolves testnet and futurenet', () => {
      const testnet = resolveWatchNetwork('testnet');
      expect(testnet.name).toBe('testnet');
      expect(testnet.networkPassphrase).toBe(Networks.TESTNET);

      const futurenet = resolveWatchNetwork('futurenet', 'https://custom.rpc');
      expect(futurenet.name).toBe('futurenet');
      expect(futurenet.rpcUrl).toBe('https://custom.rpc');
    });

    it('throws on unknown network', () => {
      expect(() => resolveWatchNetwork('marsnet')).toThrow(/Unknown network/);
    });
  });

  describe('formatCycleOutput', () => {
    it('formats deploy output with smoke test success including BigInt and Uint8Array', () => {
      const output = formatCycleOutput({
        timestamp: '2026-12-19T21:00:00.000Z',
        wasmHash: 'a'.repeat(64),
        contractId: TEST_CONTRACT_ID,
        mode: 'deploy',
        uploadResourceFee: '1000',
        deployResourceFee: '2000',
        totalResourceFee: '3000',
        smokeTest: {
          method: 'hello',
          status: 'success',
          minResourceFee: '500',
          returnValue: { count: 42n, bytes: new Uint8Array([0xde, 0xad]) },
        },
      });

      expect(output).toContain('[2026-12-19T21:00:00.000Z] ✅ Contract deployed');
      expect(output).toContain('a'.repeat(64));
      expect(output).toContain(TEST_CONTRACT_ID);
      expect(output).toContain('upload=1000 stroops, deploy=2000 stroops, total=3000 stroops');
      expect(output).toContain('hello() ✅ (fee=500 stroops)');
      expect(output).toContain('"count":"42"');
      expect(output).toContain('"bytes":"dead"');
    });

    it('formats upgrade output with smoke test error', () => {
      const output = formatCycleOutput({
        timestamp: '2026-12-19T21:00:00.000Z',
        wasmHash: 'b'.repeat(64),
        contractId: TEST_CONTRACT_ID,
        mode: 'upgrade',
        uploadResourceFee: '1000',
        deployResourceFee: '1500',
        totalResourceFee: '2500',
        smokeTest: {
          method: 'ping',
          status: 'error',
          error: 'HostError: Trap',
        },
      });

      expect(output).toContain('Contract upgraded');
      expect(output).toContain('ping() ❌ HostError: Trap');
    });
  });
});

describe('runDeployCycle', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uploads, deploys a new contract, and runs a smoke-test simulation', async () => {
    const server = makeMockServer();
    const wasmBytes = Buffer.from('fake-wasm-binary');
    const wasmHash = computeWasmSha256(wasmBytes);

    const result = await runDeployCycle({
      server,
      sourceKeypair: TEST_KEYPAIR,
      networkPassphrase: Networks.TESTNET,
      wasmBytes,
      wasmHash,
      smokeMethod: 'hello',
      smokeArgs: ['string:world'],
      pollIntervalMs: 1,
      now: () => new Date('2026-12-19T21:00:00.000Z'),
    });

    expect(result.mode).toBe('deploy');
    expect(result.contractId).toBe(TEST_CONTRACT_ID);
    expect(result.wasmHash).toBe(wasmHash);
    expect(result.uploadResourceFee).toBe('25000');
    expect(result.deployResourceFee).toBe('25000');
    expect(result.totalResourceFee).toBe('50000');
    expect(result.smokeTest).toEqual({
      method: 'hello',
      status: 'success',
      minResourceFee: '25000',
      returnValue: 'ok',
    });
  });

  it('uploads and upgrades an existing contract when contractId is provided', async () => {
    const server = makeMockServer();
    const wasmBytes = Buffer.from('fake-wasm-v2');
    const wasmHash = computeWasmSha256(wasmBytes);

    const result = await runDeployCycle({
      server,
      sourceKeypair: TEST_KEYPAIR,
      networkPassphrase: Networks.TESTNET,
      wasmBytes,
      wasmHash,
      contractId: TEST_CONTRACT_ID,
      pollIntervalMs: 1,
      now: () => new Date('2026-12-19T21:00:00.000Z'),
    });

    expect(result.mode).toBe('upgrade');
    expect(result.contractId).toBe(TEST_CONTRACT_ID);
    expect(result.smokeTest).toBeUndefined();
  });

  it('records smoke test simulation error without failing the deploy cycle', async () => {
    const baseServer = makeMockServer();
    const okSim = makeSimSuccess();
    const simMock = vi
      .fn()
      .mockResolvedValueOnce(okSim) // upload
      .mockResolvedValueOnce(okSim) // upgrade
      .mockResolvedValueOnce({ id: 'sim-err', latestLedger: 100, error: 'Method not found' }); // smoke
    baseServer.simulateTransaction = simMock as unknown as rpc.Server['simulateTransaction'];

    const result = await runDeployCycle({
      server: baseServer,
      sourceKeypair: TEST_KEYPAIR,
      networkPassphrase: Networks.TESTNET,
      wasmBytes: Buffer.from('wasm'),
      wasmHash: computeWasmSha256(Buffer.from('wasm')),
      contractId: TEST_CONTRACT_ID,
      smokeMethod: 'missing_fn',
      pollIntervalMs: 1,
      now: () => new Date('2026-12-19T21:00:00.000Z'),
    });

    expect(result.smokeTest).toEqual({
      method: 'missing_fn',
      status: 'error',
      error: 'Method not found',
    });
  });

  it('throws when upload simulation fails', async () => {
    const server = makeMockServer({
      simulateTransaction: vi.fn().mockResolvedValue({
        id: 'sim-err',
        latestLedger: 100,
        error: 'Bad WASM',
      }),
    });

    await expect(
      runDeployCycle({
        server,
        sourceKeypair: TEST_KEYPAIR,
        networkPassphrase: Networks.TESTNET,
        wasmBytes: Buffer.from('bad'),
        wasmHash: computeWasmSha256(Buffer.from('bad')),
        pollIntervalMs: 1,
        now: () => new Date(),
      }),
    ).rejects.toThrow(/Simulation failed: Bad WASM/);
  });

  it('throws when sendTransaction returns ERROR', async () => {
    const server = makeMockServer({
      sendTransaction: vi.fn().mockResolvedValue({
        status: 'ERROR',
        hash: 'errhash',
      }),
    });

    await expect(
      runDeployCycle({
        server,
        sourceKeypair: TEST_KEYPAIR,
        networkPassphrase: Networks.TESTNET,
        wasmBytes: Buffer.from('wasm'),
        wasmHash: computeWasmSha256(Buffer.from('wasm')),
        pollIntervalMs: 1,
        now: () => new Date(),
      }),
    ).rejects.toThrow(/Transaction submission failed/);
  });

  it('throws when transaction fails on-chain after polling', async () => {
    const server = makeMockServer({
      getTransaction: vi
        .fn()
        .mockResolvedValueOnce({ status: rpc.Api.GetTransactionStatus.NOT_FOUND })
        .mockResolvedValueOnce({ status: rpc.Api.GetTransactionStatus.FAILED }),
    });

    await expect(
      runDeployCycle({
        server,
        sourceKeypair: TEST_KEYPAIR,
        networkPassphrase: Networks.TESTNET,
        wasmBytes: Buffer.from('wasm'),
        wasmHash: computeWasmSha256(Buffer.from('wasm')),
        pollIntervalMs: 1,
        now: () => new Date(),
      }),
    ).rejects.toThrow(/failed on-chain/);
  });
});

describe('watchContract', () => {
  let tempDir: string;
  let wasmPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'loom-watch-test-'));
    wasmPath = join(tempDir, 'contract.wasm');
    writeFileSync(wasmPath, Buffer.from('initial-wasm'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('refuses mainnet, invalid secret, invalid contract ID, and missing file', async () => {
    await expect(
      watchContract({
        wasmPath,
        network: 'mainnet',
        sourceSecret: TEST_SECRET,
        debounceMs: 10,
      }),
    ).rejects.toThrow(/Refusing to run contract-watch/);

    await expect(
      watchContract({
        wasmPath,
        network: 'testnet',
        sourceSecret: 'INVALID_SECRET',
        debounceMs: 10,
      }),
    ).rejects.toThrow(/Invalid source secret key/);

    await expect(
      watchContract({
        wasmPath,
        network: 'testnet',
        sourceSecret: TEST_SECRET,
        contractId: 'NOT_A_CONTRACT',
        debounceMs: 10,
      }),
    ).rejects.toThrow(/Invalid Soroban contract ID/);

    await expect(
      watchContract({
        wasmPath: join(tempDir, 'does-not-exist.wasm'),
        network: 'testnet',
        sourceSecret: TEST_SECRET,
        debounceMs: 10,
      }),
    ).rejects.toThrow(/WASM file not found/);
  });

  it('debounces rapid writes, skips unchanged SHA-256 rebuilds, and cleans up on abort', async () => {
    const server = makeMockServer();
    const controller = new AbortController();
    const cycles: DeployCycleResult[] = [];
    const closeSpy = vi.fn();
    let watchListener: ((eventType: string, filename: string | null) => void) | undefined;

    const fakeWatch = vi.fn((_path: unknown, listener: unknown) => {
      watchListener = listener as (eventType: string, filename: string | null) => void;
      return { close: closeSpy } as unknown as FSWatcher;
    });

    const watchPromise = watchContract({
      wasmPath,
      network: 'local',
      sourceSecret: TEST_SECRET,
      debounceMs: 40,
      pollIntervalMs: 1,
      signal: controller.signal,
      watchFn: fakeWatch as unknown as typeof import('fs').watch,
      createServer: () => server,
      onCycle: (res) => cycles.push(res),
    });

    // Wait for initial cycle to finish and watcher to be registered
    await vi.waitFor(() => {
      expect(cycles).toHaveLength(1);
      expect(watchListener).toBeDefined();
    });

    // Trigger rapid writes with the SAME content -> should debounce and skip unchanged SHA-256
    writeFileSync(wasmPath, Buffer.from('initial-wasm'));
    watchListener!('change', 'contract.wasm');
    watchListener!('change', 'contract.wasm');
    watchListener!('change', 'contract.wasm');

    await new Promise((r) => setTimeout(r, 80));
    expect(cycles).toHaveLength(1);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('WASM unchanged'));

    // Trigger rapid writes with NEW content -> should debounce into exactly 1 new deploy cycle
    writeFileSync(wasmPath, Buffer.from('updated-wasm-v2'));
    watchListener!('change', 'contract.wasm');
    watchListener!('change', 'contract.wasm');
    watchListener!('change', 'contract.wasm');

    await vi.waitFor(() => {
      expect(cycles).toHaveLength(2);
    });
    expect(cycles[1].wasmHash).toBe(computeWasmSha256(Buffer.from('updated-wasm-v2')));

    // Abort and verify fs.watch handle is closed cleanly
    controller.abort();
    await watchPromise;
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('cleans up fs.watch handle cleanly on SIGINT', async () => {
    const server = makeMockServer();
    const closeSpy = vi.fn();
    let watchRegistered = false;

    const fakeWatch = vi.fn(() => {
      watchRegistered = true;
      return { close: closeSpy } as unknown as FSWatcher;
    });

    const watchPromise = watchContract({
      wasmPath,
      network: 'testnet',
      sourceSecret: TEST_SECRET,
      debounceMs: 50,
      pollIntervalMs: 1,
      watchFn: fakeWatch as unknown as typeof import('fs').watch,
      createServer: () => server,
    });

    await vi.waitFor(() => {
      expect(watchRegistered).toBe(true);
    });

    process.emit('SIGINT');
    await watchPromise;
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});

describe('contractWatchCommand CLI', () => {
  beforeEach(() => {
    process.exitCode = undefined;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('refuses --network mainnet via CLI and sets exitCode 1', async () => {
    await contractWatchCommand.parseAsync([
      'node',
      'contract-watch',
      'dummy.wasm',
      '--network',
      'mainnet',
      '--source',
      TEST_SECRET,
    ]);
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('Refusing to run contract-watch'),
    );
  });

  it('rejects invalid --debounce-ms', async () => {
    await contractWatchCommand.parseAsync([
      'node',
      'contract-watch',
      'dummy.wasm',
      '--debounce-ms',
      '-5',
      '--source',
      TEST_SECRET,
    ]);
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith('❌ --debounce-ms must be a non-negative integer.');
  });

  it('rejects missing source secret key', async () => {
    const prev = process.env.LOOM_SECRET_KEY;
    delete process.env.LOOM_SECRET_KEY;
    try {
      await contractWatchCommand.parseAsync(['node', 'contract-watch', 'dummy.wasm']);
      expect(process.exitCode).toBe(1);
      expect(console.error).toHaveBeenCalledWith(
        '❌ Missing source secret key. Pass --source <secret> or set LOOM_SECRET_KEY.',
      );
    } finally {
      if (prev !== undefined) {
        process.env.LOOM_SECRET_KEY = prev;
      }
    }
  });
});
