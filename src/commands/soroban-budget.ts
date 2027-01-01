import { Command } from 'commander';
import Table from 'cli-table3';
import { Account, Contract, StrKey, TransactionBuilder, rpc, xdr } from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { parseCliScValArg } from '../soroban/scval-parser.js';
import { SIMULATION_SOURCE_ACCOUNT, resolveNetwork, savedEndpoint } from '../network.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';

export interface SorobanNetworkLimits {
  cpuInstructions: number;
  memoryBytes: number;
  readLedgerBytes: number;
  writeLedgerBytes: number;
  readEntries: number;
  writeEntries: number;
}

/** Default Stellar network Soroban resource ceilings. */
export const SOROBAN_NETWORK_LIMITS: SorobanNetworkLimits = {
  cpuInstructions: 100_000_000,
  memoryBytes: 40 * 1024 * 1024,
  readLedgerBytes: 200_000,
  writeLedgerBytes: 100_000,
  readEntries: 100,
  writeEntries: 50,
};

export interface BudgetResources {
  cpuInstructions: number;
  memoryBytes: number;
  readLedgerBytes: number;
  writeLedgerBytes: number;
  readEntries: number;
  writeEntries: number;
  footprintReadBytes: number;
  footprintWriteBytes: number;
  footprintTotalBytes: number;
  eventCount: number;
  eventBytes: number;
}

export interface BudgetFees {
  total: string;
  minResourceFee: string;
  resourceFee: string;
  inclusionFee: string;
  refundable: string;
  nonRefundable: string;
}

export interface BudgetMetric {
  key: string;
  label: string;
  used: number;
  limit: number;
  ratio: number;
  percent: number;
  warning: boolean;
  unit: string;
}

export interface BudgetReport {
  contractId: string;
  method: string;
  network: string;
  restoreRequired: boolean;
  restoreMinResourceFee?: string;
  resources: BudgetResources;
  fees: BudgetFees;
  limits: SorobanNetworkLimits;
  metrics: BudgetMetric[];
  warnings: string[];
  failAboveFee?: string;
  feeThresholdExceeded: boolean;
}

function toNumeric(value: string | number | bigint | undefined): number {
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'bigint') {
    return Number(value);
  }
  if (typeof value === 'string' && value.trim() !== '') {
    return Number(value);
  }
  return 0;
}

function footprintBytes(keys: xdr.LedgerKey[]): number {
  let total = 0;
  for (const key of keys) {
    total += key.toXDR().length;
  }
  return total;
}

/** Estimates the serialized size of simulation diagnostic events. */
export function estimateEventBytes(events: unknown[]): number {
  let total = 0;
  for (const event of events) {
    if (event && typeof (event as { toXDR?: unknown }).toXDR === 'function') {
      try {
        total += (event as { toXDR(format: string): Uint8Array }).toXDR('raw').length;
      } catch {
        // Ignore events that cannot be serialized.
      }
    }
  }
  return total;
}

/** Computes utilization metrics with warnings above 80%. */
export function buildBudgetMetrics(
  resources: BudgetResources,
  limits: SorobanNetworkLimits = SOROBAN_NETWORK_LIMITS,
): BudgetMetric[] {
  const rows: Array<{ key: string; label: string; used: number; limit: number; unit: string }> = [
    {
      key: 'cpu',
      label: 'CPU instructions',
      used: resources.cpuInstructions,
      limit: limits.cpuInstructions,
      unit: 'insns',
    },
    {
      key: 'memory',
      label: 'Memory bytes',
      used: resources.memoryBytes,
      limit: limits.memoryBytes,
      unit: 'bytes',
    },
    {
      key: 'read-bytes',
      label: 'Read ledger bytes',
      used: resources.readLedgerBytes,
      limit: limits.readLedgerBytes,
      unit: 'bytes',
    },
    {
      key: 'write-bytes',
      label: 'Write ledger bytes',
      used: resources.writeLedgerBytes,
      limit: limits.writeLedgerBytes,
      unit: 'bytes',
    },
    {
      key: 'read-entries',
      label: 'Read entries',
      used: resources.readEntries,
      limit: limits.readEntries,
      unit: 'entries',
    },
    {
      key: 'write-entries',
      label: 'Write entries',
      used: resources.writeEntries,
      limit: limits.writeEntries,
      unit: 'entries',
    },
  ];
  return rows.map((row) => {
    const ratio = row.limit > 0 ? row.used / row.limit : 0;
    return {
      ...row,
      ratio,
      percent: Math.round(ratio * 100),
      warning: ratio > 0.8,
    };
  });
}

/** Parses the --fail-above-fee threshold in stroops. */
export function parseFailAboveFee(value: string | undefined): bigint | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!/^\d+$/.test(value.trim())) {
    throw new Error(`--fail-above-fee must be a non-negative integer, got "${value}"`);
  }
  return BigInt(value.trim());
}

interface LegacyCost {
  cpuInsns?: string | number | bigint;
  memBytes?: string | number | bigint;
}

