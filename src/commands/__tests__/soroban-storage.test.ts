import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  Address,
  Keypair,
  StrKey,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';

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
  STORAGE_DURABILITIES,
  buildContractDataKey,
  describeUnavailableEntry,
  formatStorageSummary,
  normalizeStorageEntry,
  parseDurability,
  resolveStorageKey,
  sorobanStorageCommand,
} from '../soroban-storage.js';

const contractId = StrKey.encodeContract(Buffer.alloc(32, 7));
function dataKey(key: xdr.LedgerKey): xdr.LedgerKeyContractData {
  if (key.type !== 'contractData') {
    throw new Error(`expected a contractData key, got ${key.type}`);
  }
  return key.contractData;
}

const holder = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey();
const wasmHash = Buffer.alloc(32, 0xab);

function contractDataEntry(
  key: xdr.ScVal,
  val: xdr.ScVal,
  durability = xdr.ContractDataDurability.persistent,
): xdr.LedgerEntryData {
  return xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: new Address(contractId).toScAddress(),
      key,
      durability,
      val,
    }),
  );
}

function instanceValue(
  storage: xdr.ScMapEntry[] | null,
  executable: xdr.ContractExecutable = xdr.ContractExecutable.contractExecutableWasm(wasmHash),
): xdr.ScVal {
  return xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({ executable, storage }));
}

function response(
  entries: Partial<rpc.Api.LedgerEntryResult>[],
  latestLedger = 1000,
): rpc.Api.GetLedgerEntriesResponse {
  return {
    latestLedger,
    entries: entries.map((entry) => ({
      key: xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: new Address(contractId).toScAddress(),
          key: xdr.ScVal.scvLedgerKeyContractInstance(),
          durability: xdr.ContractDataDurability.persistent,
        }),
      ),
      val: entry.val as xdr.LedgerEntryData,
      ...(entry.lastModifiedLedgerSeq !== undefined
        ? { lastModifiedLedgerSeq: entry.lastModifiedLedgerSeq }
        : {}),
      ...(entry.liveUntilLedgerSeq !== undefined
        ? { liveUntilLedgerSeq: entry.liveUntilLedgerSeq }
        : {}),
    })),
  };
}

const balanceKey = xdr.ScVal.scvVec([
  xdr.ScVal.scvSymbol('Balance'),
  new Address(holder).toScVal(),
]);

function persistentBalance(liveUntil = 5000): rpc.Api.GetLedgerEntriesResponse {
  return response([
    {
      val: contractDataEntry(balanceKey, nativeToScVal(12345678901234567890n, { type: 'i128' })),
      lastModifiedLedgerSeq: 900,
      liveUntilLedgerSeq: liveUntil,
    },
  ]);
}

function instanceResponse(): rpc.Api.GetLedgerEntriesResponse {
  return response([
    {
      val: contractDataEntry(
        xdr.ScVal.scvLedgerKeyContractInstance(),
        instanceValue([
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol('Admin'),
            val: new Address(holder).toScVal(),
          }),
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol('Supply'),
            val: nativeToScVal(99999999999999999999n, { type: 'u128' }),
          }),
        ]),
      ),
      lastModifiedLedgerSeq: 800,
      liveUntilLedgerSeq: 2000,
    },
  ]);
}

function resetCommand(): void {
  for (const name of ['contract', 'durability', 'key', 'rpcUrl', 'rawXdr', 'json']) {
    sorobanStorageCommand.setOptionValue(name, undefined);
  }
  sorobanStorageCommand.setOptionValueWithSource('network', 'testnet', 'default');
}

function run(...args: string[]): Promise<unknown> {
  resetCommand();
  return sorobanStorageCommand.parseAsync(['node', 'soroban-storage', ...args]);
}

