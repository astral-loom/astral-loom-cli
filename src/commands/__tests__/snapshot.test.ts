import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Keypair, StrKey } from '@stellar/stellar-sdk';

const sdkMocks = vi.hoisted(() => ({
  getLatestLedger: vi.fn(),
  getLedgerEntries: vi.fn(),
  accountCall: vi.fn(),
  offersCall: vi.fn(),
}));

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  return {
    ...actual,
    Horizon: {
      ...actual.Horizon,
      Server: class MockHorizon {
        accounts() {
          return { accountId: () => ({ call: sdkMocks.accountCall }) };
        }
        offers() {
          return { forAccount: () => ({ limit: () => ({ call: sdkMocks.offersCall }) }) };
        }
      },
    },
    rpc: {
      ...actual.rpc,
      Server: class MockRpc {
        getLatestLedger() {
          return sdkMocks.getLatestLedger();
        }
        getLedgerEntries() {
          return sdkMocks.getLedgerEntries();
        }
      },
    },
  };
});

import {
  captureSnapshot,
  diffSnapshots,
  snapshotCommand,
  type SnapshotClients,
  type StateSnapshot,
} from '../snapshot.js';

const ACC_1 = Keypair.random().publicKey();
const ACC_2 = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();
const CONTRACT_1 = StrKey.encodeContract(Buffer.alloc(32, 3));
const CONTRACT_2 = StrKey.encodeContract(Buffer.alloc(32, 4));