/** Extracts a full budget report from a successful simulation response. */
export function buildBudgetReport(
  simResult: rpc.Api.SimulateTransactionSuccessResponse,
  context: {
    contractId: string;
    method: string;
    network: string;
    failAboveFee?: bigint;
    restoreRequired?: boolean;
    restoreMinResourceFee?: string;
  },
): BudgetReport {
  const data = simResult.transactionData.build();
  const resources = data.resources;
  const footprint = resources.footprint;
  const legacyCost = (simResult as unknown as { cost?: LegacyCost }).cost;
  const cpuInstructions =
    resources.instructions > 0 ? resources.instructions : toNumeric(legacyCost?.cpuInsns);
  const memoryBytes = toNumeric(legacyCost?.memBytes);
  const footprintReadBytes = footprintBytes(footprint.readOnly);
  const footprintWriteBytes = footprintBytes(footprint.readWrite);
  const events = simResult.events ?? [];
  const budgetResources: BudgetResources = {
    cpuInstructions,
    memoryBytes,
    readLedgerBytes: resources.diskReadBytes,
    writeLedgerBytes: resources.writeBytes,
    readEntries: footprint.readOnly.length,
    writeEntries: footprint.readWrite.length,
    footprintReadBytes,
    footprintWriteBytes,
    footprintTotalBytes: footprintReadBytes + footprintWriteBytes,
    eventCount: events.length,
    eventBytes: estimateEventBytes(events),
  };

  const minResourceFee = simResult.minResourceFee ?? data.resourceFee.toString();
  const totalFee = BigInt(minResourceFee);
  const resourceFee = data.resourceFee;
  const inclusionFee = totalFee > resourceFee ? totalFee - resourceFee : 0n;
  const fees: BudgetFees = {
    total: totalFee.toString(),
    minResourceFee,
    resourceFee: resourceFee.toString(),
    inclusionFee: inclusionFee.toString(),
    refundable: resourceFee.toString(),
    nonRefundable: inclusionFee.toString(),
  };

  const metrics = buildBudgetMetrics(budgetResources);
  const warnings: string[] = [];
  for (const metric of metrics) {
    if (metric.warning) {
      const suffix = metric.ratio > 1 ? ' (exceeds limit)' : '';
      warnings.push(`${metric.label} at ${metric.percent}% of limit${suffix}`);
    }
  }

  let feeThresholdExceeded = false;
  const failAboveFee = context.failAboveFee?.toString();
  if (context.failAboveFee !== undefined && totalFee > context.failAboveFee) {
    feeThresholdExceeded = true;
    warnings.push(
      `Total resource fee ${fees.total} stroops exceeds threshold ${context.failAboveFee.toString()} stroops`,
    );
  }

  return {
    contractId: context.contractId,
    method: context.method,
    network: context.network,
    restoreRequired: Boolean(context.restoreRequired),
    ...(context.restoreMinResourceFee !== undefined
      ? { restoreMinResourceFee: context.restoreMinResourceFee }
      : {}),
    resources: budgetResources,
    fees,
    limits: SOROBAN_NETWORK_LIMITS,
    metrics,
    warnings,
    ...(failAboveFee !== undefined ? { failAboveFee } : {}),
    feeThresholdExceeded,
  };
}

/** Renders a percentage utilization bar. */
export function formatUtilizationBar(ratio: number, width = 20): string {
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * width);
  const bar = '█'.repeat(filled) + '░'.repeat(width - filled);
  return `${bar} ${Math.round(ratio * 100)}%`;
}

function formatNumber(value: number): string {
  return value.toLocaleString('en-US');
}

/** Formats a budget report as text with a cli-table3 metrics breakdown. */
export function formatBudgetReport(report: BudgetReport): string {
  const table = new Table({
    head: ['Resource', 'Used', 'Limit', 'Utilization', 'Status'],
    style: { head: ['cyan'] },
  });
  for (const metric of report.metrics) {
    table.push([
      metric.label,
      formatNumber(metric.used),
      formatNumber(metric.limit),
      formatUtilizationBar(metric.ratio),
      metric.warning ? (metric.ratio > 1 ? '❌ OVER' : '⚠️ WARN') : '✅ OK',
    ]);
  }

  const lines: string[] = [
    `Soroban budget for ${report.contractId}.${report.method} (${report.network})`,
    table.toString(),
    `Footprint byte estimates: read=${report.resources.footprintReadBytes}, ` +
      `write=${report.resources.footprintWriteBytes}, ` +
      `total=${report.resources.footprintTotalBytes}`,
    `Events: ${report.resources.eventCount} event(s), ~${report.resources.eventBytes} byte(s)`,
    `Fees: total=${report.fees.total} stroops ` +
      `(minResourceFee=${report.fees.minResourceFee}, resourceFee=${report.fees.resourceFee}, ` +
      `inclusionFee=${report.fees.inclusionFee}, refundable=${report.fees.refundable}, ` +
      `nonRefundable=${report.fees.nonRefundable})`,
  ];
  if (report.restoreRequired) {
    lines.push(
      `⚠️ State restoration required before invocation (restore min resource fee: ${
        report.restoreMinResourceFee ?? 'unknown'
      } stroops).`,
    );
  }
  if (report.failAboveFee !== undefined) {
    lines.push(
      report.feeThresholdExceeded
        ? `❌ Fee threshold exceeded: ${report.fees.total} > ${report.failAboveFee} stroops`
        : `✅ Fee threshold OK: ${report.fees.total} <= ${report.failAboveFee} stroops`,
    );
  }
  for (const warning of report.warnings) {
    lines.push(`⚠️ ${warning}`);
  }
  if (report.warnings.length === 0) {
    lines.push('✅ All resources are within safe limits.');
  }
  return lines.join('\n');
}

