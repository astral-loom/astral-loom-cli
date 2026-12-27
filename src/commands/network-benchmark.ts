import { Command } from 'commander';
import { rpc } from '@stellar/stellar-sdk';
import Table from 'cli-table3';
import { readConfig } from './config.js';
import { resolveNetwork } from '../network.js';
import { errorSafe } from '../utils/logger.js';

export type BenchmarkKind = 'rpc' | 'horizon';

export interface BenchmarkEndpoint {
  kind: BenchmarkKind;
  url: string;
  label: string;
}

export interface BenchmarkSample {
  latencyMs: number;
  success: boolean;
  latestLedger: number | null;
  error: string | null;
}

export interface BenchmarkMetrics {
  kind: BenchmarkKind;
  url: string;
  label: string;
  runs: number;
  successes: number;
  failures: number;
  successRate: number;
  min: number | null;
  p50: number | null;
  p95: number | null;
  max: number | null;
  latestLedger: number | null;
  errors: string[];
}

export interface BenchmarkReport {
  network: string;
  runs: number;
  timeoutMs: number;
  endpoints: BenchmarkMetrics[];
  ranked: BenchmarkMetrics[];
  everyEndpointFailed: boolean;
}

export interface NetworkBenchmarkDeps {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  createRpcServer?: (
    url: string,
    options: { allowHttp: boolean; timeout: number },
  ) => {
    getHealth(): Promise<{ status: string }>;
    getLatestLedger(): Promise<{ sequence: number }>;
  };
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

export function validateBenchmarkUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid endpoint URL "${raw}".`);
  }
  if (url.protocol === 'https:') return url.toString().replace(/\/+$/, '');
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) {
    return url.toString().replace(/\/+$/, '');
  }
  throw new Error(
    `Insecure endpoint URL "${raw}". Use HTTPS unless the endpoint is localhost or 127.0.0.1.`,
  );
}

export function validateRuns(raw: number): number {
  if (!Number.isInteger(raw) || raw <= 0) {
    throw new Error(`Invalid runs "${raw}". Runs must be a positive integer.`);
  }
  return raw;
}

export function validateBenchmarkTimeout(raw: number): number {
  if (!Number.isInteger(raw) || raw <= 0) {
    throw new Error(
      `Invalid timeout "${raw}". Timeout must be a positive integer in milliseconds.`,
    );
  }
  return raw;
}

export function percentile(values: readonly number[], quantile: number): number | null {
  if (values.length === 0) return null;
  if (!Number.isFinite(quantile) || quantile < 0 || quantile > 1) {
    throw new Error(`Invalid percentile "${quantile}".`);
  }
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const position = (sorted.length - 1) * quantile;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  const fraction = position - lower;
  return Math.round((sorted[lower] + (sorted[upper] - sorted[lower]) * fraction) * 100) / 100;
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

function endpointLabel(kind: BenchmarkKind, url: string, index: number): string {
  try {
    const parsed = new URL(url);
    return `${kind === 'rpc' ? 'RPC' : 'Horizon'} ${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}${index > 0 ? ` #${index + 1}` : ''}`;
  } catch {
    return `${kind} ${url}${index > 0 ? ` #${index + 1}` : ''}`;
  }
}

async function probeEndpoint(
  endpoint: BenchmarkEndpoint,
  timeoutMs: number,
  fetchImpl: typeof globalThis.fetch,
  createRpcServer: (
    url: string,
    options: { allowHttp: boolean; timeout: number },
  ) => {
    getHealth(): Promise<{ status: string }>;
    getLatestLedger(): Promise<{ sequence: number }>;
  },
  now: () => number,
): Promise<BenchmarkSample> {
  const started = now();
  try {
    if (endpoint.kind === 'horizon') {
      const response = await withTimeout(
        fetchImpl(endpoint.url, { signal: AbortSignal.timeout(timeoutMs) }),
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
      return {
        latencyMs: now() - started,
        success: true,
        latestLedger,
        error: null,
      };
    }

    const parsed = new URL(endpoint.url);
    const server = createRpcServer(endpoint.url, {
      allowHttp: parsed.protocol === 'http:',
      timeout: timeoutMs,
    });
    const [health, latest] = await withTimeout(
      Promise.all([server.getHealth(), server.getLatestLedger()]),
      timeoutMs,
    );
    if (health.status !== 'healthy') {
      throw new Error(`RPC status is "${health.status}"`);
    }
    return {
      latencyMs: now() - started,
      success: true,
      latestLedger: latest.sequence,
      error: null,
    };
  } catch (error: unknown) {
    return {
      latencyMs: now() - started,
      success: false,
      latestLedger: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function aggregateBenchmark(
  endpoint: BenchmarkEndpoint,
  runs: number,
  samples: readonly BenchmarkSample[],
): BenchmarkMetrics {
  const successful = samples.filter((sample) => sample.success);
  const latencies = successful.map((sample) => sample.latencyMs);
  const ledgerValues = successful
    .map((sample) => sample.latestLedger)
    .filter((ledger): ledger is number => ledger !== null);
  const latestLedger = ledgerValues.length === 0 ? null : Math.max(...ledgerValues);
  const uniqueErrors = [
    ...new Set(
      samples.map((sample) => sample.error).filter((error): error is string => error !== null),
    ),
  ];
  const successes = successful.length;

  return {
    kind: endpoint.kind,
    url: endpoint.url,
    label: endpoint.label,
    runs,
    successes,
    failures: runs - successes,
    successRate: runs === 0 ? 0 : (successes / runs) * 100,
    min: latencies.length === 0 ? null : percentile(latencies, 0),
    p50: percentile(latencies, 0.5),
    p95: percentile(latencies, 0.95),
    max: latencies.length === 0 ? null : percentile(latencies, 1),
    latestLedger,
    errors: uniqueErrors,
  };
}

export function rankBenchmarkMetrics(metrics: readonly BenchmarkMetrics[]): BenchmarkMetrics[] {
  return [...metrics].sort((a, b) => {
    if (a.successes === 0 && b.successes > 0) return 1;
    if (b.successes === 0 && a.successes > 0) return -1;
    if (a.successRate !== b.successRate) return b.successRate - a.successRate;
    if (a.p50 === null && b.p50 !== null) return 1;
    if (b.p50 === null && a.p50 !== null) return -1;
    if (a.p50 !== null && b.p50 !== null && a.p50 !== b.p50) return a.p50 - b.p50;
    return a.url.localeCompare(b.url);
  });
}

export function renderBenchmarkReport(report: BenchmarkReport, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(report));
    return;
  }

  const table = new Table({
    head: ['Rank', 'Endpoint', 'Min', 'P50', 'P95', 'Max', 'Success', 'Latest ledger'],
    style: { head: ['cyan'] },
  });
  report.ranked.forEach((metric, index) => {
    const formatLatency = (value: number | null): string => (value === null ? '-' : `${value} ms`);
    table.push([
      String(index + 1),
      `${metric.label}\n${metric.url}`,
      formatLatency(metric.min),
      formatLatency(metric.p50),
      formatLatency(metric.p95),
      formatLatency(metric.max),
      `${metric.successRate.toFixed(1)}% (${metric.successes}/${metric.runs})`,
      metric.latestLedger === null ? '-' : String(metric.latestLedger),
    ]);
  });
  console.log(table.toString());
  for (const metric of report.ranked) {
    if (metric.errors.length > 0) {
      console.log(
        `${metric.label}: ${metric.failures}/${metric.runs} failed - ${metric.errors.join('; ')}`,
      );
    }
  }
}

export function createNetworkBenchmarkCommand(deps: NetworkBenchmarkDeps = {}): Command {
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const now = deps.now ?? (() => Date.now());
  const createRpcServer =
    deps.createRpcServer ??
    ((url, options) =>
      new rpc.Server(url, {
        allowHttp: options.allowHttp,
        timeout: options.timeout,
      }) as {
        getHealth(): Promise<{ status: string }>;
        getLatestLedger(): Promise<{ sequence: number }>;
      });

  const command = new Command('network-benchmark').description(
    'Benchmark Stellar Horizon and Soroban RPC endpoints',
  );

  const collect = (value: string, previous: string[]): string[] => [...(previous ?? []), value];
  command
    .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
    .option('--rpc <url>', 'Soroban RPC endpoint (repeatable)', collect, [])
    .option('--horizon <url>', 'Horizon endpoint (repeatable)', collect, [])
    .option('--runs <n>', 'Number of probes per endpoint', '5')
    .option('--timeout <ms>', 'Timeout per probe in milliseconds', '5000')
    .option('--json', 'Output benchmark metrics as JSON')
    .action(
      async (
        options: {
          network: string;
          rpc: string[];
          horizon: string[];
          runs: string;
          timeout: string;
          json?: boolean;
        },
        command: Command,
      ) => {
        try {
          const runs = validateRuns(Number.parseInt(options.runs, 10));
          const timeoutMs = validateBenchmarkTimeout(Number.parseInt(options.timeout, 10));
          const isCliOption = command.getOptionValueSource('network') === 'cli';
          const targetNetwork = isCliOption
            ? options.network
            : readConfig().network || options.network || 'testnet';
          const netConfig = resolveNetwork(targetNetwork);

          let endpoints: BenchmarkEndpoint[] = [];
          if ((options.rpc?.length ?? 0) === 0 && (options.horizon?.length ?? 0) === 0) {
            endpoints = [
              {
                kind: 'rpc',
                url: validateBenchmarkUrl(netConfig.rpcUrl),
                label: 'RPC default',
              },
              {
                kind: 'horizon',
                url: validateBenchmarkUrl(netConfig.horizonUrl),
                label: 'Horizon default',
              },
            ];
          } else {
            const rpcEndpoints = (options.rpc ?? []).map((raw, index) => {
              const url = validateBenchmarkUrl(raw);
              return { kind: 'rpc' as const, url, label: endpointLabel('rpc', url, index) };
            });
            const horizonEndpoints = (options.horizon ?? []).map((raw, index) => {
              const url = validateBenchmarkUrl(raw);
              return {
                kind: 'horizon' as const,
                url,
                label: endpointLabel('horizon', url, index),
              };
            });
            endpoints = [...rpcEndpoints, ...horizonEndpoints];
          }

          const results = await Promise.all(
            endpoints.map(async (endpoint) => {
              const samples: BenchmarkSample[] = [];
              for (let run = 0; run < runs; run++) {
                samples.push(
                  await probeEndpoint(endpoint, timeoutMs, fetchImpl, createRpcServer, now),
                );
              }
              return aggregateBenchmark(endpoint, runs, samples);
            }),
          );
          const ranked = rankBenchmarkMetrics(results);
          const report: BenchmarkReport = {
            network: netConfig.name,
            runs,
            timeoutMs,
            endpoints: results,
            ranked,
            everyEndpointFailed:
              results.length > 0 && results.every((metric) => metric.successes === 0),
          };
          renderBenchmarkReport(report, options.json === true);
          if (report.everyEndpointFailed) process.exitCode = 1;
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error);
          if (options.json) {
            errorSafe(JSON.stringify({ error: message }));
          } else {
            errorSafe(`Network benchmark failed: ${message}`);
          }
          process.exitCode = 1;
        }
      },
    );

  return command;
}

export const networkBenchmarkCommand = createNetworkBenchmarkCommand();