describe('loom snapshot and snapshot diff (#128)', () => {
  let tempDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    tempDir = mkdtempSync(join(tmpdir(), 'loom-snapshot-test-'));
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('captures combined Horizon and Soroban state in parallel and handles missing targets gracefully', async () => {
    const clients: SnapshotClients = {
      getLatestLedger: async () => 500_000,
      getAccount: async (id) => {
        if (id === ACC_2) throw new Error('Account not found (404)');
        return {
          sequence: '1000',
          subentry_count: 2,
          balances: [
            { asset_type: 'native', balance: '100.0000000' },
            {
              asset_type: 'credit_alphanum4',
              asset_code: 'USDC',
              asset_issuer: ISSUER,
              balance: '50.0000000',
              limit: '1000.0000000',
            },
            { asset_type: 'liquidity_pool_shares', balance: '1.0000000' },
          ],
          signers: [{ key: ACC_1, weight: 1, type: 'ed25519_public_key' }],
        };
      },
      getOffersCount: async () => 3,
      getContractInstance: async (cid) => {
        if (cid === CONTRACT_2) return null;
        return {
          lastModifiedLedgerSeq: 499_900,
          liveUntilLedgerSeq: 600_000,
          wasmHash: 'abc123',
        };
      },
    };

    const snap = await captureSnapshot({
      network: 'testnet',
      accounts: [ACC_2, ACC_1],
      contracts: [CONTRACT_2, CONTRACT_1],
      includeTtl: true,
      clients,
      now: new Date('2026-12-20T00:00:00Z'),
    });

    expect(snap.capturedAt).toBe('2026-12-20T00:00:00.000Z');
    expect(snap.network).toBe('testnet');
    expect(snap.ledger).toBe(500_000);
    expect(snap.accounts[ACC_1]).toMatchObject({
      found: true,
      sequence: '1000',
      offersCount: 3,
    });
    expect(snap.accounts[ACC_2]).toMatchObject({
      found: false,
      error: 'Account not found (404)',
    });
    expect(snap.contracts[CONTRACT_1]).toMatchObject({
      found: true,
      lastModifiedLedgerSeq: 499_900,
      liveUntilLedgerSeq: 600_000,
      wasmHash: 'abc123',
    });
    expect(snap.contracts[CONTRACT_2]).toMatchObject({
      found: false,
      error: 'Contract instance not found',
    });
  });

  it('rejects invalid account and contract addresses during capture', async () => {
    await expect(
      captureSnapshot({ network: 'testnet', accounts: ['BAD_KEY'], contracts: [] }),
    ).rejects.toThrow(/Invalid Stellar account/);

    await expect(
      captureSnapshot({ network: 'testnet', accounts: [], contracts: ['BAD_CONTRACT'] }),
    ).rejects.toThrow(/Invalid Soroban contract/);
  });

  it('computes balance deltas, sequence increments, and contract TTL changes in diffSnapshots', () => {
    const snapA: StateSnapshot = {
      capturedAt: '2026-12-20T00:00:00.000Z',
      network: 'testnet',
      ledger: 100,
      accounts: {
        [ACC_1]: {
          accountId: ACC_1,
          found: true,
          sequence: '10',
          balances: [{ asset: 'XLM', balance: '100.0000000' }],
        },
      },
      contracts: {
        [CONTRACT_1]: {
          contractId: CONTRACT_1,
          found: true,
          lastModifiedLedgerSeq: 90,
          liveUntilLedgerSeq: 500,
        },
      },
    };

    const snapB: StateSnapshot = {
      capturedAt: '2026-12-20T01:00:00.000Z',
      network: 'testnet',
      ledger: 120,
      accounts: {
        [ACC_1]: {
          accountId: ACC_1,
          found: true,
          sequence: '12',
          balances: [
            { asset: 'XLM', balance: '85.5000000' },
            { asset: `USDC:${ISSUER}`, balance: '25.0000000' },
          ],
        },
      },
      contracts: {
        [CONTRACT_1]: {
          contractId: CONTRACT_1,
          found: true,
          lastModifiedLedgerSeq: 115,
          liveUntilLedgerSeq: 900,
        },
      },
    };

    const diff = diffSnapshots(snapA, snapB);
    expect(diff.ledgerBefore).toBe(100);
    expect(diff.ledgerAfter).toBe(120);
    expect(diff.accounts[0].sequenceDelta).toEqual({ before: '10', after: '12', delta: '2' });
    expect(diff.accounts[0].balanceDeltas).toEqual([
      { asset: `USDC:${ISSUER}`, before: '0', after: '25.0000000', delta: '25.0000000' },
      { asset: 'XLM', before: '100.0000000', after: '85.5000000', delta: '-14.5000000' },
    ]);
    expect(diff.contracts[0].ttlDelta).toEqual({ before: 500, after: 900, delta: 400 });
    expect(diff.contracts[0].ledgerModifiedChanged).toEqual({ before: 90, after: 115 });

    // Identical snapshots produce empty diff
    const same = diffSnapshots(snapA, snapA);
    expect(same.accounts).toEqual([]);
    expect(same.contracts).toEqual([]);
  });

  it('executes loom snapshot capture (stdout and --out) and loom snapshot diff via CLI', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    sdkMocks.getLatestLedger.mockResolvedValue({ sequence: 42 });
    sdkMocks.accountCall.mockResolvedValue({
      sequence: '7',
      subentry_count: 1,
      balances: [{ asset_type: 'native', balance: '20.0000000' }],
      signers: [{ key: ACC_1, weight: 1, type: 'ed25519_public_key' }],
    });
    sdkMocks.offersCall.mockResolvedValue({ records: [] });
    sdkMocks.getLedgerEntries.mockResolvedValue({
      entries: [{ lastModifiedLedgerSeq: 40, liveUntilLedgerSeq: 240 }],
    });

    const outA = join(tempDir, 'snapA.json');
    await snapshotCommand.parseAsync([
      'node',
      'snapshot',
      '--account',
      ACC_1,
      '--contract',
      CONTRACT_1,
      '--include-ttl',
      '--out',
      outA,
    ]);
    expect(logSpy).toHaveBeenCalledWith(`Snapshot written to ${outA}`);
    const parsedA = JSON.parse(readFileSync(outA, 'utf-8')) as StateSnapshot;
    expect(parsedA.ledger).toBe(42);
    expect(parsedA.contracts[CONTRACT_1].liveUntilLedgerSeq).toBe(240);

    // Stdout mode
    logSpy.mockClear();
    await snapshotCommand.parseAsync(['node', 'snapshot', '--account', ACC_1]);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({ network: 'testnet' });

    // Missing targets errors cleanly
    await snapshotCommand.parseAsync(['node', 'snapshot']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Specify at least one'));
    expect(process.exitCode).toBe(1);

    // Diff subcommand (no diff, text diff, json diff, and error)
    process.exitCode = undefined;
    logSpy.mockClear();
    await snapshotCommand.parseAsync(['node', 'snapshot', 'diff', outA, outA]);
    expect(logSpy).toHaveBeenCalledWith('No state differences detected between snapshots.');

    const outB = join(tempDir, 'snapB.json');
    const modifiedB: StateSnapshot = {
      ...parsedA,
      ledger: 50,
      accounts: {
        [ACC_1]: {
          ...parsedA.accounts[ACC_1],
          sequence: '9',
          balances: [{ asset: 'XLM', balance: '35.0000000' }],
        },
      },
      contracts: {
        [CONTRACT_1]: {
          ...parsedA.contracts[CONTRACT_1],
          lastModifiedLedgerSeq: 48,
          liveUntilLedgerSeq: 500,
        },
      },
    };
    writeFileSync(outB, JSON.stringify(modifiedB, null, 2));

    logSpy.mockClear();
    await snapshotCommand.parseAsync(['node', 'snapshot', 'diff', outA, outB]);
    const printed = logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
    expect(printed).toContain('sequence: 7 -> 9 (2)');
    expect(printed).toContain('XLM: 20.0000000 -> 35.0000000');
    expect(printed).toContain('TTL: 240 -> 500 (delta 260)');

    logSpy.mockClear();
    await snapshotCommand.parseAsync(['node', 'snapshot', 'diff', outA, outB, '--json']);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({
      ledgerBefore: 42,
      ledgerAfter: 50,
    });

    await snapshotCommand.parseAsync([
      'node',
      'snapshot',
      'diff',
      join(tempDir, 'missing.json'),
      outB,
    ]);
    expect(process.exitCode).toBe(1);
  });
});
