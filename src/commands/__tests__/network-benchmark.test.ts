import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  aggregateBenchmark,
  createNetworkBenchmarkCommand,
  networkBenchmarkCommand,
  percentile,
  rankBenchmarkMetrics,
  renderBenchmarkReport,
  validateBenchmarkTimeout,
  validateBenchmarkUrl,
  validateRuns,
} from '../network-benchmark.js';

describe('network benchmark helpers', () => {
  it('calculates linear percentiles accurately', () => {
    expect(percentile([10, 20, 30, 40], 0)).toBe(10);
    expect(percentile([10, 20, 30, 40], 0.5)).toBe(25);
    expect(percentile([10, 20, 30, 40], 0.95)).toBe(38.5);
    expect(percentile([10], 1)).toBe(10);
    expect(percentile([], 0.95)).toBeNull();
    expect(() => percentile([1], 2)).toThrow(/Invalid percentile/);
  });

  it('validates URLs, runs, and timeout', () => {
    expect(validateBenchmarkUrl('https://example.com/rpc/')).toBe('https://example.com/rpc');
    expect(validateBenchmarkUrl('http://localhost:8000/rpc')).toBe('http://localhost:8000/rpc');
    expect(() => validateBenchmarkUrl('http://example.com')).toThrow(/Insecure/);
    expect(() => validateBenchmarkUrl('not-a-url')).toThrow(/Invalid endpoint URL/);
    expect(validateRuns(5)).toBe(5);
    expect(() => validateRuns(0)).toThrow(/positive integer/);
    expect(validateBenchmarkTimeout(100)).toBe(100);
    expect(() => validateBenchmarkTimeout(-1)).toThrow(/positive integer/);
  });

  it('aggregates success rates, latency, ledgers, and errors', () => {
    const endpoint = {
      kind: 'rpc' as const,
      url: 'https://rpc.example',
      label: 'RPC',
    };
    const metrics = aggregateBenchmark(endpoint, 4, [
      { latencyMs: 10, success: true, latestLedger: 100, error: null },
      { latencyMs: 20, success: true, latestLedger: 102, error: null },
      { latencyMs: 30, success: false, latestLedger: null, error: 'timeout' },
      { latencyMs: 40, success: false, latestLedger: null, error: 'timeout' },
    ]);
    expect(metrics.successRate).toBe(50);
    expect(metrics.min).toBe(10);
    expect(metrics.p50).toBe(15);
    expect(metrics.p95).toBe(19.5);
    expect(metrics.max).toBe(20);
    expect(metrics.latestLedger).toBe(102);
    expect(metrics.errors).toEqual(['timeout']);

    expect(
      aggregateBenchmark({ kind: 'horizon', url: 'https://horizon.example', label: 'Horizon' }, 1, [
        { latencyMs: 0, success: false, latestLedger: null, error: null },
      ]).successRate,
    ).toBe(0);
  });

  it('ranks successful endpoints by success rate and p50 latency', () => {
    const slow = aggregateBenchmark({ kind: 'rpc', url: 'b.example', label: 'Slow' }, 2, [
      { latencyMs: 30, success: true, latestLedger: 10, error: null },
      { latencyMs: 50, success: true, latestLedger: 11, error: null },
    ]);
    const fast = aggregateBenchmark({ kind: 'horizon', url: 'a.example', label: 'Fast' }, 2, [
      { latencyMs: 5, success: true, latestLedger: 12, error: null },
      { latencyMs: 7, success: true, latestLedger: 13, error: null },
    ]);
    const failed = aggregateBenchmark({ kind: 'rpc', url: 'c.example', label: 'Failed' }, 1, [
      { latencyMs: 1, success: false, latestLedger: null, error: 'down' },
    ]);
    expect(rankBenchmarkMetrics([slow, failed, fast]).map((item) => item.label)).toEqual([
      'Fast',
      'Slow',
      'Failed',
    ]);
  });

  it('renders ranked table and JSON output', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const metric = aggregateBenchmark(
      { kind: 'rpc', url: 'https://rpc.example', label: 'RPC' },
      2,
      [
        { latencyMs: 10, success: true, latestLedger: 100, error: null },
        { latencyMs: 20, success: false, latestLedger: null, error: 'timeout' },
      ],
    );
    const report = {
      network: 'testnet',
      runs: 2,
      timeoutMs: 100,
      endpoints: [metric],
      ranked: [metric],
      everyEndpointFailed: false,
    };
    renderBenchmarkReport(report, false);
    expect(String(logSpy.mock.calls[0][0])).toContain('Latest ledger');
    expect(String(logSpy.mock.calls.join('\n'))).toContain('timeout');

    logSpy.mockClear();
    renderBenchmarkReport(report, true);
    expect(JSON.parse(String(logSpy.mock.calls[0][0])).runs).toBe(2);
    logSpy.mockRestore();
  });
});