interface SorobanBudgetOptions {
  network: string;
  rpcUrl?: string;
  source: string;
  json?: boolean;
  failAboveFee?: string;
}

export const sorobanBudgetCommand = new Command('soroban-budget')
  .description('Profile CPU, memory, footprint, events, and fees for a Soroban invocation')
  .argument('<contractId>', 'Contract ID (C...)')
  .argument('<method>', 'Method name')
  .argument(
    '[args...]',
    'Arguments (JSON values or typed prefixes like address:G..., u32:1, i128:100)',
  )
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option(
    '-s, --source <address>',
    'Source account address used for simulation',
    SIMULATION_SOURCE_ACCOUNT,
  )
  .option('--json', 'Output the budget report as JSON')
  .option(
    '--fail-above-fee <stroops>',
    'Exit with code 1 when the simulated resource fee exceeds this threshold',
  )
  .action(
    async (
      contractId: string,
      method: string,
      args: string[],
      options: SorobanBudgetOptions,
      command: Command,
    ) => {
      try {
        if (!StrKey.isValidContract(contractId)) {
          const message = `❌ Invalid Soroban contract ID: "${contractId}"`;
          if (options.json) {
            errorSafe(JSON.stringify({ error: message, hint: [] }));
          } else {
            errorSafe(message);
          }
          process.exitCode = 1;
          return;
        }

        const failAboveFee = parseFailAboveFee(options.failAboveFee);
        const savedConfig = readConfig();
        const isCliNetwork = command.getOptionValueSource('network') === 'cli';
        const targetNetwork = isCliNetwork
          ? options.network
          : savedConfig.network || options.network || 'testnet';
        const netConfig = resolveNetwork(targetNetwork);
        const rpcUrl =
          options.rpcUrl || savedEndpoint(savedConfig, netConfig, 'rpcUrl') || netConfig.rpcUrl;
        const server = new rpc.Server(rpcUrl);

        const contract = new Contract(contractId);
        const scValArgs = args.map((argStr) => parseCliScValArg(argStr));
        const account = new Account(options.source, '0');
        const tx = new TransactionBuilder(account, {
          fee: '100',
          networkPassphrase: netConfig.networkPassphrase,
        })
          .addOperation(contract.call(method, ...scValArgs))
          .setTimeout(30)
          .build();

        const simResult = await server.simulateTransaction(tx);
        if (rpc.Api.isSimulationError(simResult)) {
          const simError = redactSecrets(simResult.error);
          if (options.json) {
            errorSafe(
              JSON.stringify(
                sanitizeError({ error: simError, hint: getErrorHints(simResult.error) }),
              ),
            );
          } else {
            errorSafe('❌ Simulation Error:', simError);
            printErrorHints(simResult.error);
          }
          process.exitCode = 1;
          return;
        }
        if (!rpc.Api.isSimulationSuccess(simResult)) {
          const message = 'Simulation failed or incomplete';
          if (options.json) {
            errorSafe(JSON.stringify({ error: message, hint: getErrorHints(message) }));
          } else {
            errorSafe(`❌ ${message}`);
            printErrorHints(message);
          }
          process.exitCode = 1;
          return;
        }

        const restoreRequired = rpc.Api.isSimulationRestore(simResult);
        const report = buildBudgetReport(simResult, {
          contractId,
          method,
          network: netConfig.name,
          failAboveFee,
          restoreRequired,
          ...(restoreRequired
            ? { restoreMinResourceFee: simResult.restorePreamble.minResourceFee }
            : {}),
        });

        if (options.json) {
          console.log(
            JSON.stringify(
              report,
              (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
              2,
            ),
          );
        } else {
          console.log(formatBudgetReport(report));
        }

        if (restoreRequired || report.feeThresholdExceeded) {
          process.exitCode = 1;
        }
      } catch (error: unknown) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        if (options.json) {
          errorSafe(JSON.stringify(sanitizeError({ error: message, hint: getErrorHints(error) })));
        } else {
          errorSafe('❌ Error:', message);
          printErrorHints(error);
        }
        process.exitCode = 1;
      }
    },
  );
