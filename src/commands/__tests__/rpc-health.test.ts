import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildRpcHealthReport,
  createRpcHealthCommand,
  renderRpcHealthReport,
  rpcHealthCommand,
  validateHealthUrl,
  validateMaxLag,
  validateTimeout,
  type RpcHealthClient,
} from '../rpc-health.js';

describe('RPC health helpers', () => {
  it('validates endpoint URLs', () => {
    expect(validateHealthUrl('https://example.com/', 'Horizon')).toBe('https://example.com');
    expect(validateHealthUrl('http://localhost:8000/', 'Soroban RPC')).toBe(
      'http://localhost:8000',
    );
    expect(() => validateHealthUrl('http://example.com', 'Horizon')).toThrow(/Insecure/);
    expect(() => validateHealthUrl('not-a-url', 'RPC')).toThrow(/Invalid RPC URL/);
  });

  it('validates timeout and maximum lag', () => {
    expect(validateTimeout(100)).toBe(100);
    expect(() => validateTimeout(0)).toThrow(/positive integer/);
    expect(() => validateTimeout(1.5)).toThrow(/positive integer/);
    expect(validateMaxLag(5)).toBe(5);
    expect(() => validateMaxLag(-1)).toThrow(/non-negative integer/);
    expect(() => validateMaxLag(2.5)).toThrow(/non-negative integer/);
  });

  it('builds healthy and unhealthy reports', () => {
    const horizon = {
      url: 'https://horizon.example',
      reachable: true,
      latencyMs: 12,
      latestLedger: 100,
      protocolVersion: 23,
      horizonVersion: 'horizon-1',
      error: null,
    };
    const rpc = {
      url: 'https://rpc.example',
      reachable: true,
      latencyMs: 15,
      latestLedger: 98,
      oldestLedger: 20,
      retentionWindow: 1000,
      status: 'healthy',
      protocolVersion: 23,
      version: 'rpc-1',
      error: null,
    };
    expect(buildRpcHealthReport('testnet', horizon, rpc, 5)).toEqual(
      expect.objectContaining({ ledgerLag: 2, unhealthy: false, reasons: [] }),
    );
    expect(
      buildRpcHealthReport('testnet', horizon, { ...rpc, latestLedger: 90 }, 5).unhealthy,
    ).toBe(true);
    expect(
      buildRpcHealthReport('testnet', horizon, { ...rpc, status: 'unhealthy' }, 5).reasons,
    ).toContain('RPC status is "unhealthy", expected "healthy"');
    expect(
      buildRpcHealthReport('testnet', { ...horizon, reachable: false, error: 'timeout' }, rpc, 5)
        .reasons,
    ).toContain('Horizon unreachable: timeout');
    expect(
      buildRpcHealthReport('testnet', horizon, { ...rpc, reachable: false, error: null }, 5)
        .reasons,
    ).toContain('RPC unreachable: unknown error');
  });

  it('renders table and JSON reports', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const report = buildRpcHealthReport(
      'testnet',
      {
        url: 'https://horizon.example',
        reachable: true,
        latencyMs: 12,
        latestLedger: 100,
        protocolVersion: 23,
        horizonVersion: 'horizon-1',
        error: null,
      },
      {
        url: 'https://rpc.example',
        reachable: true,
        latencyMs: 15,
        latestLedger: 98,
        oldestLedger: 20,
        retentionWindow: 1000,
        status: 'healthy',
        protocolVersion: 23,
        version: 'rpc-1',
        error: null,
      },
      5,
    );
    renderRpcHealthReport(report, false);
    expect(String(logSpy.mock.calls[0][0])).toContain('Soroban RPC');
    expect(String(logSpy.mock.calls.at(-1)?.[0])).toBe('Status: healthy');

    logSpy.mockClear();
    renderRpcHealthReport(report, true);
    expect(JSON.parse(String(logSpy.mock.calls[0][0])).ledgerLag).toBe(2);
    logSpy.mockRestore();
  });

  it('renders unhealthy reasons and missing ledgers in table mode', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const report = buildRpcHealthReport(
      'testnet',
      {
        url: 'https://horizon.example',
        reachable: false,
        latencyMs: 20,
        latestLedger: null,
        protocolVersion: null,
        horizonVersion: null,
        error: 'down',
      },
      {
        url: 'https://rpc.example',
        reachable: false,
        latencyMs: 20,
        latestLedger: null,
        oldestLedger: null,
        retentionWindow: null,
        status: 'unreachable',
        protocolVersion: null,
        version: null,
        error: 'down',
      },
      5,
    );
    renderRpcHealthReport(report, false);
    expect(String(logSpy.mock.calls.join('\n'))).toContain('Horizon unreachable');
    expect(String(logSpy.mock.calls.join('\n'))).toContain('Status: unhealthy');
    logSpy.mockRestore();
  });
});

