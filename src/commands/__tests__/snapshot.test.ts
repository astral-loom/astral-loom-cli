import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Address, Horizon, Keypair, StrKey, rpc, xdr } from '@stellar/stellar-sdk';
import {
  type StateSnapshot,
  captureSnapshot,
  diffSnapshots,
  formatSnapshotDiff,
  serializeSnapshot,
  snapshotCommand,
} from '../snapshot.js';

const ACC_1 = Keypair.random().publicKey();
const ACC_2 = Keypair.random().publicKey();
const CONTRACT_1 = StrKey.encodeContract(Buffer.alloc(32, 5));
const CONTRACT_2 = StrKey.encodeContract(Buffer.alloc(32, 6));
const WASM_HASH = Buffer.alloc(32, 0xcd);

function makeContractInstanceData(contractId: string): xdr.LedgerEntryData {
  return xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.fromXDR(Buffer.alloc(4)),
      contract: new Address(contractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({
          executable: xdr.ContractExecutable.contractExecutableWasm(WASM_HASH),
          storage: null,
        }),
      ),
    }),
  );
}

describe('loom snapshot command', () => {
  let tempDir: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'loom-snapshot-'));
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  it('captures Horizon accounts and Soroban contracts in parallel and handles missing targets gracefully', async () => {
    vi.spyOn(rpc.Server.prototype, 'getLatestLedger').mockResolvedValueOnce({
      id: '1',
      protocolVersion: 21,
      sequence: 50000,
    } as unknown as rpc.Api.GetLatestLedgerResponse);

    vi.spyOn(Horizon.Server.prototype, 'accounts').mockReturnValue({
      accountId: (id: string) => ({
        call: async () => {
          if (id === ACC_2) throw new Error('404 Not Found');
          return {
            sequence: '100',
            subentry_count: 2,
            balances: [
              { asset_type: 'native', balance: '150.0000000' },
              {
                asset_type: 'credit_alphanum4',
                asset_code: 'USDC',
                asset_issuer: ACC_2,
                balance: '25.5000000',
                limit: '1000.0000000',
              },
            ],
            signers: [{ key: ACC_1, weight: 1, type: 'ed25519_public_key' }],
          };
        },
      }),
    } as unknown as ReturnType<Horizon.Server['accounts']>);

    vi.spyOn(Horizon.Server.prototype, 'offers').mockReturnValue({
      forAccount: () => ({
        limit: () => ({
          call: async () => ({
            records: [
              {
                id: '10',
                selling: { asset_type: 'native' },
                buying: { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: ACC_2 },
                amount: '10.0000000',
                price: '0.12',
              },
            ],
          }),
        }),
      }),
    } as unknown as ReturnType<Horizon.Server['offers']>);

    vi.spyOn(rpc.Server.prototype, 'getLedgerEntries').mockImplementation(
      async (key: xdr.LedgerKey) => {
        if (key.type === 'contractCode') {
          return {
            latestLedger: 50000,
            entries: [{ liveUntilLedgerSeq: 60000 }],
          } as unknown as rpc.Api.GetLedgerEntriesResponse;
        }
        if (
          key.type === 'contractData' &&
          Address.fromScAddress(key.contractData.contract).toString() === CONTRACT_1
        ) {
          return {
            latestLedger: 50000,
            entries: [{ liveUntilLedgerSeq: 55000, val: makeContractInstanceData(CONTRACT_1) }],
          } as unknown as rpc.Api.GetLedgerEntriesResponse;
        }
        return {
          latestLedger: 50000,
          entries: [],
        } as unknown as rpc.Api.GetLedgerEntriesResponse;
      },
    );

    const snap = await captureSnapshot({
      accounts: [ACC_1, ACC_2],
      contracts: [CONTRACT_1, CONTRACT_2],
      network: 'testnet',
      includeTtl: true,
      capturedAt: '2026-12-21T00:00:00.000Z',
    });

    expect(snap.ledger).toBe(50000);
    expect(snap.accounts[ACC_1].found).toBe(true);
    expect(snap.accounts[ACC_1].sequence).toBe('100');
    expect(snap.accounts[ACC_1].offers).toHaveLength(1);
    expect(snap.accounts[ACC_2].found).toBe(false);
    expect(snap.accounts[ACC_2].error).toContain('404');

    expect(snap.contracts[CONTRACT_1]).toMatchObject({
      found: true,
      wasmHash: WASM_HASH.toString('hex'),
      instanceLiveUntilLedgerSeq: 55000,
      codeLiveUntilLedgerSeq: 60000,
    });
    expect(snap.contracts[CONTRACT_2].found).toBe(false);

    // BigInt-safe serializer
    expect(JSON.parse(serializeSnapshot({ big: 12345678901234567890n })).big).toBe(
      '12345678901234567890',
    );
  });

  it('rejects empty targets or invalid account/contract IDs', async () => {
    await expect(
      captureSnapshot({ accounts: [], contracts: [], network: 'testnet' }),
    ).rejects.toThrow('at least one');
    await expect(
      captureSnapshot({ accounts: ['BAD'], contracts: [], network: 'testnet' }),
    ).rejects.toThrow('Invalid Stellar account');
    await expect(
      captureSnapshot({ accounts: [], contracts: ['BAD'], network: 'testnet' }),
    ).rejects.toThrow('Invalid Soroban contract ID');
  });

  it('diffs balance deltas, sequence increments, contract TTL changes, and added/removed targets', () => {
    const snapA: StateSnapshot = {
      capturedAt: '2026-12-21T00:00:00.000Z',
      network: 'testnet',
      ledger: 1000,
      accounts: {
        [ACC_1]: {
          address: ACC_1,
          found: true,
          sequence: '10',
          balances: [{ asset: 'XLM', balance: '100.0000000' }],
        },
        [ACC_2]: {
          address: ACC_2,
          found: true,
          sequence: '5',
          balances: [{ asset: 'XLM', balance: '50.0000000' }],
        },
      },
      contracts: {
        [CONTRACT_1]: {
          contractId: CONTRACT_1,
          found: true,
          instanceLiveUntilLedgerSeq: 2000,
          codeLiveUntilLedgerSeq: 3000,
        },
      },
    };

    const snapB: StateSnapshot = {
      capturedAt: '2026-12-21T01:00:00.000Z',
      network: 'testnet',
      ledger: 1200,
      accounts: {
        [ACC_1]: {
          address: ACC_1,
          found: true,
          sequence: '12',
          balances: [{ asset: 'XLM', balance: '85.5000000' }],
        },
      },
      contracts: {
        [CONTRACT_1]: {
          contractId: CONTRACT_1,
          found: true,
          instanceLiveUntilLedgerSeq: 5000,
          codeLiveUntilLedgerSeq: 3000,
        },
        [CONTRACT_2]: {
          contractId: CONTRACT_2,
          found: true,
          instanceLiveUntilLedgerSeq: 6000,
          codeLiveUntilLedgerSeq: 7000,
        },
      },
    };

    const diff = diffSnapshots(snapA, snapB);
    expect(diff.ledgerDelta).toBe(200);
    expect(diff.accounts.find((a) => a.address === ACC_1)).toMatchObject({
      status: 'changed',
      sequenceDelta: '2',
      balanceDeltas: [
        { asset: 'XLM', before: '100.0000000', after: '85.5000000', delta: '-14.5000000' },
      ],
    });
    expect(diff.accounts.find((a) => a.address === ACC_2)?.status).toBe('removed');
    expect(diff.contracts.find((c) => c.contractId === CONTRACT_1)).toMatchObject({
      status: 'changed',
      instanceTtlDelta: 3000,
      codeTtlDelta: 0,
    });
    expect(diff.contracts.find((c) => c.contractId === CONTRACT_2)?.status).toBe('added');

    const text = formatSnapshotDiff(diff);
    expect(text).toContain('Ledger: 1000 -> 1200 (+200)');
    expect(text).toContain('instance TTL: 2000 -> 5000 (+3000)');

    const noDiffText = formatSnapshotDiff(diffSnapshots(snapA, snapA));
    expect(noDiffText).toContain('No differences detected.');
  });

  it('writes snapshot to --out file and runs snapshot diff CLI', async () => {
    const outFile = join(tempDir, 'nested', 'snapA.json');
    const outFileB = join(tempDir, 'nested', 'snapB.json');

    vi.spyOn(rpc.Server.prototype, 'getLatestLedger').mockResolvedValue({
      id: '1',
      protocolVersion: 21,
      sequence: 777,
    } as unknown as rpc.Api.GetLatestLedgerResponse);
    vi.spyOn(Horizon.Server.prototype, 'accounts').mockReturnValue({
      accountId: () => ({
        call: async () => ({
          sequence: '1',
          subentry_count: 0,
          balances: [{ asset_type: 'native', balance: '10.0000000' }],
          signers: [],
        }),
      }),
    } as unknown as ReturnType<Horizon.Server['accounts']>);
    vi.spyOn(Horizon.Server.prototype, 'offers').mockReturnValue({
      forAccount: () => ({
        limit: () => ({
          call: async () => ({ records: [] }),
        }),
      }),
    } as unknown as ReturnType<Horizon.Server['offers']>);

    await snapshotCommand.parseAsync(['node', 'snapshot', '--account', ACC_1, '--out', outFile]);
    const written = JSON.parse(readFileSync(outFile, 'utf-8')) as StateSnapshot;
    expect(written.ledger).toBe(777);

    const modified: StateSnapshot = {
      ...written,
      ledger: 800,
      accounts: {
        [ACC_1]: {
          ...written.accounts[ACC_1],
          sequence: '2',
          balances: [{ asset: 'XLM', balance: '20.0000000' }],
        },
      },
    };
    writeFileSync(outFileB, serializeSnapshot(modified), 'utf-8');

    await snapshotCommand.parseAsync(['node', 'snapshot', 'diff', outFile, outFileB]);
    expect(String(logSpy.mock.calls.at(-1)?.[0])).toContain('+10.0000000');

    await snapshotCommand.parseAsync(['node', 'snapshot', 'diff', outFile, outFileB, '--json']);
    expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0])).ledgerDelta).toBe(23);

    await snapshotCommand.parseAsync([
      'node',
      'snapshot',
      'diff',
      'missing.json',
      outFileB,
      '--json',
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalled();

    process.exitCode = undefined;
    await snapshotCommand.parseAsync(['node', 'snapshot', 'diff', 'missing.json', outFileB]);
    expect(process.exitCode).toBe(1);

    // Snapshot to stdout (no --out) + error path
    process.exitCode = undefined;
    await snapshotCommand.parseAsync(['node', 'snapshot', '--account', ACC_1]);
    expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0])).ledger).toBe(777);

    await snapshotCommand.parseAsync(['node', 'snapshot', '--account', 'BAD']);
    expect(process.exitCode).toBe(1);
  });

  it('covers added account, removed contract, code TTL diff, LP shares, and RPC/offers fallback', async () => {
    vi.spyOn(rpc.Server.prototype, 'getLatestLedger').mockResolvedValueOnce({
      id: '1',
      protocolVersion: 21,
      sequence: 900,
    } as unknown as rpc.Api.GetLatestLedgerResponse);
    vi.spyOn(Horizon.Server.prototype, 'accounts').mockReturnValueOnce({
      accountId: () => ({
        call: async () => ({
          sequence: '5',
          subentry_count: 1,
          balances: [
            { asset_type: 'liquidity_pool_shares', liquidity_pool_id: 'lp1', balance: '5.0000000' },
          ],
          signers: [],
        }),
      }),
    } as unknown as ReturnType<Horizon.Server['accounts']>);
    vi.spyOn(Horizon.Server.prototype, 'offers').mockReturnValueOnce({
      forAccount: () => ({
        limit: () => ({
          call: async () => {
            throw new Error('offers unavailable');
          },
        }),
      }),
    } as unknown as ReturnType<Horizon.Server['offers']>);
    vi.spyOn(rpc.Server.prototype, 'getLedgerEntries').mockRejectedValueOnce(new Error('rpc down'));

    const snap = await captureSnapshot({
      accounts: [ACC_1],
      contracts: [CONTRACT_1],
      network: 'testnet',
      includeTtl: true,
    });
    expect(snap.accounts[ACC_1].balances?.[0].asset).toBe('LP:lp1');
    expect(snap.accounts[ACC_1].offers).toEqual([]);
    expect(snap.contracts[CONTRACT_1].found).toBe(false);
    expect(snap.contracts[CONTRACT_1].error).toContain('rpc down');

    const a: StateSnapshot = {
      capturedAt: '2026-12-21T00:00:00.000Z',
      network: 'testnet',
      ledger: 10,
      accounts: {},
      contracts: {
        [CONTRACT_1]: {
          contractId: CONTRACT_1,
          found: true,
          instanceLiveUntilLedgerSeq: 100,
          codeLiveUntilLedgerSeq: 200,
        },
        [CONTRACT_2]: {
          contractId: CONTRACT_2,
          found: true,
          instanceLiveUntilLedgerSeq: 300,
          codeLiveUntilLedgerSeq: 400,
        },
      },
    };
    const b: StateSnapshot = {
      capturedAt: '2026-12-21T01:00:00.000Z',
      network: 'testnet',
      ledger: 20,
      accounts: {
        [ACC_1]: {
          address: ACC_1,
          found: true,
          sequence: '3',
          balances: [{ asset: 'XLM', balance: '42.0000000' }],
        },
      },
      contracts: {
        [CONTRACT_1]: {
          contractId: CONTRACT_1,
          found: true,
          instanceLiveUntilLedgerSeq: 100,
          codeLiveUntilLedgerSeq: 500,
        },
      },
    };
    const diff = diffSnapshots(a, b);
    expect(diff.accounts[0].status).toBe('added');
    expect(diff.contracts.find((c) => c.contractId === CONTRACT_2)?.status).toBe('removed');
    const formatted = formatSnapshotDiff(diff);
    expect(formatted).toContain('code TTL:     200 -> 500 (+300)');
  });
});
