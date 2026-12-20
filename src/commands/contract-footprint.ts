import { Command } from 'commander';
import { Account, Contract, StrKey, TransactionBuilder, rpc, xdr } from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { parseCliScValArg } from './soroban-invoke.js';
import { SIMULATION_SOURCE_ACCOUNT, resolveNetwork } from '../network.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';

/** Ledger-key categories reported by the footprint analyzer. */
export type FootprintKeyCategory =
  | 'ContractCode'
  | 'ContractData(Instance)'
  | 'ContractData(Persistent)'
  | 'ContractData(Temporary)'
  | 'Account'
  | 'Trustline'
  | 'Other';

export const FOOTPRINT_KEY_CATEGORIES: FootprintKeyCategory[] = [
  'ContractCode',
  'ContractData(Instance)',
  'ContractData(Persistent)',
  'ContractData(Temporary)',
  'Account',
  'Trustline',
  'Other',
];

export interface FootprintLimits {
  /** Ceiling for read-only + read-write entries combined. */
  maxReadEntries: number;
  /** Ceiling for read-write entries. */
  maxWriteEntries: number;
  /** A single serialized ledger key larger than this is flagged oversized. */
  maxKeyBytes: number;
  /** Fraction of a ceiling (0-1) at which a warning is emitted. */
  warnRatio: number;
}

/**
 * Default warning thresholds. These mirror the per-transaction Soroban
 * resource ceilings shipped in recent network config settings (100 read
 * entries, 50 write entries), but config settings are network-governed and
 * can change, so every threshold is overridable from the CLI instead of
 * being treated as a protocol constant.
 */
export const DEFAULT_FOOTPRINT_LIMITS: FootprintLimits = {
  maxReadEntries: 100,
  maxWriteEntries: 50,
  maxKeyBytes: 512,
  warnRatio: 0.8,
};

export interface FootprintTypeBreakdown {
  count: number;
  /** Total serialized ledger-key bytes for this category. */
  bytes: number;
}

export interface FootprintSection {
  count: number;
  bytes: number;
  byType: Record<FootprintKeyCategory, FootprintTypeBreakdown>;
}

export interface OversizedKey {
  access: 'readOnly' | 'readWrite';
  category: FootprintKeyCategory;
  bytes: number;
  keyXdr: string;
}

export interface RedundantKey {
  category: FootprintKeyCategory;
  bytes: number;
  /** Total occurrences across both footprint lists. */
  occurrences: number;
  /** Where the duplicates were found, e.g. `readOnly x2, readWrite x1`. */
  locations: string;
  keyXdr: string;
}

export interface FootprintResources {
  instructions: number;
  diskReadBytes: number;
  writeBytes: number;
  resourceFee: string;
}

export interface FootprintReport {
  source: 'simulation' | 'xdr';
  contractId?: string;
  method?: string;
  network?: string;
  readOnly: FootprintSection;
  readWrite: FootprintSection;
  total: FootprintSection;
  resources?: FootprintResources;
  limits: FootprintLimits;
  oversized: OversizedKey[];
  redundant: RedundantKey[];
  warnings: string[];
}

/** Classifies one footprint ledger key into a report category. */
export function classifyLedgerKey(key: xdr.LedgerKey): FootprintKeyCategory {
  switch (key.type) {
    case 'contractCode':
      return 'ContractCode';
    case 'contractData': {
      if (key.contractData.key.type === 'scvLedgerKeyContractInstance') {
        return 'ContractData(Instance)';
      }
      return key.contractData.durability.name === 'temporary'
        ? 'ContractData(Temporary)'
        : 'ContractData(Persistent)';
    }
    case 'account':
      return 'Account';
    case 'trustline':
      return 'Trustline';
    default:
      return 'Other';
  }
}

