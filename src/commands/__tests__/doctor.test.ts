import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_DOCTOR_TIMEOUT_MS,
  createDoctorCommand,
  doctorCommand,
  renderDoctorReport,
  runDoctor,
  type DoctorInputs,
  type DoctorReport,
} from '../doctor.js';
import { REQUIRED_NODE } from '../self-check.js';

function jsonResponse(body: unknown, status = 200, statusText = 'OK'): Response {
  return new Response(JSON.stringify(body), { status, statusText });
}

function rpcResult(result: unknown = { status: 'healthy', latestLedger: 42 }): Response {
  return jsonResponse({ jsonrpc: '2.0', id: 1, result });
}

describe('doctor diagnostics', () => {
  let tempDir: string;
  let homeDir: string;
  let configPath: string;
  let keystoreDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'loom-doctor-'));
    homeDir = join(tempDir, 'home');
    mkdirSync(homeDir);
    configPath = join(homeDir, '.loomrc.json');
    keystoreDir = join(tempDir, 'keys');
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function inputs(overrides: Partial<DoctorInputs> = {}): DoctorInputs {
    return {
      configPath,
      keystoreDir,
      cwd: tempDir,
      env: {},
      platform: 'linux',
      nodeVersion: 'v22.12.0',
      ...overrides,
    };
  }

  function writeConfig(value: unknown, mode = 0o600): void {
    writeFileSync(configPath, typeof value === 'string' ? value : JSON.stringify(value), {
      mode,
    });
    chmodSync(configPath, mode);
  }

  it('passes offline with no config, no keystore and a supported Node version', async () => {
    const fetchMock = vi.fn();
    const report = await runDoctor(inputs({ offline: true, fetch: fetchMock }));
    expect(report).toMatchObject({
      ok: true,
      offline: true,
      network: 'testnet',
      summary: { fail: 0, skip: 3 },
    });
    expect(report.checks.map((check) => check.name)).toEqual([
      'node',
      'config',
      'config-permissions',
      'keystore',
      'network',
      'horizon',
      'rpc',
    ]);
    expect(report.checks[0].message).toContain(`>=${REQUIRED_NODE}`);
    expect(report.checks[1].status).toBe('pass');
    expect(report.checks[1].message).toContain('No ');
    expect(report.checks[2].status).toBe('skip');
    expect(report.checks[3].status).toBe('pass');
    expect(report.checks[3].message).toContain('does not exist yet');
    expect(report.checks[5].status).toBe('skip');
    expect(report.checks[6].status).toBe('skip');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails on an old Node version while still reporting other checks', async () => {
    const report = await runDoctor(inputs({ offline: true, nodeVersion: 'v20.19.0' }));
    expect(report.ok).toBe(false);
    expect(report.checks[0]).toMatchObject({
      name: 'node',
      status: 'fail',
      required: true,
    });
    expect(report.checks[0].remediation).toContain('Upgrade Node.js');
  });

  it('passes with a restrictive 0600 config and 0700 keystore directory', async () => {
    writeConfig({ network: 'mainnet' }, 0o600);
    mkdirSync(keystoreDir, { mode: 0o700 });
    chmodSync(keystoreDir, 0o700);
    const report = await runDoctor(inputs({ offline: true }));
    expect(report.ok).toBe(true);
    expect(report.checks[1]).toMatchObject({ name: 'config', status: 'pass' });
    expect(report.checks[1].message).toContain('valid JSON');
    expect(report.checks[2]).toMatchObject({ name: 'config-permissions', status: 'pass' });
    expect(report.checks[2].message).toContain('600');
    expect(report.checks[3]).toMatchObject({ name: 'keystore', status: 'pass' });
    expect(report.checks[3].message).toContain('700');
    expect(report.network).toBe('mainnet');
  });

  it('warns about permissive config and keystore modes without failing', async () => {
    writeConfig({ network: 'testnet' }, 0o644);
    mkdirSync(keystoreDir, { mode: 0o755 });
    chmodSync(keystoreDir, 0o755);
    const report = await runDoctor(inputs({ offline: true }));
    expect(report.ok).toBe(true);
    expect(report.checks[2]).toMatchObject({ status: 'warn' });
    expect(report.checks[2].message).toContain('overly permissive mode 644');
    expect(report.checks[2].remediation).toContain('chmod 600');
    expect(report.checks[3]).toMatchObject({ status: 'warn' });
    expect(report.checks[3].message).toContain('overly permissive mode 755');
    expect(report.checks[3].remediation).toContain('chmod 700');
    expect(report.summary.warn).toBe(2);
  });

  it('detects corrupt JSON, non-object configs and non-string settings', async () => {
    writeConfig('{bad-json', 0o600);
    const corrupt = await runDoctor(inputs({ offline: true }));
    expect(corrupt.ok).toBe(false);
    expect(corrupt.checks[1]).toMatchObject({ status: 'fail', required: true });
    expect(corrupt.checks[1].message).toContain('is not valid JSON');
    expect(corrupt.checks[1].remediation).toContain('Fix the JSON syntax');

    writeConfig(['not', 'an', 'object'], 0o600);
    const arrayConfig = await runDoctor(inputs({ offline: true }));
    expect(arrayConfig.ok).toBe(false);
    expect(arrayConfig.checks[1].message).toContain('must contain a JSON object');

    writeConfig('null', 0o600);
    const nullConfig = await runDoctor(inputs({ offline: true }));
    expect(nullConfig.ok).toBe(false);
    expect(nullConfig.checks[1].message).toContain('must contain a JSON object');

    writeConfig({ network: 'mainnet', retries: 3 }, 0o600);
    const mixed = await runDoctor(inputs({ offline: true }));
    expect(mixed.ok).toBe(true);
    expect(mixed.checks[1]).toMatchObject({ status: 'warn' });
    expect(mixed.checks[1].message).toContain('non-string settings are ignored: retries');
    expect(mixed.checks[1].remediation).toContain('Store only string values');
    expect(mixed.network).toBe('mainnet');
  });

  it('handles unreadable or non-file config paths', async () => {
    const directoryPath = join(tempDir, 'config-dir');
    mkdirSync(directoryPath);
    const directoryReport = await runDoctor(inputs({ offline: true, configPath: directoryPath }));
    expect(directoryReport.ok).toBe(false);
    expect(directoryReport.checks[1].status).toBe('fail');
    expect(directoryReport.checks[1].message).toContain('Could not read');

    const blocker = join(tempDir, 'blocker');
    writeFileSync(blocker, 'x');
    const notDirReport = await runDoctor(
      inputs({ offline: true, configPath: join(blocker, '.loomrc.json') }),
    );
    expect(notDirReport.ok).toBe(false);
    expect(notDirReport.checks[1].status).toBe('fail');
    expect(notDirReport.checks[2].status).toBe('skip');
    expect(notDirReport.checks[2].message).toContain('could not be inspected');

    const unreadable = join(tempDir, 'unreadable.json');
    writeFileSync(unreadable, '{"network":"testnet"}', { mode: 0o000 });
    chmodSync(unreadable, 0o000);
    if (process.getuid?.() !== 0) {
      const unreadableReport = await runDoctor(inputs({ offline: true, configPath: unreadable }));
      expect(unreadableReport.checks[1].status).toBe('fail');
      expect(unreadableReport.checks[1].message).toContain('Could not read');
    }
  });

  it('skips POSIX permission checks on Windows', async () => {
    writeConfig({ network: 'testnet' }, 0o644);
    mkdirSync(keystoreDir, { mode: 0o755 });
    chmodSync(keystoreDir, 0o755);
    const report = await runDoctor(inputs({ offline: true, platform: 'win32' }));
    expect(report.ok).toBe(true);
    expect(report.checks[2]).toMatchObject({ status: 'skip' });
    expect(report.checks[2].message).toContain('Windows');
    expect(report.checks[3]).toMatchObject({ status: 'skip' });
    expect(report.checks[3].message).toContain('Windows');
  });

  it('warns about a keystore path that is not a directory or cannot be inspected', async () => {
    const filePath = join(tempDir, 'not-a-dir');
    writeFileSync(filePath, 'x');
    const fileReport = await runDoctor(inputs({ offline: true, keystoreDir: filePath }));
    expect(fileReport.checks[3]).toMatchObject({ status: 'warn' });
    expect(fileReport.checks[3].message).toContain('is not a directory');
    expect(fileReport.ok).toBe(true);

    const blockedPath = join(tempDir, 'missing-dir', 'keys');
    // A regular file in the parent path produces ENOTDIR rather than ENOENT.
    mkdirSync(join(tempDir, 'parent'));
    writeFileSync(join(tempDir, 'parent', 'file'), 'x');
    const blocked = await runDoctor(
      inputs({ offline: true, keystoreDir: join(tempDir, 'parent', 'file', 'keys') }),
    );
    expect(blocked.checks[3]).toMatchObject({ status: 'warn' });
    expect(blocked.checks[3].message).toContain('Could not inspect');
    expect(blockedPath).toContain('keys');
  });

  it('fails on invalid configured network names and unsafe endpoint URLs', async () => {
    writeConfig({ network: 'not-a-network' }, 0o600);
    const fetchMock = vi.fn();
    const invalidNetwork = await runDoctor(inputs({ fetch: fetchMock }));
    expect(invalidNetwork.ok).toBe(false);
    expect(invalidNetwork.network).toBeNull();
    expect(invalidNetwork.checks[4]).toMatchObject({ name: 'network', status: 'fail' });
    expect(invalidNetwork.checks[4].message).toContain('Unknown network');
    expect(invalidNetwork.checks[5].status).toBe('skip');
    expect(invalidNetwork.checks[6].status).toBe('skip');
    expect(fetchMock).not.toHaveBeenCalled();

    writeConfig({ network: 'testnet', horizonUrl: 'http://example.com' }, 0o600);
    const invalidHorizon = await runDoctor(inputs({ offline: true }));
    expect(invalidHorizon.ok).toBe(false);
    expect(invalidHorizon.checks[4].status).toBe('fail');
    expect(invalidHorizon.checks[4].message).toContain('Insecure http://');

    writeConfig({ network: 'testnet', rpcUrl: 'file:///etc/passwd' }, 0o600);
    const invalidRpc = await runDoctor(inputs({ offline: true }));
    expect(invalidRpc.ok).toBe(false);
    expect(invalidRpc.checks[4].status).toBe('fail');
    expect(invalidRpc.checks[4].message).toContain('Dangerous URL scheme');
  });

  it('resolves project and environment overrides for the network configuration', async () => {
    writeConfig({ network: 'mainnet' }, 0o600);
    writeFileSync(
      join(tempDir, '.loomrc.json'),
      JSON.stringify({
        network: 'futurenet',
        horizonUrl: 'https://project-horizon.example',
        rpcUrl: 'https://project-rpc.example',
      }),
    );
    const projectReport = await runDoctor(inputs({ offline: true }));
    expect(projectReport.ok).toBe(true);
    expect(projectReport.network).toBe('futurenet');
    expect(projectReport.checks[4].message).toContain('project-horizon.example');
    expect(projectReport.checks[4].message).toContain('project-rpc.example');

    const envReport = await runDoctor(
      inputs({
        offline: true,
        cwd: homeDir,
        env: { LOOM_NETWORK: 'mainnet' },
      }),
    );
    expect(envReport.network).toBe('mainnet');
  });

  it('uses process cwd and default env/platform when not supplied', async () => {
    const report = await runDoctor({
      offline: true,
      configPath: join(tempDir, 'missing.json'),
      keystoreDir: join(tempDir, 'missing-keys'),
      nodeVersion: 'v22.12.0',
    });
    expect(report.ok).toBe(true);
  });

  it('runs online checks and reports healthy Horizon and Soroban RPC endpoints', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.includes('horizon')) {
        return jsonResponse({ horizon_version: '25.0.0' });
      }
      return rpcResult();
    });
    const report = await runDoctor(inputs({ fetch: fetchMock as unknown as typeof fetch }));
    expect(report.ok).toBe(true);
    expect(report.offline).toBe(false);
    expect(report.checks[5]).toMatchObject({ name: 'horizon', status: 'pass' });
    expect(report.checks[6]).toMatchObject({ name: 'rpc', status: 'pass' });
    expect(report.checks[6].message).toContain('latest ledger 42');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const rpcCall = fetchMock.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === 'POST',
    );
    expect(rpcCall?.[1]).toMatchObject({ method: 'POST' });
    expect(String((rpcCall?.[1] as RequestInit | undefined)?.body)).toContain('getHealth');
  });

  it('reports HTTP failures for Horizon and Soroban RPC', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('horizon')) return new Response('down', { status: 503, statusText: 'Down' });
      return new Response('unavailable', { status: 502, statusText: 'Bad Gateway' });
    });
    const report = await runDoctor(inputs({ fetch: fetchMock as unknown as typeof fetch }));
    expect(report.ok).toBe(false);
    expect(report.checks[5]).toMatchObject({ status: 'fail' });
    expect(report.checks[5].message).toContain('HTTP 503');
    expect(report.checks[6]).toMatchObject({ status: 'fail' });
    expect(report.checks[6].message).toContain('HTTP 502');
    expect(report.summary.fail).toBe(2);
  });

  it('reports unreachable endpoints and non-Error failures', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('horizon')) throw new Error('connect ECONNREFUSED');
      throw 'socket hang up';
    });
    const report = await runDoctor(inputs({ fetch: fetchMock as unknown as typeof fetch }));
    expect(report.ok).toBe(false);
    expect(report.checks[5].message).toContain('unreachable: connect ECONNREFUSED');
    expect(report.checks[6].message).toContain('unreachable: socket hang up');
    expect(report.checks[5].remediation).toContain('loom config set horizonUrl');
    expect(report.checks[6].remediation).toContain('loom config set rpcUrl');
  });

  it('reports RPC invalid JSON, JSON-RPC errors, missing result and unhealthy status', async () => {
    const runWithRpc = async (response: Response) => {
      const fetchMock = vi.fn(async (url: string) => {
        if (url.includes('horizon')) return jsonResponse({});
        return response;
      });
      return runDoctor(inputs({ fetch: fetchMock as unknown as typeof fetch }));
    };

    const invalidJson = await runWithRpc(new Response('not json', { status: 200 }));
    expect(invalidJson.checks[6].status).toBe('fail');
    expect(invalidJson.checks[6].message).toContain('invalid JSON');

    const rpcError = await runWithRpc(jsonResponse({ error: { code: -1, message: 'boom' } }));
    expect(rpcError.checks[6].status).toBe('fail');
    expect(rpcError.checks[6].message).toContain('JSON-RPC error: boom');

    const rpcStringError = await runWithRpc(jsonResponse({ error: 'bad request' }));
    expect(rpcStringError.checks[6].message).toContain('JSON-RPC error: bad request');

    const missingResult = await runWithRpc(jsonResponse({ jsonrpc: '2.0', id: 1 }));
    expect(missingResult.checks[6].status).toBe('fail');
    expect(missingResult.checks[6].message).toContain('did not return a getHealth result');

    const nullPayload = await runWithRpc(new Response('null', { status: 200 }));
    expect(nullPayload.checks[6].message).toContain('did not return a getHealth result');

    const unhealthy = await runWithRpc(rpcResult({ status: 'unhealthy' }));
    expect(unhealthy.checks[6].status).toBe('fail');
    expect(unhealthy.checks[6].message).toContain('reports status "unhealthy"');

    const minimalHealthy = await runWithRpc(rpcResult({}));
    expect(minimalHealthy.ok).toBe(true);
    expect(minimalHealthy.checks[6].message).not.toContain('latest ledger');
  });

  it('turns hung endpoints into failures after the timeout', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('horizon')) return jsonResponse({});
      return new Promise<Response>(() => {});
    });
    const report = await runDoctor(
      inputs({ fetch: fetchMock as unknown as typeof fetch, timeoutMs: 10 }),
    );
    expect(report.ok).toBe(false);
    expect(report.checks[6].message).toContain('did not answer within 10 ms');
  });

  it('renders human-readable reports with badges, remediation and verdicts', () => {
    const report: DoctorReport = {
      ok: false,
      offline: true,
      network: 'testnet',
      checks: [
        {
          name: 'node',
          status: 'pass',
          message: 'ok node',
          required: true,
        },
        {
          name: 'config',
          status: 'warn',
          message: 'warn config',
          remediation: 'fix config',
          required: true,
        },
        {
          name: 'rpc',
          status: 'fail',
          message: 'failed rpc',
          remediation: 'fix rpc',
          required: true,
        },
        {
          name: 'horizon',
          status: 'skip',
          message: 'skipped horizon',
          remediation: 'not shown',
          required: true,
        },
      ],
      summary: { pass: 1, warn: 1, fail: 1, skip: 1 },
    };
    const rendered = renderDoctorReport(report);
    expect(rendered).toContain('Astral Loom doctor (offline)');
    expect(rendered).toContain('✅ PASS  node: ok node');
    expect(rendered).toContain('⚠️  WARN  config: warn config');
    expect(rendered).toContain('Fix: fix config');
    expect(rendered).toContain('❌ FAIL  rpc: failed rpc');
    expect(rendered).toContain('Fix: fix rpc');
    expect(rendered).toContain('⏭️  SKIP  horizon: skipped horizon');
    expect(rendered).not.toContain('not shown');
    expect(rendered).toContain('Summary: 1 passed, 1 warning(s), 1 failed, 1 skipped.');
    expect(rendered).toContain('Doctor found 1 required failure(s).');

    const passed = renderDoctorReport({
      ...report,
      ok: true,
      offline: false,
      summary: { pass: 4, warn: 0, fail: 0, skip: 0 },
    });
    expect(passed).toContain('Astral Loom doctor\n');
    expect(passed).toContain('All required checks passed.');
  });

  describe('doctor command', () => {
    let logSpy: ReturnType<typeof vi.spyOn>;
    let errorSpy: ReturnType<typeof vi.spyOn>;
    let savedHome: string | undefined;
    let savedKeys: string | undefined;

    beforeEach(() => {
      savedHome = process.env.HOME;
      savedKeys = process.env.LOOM_KEYS_DIR;
      process.env.HOME = homeDir;
      process.env.LOOM_KEYS_DIR = keystoreDir;
      logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedKeys === undefined) delete process.env.LOOM_KEYS_DIR;
      else process.env.LOOM_KEYS_DIR = savedKeys;
    });

    it('outputs a JSON report for --offline and exits 0 when healthy', async () => {
      writeConfig({ network: 'testnet' }, 0o600);
      await createDoctorCommand().parseAsync(['node', 'doctor', '--offline', '--json']);
      const report = JSON.parse(String(logSpy.mock.calls[0][0])) as DoctorReport;
      expect(report.offline).toBe(true);
      expect(report.ok).toBe(true);
      expect(report.checks.find((check) => check.name === 'config')?.status).toBe('pass');
      expect(process.exitCode).toBeUndefined();
    });

    it('renders table output and exits 1 when a required check fails', async () => {
      writeConfig('{corrupt', 0o600);
      await createDoctorCommand().parseAsync(['node', 'doctor', '--offline']);
      const output = String(logSpy.mock.calls[0][0]);
      expect(output).toContain('Astral Loom doctor (offline)');
      expect(output).toContain('❌ FAIL  config');
      expect(output).toContain('Doctor found 1 required failure(s).');
      expect(process.exitCode).toBe(1);
    });

    it('runs online network checks through the injected fetch', async () => {
      writeConfig({ network: 'testnet' }, 0o600);
      const fetchMock = vi.fn(async (url: string) =>
        url.includes('horizon')
          ? jsonResponse({})
          : rpcResult({ status: 'healthy', latestLedger: 7 }),
      );
      await createDoctorCommand({
        fetch: fetchMock as unknown as typeof fetch,
      }).parseAsync(['node', 'doctor', '--json', '--timeout', '100']);
      const report = JSON.parse(String(logSpy.mock.calls[0][0])) as DoctorReport;
      expect(report.ok).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(process.exitCode).toBeUndefined();
    });

    it('exits 1 on invalid timeouts in text and JSON modes', async () => {
      for (const bad of ['abc', '0', '1.5', '2147483648', '99999999999999999999']) {
        process.exitCode = undefined;
        errorSpy.mockClear();
        await createDoctorCommand().parseAsync(['node', 'doctor', '--offline', '--timeout', bad]);
        expect(String(errorSpy.mock.calls.join('\n'))).toContain('--timeout must be a positive');
        expect(process.exitCode).toBe(1);
      }
      process.exitCode = undefined;
      errorSpy.mockClear();
      await createDoctorCommand().parseAsync([
        'node',
        'doctor',
        '--offline',
        '--timeout',
        '0',
        '--json',
      ]);
      const payload = JSON.parse(String(errorSpy.mock.calls.at(-1)?.[0]));
      expect(payload.error).toContain('--timeout must be a positive');
      expect(process.exitCode).toBe(1);
    });

    it('exports the singleton command and default timeout constant', () => {
      expect(doctorCommand.name()).toBe('doctor');
      expect(DEFAULT_DOCTOR_TIMEOUT_MS).toBe(10_000);
    });
  });
});
