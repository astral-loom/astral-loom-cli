import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  Account,
  Address,
  Keypair,
  SorobanDataBuilder,
  StrKey,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';
import {
  buildContractCodeLedgerKey,
  buildInstanceLedgerKey,
  buildPersistentLedgerKey,
  extractWasmHashFromEntry,
  runExtendTtl,
  sorobanCommand,
  validateDurability,
  validateExtendTo,
} from '../soroban-extend-ttl.js';

const VALID_CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 3));
const SIGNER = Keypair.random();
const WASM_HASH = Buffer.alloc(32, 0xab);

function makeInstanceEntryVal(wasmHash?: Buffer): xdr.LedgerEntryData {
  const executable = wasmHash
    ? xdr.ContractExecutable.contractExecutableWasm(wasmHash)
    : xdr.ContractExecutable.contractExecutableStellarAsset();
  const instance = new xdr.ScContractInstance({ executable, storage: null });
  return xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.fromXDR(Buffer.alloc(4)),
      contract: new Address(VALID_CONTRACT).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvContractInstance(instance),
    }),
  );
}

function makeSimSuccess(tx: { toXDR: () => string }): rpc.Api.SimulateTransactionSuccessResponse {
  return {
    id: '1',
    latestLedger: 1000,
    minResourceFee: '500',
    events: [],
    transactionData: new SorobanDataBuilder().setResourceFee('500'),
    _parsed: tx,
  } as unknown as rpc.Api.SimulateTransactionSuccessResponse;
}