function emptySection(): FootprintSection {
  const byType = {} as Record<FootprintKeyCategory, FootprintTypeBreakdown>;
  for (const category of FOOTPRINT_KEY_CATEGORIES) {
    byType[category] = { count: 0, bytes: 0 };
  }
  return { count: 0, bytes: 0, byType };
}

interface KeyOccurrence {
  access: 'readOnly' | 'readWrite';
  category: FootprintKeyCategory;
  bytes: number;
  keyXdr: string;
}

function collectSection(
  keys: xdr.LedgerKey[],
  access: 'readOnly' | 'readWrite',
  occurrences: KeyOccurrence[],
): FootprintSection {
  const section = emptySection();
  for (const key of keys) {
    const category = classifyLedgerKey(key);
    const bytes = key.toXDR().length;
    section.count += 1;
    section.bytes += bytes;
    section.byType[category].count += 1;
    section.byType[category].bytes += bytes;
    occurrences.push({ access, category, bytes, keyXdr: key.toXDR('base64') });
  }
  return section;
}

function mergeSections(a: FootprintSection, b: FootprintSection): FootprintSection {
  const total = emptySection();
  total.count = a.count + b.count;
  total.bytes = a.bytes + b.bytes;
  for (const category of FOOTPRINT_KEY_CATEGORIES) {
    total.byType[category].count = a.byType[category].count + b.byType[category].count;
    total.byType[category].bytes = a.byType[category].bytes + b.byType[category].bytes;
  }
  return total;
}

function findRedundant(occurrences: KeyOccurrence[]): RedundantKey[] {
  const groups = new Map<string, KeyOccurrence[]>();
  for (const occurrence of occurrences) {
    const group = groups.get(occurrence.keyXdr);
    if (group) {
      group.push(occurrence);
    } else {
      groups.set(occurrence.keyXdr, [occurrence]);
    }
  }
  const redundant: RedundantKey[] = [];
  for (const [keyXdr, group] of groups) {
    if (group.length < 2) {
      continue;
    }
    const readOnlyCount = group.filter((o) => o.access === 'readOnly').length;
    const readWriteCount = group.length - readOnlyCount;
    const locations = [
      readOnlyCount > 0 ? `readOnly x${readOnlyCount}` : '',
      readWriteCount > 0 ? `readWrite x${readWriteCount}` : '',
    ]
      .filter(Boolean)
      .join(', ');
    redundant.push({
      category: group[0].category,
      bytes: group[0].bytes,
      occurrences: group.length,
      locations,
      keyXdr,
    });
  }
  return redundant;
}

function thresholdWarnings(report: {
  readOnly: FootprintSection;
  readWrite: FootprintSection;
  total: FootprintSection;
  limits: FootprintLimits;
}): string[] {
  const { limits } = report;
  const warnings: string[] = [];
  const checks: Array<{ label: string; value: number; ceiling: number }> = [
    {
      label: 'read entries (readOnly + readWrite)',
      value: report.total.count,
      ceiling: limits.maxReadEntries,
    },
    {
      label: 'write entries (readWrite)',
      value: report.readWrite.count,
      ceiling: limits.maxWriteEntries,
    },
  ];
  for (const check of checks) {
    if (check.value >= check.ceiling) {
      warnings.push(
        `${check.label}: ${check.value} meets or exceeds the ceiling of ${check.ceiling}`,
      );
    } else if (check.value >= check.ceiling * limits.warnRatio) {
      const percent = Math.round((check.value / check.ceiling) * 100);
      warnings.push(
        `${check.label}: ${check.value}/${check.ceiling} (${percent}%) is approaching the ceiling`,
      );
    }
  }
  return warnings;
}

/**
 * Analyzes a Soroban ledger footprint: per-access and per-type key counts and
 * serialized key bytes, oversized keys, redundant (duplicated) keys, and
 * threshold warnings as counts approach their ceilings.
 */
