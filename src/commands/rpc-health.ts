import { Command } from 'commander';
import { rpc } from '@stellar/stellar-sdk';
import Table from 'cli-table3';
import { readConfig } from './config.js';
import { resolveNetwork } from '../network.js';
import { errorSafe } from '../utils/logger.js';

export interface RpcHealthDeps {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  createRpcServer?: (
    url: string,
    options: { allowHttp: boolean; timeout: number },
  ) => RpcHealthClient;
}

export interface RpcHealthClient {
  getHealth(): Promise<{
    latestLedger: number;
    ledgerRetentionWindow: number;
    oldestLedger: number;
    status: 'healthy';
  }>;
  getLatestLedger(): Promise<{
    sequence: number;
    protocolVersion: string;
  }>;
  getVersionInfo(): Promise<{
    version: string;
    protocolVersion: number;
    protocol_version: number;
  }>;
}

export interface RpcHealthEndpointResult {
  url: string;
  reachable: boolean;
  latencyMs: number | null;
  latestLedger: number | null;
  oldestLedger: number | null;
  retentionWindow: number | null;
  status: string;
  protocolVersion: string | number | null;
  version: string | null;
  error: string | null;
}

export interface HorizonHealthEndpointResult {
  url: string;
  reachable: boolean;
  latencyMs: number | null;
  latestLedger: number | null;
  protocolVersion: number | null;
  horizonVersion: string | null;
  error: string | null;
}