describe('soroban-storage helpers', () => {
  it('parses durabilities case-insensitively and rejects unknown values', () => {
    expect(STORAGE_DURABILITIES).toEqual(['instance', 'persistent', 'temporary']);
    expect(parseDurability('Persistent')).toBe('persistent');
    expect(parseDurability('temporary')).toBe('temporary');
    expect(() => parseDurability('forever')).toThrow(
      '--durability must be one of instance, persistent, temporary, got "forever"',
    );
  });

  it('resolves the storage key for each durability', () => {
    expect(resolveStorageKey('instance', undefined).type).toBe('scvLedgerKeyContractInstance');
    expect(() => resolveStorageKey('instance', 'symbol:Admin')).toThrow('--key is not used');
    expect(() => resolveStorageKey('persistent', undefined)).toThrow(
      '--key is required with --durability persistent',
    );
    expect(scValToNative(resolveStorageKey('temporary', 'symbol:Nonce'))).toBe('Nonce');
    expect(scValToNative(resolveStorageKey('persistent', 'u32:7'))).toBe(7);
  });

  it('builds contractData ledger keys with the right durability', () => {
    const instance = buildContractDataKey(
      contractId,
      xdr.ScVal.scvLedgerKeyContractInstance(),
      'instance',
    );
    expect(dataKey(instance).durability.name).toBe('persistent');
    expect(dataKey(instance).key.type).toBe('scvLedgerKeyContractInstance');
    const temporary = buildContractDataKey(contractId, xdr.ScVal.scvSymbol('t'), 'temporary');
    expect(dataKey(temporary).durability.name).toBe('temporary');
    expect(Address.fromScAddress(dataKey(temporary).contract).toString()).toBe(contractId);
  });

  it('normalizes a live persistent entry with TTL, size and BigInt values', () => {
    const result = normalizeStorageEntry(
      persistentBalance(),
      contractId,
      'persistent',
      balanceKey,
      'testnet',
      false,
    );
    expect(result.status).toBe('live');
    expect(result.key).toEqual(['Balance', holder]);
    expect(result.value).toBe(12345678901234567890n);
    expect(result.liveUntilLedgerSeq).toBe(5000);
    expect(result.remainingLedgers).toBe(4000);
    expect(result.lastModifiedLedgerSeq).toBe(900);
    expect(result.sizeBytes).toBe(persistentBalance().entries[0].val.toXDR().length);
    expect(result.instance).toBeNull();
    expect(result.keyXdr).toBeUndefined();

    const summary = formatStorageSummary(result);
    expect(summary).toContain('✅ persistent storage entry');
    expect(summary).toContain(`Key: ["Balance","${holder}"]`);
    expect(summary).toContain(
      'Live until ledger: 5000 (4000 ledgers remaining, latest ledger 1000)',
    );
    expect(summary).toContain('Last modified ledger: 900');
    expect(summary).toContain('Value: 12345678901234567890');
  });

  it('decodes instance storage maps and the executable', () => {
    const result = normalizeStorageEntry(
      instanceResponse(),
      contractId,
      'instance',
      xdr.ScVal.scvLedgerKeyContractInstance(),
      'testnet',
      true,
    );
    expect(result.key).toBe('LedgerKeyContractInstance');
    expect(result.value).toBeNull();
    expect(result.instance?.executable).toEqual({
      type: 'wasm',
      wasmHash: wasmHash.toString('hex'),
    });
    expect(result.instance?.storage).toEqual([
      { key: 'Admin', value: holder },
      { key: 'Supply', value: 99999999999999999999n },
    ]);
    expect(result.keyXdr).toBe(
      buildContractDataKey(contractId, xdr.ScVal.scvLedgerKeyContractInstance(), 'instance').toXDR(
        'base64',
      ),
    );
    expect(result.entryXdr).toBe(instanceResponse().entries[0].val.toXDR('base64'));
    const summary = formatStorageSummary(result);
    expect(summary).toContain(`Executable: wasm ${wasmHash.toString('hex')}`);
    expect(summary).toContain('Instance storage: 2 entr(ies)');
    expect(summary).toContain(`  Admin => ${holder}`);
    expect(summary).toContain('  Supply => 99999999999999999999');
    expect(summary).not.toContain('Key:');
  });

  it('handles a Stellar Asset instance with no storage and unknown TTL fields', () => {
    const result = normalizeStorageEntry(
      response([
        {
          val: contractDataEntry(
            xdr.ScVal.scvLedgerKeyContractInstance(),
            instanceValue(null, xdr.ContractExecutable.contractExecutableStellarAsset()),
          ),
        },
      ]),
      contractId,
      'instance',
      xdr.ScVal.scvLedgerKeyContractInstance(),
      'mainnet',
      false,
    );
    expect(result.status).toBe('live');
    expect(result.instance).toEqual({ executable: { type: 'stellarAsset' }, storage: [] });
    expect(result.liveUntilLedgerSeq).toBeNull();
    expect(result.remainingLedgers).toBeNull();
    expect(result.lastModifiedLedgerSeq).toBeNull();
    const summary = formatStorageSummary(result);
    expect(summary).toContain('Live until ledger: unknown (unknown ledgers remaining');
    expect(summary).toContain('Executable: Stellar Asset Contract');
    expect(summary).not.toContain('Last modified ledger');
  });

  it('formats bytes, string and object values inline', () => {
    const base = normalizeStorageEntry(
      persistentBalance(),
      contractId,
      'persistent',
      balanceKey,
      'testnet',
      false,
    );
    expect(formatStorageSummary({ ...base, value: new Uint8Array([0xde, 0xad]) })).toContain(
      'Value: 0xdead',
    );
    expect(formatStorageSummary({ ...base, value: 'hello' })).toContain('Value: hello');
    expect(formatStorageSummary({ ...base, value: { a: 1n } })).toContain('Value: {"a":"1"}');
  });

  it('reports missing and expired entries per durability', () => {
    const missing = (durability: 'instance' | 'persistent' | 'temporary') =>
      normalizeStorageEntry(
        response([]),
        contractId,
        durability,
        durability === 'instance'
          ? xdr.ScVal.scvLedgerKeyContractInstance()
          : xdr.ScVal.scvSymbol('Nonce'),
        'testnet',
        true,
      );
    const missingTemp = missing('temporary');
    expect(missingTemp.status).toBe('missing');
    expect(missingTemp.entryXdr).toBeNull();
    expect(missingTemp.sizeBytes).toBeNull();
    expect(describeUnavailableEntry(missingTemp)).toContain('expired and was evicted');
    expect(formatStorageSummary(missingTemp)).toContain('temporary key Nonce');
    expect(describeUnavailableEntry(missing('persistent'))).toContain('archived after expiring');
    expect(describeUnavailableEntry(missing('instance'))).toContain(
      `Contract instance for ${contractId} does not exist on testnet`,
    );

    const expiredPersistent = normalizeStorageEntry(
      persistentBalance(999),
      contractId,
      'persistent',
      balanceKey,
      'testnet',
      false,
    );
    expect(expiredPersistent.status).toBe('expired');
    expect(expiredPersistent.remainingLedgers).toBe(0);
    expect(describeUnavailableEntry(expiredPersistent)).toContain(
      'expired at ledger 999 (latest ledger 1000) on testnet. Restore it',
    );
    const expiredTemp = normalizeStorageEntry(
      response([
        {
          val: contractDataEntry(
            xdr.ScVal.scvSymbol('Nonce'),
            xdr.ScVal.scvU32(1),
            xdr.ContractDataDurability.temporary,
          ),
          liveUntilLedgerSeq: 10,
        },
      ]),
      contractId,
      'temporary',
      xdr.ScVal.scvSymbol('Nonce'),
      'testnet',
      false,
    );
    expect(describeUnavailableEntry(expiredTemp)).toContain('cannot be restored');
  });

  it('rejects ledger entries that are not contract data', () => {
    const accountEntry = xdr.LedgerEntryData.account(
      new xdr.AccountEntry({
        accountId: xdr.PublicKey.publicKeyTypeEd25519(Buffer.alloc(32, 3)),
        balance: 1n,
        seqNum: 1n,
        numSubEntries: 0,
        inflationDest: null,
        flags: 0,
        homeDomain: '',
        thresholds: Buffer.alloc(4),
        signers: [],
        ext: xdr.AccountEntryExt.v0(),
      }),
    );
    expect(() =>
      normalizeStorageEntry(
        response([{ val: accountEntry }]),
        contractId,
        'persistent',
        balanceKey,
        'testnet',
        false,
      ),
    ).toThrow('Unexpected ledger entry type "account"');
  });
});