export function analyzeFootprint(
  footprint: xdr.LedgerFootprint,
  limits: FootprintLimits = DEFAULT_FOOTPRINT_LIMITS,
): Omit<FootprintReport, 'source' | 'contractId' | 'method' | 'network' | 'resources'> {
  const occurrences: KeyOccurrence[] = [];
  const readOnly = collectSection(footprint.readOnly, 'readOnly', occurrences);
  const readWrite = collectSection(footprint.readWrite, 'readWrite', occurrences);
  const total = mergeSections(readOnly, readWrite);
  const oversized = occurrences
    .filter((o) => o.bytes > limits.maxKeyBytes)
    .map(({ access, category, bytes, keyXdr }) => ({ access, category, bytes, keyXdr }));
  const redundant = findRedundant(occurrences);
  const warnings = thresholdWarnings({ readOnly, readWrite, total, limits });
  if (oversized.length > 0) {
    warnings.push(
      `${oversized.length} oversized key(s) exceed ${limits.maxKeyBytes} serialized bytes`,
    );
  }
  if (redundant.length > 0) {
    warnings.push(
      `${redundant.length} redundant key(s) appear more than once across the footprint`,
    );
  }
  return { readOnly, readWrite, total, limits, oversized, redundant, warnings };
}

function resourcesFromTransactionData(data: xdr.SorobanTransactionData): FootprintResources {
  return {
    instructions: data.resources.instructions,
    diskReadBytes: data.resources.diskReadBytes,
    writeBytes: data.resources.writeBytes,
    resourceFee: data.resourceFee.toString(),
  };
}

export interface ExtractedFootprint {
  footprint: xdr.LedgerFootprint;
  resources?: FootprintResources;
}

function sorobanDataFromEnvelope(envelope: xdr.TransactionEnvelope): xdr.SorobanTransactionData {
  const tx =
    envelope.type === 'envelopeTypeTxFeeBump'
      ? envelope.feeBump.tx.innerTx.v1.tx
      : envelope.type === 'envelopeTypeTx'
        ? envelope.v1.tx
        : undefined;
  if (!tx || tx.ext.type !== 'sorobanData') {
    throw new Error(
      'Transaction envelope carries no Soroban transaction data (footprint); ' +
        'pass an assembled Soroban transaction, SorobanTransactionData XDR, or LedgerFootprint XDR',
    );
  }
  return tx.ext.sorobanData;
}

/**
 * Extracts a footprint from offline base64 XDR. Accepts an assembled
 * transaction envelope (v1 or fee-bump) with Soroban data, a bare
 * `SorobanTransactionData`, or a bare `LedgerFootprint`.
 */
export function extractFootprintFromXdr(base64Xdr: string): ExtractedFootprint {
  const raw = Buffer.from(base64Xdr.trim(), 'base64');
  if (raw.length < 4) {
    throw new Error('Invalid XDR: input is too short to be a footprint-bearing structure');
  }
  // Envelope discriminants: 2 = v1 transaction, 5 = fee-bump. A bare
  // LedgerFootprint starts with its readOnly array length, which can also be
  // 2 or 5, so a failed envelope parse falls through to the other formats.
  // An envelope that parses but has no Soroban data still errors above.
  const discriminant = raw.readInt32BE(0);
  if (discriminant === 2 || discriminant === 5) {
    let envelope: xdr.TransactionEnvelope | undefined;
    try {
      envelope = xdr.TransactionEnvelope.fromXDR(base64Xdr, 'base64');
    } catch {
      envelope = undefined;
    }
    if (envelope) {
      const data = sorobanDataFromEnvelope(envelope);
      return {
        footprint: data.resources.footprint,
        resources: resourcesFromTransactionData(data),
      };
    }
  }
  try {
    const data = xdr.SorobanTransactionData.fromXDR(base64Xdr, 'base64');
    return {
      footprint: data.resources.footprint,
      resources: resourcesFromTransactionData(data),
    };
  } catch {
    const footprint = xdr.LedgerFootprint.fromXDR(base64Xdr, 'base64');
    return { footprint };
  }
}