describe('soroban extend-ttl', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it('validates extendTo, durability, and ledger key builders', () => {
    expect(validateExtendTo('50000')).toBe(50000);
    expect(() => validateExtendTo('0')).toThrow('positive integer');
    expect(() => validateExtendTo('-10')).toThrow('positive integer');
    expect(() => validateExtendTo('abc')).toThrow('positive integer');

    expect(validateDurability('INSTANCE')).toBe('instance');
    expect(validateDurability('persistent')).toBe('persistent');
    expect(validateDurability('code')).toBe('code');
    expect(() => validateDurability('temporary')).toThrow('Invalid --durability');

    expect(buildInstanceLedgerKey(VALID_CONTRACT).type).toBe('contractData');
    expect(buildPersistentLedgerKey(VALID_CONTRACT, 'symbol:counter').type).toBe('contractData');
    expect(buildContractCodeLedgerKey(WASM_HASH).type).toBe('contractCode');

    expect(extractWasmHashFromEntry(makeInstanceEntryVal(WASM_HASH))).toEqual(WASM_HASH);
    expect(extractWasmHashFromEntry(makeInstanceEntryVal(undefined))).toBeUndefined();
    expect(
      extractWasmHashFromEntry(
        xdr.LedgerEntryData.contractCode(
          new xdr.ContractCodeEntry({
            ext: xdr.ContractCodeEntryExt.fromXDR(Buffer.alloc(4)),
            hash: WASM_HASH,
            code: Buffer.from([1, 2, 3]),
          }),
        ),
      ),
    ).toBeUndefined();
  });

  it('runs dry-run for instance, persistent, and code durability modes', async () => {
    const getLedgerEntries = vi.spyOn(rpc.Server.prototype, 'getLedgerEntries');
    const simulateTransaction = vi.spyOn(rpc.Server.prototype, 'simulateTransaction');

    // 1. instance dry-run
    getLedgerEntries.mockResolvedValueOnce({
      latestLedger: 1000,
      entries: [{ liveUntilLedgerSeq: 1200, val: makeInstanceEntryVal(WASM_HASH) }],
    } as unknown as rpc.Api.GetLedgerEntriesResponse);
    simulateTransaction.mockImplementationOnce(async (tx) => makeSimSuccess(tx));

    const instRes = await runExtendTtl(
      {
        contract: VALID_CONTRACT,
        extendTo: '5000',
        durability: 'instance',
        network: 'testnet',
        dryRun: true,
      },
      'testnet',
    );
    expect(instRes).toMatchObject({
      contractId: VALID_CONTRACT,
      durability: 'instance',
      previousLiveUntilLedgerSeq: 1200,
      targetLedgerSeq: 6000,
      dryRun: true,
    });

    // 2. persistent dry-run
    getLedgerEntries.mockResolvedValueOnce({
      latestLedger: 2000,
      entries: [],
    } as unknown as rpc.Api.GetLedgerEntriesResponse);
    simulateTransaction.mockImplementationOnce(async (tx) => makeSimSuccess(tx));

    const persRes = await runExtendTtl(
      {
        contract: VALID_CONTRACT,
        extendTo: '1000',
        durability: 'persistent',
        key: 'symbol:balances',
        network: 'testnet',
        dryRun: true,
      },
      'testnet',
    );
    expect(persRes.previousLiveUntilLedgerSeq).toBeNull();
    expect(persRes.targetLedgerSeq).toBe(3000);

    // 3. code dry-run (queries instance first to extract WASM hash, then code entry)
    getLedgerEntries
      .mockResolvedValueOnce({
        latestLedger: 3000,
        entries: [{ liveUntilLedgerSeq: 3500, val: makeInstanceEntryVal(WASM_HASH) }],
      } as unknown as rpc.Api.GetLedgerEntriesResponse)
      .mockResolvedValueOnce({
        latestLedger: 3000,
        entries: [{ liveUntilLedgerSeq: 3800 }],
      } as unknown as rpc.Api.GetLedgerEntriesResponse);
    simulateTransaction.mockImplementationOnce(async (tx) => makeSimSuccess(tx));

    const codeRes = await runExtendTtl(
      {
        contract: VALID_CONTRACT,
        extendTo: '2000',
        durability: 'code',
        network: 'testnet',
        dryRun: true,
      },
      'testnet',
    );
    expect(codeRes.previousLiveUntilLedgerSeq).toBe(3800);
    expect(codeRes.targetLedgerSeq).toBe(5000);
  });

  it('signs, submits, and polls extendFootprintTtl when not dry-run', async () => {
    vi.spyOn(rpc.Server.prototype, 'getLedgerEntries').mockResolvedValueOnce({
      latestLedger: 4000,
      entries: [{ liveUntilLedgerSeq: 4100, val: makeInstanceEntryVal(WASM_HASH) }],
    } as unknown as rpc.Api.GetLedgerEntriesResponse);
    vi.spyOn(rpc.Server.prototype, 'getAccount').mockResolvedValueOnce(
      new Account(SIGNER.publicKey(), '10'),
    );
    vi.spyOn(rpc.Server.prototype, 'simulateTransaction').mockImplementationOnce(async (tx) =>
      makeSimSuccess(tx),
    );
    vi.spyOn(rpc.Server.prototype, 'sendTransaction').mockResolvedValueOnce({
      status: 'PENDING',
      hash: 'txhash123',
    } as unknown as rpc.Api.SendTransactionResponse);
    vi.spyOn(rpc.Server.prototype, 'getTransaction')
      .mockResolvedValueOnce({
        status: rpc.Api.GetTransactionStatus.NOT_FOUND,
      } as unknown as rpc.Api.GetTransactionResponse)
      .mockResolvedValueOnce({
        status: rpc.Api.GetTransactionStatus.SUCCESS,
      } as unknown as rpc.Api.GetTransactionResponse);

    const res = await runExtendTtl(
      {
        contract: VALID_CONTRACT,
        extendTo: '1000',
        durability: 'instance',
        network: 'testnet',
        secret: SIGNER.secret(),
      },
      'testnet',
    );
    expect(res.dryRun).toBe(false);
    expect(res.hash).toBe('txhash123');
    expect(res.status).toBe(rpc.Api.GetTransactionStatus.SUCCESS);
  });

  it('rejects invalid inputs, missing key/secret, simulation errors, and submission failures', async () => {
    await expect(
      runExtendTtl(
        {
          contract: 'BAD',
          extendTo: '10',
          durability: 'instance',
          network: 'testnet',
          dryRun: true,
        },
        'testnet',
      ),
    ).rejects.toThrow('Invalid Soroban contract ID');

    await expect(
      runExtendTtl(
        {
          contract: VALID_CONTRACT,
          extendTo: '10',
          durability: 'persistent',
          network: 'testnet',
          dryRun: true,
        },
        'testnet',
      ),
    ).rejects.toThrow('--key <scValSpec> is required');

    const getLedgerEntries = vi.spyOn(rpc.Server.prototype, 'getLedgerEntries');
    getLedgerEntries.mockResolvedValueOnce({
      latestLedger: 100,
      entries: [],
    } as unknown as rpc.Api.GetLedgerEntriesResponse);
    await expect(
      runExtendTtl(
        {
          contract: VALID_CONTRACT,
          extendTo: '10',
          durability: 'code',
          network: 'testnet',
          dryRun: true,
        },
        'testnet',
      ),
    ).rejects.toThrow('Contract instance entry not found');

    getLedgerEntries.mockResolvedValueOnce({
      latestLedger: 100,
      entries: [{ val: makeInstanceEntryVal(undefined) }],
    } as unknown as rpc.Api.GetLedgerEntriesResponse);
    await expect(
      runExtendTtl(
        {
          contract: VALID_CONTRACT,
          extendTo: '10',
          durability: 'code',
          network: 'testnet',
          dryRun: true,
        },
        'testnet',
      ),
    ).rejects.toThrow('does not reference a WASM executable');

    getLedgerEntries.mockResolvedValueOnce({
      latestLedger: 100,
      entries: [],
    } as unknown as rpc.Api.GetLedgerEntriesResponse);
    await expect(
      runExtendTtl(
        { contract: VALID_CONTRACT, extendTo: '10', durability: 'instance', network: 'testnet' },
        'testnet',
      ),
    ).rejects.toThrow('signing secret is required');

    getLedgerEntries.mockResolvedValueOnce({
      latestLedger: 100,
      entries: [],
    } as unknown as rpc.Api.GetLedgerEntriesResponse);
    vi.spyOn(rpc.Server.prototype, 'simulateTransaction').mockResolvedValueOnce({
      id: '1',
      latestLedger: 100,
      error: 'HostError: boom',
    } as unknown as rpc.Api.SimulateTransactionErrorResponse);
    await expect(
      runExtendTtl(
        {
          contract: VALID_CONTRACT,
          extendTo: '10',
          durability: 'instance',
          network: 'testnet',
          dryRun: true,
        },
        'testnet',
      ),
    ).rejects.toThrow('Simulation failed');
  });

  it('outputs human and JSON via CLI and sets exitCode = 1 on error', async () => {
    vi.spyOn(rpc.Server.prototype, 'getLedgerEntries').mockResolvedValue({
      latestLedger: 500,
      entries: [{ liveUntilLedgerSeq: 600, val: makeInstanceEntryVal(WASM_HASH) }],
    } as unknown as rpc.Api.GetLedgerEntriesResponse);
    vi.spyOn(rpc.Server.prototype, 'simulateTransaction').mockImplementation(async (tx) =>
      makeSimSuccess(tx),
    );

    await sorobanCommand.parseAsync([
      'node',
      'soroban',
      'extend-ttl',
      '--contract',
      VALID_CONTRACT,
      '--extend-to',
      '250',
      '--dry-run',
    ]);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Target TTL:  750'));

    await sorobanCommand.parseAsync([
      'node',
      'soroban',
      'extend-ttl',
      '--contract',
      VALID_CONTRACT,
      '--extend-to',
      '250',
      '--dry-run',
      '--json',
    ]);
    expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0])).targetLedgerSeq).toBe(750);

    await sorobanCommand.parseAsync([
      'node',
      'soroban',
      'extend-ttl',
      '--contract',
      'INVALID',
      '--extend-to',
      '250',
      '--dry-run',
      '--json',
    ]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(errorSpy.mock.calls.at(-1)?.[0])).error).toContain('Invalid');

    // Non-JSON error path
    process.exitCode = undefined;
    await sorobanCommand.parseAsync([
      'node',
      'soroban',
      'extend-ttl',
      '--contract',
      'INVALID',
      '--extend-to',
      '250',
      '--dry-run',
    ]);
    expect(process.exitCode).toBe(1);

    // Live submission error & failed status branches
    vi.spyOn(rpc.Server.prototype, 'getAccount').mockResolvedValue(
      new Account(SIGNER.publicKey(), '10'),
    );
    vi.spyOn(rpc.Server.prototype, 'sendTransaction').mockResolvedValueOnce({
      status: 'ERROR',
      hash: 'errhash',
    } as unknown as rpc.Api.SendTransactionResponse);
    await expect(
      runExtendTtl(
        {
          contract: VALID_CONTRACT,
          extendTo: '100',
          durability: 'instance',
          network: 'testnet',
          secret: SIGNER.secret(),
        },
        'testnet',
      ),
    ).rejects.toThrow('Transaction submission failed');

    vi.spyOn(rpc.Server.prototype, 'sendTransaction').mockResolvedValueOnce({
      status: 'PENDING',
      hash: 'failhash',
    } as unknown as rpc.Api.SendTransactionResponse);
    vi.spyOn(rpc.Server.prototype, 'getTransaction').mockResolvedValueOnce({
      status: rpc.Api.GetTransactionStatus.FAILED,
    } as unknown as rpc.Api.GetTransactionResponse);
    await expect(
      runExtendTtl(
        {
          contract: VALID_CONTRACT,
          extendTo: '100',
          durability: 'instance',
          network: 'testnet',
          secret: SIGNER.secret(),
        },
        'testnet',
      ),
    ).rejects.toThrow('failed with status FAILED');
  });
});