describe('rpc-health command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  function healthyRpcClient(): RpcHealthClient {
    return {
      getHealth: vi.fn().mockResolvedValue({
        latestLedger: 100,
        ledgerRetentionWindow: 1000,
        oldestLedger: 20,
        status: 'healthy',
      }),
      getLatestLedger: vi.fn().mockResolvedValue({
        sequence: 100,
        protocolVersion: '23',
      }),
      getVersionInfo: vi.fn().mockResolvedValue({
        version: 'rpc-1',
        protocolVersion: 23,
        protocol_version: 23,
      }),
    };
  }

  it('checks both endpoints in parallel and renders JSON', async () => {
    let now = 100;
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          core_version: 'stellar-core-23',
          protocol_version: 23,
          current_ledger: 100,
        }),
        { status: 200, statusText: 'OK' },
      ),
    );
    const createRpcServer = vi.fn().mockReturnValue(healthyRpcClient());
    const command = createRpcHealthCommand({
      fetch: fetchMock as typeof globalThis.fetch,
      now: () => now++,
      createRpcServer,
    });

    await command.parseAsync(['node', 'rpc-health', '--json', '-n', 'mainnet']);

    expect(process.exitCode).toBeUndefined();
    expect(createRpcServer).toHaveBeenCalledWith(
      'https://mainnet.sorobanrpc.com',
      expect.objectContaining({ allowHttp: false, timeout: 5000 }),
    );
    const report = JSON.parse(String(logSpy.mock.calls[0][0])) as {
      horizon: { reachable: boolean };
      rpc: { status: string };
      ledgerLag: number;
    };
    expect(report.horizon.reachable).toBe(true);
    expect(report.rpc.status).toBe('healthy');
    expect(report.ledgerLag).toBe(0);
  });

  it('supports custom URLs and table output', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          horizon_version: 'horizon-23',
          ingest_latest_ledger: 105,
        }),
        { status: 200 },
      ),
    );
    const command = createRpcHealthCommand({
      fetch: fetchMock as typeof globalThis.fetch,
      createRpcServer: vi.fn().mockReturnValue(healthyRpcClient()),
    });
    await command.parseAsync([
      'node',
      'rpc-health',
      '--horizon-url',
      'http://127.0.0.1:8000',
      '--rpc-url',
      'http://localhost:8000',
      '--timeout',
      '250',
      '--max-lag',
      '10',
    ]);
    expect(process.exitCode).toBeUndefined();
    expect(String(logSpy.mock.calls.join('\n'))).toContain('Horizon');
  });

  it('returns exit code 1 for lag, unhealthy RPC, and unreachable endpoints', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ current_ledger: 200 }), { status: 200 }))
      .mockRejectedValueOnce(new Error('Horizon down'))
      .mockRejectedValueOnce(new Error('Horizon down again'));
    const createRpcServer = vi
      .fn()
      .mockReturnValueOnce({
        getHealth: vi.fn().mockResolvedValue({
          latestLedger: 100,
          ledgerRetentionWindow: 100,
          oldestLedger: 1,
          status: 'healthy',
        }),
        getLatestLedger: vi.fn().mockResolvedValue({
          sequence: 100,
          protocolVersion: '23',
        }),
        getVersionInfo: vi.fn().mockResolvedValue({
          version: 'rpc',
          protocolVersion: 23,
          protocol_version: 23,
        }),
      })
      .mockRejectedValueOnce(new Error('RPC down'))
      .mockReturnValueOnce({
        getHealth: vi.fn().mockResolvedValue({
          latestLedger: 100,
          ledgerRetentionWindow: 100,
          oldestLedger: 1,
          status: 'unhealthy',
        }),
        getLatestLedger: vi.fn().mockResolvedValue({
          sequence: 100,
          protocolVersion: '23',
        }),
        getVersionInfo: vi.fn().mockResolvedValue({
          version: 'rpc',
          protocolVersion: 23,
          protocol_version: 23,
        }),
      });

    const command = createRpcHealthCommand({
      fetch: fetchMock as typeof globalThis.fetch,
      createRpcServer,
    });
    await command.parseAsync(['node', 'rpc-health', '--json', '--max-lag', '5']);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await command.parseAsync([
      'node',
      'rpc-health',
      '--horizon-url',
      'https://horizon.down',
      '--rpc-url',
      'https://rpc.down',
    ]);
    expect(process.exitCode).toBe(1);
  });

  it('handles invalid options and endpoint HTTP failures', async () => {
    await rpcHealthCommand.parseAsync([
      'node',
      'rpc-health',
      '--timeout',
      'not-a-number',
      '--json',
    ]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(errorSpy.mock.calls.at(-1)?.[0])).error).toContain('Invalid timeout');

    process.exitCode = undefined;
    errorSpy.mockClear();
    await rpcHealthCommand.parseAsync(['node', 'rpc-health', '--max-lag', '-1']);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    const command = createRpcHealthCommand({
      fetch: vi
        .fn()
        .mockResolvedValue(
          new Response('bad gateway', { status: 502, statusText: 'Bad Gateway' }),
        ) as typeof globalThis.fetch,
      createRpcServer: vi.fn().mockReturnValue(healthyRpcClient()),
    });
    await command.parseAsync(['node', 'rpc-health', '--json']);
    expect(process.exitCode).toBe(1);
  });

  it('supports configured network and rejects unknown network and insecure URLs', async () => {
    const command = createRpcHealthCommand({
      fetch: vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ current_ledger: 100 }), { status: 200 }),
        ) as typeof globalThis.fetch,
      createRpcServer: vi.fn().mockReturnValue(healthyRpcClient()),
    });
    await command.parseAsync(['node', 'rpc-health', '-n', 'bogus']);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await command.parseAsync(['node', 'rpc-health', '--horizon-url', 'http://example.com']);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await command.parseAsync(['node', 'rpc-health', '--rpc-url', 'not-a-url']);
    expect(process.exitCode).toBe(1);
  });
});