function formatSectionLines(label: string, section: FootprintSection): string[] {
  const lines = [`${label}: ${section.count} key(s), ${section.bytes} serialized key byte(s)`];
  for (const category of FOOTPRINT_KEY_CATEGORIES) {
    const breakdown = section.byType[category];
    if (breakdown.count > 0) {
      lines.push(`  ${category}: ${breakdown.count} key(s), ${breakdown.bytes} byte(s)`);
    }
  }
  return lines;
}

/** Formats a footprint report as human-readable text. */
export function formatFootprintReport(report: FootprintReport): string {
  const lines: string[] = [];
  const target =
    report.source === 'simulation'
      ? `simulation of ${report.contractId}.${report.method} (${report.network})`
      : 'offline XDR';
  lines.push(`Footprint analysis for ${target}`);
  lines.push(...formatSectionLines('Read-only', report.readOnly));
  lines.push(...formatSectionLines('Read-write', report.readWrite));
  lines.push(...formatSectionLines('Total', report.total));
  if (report.resources) {
    lines.push(
      `Resources: ${report.resources.instructions} instruction(s), ` +
        `${report.resources.diskReadBytes} disk read byte(s), ` +
        `${report.resources.writeBytes} write byte(s), ` +
        `resource fee ${report.resources.resourceFee} stroop(s)`,
    );
  }
  for (const key of report.oversized) {
    lines.push(`⚠️  Oversized ${key.category} key in ${key.access}: ${key.bytes} byte(s)`);
  }
  for (const key of report.redundant) {
    lines.push(
      `⚠️  Redundant ${key.category} key (${key.bytes} byte(s)) appears ${key.occurrences} times (${key.locations})`,
    );
  }
  for (const warning of report.warnings) {
    lines.push(`⚠️  ${warning}`);
  }
  if (report.warnings.length === 0) {
    lines.push('✅ No footprint threshold warnings.');
  }
  return lines.join('\n');
}