describe('soroban-storage command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    state.getLedgerEntriesMock.mockReset();
    state.config = {};
    state.rpcUrl = '';
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('reads instance storage by default on testnet', async () => {
    state.getLedgerEntriesMock.mockResolvedValueOnce(instanceResponse());
    await run('--contract', contractId);
    expect(state.rpcUrl).toBe('https://soroban-testnet.stellar.org');
    const key = state.getLedgerEntriesMock.mock.calls[0][0] as xdr.LedgerKey;
    expect(dataKey(key).key.type).toBe('scvLedgerKeyContractInstance');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Instance storage: 2 entr(ies)'));
    expect(process.exitCode).toBeUndefined();
  });

  it('defaults to persistent with --key and prints BigInt-safe JSON', async () => {
    state.config = { network: 'mainnet', rpcUrl: 'https://saved.rpc.example' };
    state.getLedgerEntriesMock.mockResolvedValueOnce(persistentBalance());
    await run('--contract', contractId, '--key', `["Balance","${holder}"]`, '--json');
    expect(state.rpcUrl).toBe('https://saved.rpc.example');
    const key = state.getLedgerEntriesMock.mock.calls[0][0] as xdr.LedgerKey;
    expect(dataKey(key).durability.name).toBe('persistent');
    const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(payload.network).toBe('mainnet');
    expect(payload.durability).toBe('persistent');
    expect(payload.status).toBe('live');
    expect(payload.value).toBe('12345678901234567890');
    expect(payload.remainingLedgers).toBe(4000);
    expect(payload.keyXdr).toBeUndefined();
    expect(process.exitCode).toBeUndefined();
  });

  it('honours -n and --rpc-url over saved config for temporary keys', async () => {
    state.config = { network: 'mainnet', rpcUrl: 'https://saved.rpc.example' };
    state.getLedgerEntriesMock.mockResolvedValueOnce(
      response([
        {
          val: contractDataEntry(
            xdr.ScVal.scvSymbol('Nonce'),
            xdr.ScVal.scvU32(3),
            xdr.ContractDataDurability.temporary,
          ),
          liveUntilLedgerSeq: 1100,
        },
      ]),
    );
    await run(
      '--contract',
      contractId,
      '--durability',
      'temporary',
      '--key',
      'symbol:Nonce',
      '-n',
      'futurenet',
      '--rpc-url',
      'https://custom.rpc.example',
      '--json',
    );
    expect(state.rpcUrl).toBe('https://custom.rpc.example');
    const key = state.getLedgerEntriesMock.mock.calls[0][0] as xdr.LedgerKey;
    expect(dataKey(key).durability.name).toBe('temporary');
    const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(payload.network).toBe('futurenet');
    expect(payload.value).toBe(3);
  });

  it('prints raw XDR alone and inside JSON', async () => {
    state.getLedgerEntriesMock.mockResolvedValueOnce(instanceResponse());
    await run('--contract', contractId, '--durability', 'instance', '--raw-xdr');
    const expectedKey = buildContractDataKey(
      contractId,
      xdr.ScVal.scvLedgerKeyContractInstance(),
      'instance',
    ).toXDR('base64');
    expect(logSpy).toHaveBeenCalledWith(`LedgerKey: ${expectedKey}`);
    expect(logSpy).toHaveBeenCalledWith(
      `LedgerEntryData: ${instanceResponse().entries[0].val.toXDR('base64')}`,
    );
    expect(process.exitCode).toBeUndefined();

    logSpy.mockClear();
    state.getLedgerEntriesMock.mockResolvedValueOnce(instanceResponse());
    await run('--contract', contractId, '--raw-xdr', '--json');
    const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(payload.keyXdr).toBe(expectedKey);
    expect(payload.instance.storage[1].value).toBe('99999999999999999999');
  });

  it('exits 1 with a clear message for missing and expired keys', async () => {
    state.getLedgerEntriesMock.mockResolvedValueOnce(response([]));
    await run('--contract', contractId, '--key', 'symbol:Gone');
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('persistent key Gone on'));
    expect(logSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.getLedgerEntriesMock.mockResolvedValueOnce(persistentBalance(10));
    await run('--contract', contractId, '--key', `["Balance","${holder}"]`, '--json');
    const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(payload.status).toBe('expired');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    logSpy.mockClear();
    state.getLedgerEntriesMock.mockResolvedValueOnce(response([]));
    await run('--contract', contractId, '--raw-xdr');
    expect(logSpy).toHaveBeenCalledWith('LedgerEntryData: (none)');
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Contract instance for'));
    expect(process.exitCode).toBe(1);
  });

  it('rejects invalid input before any RPC request', async () => {
    await run('--contract', 'not-a-contract');
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('Invalid contract ID: "not-a-contract"'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await run('--contract', 'not-a-contract', '--json');
    expect(JSON.parse(String(errorSpy.mock.calls[0][0]))).toEqual({
      error: expect.stringContaining('Invalid contract ID'),
      hint: [],
    });

    process.exitCode = undefined;
    errorSpy.mockClear();
    await run('--contract', contractId, '--durability', 'persistent');
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      '--key is required with --durability persistent',
    );

    process.exitCode = undefined;
    errorSpy.mockClear();
    await run('--contract', contractId, '--durability', 'forever', '--json');
    expect(JSON.parse(String(errorSpy.mock.calls[0][0])).error).toContain(
      '--durability must be one of',
    );
    expect(state.getLedgerEntriesMock).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('exits 1 on unknown networks and RPC errors', async () => {
    await run('--contract', contractId, '-n', 'marsnet');
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('Unknown network "marsnet"'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.getLedgerEntriesMock.mockRejectedValueOnce(new Error('RPC down'));
    await run('--contract', contractId, '--json');
    expect(JSON.parse(String(errorSpy.mock.calls[0][0])).error).toContain('RPC down');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.getLedgerEntriesMock.mockRejectedValueOnce('plain failure');
    await run('--contract', contractId);
    expect(errorSpy).toHaveBeenCalledWith('❌ Error:', 'plain failure');
    expect(process.exitCode).toBe(1);
  });
});
