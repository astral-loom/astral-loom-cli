import { Command } from 'commander';
import { readFileSync, writeFileSync } from 'fs';
import { Address, Horizon, StrKey, rpc, xdr } from '@stellar/stellar-sdk';
import { resolveNetwork } from '../network.js';
import { errorSafe } from '../utils/logger.js';

export interface SnapshotBalanceEntry {
  asset: string;
  balance: string;
  limit?: string;
}

export interface SnapshotAccountEntry {
  accountId: string;
  found: boolean;
  sequence?: string;
  subentryCount?: number;
  balances?: SnapshotBalanceEntry[];
  signers?: { key: string; weight: number; type: string }[];
  offersCount?: number;
  error?: string;
}

export interface SnapshotContractEntry {
  contractId: string;
  found: boolean;
  lastModifiedLedgerSeq?: number;
  liveUntilLedgerSeq?: number;
  wasmHash?: string;
  error?: string;
}

export interface StateSnapshot {
  capturedAt: string;
  network: string;
  ledger: number | null;
  accounts: Record<string, SnapshotAccountEntry>;
  contracts: Record<string, SnapshotContractEntry>;
}

export interface AccountDiffEntry {
  accountId: string;
  sequenceDelta?: { before: string; after: string; delta: string };
  balanceDeltas: { asset: string; before: string; after: string; delta: string }[];
}

export interface ContractDiffEntry {
  contractId: string;
  ttlDelta?: { before: number | null; after: number | null; delta: number | null };
  ledgerModifiedChanged?: { before: number | null; after: number | null };
}

export interface SnapshotDiffResult {
  ledgerBefore: number | null;
  ledgerAfter: number | null;
  accounts: AccountDiffEntry[];
  contracts: ContractDiffEntry[];
}

export interface SnapshotClients {
  getLatestLedger: () => Promise<number | null>;
  getAccount: (accountId: string) => Promise<{
    sequence: string;
    subentry_count: number;
    balances: {
      asset_type: string;
      asset_code?: string;
      asset_issuer?: string;
      balance: string;
      limit?: string;
    }[];
    signers: { key: string; weight: number; type: string }[];
  }>;
  getOffersCount: (accountId: string) => Promise<number>;
  getContractInstance: (contractId: string) => Promise<{
    lastModifiedLedgerSeq?: number;
    liveUntilLedgerSeq?: number;
    wasmHash?: string;
  } | null>;
}

function collectValues(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function serializeDeterministic(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, val: unknown) => (typeof val === 'bigint' ? val.toString() : val),
    2,
  );
}

function formatAssetKey(b: {
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
}): string {
  if (b.asset_type === 'native') return 'XLM';
  if (b.asset_code && b.asset_issuer) return `${b.asset_code}:${b.asset_issuer}`;
  return b.asset_code ?? b.asset_type;
}

export function createDefaultSnapshotClients(networkName: string): SnapshotClients {
  const net = resolveNetwork(networkName);
  const horizon = new Horizon.Server(net.horizonUrl);
  const soroban = new rpc.Server(net.rpcUrl);

  return {
    async getLatestLedger() {
      const latest = await soroban.getLatestLedger();
      return latest.sequence;
    },
    async getAccount(accountId: string) {
      const acc = await horizon.accounts().accountId(accountId).call();
      return {
        sequence: acc.sequence,
        subentry_count: acc.subentry_count,
        balances: acc.balances as {
          asset_type: string;
          asset_code?: string;
          asset_issuer?: string;
          balance: string;
          limit?: string;
        }[],
        signers: acc.signers.map((s) => ({
          key: s.key,
          weight: s.weight,
          type: s.type,
        })),
      };
    },
    async getOffersCount(accountId: string) {
      const offers = await horizon.offers().forAccount(accountId).limit(200).call();
      return offers.records.length;
    },
    async getContractInstance(contractId: string) {
      const key = xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: new Address(contractId).toScAddress(),
          key: xdr.ScVal.scvLedgerKeyContractInstance(),
          durability: xdr.ContractDataDurability.persistent,
        }),
      );
      const res = await soroban.getLedgerEntries(key);
      const entry = res.entries?.[0];
      if (!entry) return null;
      return {
        lastModifiedLedgerSeq: entry.lastModifiedLedgerSeq,
        liveUntilLedgerSeq: entry.liveUntilLedgerSeq,
      };
    },
  };
}