function parsePositiveIntOption(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${flag} must be a positive integer, got "${value}"`);
  }
  return parsed;
}

function parseWarnRatioOption(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) {
    throw new Error(`--warn-ratio must be a number in (0, 1], got "${value}"`);
  }
  return parsed;
}

interface FootprintCommandOptions {
  xdr?: string;
  network: string;
  rpcUrl?: string;
  source: string;
  json?: boolean;
  maxReadEntries?: string;
  maxWriteEntries?: string;
  maxKeyBytes?: string;
  warnRatio?: string;
}

function limitsFromOptions(options: FootprintCommandOptions): FootprintLimits {
  return {
    maxReadEntries: options.maxReadEntries
      ? parsePositiveIntOption(options.maxReadEntries, '--max-read-entries')
      : DEFAULT_FOOTPRINT_LIMITS.maxReadEntries,
    maxWriteEntries: options.maxWriteEntries
      ? parsePositiveIntOption(options.maxWriteEntries, '--max-write-entries')
      : DEFAULT_FOOTPRINT_LIMITS.maxWriteEntries,
    maxKeyBytes: options.maxKeyBytes
      ? parsePositiveIntOption(options.maxKeyBytes, '--max-key-bytes')
      : DEFAULT_FOOTPRINT_LIMITS.maxKeyBytes,
    warnRatio: options.warnRatio
      ? parseWarnRatioOption(options.warnRatio)
      : DEFAULT_FOOTPRINT_LIMITS.warnRatio,
  };
}

export const contractFootprintCommand = new Command('footprint-analyze')
  .description(
    'Audit a Soroban invocation footprint (ledger-key counts/bytes by type) against resource ceilings',
  )
  .argument('[contractId]', 'Contract ID (C...) for live simulation')
  .argument('[method]', 'Method name for live simulation')
  .argument(
    '[args...]',
    'Arguments (JSON values or typed prefixes like address:G..., u32:1, i128:100)',
  )
  .option(
    '--xdr <assembledXdr>',
    'Offline base64 XDR: assembled transaction envelope, SorobanTransactionData, or LedgerFootprint',
  )
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option(
    '-s, --source <address>',
    'Source account address used for live simulation',
    SIMULATION_SOURCE_ACCOUNT,
  )
  .option('--json', 'Output the footprint report as JSON')
  .option('--max-read-entries <n>', 'Read-entry ceiling (readOnly + readWrite)')
  .option('--max-write-entries <n>', 'Write-entry ceiling (readWrite)')
  .option('--max-key-bytes <n>', 'Flag single keys larger than this many serialized bytes')
  .option('--warn-ratio <ratio>', 'Warn at this fraction of a ceiling, in (0, 1] (default 0.8)')
  .action(
    async (
      contractId: string | undefined,
      method: string | undefined,
      args: string[],
      options: FootprintCommandOptions,
      command: Command,
    ) => {
      try {
        if (options.xdr && contractId) {
          errorSafe('❌ Specify either --xdr <assembledXdr> or <contractId> <method>, not both.');
          process.exitCode = 1;
          return;
        }
        if (!options.xdr && (!contractId || !method)) {
          errorSafe('❌ Provide either --xdr <assembledXdr> or <contractId> <method> [args...].');
          process.exitCode = 1;
          return;
        }

        const limits = limitsFromOptions(options);
        let report: FootprintReport;
        let restoreRequired = false;

        if (options.xdr) {
          const extracted = extractFootprintFromXdr(options.xdr);
          report = {
            source: 'xdr',
            ...analyzeFootprint(extracted.footprint, limits),
            resources: extracted.resources,
          };
        } else {
          if (!StrKey.isValidContract(contractId!)) {
            errorSafe(`❌ Invalid Soroban contract ID: "${contractId}"`);
            process.exitCode = 1;
            return;
          }
          const savedConfig = readConfig();
          const isCliNetwork = command.getOptionValueSource('network') === 'cli';
          const targetNetwork = isCliNetwork
            ? options.network
            : savedConfig.network || options.network || 'testnet';
          const netConfig = resolveNetwork(targetNetwork);
          const rpcUrl = options.rpcUrl || savedConfig.rpcUrl || netConfig.rpcUrl;
          const server = new rpc.Server(rpcUrl);
          const contract = new Contract(contractId!);
          const scValArgs = args.map((argStr) => parseCliScValArg(argStr));
          const account = new Account(options.source, '0');
          const tx = new TransactionBuilder(account, {
            fee: '100',
            networkPassphrase: netConfig.networkPassphrase,
          })
            .addOperation(contract.call(method!, ...scValArgs))
            .setTimeout(30)
            .build();

          const simResult = await server.simulateTransaction(tx);
          if (rpc.Api.isSimulationError(simResult)) {
            errorSafe('❌ Simulation Error:', redactSecrets(simResult.error));
            process.exitCode = 1;
            return;
          }
          if (!rpc.Api.isSimulationSuccess(simResult)) {
            errorSafe('❌ Simulation failed or incomplete');
            process.exitCode = 1;
            return;
          }
          restoreRequired = rpc.Api.isSimulationRestore(simResult);
          const data = simResult.transactionData.build();
          report = {
            source: 'simulation',
            contractId,
            method,
            network: netConfig.name,
            ...analyzeFootprint(data.resources.footprint, limits),
            resources: resourcesFromTransactionData(data),
          };
          if (restoreRequired) {
            report.warnings.push(
              'Simulation requires state restoration before invocation; footprint shown is from the simulated transaction data',
            );
          }
        }

        if (options.json) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(formatFootprintReport(report));
        }
        if (restoreRequired) {
          process.exitCode = 1;
        }
      } catch (error: unknown) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        errorSafe('❌ Error:', message);
        process.exitCode = 1;
      }
    },
  );
