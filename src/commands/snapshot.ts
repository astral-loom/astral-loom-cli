import { Command } from 'commander';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import { Horizon, StrKey, rpc } from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import {
  buildContractCodeLedgerKey,
  buildInstanceLedgerKey,
  extractWasmHashFromEntry,
} from './soroban-extend-ttl.js';
import { resolveAddressOrAlias } from '../config/aliases.js';
import { resolveNetwork, savedEndpoint } from '../network.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';
import { withSpinner } from '../ui/spinner.js';

export interface AccountBalanceSnapshot {
  asset: string;
  balance: string;
  limit?: string;
}

export interface AccountSignerSnapshot {
  key: string;
  weight: number;
  type: string;
}

export interface AccountOfferSnapshot {
  id: string;
  selling: string;
  buying: string;
  amount: string;
  price: string;
}

export interface AccountSnapshot {
  address: string;
  found: boolean;
  sequence?: string;
  subentryCount?: number;
  balances?: AccountBalanceSnapshot[];
  signers?: AccountSignerSnapshot[];
  offers?: AccountOfferSnapshot[];
  error?: string;
}

export interface ContractSnapshot {
  contractId: string;
  found: boolean;
  wasmHash?: string;
  instanceLiveUntilLedgerSeq?: number | null;
  codeLiveUntilLedgerSeq?: number | null;
  error?: string;
}

export interface StateSnapshot {
  capturedAt: string;
  network: string;
  ledger: number;
  accounts: Record<string, AccountSnapshot>;
  contracts: Record<string, ContractSnapshot>;
}

export interface BalanceDelta {
  asset: string;
  before: string;
  after: string;
  delta: string;
}

export interface AccountDiff {
  address: string;
  status: 'added' | 'removed' | 'changed';
  sequenceBefore?: string;
  sequenceAfter?: string;
  sequenceDelta?: string;
  balanceDeltas: BalanceDelta[];
}

export interface ContractTtlDiff {
  contractId: string;
  status: 'added' | 'removed' | 'changed';
  instanceTtlBefore?: number | null;
  instanceTtlAfter?: number | null;
  instanceTtlDelta?: number | null;
  codeTtlBefore?: number | null;
  codeTtlAfter?: number | null;
  codeTtlDelta?: number | null;
}

export interface SnapshotDiffResult {
  networkA: string;
  networkB: string;
  ledgerA: number;
  ledgerB: number;
  ledgerDelta: number;
  accounts: AccountDiff[];
  contracts: ContractTtlDiff[];
}

export function serializeSnapshot(value: unknown): string {
  return `${JSON.stringify(
    value,
    (_key, val: unknown) => (typeof val === 'bigint' ? val.toString() : val),
    2,
  )}\n`;
}