describe('network-benchmark command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('benchmarks custom RPC and Horizon endpoints in JSON mode', async () => {
    let latency = 10;
    const fetchMock = vi.fn().mockImplementation(async () => {
      latency += 5;
      return new Response(JSON.stringify({ current_ledger: 100 }), {
        status: 200,
        statusText: 'OK',
      });
    });
    const createRpcServer = vi.fn().mockReturnValue({
      getHealth: vi.fn().mockResolvedValue({ status: 'healthy' }),
      getLatestLedger: vi.fn().mockResolvedValue({ sequence: 101 }),
    });
    const command = createNetworkBenchmarkCommand({
      fetch: fetchMock as typeof globalThis.fetch,
      now: () => latency,
      createRpcServer,
    });

    await command.parseAsync([
      'node',
      'network-benchmark',
      '--rpc',
      'https://rpc1.example',
      '--rpc',
      'https://rpc2.example',
      '--horizon',
      'https://horizon.example',
      '--runs',
      '3',
      '--timeout',
      '250',
      '--json',
      '-n',
      'testnet',
    ]);

    expect(process.exitCode).toBeUndefined();
    const report = JSON.parse(String(logSpy.mock.calls[0][0])) as {
      runs: number;
      ranked: Array<{ kind: string; successRate: number }>;
    };
    expect(report.runs).toBe(3);
    expect(report.ranked).toHaveLength(3);
    expect(report.ranked.every((metric) => metric.successRate === 100)).toBe(true);
  });

  it('uses default network presets when no custom endpoints are passed', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ history_latest_ledger: 200 }), { status: 200 }),
      );
    const command = createNetworkBenchmarkCommand({
      fetch: fetchMock as typeof globalThis.fetch,
      createRpcServer: vi.fn().mockReturnValue({
        getHealth: vi.fn().mockResolvedValue({ status: 'healthy' }),
        getLatestLedger: vi.fn().mockResolvedValue({ sequence: 199 }),
      }),
    });
    await command.parseAsync([
      'node',
      'network-benchmark',
      '--runs',
      '1',
      '--json',
      '-n',
      'mainnet',
    ]);
    expect(process.exitCode).toBeUndefined();
    const report = JSON.parse(String(logSpy.mock.calls[0][0])) as {
      endpoints: Array<{ kind: string }>;
    };
    expect(report.endpoints.map((metric) => metric.kind).sort()).toEqual(['horizon', 'rpc']);
  });

  it('continues partial failures and exits 1 only if every endpoint fails', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('Horizon timeout'))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ current_ledger: 150 }), { status: 200 }),
      );
    const createRpcServer = vi
      .fn()
      .mockReturnValueOnce({
        getHealth: vi.fn().mockResolvedValue({ status: 'healthy' }),
        getLatestLedger: vi.fn().mockResolvedValue({ sequence: 149 }),
      })
      .mockReturnValueOnce({
        getHealth: vi.fn().mockRejectedValue(new Error('RPC unavailable')),
        getLatestLedger: vi.fn().mockResolvedValue({ sequence: 149 }),
      });
    const command = createNetworkBenchmarkCommand({
      fetch: fetchMock as typeof globalThis.fetch,
      createRpcServer,
    });

    await command.parseAsync([
      'node',
      'network-benchmark',
      '--rpc',
      'https://rpc.example',
      '--rpc',
      'https://rpc-down.example',
      '--horizon',
      'https://horizon.example',
      '--runs',
      '1',
      '--json',
    ]);
    expect(process.exitCode).toBeUndefined();

    process.exitCode = undefined;
    logSpy.mockClear();
    const allDownFetch = vi.fn().mockRejectedValue(new Error('down'));
    const allDown = createNetworkBenchmarkCommand({
      fetch: allDownFetch as typeof globalThis.fetch,
      createRpcServer: vi.fn().mockReturnValue({
        getHealth: vi.fn().mockRejectedValue(new Error('down')),
        getLatestLedger: vi.fn().mockResolvedValue({ sequence: 1 }),
      }),
    });
    await allDown.parseAsync([
      'node',
      'network-benchmark',
      '--rpc',
      'https://rpc.example',
      '--horizon',
      'https://horizon.example',
      '--runs',
      '1',
      '--json',
    ]);
    expect(process.exitCode).toBe(1);
  });

  it('rejects invalid runs, timeout, URL, and network', async () => {
    await networkBenchmarkCommand.parseAsync([
      'node',
      'network-benchmark',
      '--runs',
      '0',
      '--json',
    ]);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await networkBenchmarkCommand.parseAsync(['node', 'network-benchmark', '--timeout', 'bad']);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await networkBenchmarkCommand.parseAsync([
      'node',
      'network-benchmark',
      '--rpc',
      'http://example.com',
    ]);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await networkBenchmarkCommand.parseAsync(['node', 'network-benchmark', '-n', 'bogus']);
    expect(process.exitCode).toBe(1);
  });

  it('renders table output and handles RPC health status failure', async () => {
    const command = createNetworkBenchmarkCommand({
      fetch: vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ ingest_latest_ledger: 300 }), { status: 200 }),
        ) as typeof globalThis.fetch,
      createRpcServer: vi.fn().mockReturnValue({
        getHealth: vi.fn().mockResolvedValue({ status: 'unhealthy' }),
        getLatestLedger: vi.fn().mockResolvedValue({ sequence: 299 }),
      }),
    });
    await command.parseAsync([
      'node',
      'network-benchmark',
      '--rpc',
      'https://rpc.example',
      '--horizon',
      'https://horizon.example',
      '--runs',
      '1',
    ]);
    expect(process.exitCode).toBeUndefined();
    expect(String(logSpy.mock.calls.join('\n'))).toContain('Rank');
  });
});