export async function captureSnapshot(options: {
  network: string;
  accounts: string[];
  contracts: string[];
  includeTtl?: boolean;
  clients?: SnapshotClients;
  now?: Date;
}): Promise<StateSnapshot> {
  const net = resolveNetwork(options.network);
  const clients = options.clients ?? createDefaultSnapshotClients(net.name);

  for (const acc of options.accounts) {
    if (!StrKey.isValidEd25519PublicKey(acc)) {
      throw new Error(`Invalid Stellar account address: "${acc}"`);
    }
  }
  for (const cid of options.contracts) {
    if (!StrKey.isValidContract(cid)) {
      throw new Error(`Invalid Soroban contract ID: "${cid}"`);
    }
  }

  const [ledger, accountEntries, contractEntries] = await Promise.all([
    clients.getLatestLedger().catch(() => null),
    Promise.all(
      [...options.accounts].sort().map(async (accountId): Promise<SnapshotAccountEntry> => {
        try {
          const [acc, offersCount] = await Promise.all([
            clients.getAccount(accountId),
            clients.getOffersCount(accountId).catch(() => 0),
          ]);
          return {
            accountId,
            found: true,
            sequence: acc.sequence,
            subentryCount: acc.subentry_count,
            balances: acc.balances.map((b) => ({
              asset: formatAssetKey(b),
              balance: b.balance,
              ...(b.limit !== undefined ? { limit: b.limit } : {}),
            })),
            signers: acc.signers,
            offersCount,
          };
        } catch (error: unknown) {
          return {
            accountId,
            found: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    ),
    Promise.all(
      [...options.contracts].sort().map(async (contractId): Promise<SnapshotContractEntry> => {
        try {
          const entry = await clients.getContractInstance(contractId);
          if (!entry) {
            return { contractId, found: false, error: 'Contract instance not found' };
          }
          return {
            contractId,
            found: true,
            lastModifiedLedgerSeq: entry.lastModifiedLedgerSeq,
            ...(options.includeTtl ? { liveUntilLedgerSeq: entry.liveUntilLedgerSeq } : {}),
            ...(entry.wasmHash ? { wasmHash: entry.wasmHash } : {}),
          };
        } catch (error: unknown) {
          return {
            contractId,
            found: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    ),
  ]);

  const accounts: Record<string, SnapshotAccountEntry> = {};
  for (const entry of accountEntries) {
    accounts[entry.accountId] = entry;
  }

  const contracts: Record<string, SnapshotContractEntry> = {};
  for (const entry of contractEntries) {
    contracts[entry.contractId] = entry;
  }

  return {
    capturedAt: (options.now ?? new Date()).toISOString(),
    network: net.name,
    ledger,
    accounts,
    contracts,
  };
}

export function diffSnapshots(snapA: StateSnapshot, snapB: StateSnapshot): SnapshotDiffResult {
  const accountIds = Array.from(
    new Set([...Object.keys(snapA.accounts), ...Object.keys(snapB.accounts)]),
  ).sort();
  const accounts: AccountDiffEntry[] = [];

  for (const accountId of accountIds) {
    const a = snapA.accounts[accountId];
    const b = snapB.accounts[accountId];
    const entry: AccountDiffEntry = { accountId, balanceDeltas: [] };

    if (a?.sequence && b?.sequence && a.sequence !== b.sequence) {
      const delta = (BigInt(b.sequence) - BigInt(a.sequence)).toString();
      entry.sequenceDelta = { before: a.sequence, after: b.sequence, delta };
    }

    const balA = new Map((a?.balances ?? []).map((x) => [x.asset, x.balance]));
    const balB = new Map((b?.balances ?? []).map((x) => [x.asset, x.balance]));
    const assets = Array.from(new Set([...balA.keys(), ...balB.keys()])).sort();

    for (const asset of assets) {
      const before = balA.get(asset) ?? '0';
      const after = balB.get(asset) ?? '0';
      if (before !== after) {
        const deltaNum = Number(after) - Number(before);
        const delta = Number.isFinite(deltaNum) ? deltaNum.toFixed(7) : '0';
        entry.balanceDeltas.push({ asset, before, after, delta });
      }
    }

    if (entry.sequenceDelta || entry.balanceDeltas.length > 0) {
      accounts.push(entry);
    }
  }

  const contractIds = Array.from(
    new Set([...Object.keys(snapA.contracts), ...Object.keys(snapB.contracts)]),
  ).sort();
  const contracts: ContractDiffEntry[] = [];

  for (const contractId of contractIds) {
    const a = snapA.contracts[contractId];
    const b = snapB.contracts[contractId];
    const entry: ContractDiffEntry = { contractId };

    const ttlA = a?.liveUntilLedgerSeq ?? null;
    const ttlB = b?.liveUntilLedgerSeq ?? null;
    if (ttlA !== ttlB) {
      entry.ttlDelta = {
        before: ttlA,
        after: ttlB,
        delta: ttlA !== null && ttlB !== null ? ttlB - ttlA : null,
      };
    }

    const modA = a?.lastModifiedLedgerSeq ?? null;
    const modB = b?.lastModifiedLedgerSeq ?? null;
    if (modA !== modB) {
      entry.ledgerModifiedChanged = { before: modA, after: modB };
    }

    if (entry.ttlDelta || entry.ledgerModifiedChanged) {
      contracts.push(entry);
    }
  }

  return {
    ledgerBefore: snapA.ledger,
    ledgerAfter: snapB.ledger,
    accounts,
    contracts,
  };
}

export const snapshotCommand = new Command('snapshot')
  .description('Capture and diff Stellar account and Soroban contract state snapshots')
  .option(
    '-a, --account <publicKey>',
    'Account public key (G...) to capture, repeatable',
    collectValues,
    [],
  )
  .option(
    '-c, --contract <contractId>',
    'Soroban contract ID (C...) to capture, repeatable',
    collectValues,
    [],
  )
  .option('-n, --network <network>', 'Network to query (testnet, mainnet, futurenet)', 'testnet')
  .option('-o, --out <file>', 'Write snapshot JSON to a file')
  .option('--include-ttl', 'Include Soroban contract liveUntilLedgerSeq TTL metadata')
  .action(
    async (options: {
      account: string[];
      contract: string[];
      network: string;
      out?: string;
      includeTtl?: boolean;
    }) => {
      try {
        if (options.account.length === 0 && options.contract.length === 0) {
          throw new Error('Specify at least one --account <G...> or --contract <C...> target.');
        }
        const snapshot = await captureSnapshot({
          network: options.network,
          accounts: options.account,
          contracts: options.contract,
          includeTtl: options.includeTtl,
        });
        const output = serializeDeterministic(snapshot);
        if (options.out) {
          writeFileSync(options.out, `${output}\n`, 'utf-8');
          console.log(`Snapshot written to ${options.out}`);
        } else {
          console.log(output);
        }
      } catch (error: unknown) {
        errorSafe(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
    },
  );

snapshotCommand
  .command('diff <snapA> <snapB>')
  .description('Compare balance, sequence, and contract TTL changes between two snapshots')
  .option('--json', 'Output diff result as JSON')
  .action((snapAPath: string, snapBPath: string, options: { json?: boolean }) => {
    try {
      const snapA = JSON.parse(readFileSync(snapAPath, 'utf-8')) as StateSnapshot;
      const snapB = JSON.parse(readFileSync(snapBPath, 'utf-8')) as StateSnapshot;
      const diff = diffSnapshots(snapA, snapB);

      if (options.json) {
        console.log(serializeDeterministic(diff));
        return;
      }

      if (diff.accounts.length === 0 && diff.contracts.length === 0) {
        console.log('No state differences detected between snapshots.');
        return;
      }

      console.log(
        `Snapshot diff (ledger ${diff.ledgerBefore ?? '?'} -> ${diff.ledgerAfter ?? '?'}):`,
      );
      for (const acc of diff.accounts) {
        console.log(`Account ${acc.accountId}:`);
        if (acc.sequenceDelta) {
          console.log(
            `  sequence: ${acc.sequenceDelta.before} -> ${acc.sequenceDelta.after} (${acc.sequenceDelta.delta})`,
          );
        }
        for (const bal of acc.balanceDeltas) {
          console.log(`  ${bal.asset}: ${bal.before} -> ${bal.after} (delta ${bal.delta})`);
        }
      }
      for (const c of diff.contracts) {
        console.log(`Contract ${c.contractId}:`);
        if (c.ttlDelta) {
          console.log(
            `  TTL: ${c.ttlDelta.before ?? 'none'} -> ${c.ttlDelta.after ?? 'none'} (delta ${c.ttlDelta.delta ?? 'n/a'})`,
          );
        }
        if (c.ledgerModifiedChanged) {
          console.log(
            `  lastModifiedLedgerSeq: ${c.ledgerModifiedChanged.before ?? 'none'} -> ${c.ledgerModifiedChanged.after ?? 'none'}`,
          );
        }
      }
    } catch (error: unknown) {
      errorSafe(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  });