function collectOption(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function formatAssetKey(balance: Record<string, unknown>): string {
  const assetType = String(balance.asset_type ?? 'native');
  if (assetType === 'native') return 'XLM';
  if (assetType === 'liquidity_pool_shares') {
    return `LP:${String(balance.liquidity_pool_id ?? 'pool')}`;
  }
  const code = String(balance.asset_code ?? 'UNKNOWN');
  const issuer = String(balance.asset_issuer ?? '');
  return issuer ? `${code}:${issuer}` : code;
}

function formatOfferAsset(asset: Record<string, unknown> | undefined): string {
  if (!asset) return 'UNKNOWN';
  if (asset.asset_type === 'native') return 'XLM';
  const code = String(asset.asset_code ?? 'UNKNOWN');
  const issuer = String(asset.asset_issuer ?? '');
  return issuer ? `${code}:${issuer}` : code;
}

function decimalToStroops(raw: string): bigint {
  const trimmed = raw.trim();
  const negative = trimmed.startsWith('-');
  const unsigned = negative ? trimmed.slice(1) : trimmed;
  const [whole = '0', frac = ''] = unsigned.split('.');
  const paddedFrac = frac.padEnd(7, '0').slice(0, 7);
  const value = BigInt(whole || '0') * 10_000_000n + BigInt(paddedFrac || '0');
  return negative ? -value : value;
}

function stroopsToDecimal(stroops: bigint): string {
  const negative = stroops < 0n;
  const abs = negative ? -stroops : stroops;
  const whole = abs / 10_000_000n;
  const frac = (abs % 10_000_000n).toString().padStart(7, '0');
  const sign = negative ? '-' : stroops > 0n ? '+' : '';
  return `${sign}${whole.toString()}.${frac}`;
}

async function fetchAccountSnapshot(
  horizon: Horizon.Server,
  address: string,
): Promise<AccountSnapshot> {
  try {
    const account = await horizon.accounts().accountId(address).call();
    let offers: AccountOfferSnapshot[] = [];
    try {
      const offersResp = await horizon.offers().forAccount(address).limit(200).call();
      offers = (offersResp.records ?? []).map((rec) => {
        const raw = rec as unknown as Record<string, unknown>;
        return {
          id: String(raw.id ?? ''),
          selling: formatOfferAsset(raw.selling as Record<string, unknown> | undefined),
          buying: formatOfferAsset(raw.buying as Record<string, unknown> | undefined),
          amount: String(raw.amount ?? '0'),
          price: String(raw.price ?? '0'),
        };
      });
    } catch {
      offers = [];
    }

    const balances: AccountBalanceSnapshot[] = (account.balances ?? [])
      .map((b) => {
        const raw = b as unknown as Record<string, unknown>;
        const entry: AccountBalanceSnapshot = {
          asset: formatAssetKey(raw),
          balance: String(raw.balance ?? '0'),
        };
        if (raw.limit !== undefined) {
          entry.limit = String(raw.limit);
        }
        return entry;
      })
      .sort((a, b) => a.asset.localeCompare(b.asset));

    const signers: AccountSignerSnapshot[] = (account.signers ?? [])
      .map((s) => ({
        key: s.key,
        weight: s.weight,
        type: s.type,
      }))
      .sort((a, b) => a.key.localeCompare(b.key));

    return {
      address,
      found: true,
      sequence: account.sequence,
      subentryCount: account.subentry_count,
      balances,
      signers,
      offers,
    };
  } catch (error: unknown) {
    return {
      address,
      found: false,
      error: redactSecrets(error instanceof Error ? error.message : String(error)),
    };
  }
}

async function fetchContractSnapshot(
  rpcServer: rpc.Server,
  contractId: string,
  includeTtl: boolean,
): Promise<ContractSnapshot> {
  try {
    const instanceKey = buildInstanceLedgerKey(contractId);
    const instanceResp = await rpcServer.getLedgerEntries(instanceKey);
    const entry = instanceResp.entries?.[0];
    if (!entry) {
      return {
        contractId,
        found: false,
        error: 'Contract instance entry not found on-chain',
      };
    }

    const wasmHashBuf = extractWasmHashFromEntry(entry.val);
    const wasmHash = wasmHashBuf ? wasmHashBuf.toString('hex') : undefined;
    const snap: ContractSnapshot = {
      contractId,
      found: true,
      ...(wasmHash ? { wasmHash } : {}),
    };

    if (includeTtl) {
      snap.instanceLiveUntilLedgerSeq = entry.liveUntilLedgerSeq ?? null;
      if (wasmHashBuf) {
        const codeKey = buildContractCodeLedgerKey(wasmHashBuf);
        const codeResp = await rpcServer.getLedgerEntries(codeKey);
        snap.codeLiveUntilLedgerSeq = codeResp.entries?.[0]?.liveUntilLedgerSeq ?? null;
      } else {
        snap.codeLiveUntilLedgerSeq = null;
      }
    }

    return snap;
  } catch (error: unknown) {
    return {
      contractId,
      found: false,
      error: redactSecrets(error instanceof Error ? error.message : String(error)),
    };
  }
}

export interface CaptureSnapshotOptions {
  accounts: string[];
  contracts: string[];
  network: string;
  rpcUrl?: string;
  includeTtl?: boolean;
  capturedAt?: string;
}

export async function captureSnapshot(options: CaptureSnapshotOptions): Promise<StateSnapshot> {
  const netConfig = resolveNetwork(options.network);
  const savedConfig = readConfig();
  const rpcUrl =
    options.rpcUrl || savedEndpoint(savedConfig, netConfig, 'rpcUrl') || netConfig.rpcUrl;

  const resolvedAccounts = options.accounts.map((raw) => {
    const addr = resolveAddressOrAlias(raw, netConfig.name);
    if (!StrKey.isValidEd25519PublicKey(addr)) {
      throw new Error(`Invalid Stellar account public key: "${addr}"`);
    }
    return addr;
  });

  const resolvedContracts = options.contracts.map((raw) => {
    const id = resolveAddressOrAlias(raw, netConfig.name);
    if (!StrKey.isValidContract(id)) {
      throw new Error(`Invalid Soroban contract ID: "${id}"`);
    }
    return id;
  });

  if (resolvedAccounts.length === 0 && resolvedContracts.length === 0) {
    throw new Error('Specify at least one --account <G...> or --contract <C...> target.');
  }

  const horizon = new Horizon.Server(netConfig.horizonUrl);
  const rpcServer = new rpc.Server(rpcUrl);

  const [latestLedgerResp, accountSnaps, contractSnaps] = await Promise.all([
    rpcServer.getLatestLedger(),
    Promise.all(resolvedAccounts.map((addr) => fetchAccountSnapshot(horizon, addr))),
    Promise.all(
      resolvedContracts.map((id) =>
        fetchContractSnapshot(rpcServer, id, Boolean(options.includeTtl)),
      ),
    ),
  ]);

  const accounts: Record<string, AccountSnapshot> = {};
  for (const snap of accountSnaps.sort((a, b) => a.address.localeCompare(b.address))) {
    accounts[snap.address] = snap;
  }

  const contracts: Record<string, ContractSnapshot> = {};
  for (const snap of contractSnaps.sort((a, b) => a.contractId.localeCompare(b.contractId))) {
    contracts[snap.contractId] = snap;
  }

  return {
    capturedAt: options.capturedAt ?? new Date().toISOString(),
    network: netConfig.name,
    ledger: latestLedgerResp.sequence,
    accounts,
    contracts,
  };
}

export function diffSnapshots(snapA: StateSnapshot, snapB: StateSnapshot): SnapshotDiffResult {
  const accountDiffs: AccountDiff[] = [];
  const allAccounts = Array.from(
    new Set([...Object.keys(snapA.accounts), ...Object.keys(snapB.accounts)]),
  ).sort();

  for (const address of allAccounts) {
    const a = snapA.accounts[address];
    const b = snapB.accounts[address];
    if (!a && b) {
      accountDiffs.push({
        address,
        status: 'added',
        sequenceAfter: b.sequence,
        balanceDeltas: (b.balances ?? []).map((bal) => ({
          asset: bal.asset,
          before: '0.0000000',
          after: bal.balance,
          delta: stroopsToDecimal(decimalToStroops(bal.balance)),
        })),
      });
      continue;
    }
    if (a && !b) {
      accountDiffs.push({
        address,
        status: 'removed',
        sequenceBefore: a.sequence,
        balanceDeltas: (a.balances ?? []).map((bal) => ({
          asset: bal.asset,
          before: bal.balance,
          after: '0.0000000',
          delta: stroopsToDecimal(-decimalToStroops(bal.balance)),
        })),
      });
      continue;
    }
    if (!a || !b) continue;

    const seqChanged = a.sequence !== b.sequence;
    let sequenceDelta: string | undefined;
    if (a.sequence && b.sequence) {
      sequenceDelta = (BigInt(b.sequence) - BigInt(a.sequence)).toString();
    }

    const balA = new Map((a.balances ?? []).map((x) => [x.asset, x.balance]));
    const balB = new Map((b.balances ?? []).map((x) => [x.asset, x.balance]));
    const allAssets = Array.from(new Set([...balA.keys(), ...balB.keys()])).sort();
    const balanceDeltas: BalanceDelta[] = [];

    for (const asset of allAssets) {
      const before = balA.get(asset) ?? '0.0000000';
      const after = balB.get(asset) ?? '0.0000000';
      const diffStroops = decimalToStroops(after) - decimalToStroops(before);
      if (diffStroops !== 0n) {
        balanceDeltas.push({
          asset,
          before,
          after,
          delta: stroopsToDecimal(diffStroops),
        });
      }
    }

    if (seqChanged || balanceDeltas.length > 0) {
      accountDiffs.push({
        address,
        status: 'changed',
        sequenceBefore: a.sequence,
        sequenceAfter: b.sequence,
        sequenceDelta,
        balanceDeltas,
      });
    }
  }

  const contractDiffs: ContractTtlDiff[] = [];
  const allContracts = Array.from(
    new Set([...Object.keys(snapA.contracts), ...Object.keys(snapB.contracts)]),
  ).sort();

  for (const contractId of allContracts) {
    const a = snapA.contracts[contractId];
    const b = snapB.contracts[contractId];
    if (!a && b) {
      contractDiffs.push({
        contractId,
        status: 'added',
        instanceTtlAfter: b.instanceLiveUntilLedgerSeq ?? null,
        codeTtlAfter: b.codeLiveUntilLedgerSeq ?? null,
      });
      continue;
    }
    if (a && !b) {
      contractDiffs.push({
        contractId,
        status: 'removed',
        instanceTtlBefore: a.instanceLiveUntilLedgerSeq ?? null,
        codeTtlBefore: a.codeLiveUntilLedgerSeq ?? null,
      });
      continue;
    }
    if (!a || !b) continue;

    const instA = a.instanceLiveUntilLedgerSeq ?? null;
    const instB = b.instanceLiveUntilLedgerSeq ?? null;
    const codeA = a.codeLiveUntilLedgerSeq ?? null;
    const codeB = b.codeLiveUntilLedgerSeq ?? null;

    if (instA !== instB || codeA !== codeB) {
      contractDiffs.push({
        contractId,
        status: 'changed',
        instanceTtlBefore: instA,
        instanceTtlAfter: instB,
        instanceTtlDelta: instA !== null && instB !== null ? instB - instA : null,
        codeTtlBefore: codeA,
        codeTtlAfter: codeB,
        codeTtlDelta: codeA !== null && codeB !== null ? codeB - codeA : null,
      });
    }
  }

  return {
    networkA: snapA.network,
    networkB: snapB.network,
    ledgerA: snapA.ledger,
    ledgerB: snapB.ledger,
    ledgerDelta: snapB.ledger - snapA.ledger,
    accounts: accountDiffs,
    contracts: contractDiffs,
  };
}

export function formatSnapshotDiff(diff: SnapshotDiffResult): string {
  const lines: string[] = [];
  lines.push(
    `Ledger: ${diff.ledgerA} -> ${diff.ledgerB} (${diff.ledgerDelta >= 0 ? '+' : ''}${diff.ledgerDelta})`,
  );

  if (diff.accounts.length === 0 && diff.contracts.length === 0) {
    lines.push('No differences detected.');
    return lines.join('\n');
  }

  if (diff.accounts.length > 0) {
    lines.push('\nAccounts:');
    for (const acc of diff.accounts) {
      lines.push(`  [${acc.status}] ${acc.address}`);
      if (acc.sequenceBefore !== acc.sequenceAfter) {
        lines.push(
          `    sequence: ${acc.sequenceBefore ?? 'n/a'} -> ${acc.sequenceAfter ?? 'n/a'}${acc.sequenceDelta ? ` (delta ${acc.sequenceDelta})` : ''}`,
        );
      }
      for (const bal of acc.balanceDeltas) {
        lines.push(`    balance ${bal.asset}: ${bal.before} -> ${bal.after} (${bal.delta})`);
      }
    }
  }

  if (diff.contracts.length > 0) {
    lines.push('\nContracts:');
    for (const c of diff.contracts) {
      lines.push(`  [${c.status}] ${c.contractId}`);
      if (c.instanceTtlBefore !== c.instanceTtlAfter) {
        lines.push(
          `    instance TTL: ${c.instanceTtlBefore ?? 'n/a'} -> ${c.instanceTtlAfter ?? 'n/a'}${c.instanceTtlDelta !== null && c.instanceTtlDelta !== undefined ? ` (${c.instanceTtlDelta >= 0 ? '+' : ''}${c.instanceTtlDelta})` : ''}`,
        );
      }
      if (c.codeTtlBefore !== c.codeTtlAfter) {
        lines.push(
          `    code TTL:     ${c.codeTtlBefore ?? 'n/a'} -> ${c.codeTtlAfter ?? 'n/a'}${c.codeTtlDelta !== null && c.codeTtlDelta !== undefined ? ` (${c.codeTtlDelta >= 0 ? '+' : ''}${c.codeTtlDelta})` : ''}`,
        );
      }
    }
  }

  return lines.join('\n');
}

export const snapshotCommand = new Command('snapshot')
  .description('Export complete Horizon account and Soroban contract state to JSON')
  .option(
    '--account <address>',
    'Account public key (G...) or @alias (repeatable)',
    collectOption,
    [],
  )
  .option('--contract <contractId>', 'Contract ID (C...) or @alias (repeatable)', collectOption, [])
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option('--out <file>', 'Write snapshot JSON to a file instead of stdout')
  .option('--include-ttl', 'Include Soroban contract instance and WASM code TTL metadata')
  .action(
    async (
      options: {
        account: string[];
        contract: string[];
        network: string;
        rpcUrl?: string;
        out?: string;
        includeTtl?: boolean;
      },
      command: Command,
    ) => {
      try {
        const savedConfig = readConfig();
        const isCliNetwork = command.getOptionValueSource('network') === 'cli';
        const targetNetwork = isCliNetwork
          ? options.network
          : savedConfig.network || options.network || 'testnet';

        const snap = await withSpinner(
          `Capturing ${targetNetwork} state snapshot...`,
          () =>
            captureSnapshot({
              accounts: options.account,
              contracts: options.contract,
              network: targetNetwork,
              rpcUrl: options.rpcUrl,
              includeTtl: options.includeTtl,
            }),
          { json: !options.out },
        );

        const serialized = serializeSnapshot(snap);
        if (options.out) {
          mkdirSync(dirname(options.out), { recursive: true });
          writeFileSync(options.out, serialized, 'utf-8');
          console.log(`Snapshot written to ${options.out} (ledger ${snap.ledger}).`);
          return;
        }
        console.log(serialized.trimEnd());
      } catch (error: unknown) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        errorSafe('Error capturing snapshot:', message);
        process.exitCode = 1;
      }
    },
  );

snapshotCommand
  .command('diff <snapA> <snapB>')
  .description('Compare balance, sequence, and contract TTL changes between two snapshots')
  .option('--json', 'Output diff as JSON')
  .action((snapAPath: string, snapBPath: string, options: { json?: boolean }) => {
    try {
      const snapA = JSON.parse(readFileSync(snapAPath, 'utf-8')) as StateSnapshot;
      const snapB = JSON.parse(readFileSync(snapBPath, 'utf-8')) as StateSnapshot;
      const diff = diffSnapshots(snapA, snapB);
      if (options.json) {
        console.log(JSON.stringify(diff, null, 2));
        return;
      }
      console.log(formatSnapshotDiff(diff));
    } catch (error: unknown) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      if (options.json) {
        errorSafe(JSON.stringify({ error: message }));
      } else {
        errorSafe('Error diffing snapshots:', message);
      }
      process.exitCode = 1;
    }
  });