export interface RpcHealthReport {
  network: string;
  horizon: HorizonHealthEndpointResult;
  rpc: RpcHealthEndpointResult;
  ledgerLag: number | null;
  maxLag: number;
  unhealthy: boolean;
  reasons: string[];
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

export function validateHealthUrl(raw: string, label: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid ${label} URL "${raw}".`);
  }
  if (url.protocol === 'https:') return url.toString().replace(/\/+$/, '');
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) {
    return url.toString().replace(/\/+$/, '');
  }
  throw new Error(
    `Insecure ${label} URL "${raw}". Use HTTPS unless the endpoint is localhost or 127.0.0.1.`,
  );
}

export function validateTimeout(raw: number): number {
  if (!Number.isInteger(raw) || raw <= 0) {
    throw new Error(
      `Invalid timeout "${raw}". Timeout must be a positive integer in milliseconds.`,
    );
  }
  return raw;
}

export function validateMaxLag(raw: number): number {
  if (!Number.isInteger(raw) || raw < 0) {
    throw new Error(`Invalid max lag "${raw}". Max lag must be a non-negative integer.`);
  }
  return raw;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Request exceeded timeout of ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function probeHorizon(
  url: string,
  timeoutMs: number,
  fetchImpl: typeof globalThis.fetch,
  now: () => number,
): Promise<HorizonHealthEndpointResult> {
  const started = now();
  try {
    const response = await withTimeout(
      fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) }),
      timeoutMs,
    );
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }
    const body = (await response.json()) as Record<string, unknown>;
    const latestLedger =
      typeof body.current_ledger === 'number'
        ? body.current_ledger
        : typeof body.history_latest_ledger === 'number'
          ? body.history_latest_ledger
          : typeof body.ingest_latest_ledger === 'number'
            ? body.ingest_latest_ledger
            : null;
    const protocolVersion =
      typeof body.protocol_version === 'number' ? body.protocol_version : null;
    const horizonVersion =
      typeof body.core_version === 'string'
        ? body.core_version
        : typeof body.horizon_version === 'string'
          ? body.horizon_version
          : null;
    return {
      url,
      reachable: true,
      latencyMs: now() - started,
      latestLedger,
      protocolVersion,
      horizonVersion,
      error: null,
    };
  } catch (error: unknown) {
    return {
      url,
      reachable: false,
      latencyMs: now() - started,
      latestLedger: null,
      protocolVersion: null,
      horizonVersion: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function probeRpc(
  url: string,
  timeoutMs: number,
  createRpcServer: (
    url: string,
    options: { allowHttp: boolean; timeout: number },
  ) => RpcHealthClient,
  now: () => number,
): Promise<RpcHealthEndpointResult> {
  const started = now();
  try {
    const parsed = new URL(url);
    const server = createRpcServer(url, {
      allowHttp: parsed.protocol === 'http:',
      timeout: timeoutMs,
    });
    const [health, latest, version] = await Promise.all([
      server.getHealth(),
      server.getLatestLedger(),
      server.getVersionInfo(),
    ]);
    return {
      url,
      reachable: true,
      latencyMs: now() - started,
      latestLedger: latest.sequence,
      oldestLedger: health.oldestLedger,
      retentionWindow: health.ledgerRetentionWindow,
      status: health.status,
      protocolVersion: version.protocolVersion ?? version.protocol_version,
      version: version.version,
      error: null,
    };
  } catch (error: unknown) {
    return {
      url,
      reachable: false,
      latencyMs: now() - started,
      latestLedger: null,
      oldestLedger: null,
      retentionWindow: null,
      status: 'unreachable',
      protocolVersion: null,
      version: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function buildRpcHealthReport(
  network: string,
  horizon: HorizonHealthEndpointResult,
  rpcResult: RpcHealthEndpointResult,
  maxLag: number,
): RpcHealthReport {
  const reasons: string[] = [];
  if (!horizon.reachable) reasons.push(`Horizon unreachable: ${horizon.error ?? 'unknown error'}`);
  if (!rpcResult.reachable) reasons.push(`RPC unreachable: ${rpcResult.error ?? 'unknown error'}`);
  if (rpcResult.reachable && rpcResult.status !== 'healthy') {
    reasons.push(`RPC status is "${rpcResult.status}", expected "healthy"`);
  }

  const ledgerLag =
    horizon.reachable &&
    rpcResult.reachable &&
    horizon.latestLedger !== null &&
    rpcResult.latestLedger !== null
      ? horizon.latestLedger - rpcResult.latestLedger
      : null;
  if (ledgerLag !== null && Math.abs(ledgerLag) > maxLag) {
    reasons.push(`Ledger drift ${Math.abs(ledgerLag)} exceeds maximum lag ${maxLag}`);
  }

  return {
    network,
    horizon,
    rpc: rpcResult,
    ledgerLag,
    maxLag,
    unhealthy: reasons.length > 0,
    reasons,
  };
}

export function renderRpcHealthReport(report: RpcHealthReport, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(report));
    return;
  }

  const table = new Table({
    head: ['Service', 'Status', 'Latency', 'Latest ledger', 'Oldest/retention', 'Protocol/version'],
    style: { head: ['cyan'] },
  });
  table.push([
    'Horizon',
    report.horizon.reachable ? 'reachable' : 'unreachable',
    report.horizon.latencyMs === null ? '-' : `${report.horizon.latencyMs} ms`,
    report.horizon.latestLedger ?? '-',
    '-',
    report.horizon.protocolVersion ?? report.horizon.horizonVersion ?? '-',
  ]);
  table.push([
    'Soroban RPC',
    report.rpc.reachable ? report.rpc.status : 'unreachable',
    report.rpc.latencyMs === null ? '-' : `${report.rpc.latencyMs} ms`,
    report.rpc.latestLedger ?? '-',
    report.rpc.oldestLedger === null
      ? '-'
      : `${report.rpc.oldestLedger} / ${report.rpc.retentionWindow ?? '-'}`,
    report.rpc.protocolVersion ?? report.rpc.version ?? '-',
  ]);
  console.log(table.toString());
  console.log(`Ledger lag: ${report.ledgerLag === null ? '-' : report.ledgerLag}`);
  if (report.reasons.length > 0) {
    console.log(`Status: unhealthy`);
    for (const reason of report.reasons) console.log(`- ${reason}`);
  } else {
    console.log('Status: healthy');
  }
}

export function createRpcHealthCommand(deps: RpcHealthDeps = {}): Command {
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const now = deps.now ?? (() => Date.now());
  const createRpcServer =
    deps.createRpcServer ??
    ((url, options) =>
      new rpc.Server(url, {
        allowHttp: options.allowHttp,
        timeout: options.timeout,
      }) as RpcHealthClient);

  const command = new Command('rpc-health').description('Check Horizon and Soroban RPC health');
  command
    .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
    .option('--rpc-url <url>', 'Override the Soroban RPC URL')
    .option('--horizon-url <url>', 'Override the Horizon URL')
    .option('--timeout <ms>', 'Request timeout in milliseconds', '5000')
    .option('--max-lag <ledgers>', 'Maximum allowed Horizon/RPC ledger drift', '5')
    .option('--json', 'Output the health report as JSON')
    .action(
      async (
        options: {
          network: string;
          rpcUrl?: string;
          horizonUrl?: string;
          timeout: string;
          maxLag: string;
          json?: boolean;
        },
        command: Command,
      ) => {
        try {
          const timeoutMs = validateTimeout(Number.parseInt(options.timeout, 10));
          const maxLag = validateMaxLag(Number.parseInt(options.maxLag, 10));
          const isCliOption = command.getOptionValueSource('network') === 'cli';
          const targetNetwork = isCliOption
            ? options.network
            : readConfig().network || options.network || 'testnet';
          const netConfig = resolveNetwork(targetNetwork);
          const horizonUrl = validateHealthUrl(
            options.horizonUrl ?? netConfig.horizonUrl,
            'Horizon',
          );
          const rpcUrl = validateHealthUrl(options.rpcUrl ?? netConfig.rpcUrl, 'Soroban RPC');

          const [horizon, rpcResult] = await Promise.all([
            probeHorizon(horizonUrl, timeoutMs, fetchImpl, now),
            probeRpc(rpcUrl, timeoutMs, createRpcServer, now),
          ]);
          const report = buildRpcHealthReport(netConfig.name, horizon, rpcResult, maxLag);
          renderRpcHealthReport(report, options.json === true);
          if (report.unhealthy) process.exitCode = 1;
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error);
          if (options.json) {
            errorSafe(JSON.stringify({ error: message }));
          } else {
            errorSafe(`RPC health check failed: ${message}`);
          }
          process.exitCode = 1;
        }
      },
    );
  return command;
}

export const rpcHealthCommand = createRpcHealthCommand();
