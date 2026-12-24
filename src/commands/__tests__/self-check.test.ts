import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  horizonUrls: [] as string[],
  horizonOptions: [] as unknown[],
  rpcUrls: [] as string[],
  rpcOptions: [] as unknown[],
  rootMock: vi.fn(),
  versionInfoMock: vi.fn(),
}));

vi.mock('../config.js', () => ({
  readConfig: () => state.config,
}));

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  return {
    ...actual,
    Horizon: {
      ...actual.Horizon,
      Server: class MockHorizonServer {
        constructor(url: string, options: unknown) {
          state.horizonUrls.push(url);
          state.horizonOptions.push(options);
        }
        root() {
          return state.rootMock();
        }
      },
    },
    rpc: {
      ...actual.rpc,
      Server: class MockRpcServer {
        constructor(url: string, options: unknown) {
          state.rpcUrls.push(url);
          state.rpcOptions.push(options);
        }
        getVersionInfo() {
          return state.versionInfoMock();
        }
      },
    },
  };
});

import {
  DEFAULT_TIMEOUT_MS,
  REQUIRED_NODE,
  SDK_MAX_PROTOCOL,
  SUPPORTED_SDK,
  displayUrl,
  isSupportedNodeVersion,
  isSupportedSdkVersion,
  parseVersion,
  printReport,
  readInstalledSdkVersion,
  runSelfCheck,
  selfCheckCommand,
  type SelfCheckInputs,
} from '../self-check.js';
import { CLI_VERSION } from '../../version.js';

const packageJson = JSON.parse(readFileSync(resolve(__dirname, '../../../package.json'), 'utf-8'));

function horizonRoot(protocol: number) {
  return {
    horizon_version: '25.1.0-abc',
    core_version: 'stellar-core 25.0.0 (abc)',
    current_protocol_version: protocol,
    supported_protocol_version: protocol,
    core_supported_protocol_version: protocol,
  };
}

function versionInfo(protocol: number) {
  return {
    version: '25.0.0',
    commitHash: '0123456789abcdef0123456789abcdef01234567',
    buildTimestamp: '2026-12-01T00:00:00',
    captiveCoreVersion: 'stellar-core 25.0.0',
    protocolVersion: protocol,
  };
}

function inputs(overrides: Partial<SelfCheckInputs> = {}): SelfCheckInputs {
  return {
    network: 'testnet',
    horizonUrl: 'https://horizon-testnet.stellar.org',
    rpcUrl: 'https://soroban-testnet.stellar.org',
    offline: false,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    nodeVersion: 'v22.12.0',
    sdkVersion: '17.5.0',
    ...overrides,
  };
}

function printedLines(spy: ReturnType<typeof vi.spyOn>): string[] {
  return (spy.mock.calls as unknown[][]).map((call) => String(call[0]));
}

function lastJson(spy: ReturnType<typeof vi.spyOn>) {
  const calls = spy.mock.calls;
  return JSON.parse(String(calls[calls.length - 1][0]));
}

describe('self-check command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    state.config = {};
    state.horizonUrls = [];
    state.horizonOptions = [];
    state.rpcUrls = [];
    state.rpcOptions = [];
    state.rootMock.mockResolvedValue(horizonRoot(SDK_MAX_PROTOCOL));
    state.versionInfoMock.mockResolvedValue(versionInfo(SDK_MAX_PROTOCOL));
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('version constants stay in step with package.json', () => {
    it('matches the SDK dependency range, the Node engines floor and the CLI version', () => {
      expect(packageJson.dependencies['@stellar/stellar-sdk']).toBe(`^${SUPPORTED_SDK.minimum}`);
      expect(SUPPORTED_SDK.minimum.split('.')[0]).toBe(String(SUPPORTED_SDK.major));
      expect(packageJson.engines.node).toBe(`>=${REQUIRED_NODE}`);
      expect(CLI_VERSION).toBe(packageJson.version);
    });
  });

  describe('version helpers', () => {
    it('parses x.y.z with an optional v prefix and prerelease or build suffix', () => {
      expect(parseVersion('17.5.0')).toEqual([17, 5, 0]);
      expect(parseVersion('v22.12.0')).toEqual([22, 12, 0]);
      expect(parseVersion(' 17.4.0-rc.1 ')).toEqual([17, 4, 0]);
      expect(parseVersion('17.4.0+build.7')).toEqual([17, 4, 0]);
      expect(parseVersion('17.4')).toBeNull();
      expect(parseVersion('latest')).toBeNull();
    });

    it('accepts only SDK versions inside the ^minimum range', () => {
      expect(isSupportedSdkVersion(SUPPORTED_SDK.minimum)).toBe(true);
      expect(isSupportedSdkVersion('17.9.12')).toBe(true);
      expect(isSupportedSdkVersion('17.3.9')).toBe(false);
      expect(isSupportedSdkVersion('16.2.0')).toBe(false);
      expect(isSupportedSdkVersion('18.0.0')).toBe(false);
      expect(isSupportedSdkVersion('garbage')).toBe(false);
    });

    it('accepts Node versions at or above the floor', () => {
      expect(isSupportedNodeVersion(`v${REQUIRED_NODE}`)).toBe(true);
      expect(isSupportedNodeVersion('v24.0.0')).toBe(true);
      expect(isSupportedNodeVersion('v22.11.9')).toBe(false);
      expect(isSupportedNodeVersion('v20.19.0')).toBe(false);
      expect(isSupportedNodeVersion('weird')).toBe(false);
    });
  });

  describe('readInstalledSdkVersion', () => {
    it('reads the version of the SDK package that is actually installed', () => {
      const installed = JSON.parse(
        readFileSync(
          resolve(__dirname, '../../../node_modules/@stellar/stellar-sdk/package.json'),
          'utf-8',
        ),
      );
      expect(readInstalledSdkVersion()).toBe(installed.version);
      expect(isSupportedSdkVersion(installed.version)).toBe(true);
    });

    it('walks up past nested package.json files that are not the SDK manifest', () => {
      const files: Record<string, string> = {
        '/app/node_modules/@stellar/stellar-sdk/lib/cjs/package.json': '{"type":"commonjs"}',
        '/app/node_modules/@stellar/stellar-sdk/package.json':
          '{"name":"@stellar/stellar-sdk","version":"17.6.1"}',
      };
      const version = readInstalledSdkVersion({
        resolve: () => '/app/node_modules/@stellar/stellar-sdk/lib/cjs/index.js',
        readFile: (path) => {
          if (path in files) return files[path];
          throw new Error(`ENOENT ${path}`);
        },
      });
      expect(version).toBe('17.6.1');
    });

    it('returns null when the SDK cannot be resolved or its manifest is never found', () => {
      expect(
        readInstalledSdkVersion({
          resolve: () => {
            throw new Error('Cannot find module');
          },
          readFile: () => '',
        }),
      ).toBeNull();
      expect(
        readInstalledSdkVersion({
          resolve: () => '/x/index.js',
          readFile: () => '{"name":"other","version":"1.0.0"}',
        }),
      ).toBeNull();
    });
  });

  describe('displayUrl', () => {
    it('drops credentials and query strings, keeps the path', () => {
      expect(displayUrl('https://soroban-testnet.stellar.org')).toBe(
        'https://soroban-testnet.stellar.org',
      );
      expect(displayUrl('https://user:pass@rpc.example/v1/soroban?apikey=secret#x')).toBe(
        'https://rpc.example/v1/soroban?…',
      );
    });

    it('redacts a value that is not a URL', () => {
      const seed = Keypair.random().secret();
      expect(displayUrl(`not a url ${seed}`)).not.toContain(seed);
    });
  });

  describe('runSelfCheck', () => {
    it('reports every version and passes when both nodes are on a supported protocol', async () => {
      const report = await runSelfCheck(inputs());
      expect(report.ok).toBe(true);
      expect(report.cli.version).toBe(CLI_VERSION);
      expect(report.sdk).toEqual({
        version: '17.5.0',
        required: `^${SUPPORTED_SDK.minimum}`,
        maxSupportedProtocol: SDK_MAX_PROTOCOL,
      });
      expect(report.node).toEqual({ version: 'v22.12.0', required: `>=${REQUIRED_NODE}` });
      expect(report.horizon).toMatchObject({
        reachable: true,
        currentProtocolVersion: SDK_MAX_PROTOCOL,
        horizonVersion: '25.1.0-abc',
        coreVersion: 'stellar-core 25.0.0 (abc)',
      });
      expect(report.rpc).toMatchObject({
        reachable: true,
        protocolVersion: SDK_MAX_PROTOCOL,
        version: '25.0.0',
        commitHash: '0123456789abcdef0123456789abcdef01234567',
        captiveCoreVersion: 'stellar-core 25.0.0',
      });
      expect(report.checks.map((check) => [check.name, check.status])).toEqual([
        ['node', 'ok'],
        ['sdk', 'ok'],
        ['horizon', 'ok'],
        ['rpc', 'ok'],
      ]);
      expect(state.horizonOptions).toEqual([{ allowHttp: false }]);
      expect(state.rpcOptions).toEqual([{ allowHttp: false }]);
    });

    it('fails when a node runs a protocol newer than the SDK can decode', async () => {
      state.versionInfoMock.mockResolvedValue(versionInfo(SDK_MAX_PROTOCOL + 1));
      const report = await runSelfCheck(inputs());
      expect(report.ok).toBe(false);
      const rpcCheck = report.checks.find((check) => check.name === 'rpc');
      expect(rpcCheck?.status).toBe('fail');
      expect(rpcCheck?.message).toContain(`protocol ${SDK_MAX_PROTOCOL + 1}`);
      expect(rpcCheck?.message).toContain('@stellar/stellar-sdk 17.5.0');
      expect(rpcCheck?.message).toContain('upgrade loom');
    });

    it('accepts an older remote protocol', async () => {
      state.rootMock.mockResolvedValue(horizonRoot(SDK_MAX_PROTOCOL - 2));
      state.versionInfoMock.mockResolvedValue(versionInfo(SDK_MAX_PROTOCOL - 2));
      const report = await runSelfCheck(inputs());
      expect(report.ok).toBe(true);
    });

    it('warns, without failing, when Horizon and Soroban RPC disagree', async () => {
      state.rootMock.mockResolvedValue(horizonRoot(SDK_MAX_PROTOCOL - 1));
      const report = await runSelfCheck(inputs());
      expect(report.ok).toBe(true);
      expect(report.checks.at(-1)).toMatchObject({ name: 'protocol', status: 'warn' });
    });

    it('fails when an endpoint is unreachable or reports no protocol', async () => {
      state.rootMock.mockRejectedValue(new Error('connect ECONNREFUSED'));
      state.versionInfoMock.mockResolvedValue({ version: '1.0.0' });
      const report = await runSelfCheck(inputs());
      expect(report.ok).toBe(false);
      expect(report.horizon).toMatchObject({ reachable: false, error: 'connect ECONNREFUSED' });
      expect(report.checks.find((check) => check.name === 'horizon')?.message).toContain(
        'is unreachable: connect ECONNREFUSED',
      );
      expect(report.checks.find((check) => check.name === 'rpc')?.message).toContain(
        'did not report a protocol version',
      );
      expect(report.checks.some((check) => check.name === 'protocol')).toBe(false);
    });

    it('turns a hung endpoint into an unreachable one after the timeout', async () => {
      vi.useFakeTimers();
      state.versionInfoMock.mockReturnValue(new Promise(() => {}));
      const pending = runSelfCheck(inputs({ timeoutMs: 250 }));
      await vi.advanceTimersByTimeAsync(250);
      const report = await pending;
      expect(report.rpc?.error).toBe('Soroban RPC did not answer within 250 ms');
      expect(report.ok).toBe(false);
    });

    it('reports a non-Error rejection as text', async () => {
      state.rootMock.mockRejectedValue('socket hang up');
      const report = await runSelfCheck(inputs());
      expect(report.horizon?.error).toBe('socket hang up');
    });

    it('skips the endpoints with --offline and judges only local versions', async () => {
      const report = await runSelfCheck(inputs({ offline: true }));
      expect(report.ok).toBe(true);
      expect(report.horizon).toBeNull();
      expect(report.rpc).toBeNull();
      expect(state.horizonUrls).toEqual([]);
      expect(state.rpcUrls).toEqual([]);
      expect(report.checks.slice(2).map((check) => check.status)).toEqual(['skipped', 'skipped']);
    });

    it('fails on an old Node.js, a missing SDK or an SDK outside the range', async () => {
      const oldNode = await runSelfCheck(inputs({ offline: true, nodeVersion: 'v20.19.0' }));
      expect(oldNode.ok).toBe(false);
      expect(oldNode.checks[0]).toMatchObject({ name: 'node', status: 'fail' });

      const missing = await runSelfCheck(inputs({ sdkVersion: null }));
      expect(missing.ok).toBe(false);
      expect(missing.checks[1].message).toContain('Could not find');

      const outside = await runSelfCheck(inputs({ offline: true, sdkVersion: '16.2.0' }));
      expect(outside.ok).toBe(false);
      expect(outside.checks[1].message).toContain('outside the range');
    });

    it('allows plain HTTP only for a node on this machine', async () => {
      await runSelfCheck(
        inputs({ horizonUrl: 'http://localhost:8000', rpcUrl: 'http://rpc.example.com' }),
      );
      expect(state.horizonOptions).toEqual([{ allowHttp: true }]);
      expect(state.rpcOptions).toEqual([{ allowHttp: false }]);

      await runSelfCheck(inputs({ horizonUrl: 'not a url', rpcUrl: 'http://127.0.0.1:8000/rpc' }));
      expect(state.horizonOptions.at(-1)).toEqual({ allowHttp: false });
      expect(state.rpcOptions.at(-1)).toEqual({ allowHttp: true });
    });
  });

  describe('printReport', () => {
    it('prints versions, every check and the verdict', async () => {
      printReport(await runSelfCheck(inputs()));
      const lines = printedLines(logSpy);
      expect(lines[0]).toBe('Astral Loom self-check (testnet)');
      expect(lines).toContain(`  loom CLI              ${CLI_VERSION}`);
      expect(lines.some((line: string) => line.includes('commit 0123456789ab)'))).toBe(true);
      expect(lines.at(-1)).toBe('Compatible.');
    });

    it('prints unreachable endpoints, a missing SDK and the failure count', async () => {
      state.rootMock.mockRejectedValue(new Error('down'));
      state.versionInfoMock.mockResolvedValue({ ...versionInfo(SDK_MAX_PROTOCOL), commitHash: '' });
      printReport(await runSelfCheck(inputs({ sdkVersion: null })));
      const lines = printedLines(logSpy);
      expect(lines).toContain(
        '  Horizon               https://horizon-testnet.stellar.org: unreachable',
      );
      expect(lines.some((line: string) => line.includes('not found'))).toBe(true);
      expect(lines.some((line: string) => line.includes('commit'))).toBe(false);
      expect(lines.at(-1)).toBe('Not compatible: 2 check(s) failed.');
    });

    it('prints skipped endpoints for --offline', async () => {
      printReport(await runSelfCheck(inputs({ offline: true })));
      const lines = printedLines(logSpy);
      expect(lines).toContain('  Soroban RPC           skipped (--offline)');
    });
  });

  describe('command', () => {
    it('checks the testnet endpoints by default and exits 0 when compatible', async () => {
      await selfCheckCommand.parseAsync(['node', 'self-check']);
      expect(state.horizonUrls).toEqual(['https://horizon-testnet.stellar.org']);
      expect(state.rpcUrls).toEqual(['https://soroban-testnet.stellar.org']);
      expect(logSpy).toHaveBeenCalledWith('Compatible.');
      expect(process.exitCode).toBeUndefined();
    });

    it('uses the network and endpoints saved in ~/.loomrc.json', async () => {
      state.config = {
        network: 'mainnet',
        horizonUrl: 'https://horizon.example.org',
        rpcUrl: 'https://rpc.example.org',
      };
      await selfCheckCommand.parseAsync(['node', 'self-check', '--json']);
      expect(state.horizonUrls).toEqual(['https://horizon.example.org']);
      expect(state.rpcUrls).toEqual(['https://rpc.example.org']);
      expect(lastJson(logSpy)).toMatchObject({ ok: true, network: 'mainnet' });
    });

    it('lets -n, --rpc-url and --horizon-url override the saved config', async () => {
      state.config = { network: 'mainnet', rpcUrl: 'https://rpc.example.org' };
      await selfCheckCommand.parseAsync([
        'node',
        'self-check',
        '-n',
        'futurenet',
        '--rpc-url',
        'https://my-rpc.example',
        '--horizon-url',
        'https://my-horizon.example',
        '--json',
      ]);
      expect(state.rpcUrls).toEqual(['https://my-rpc.example']);
      expect(state.horizonUrls).toEqual(['https://my-horizon.example']);
      expect(lastJson(logSpy).network).toBe('futurenet');
    });

    it('uses the network defaults when -n names a network and nothing is saved', async () => {
      await selfCheckCommand.parseAsync(['node', 'self-check', '-n', 'mainnet', '--json']);
      expect(state.horizonUrls).toEqual(['https://horizon.stellar.org']);
      expect(state.rpcUrls).toEqual(['https://mainnet.sorobanrpc.com']);
    });

    it('exits 1 on an incompatible or unreachable node, with the report as JSON', async () => {
      state.rootMock.mockRejectedValue(new Error('getaddrinfo ENOTFOUND'));
      await selfCheckCommand.parseAsync(['node', 'self-check', '--json']);
      const report = lastJson(logSpy);
      expect(report.ok).toBe(false);
      expect(report.horizon.reachable).toBe(false);
      expect(process.exitCode).toBe(1);
    });

    it('exits 0 with --offline even when the endpoints would be unreachable', async () => {
      state.rootMock.mockRejectedValue(new Error('offline'));
      state.versionInfoMock.mockRejectedValue(new Error('offline'));
      await selfCheckCommand.parseAsync(['node', 'self-check', '--offline']);
      expect(state.horizonUrls).toEqual([]);
      expect(process.exitCode).toBeUndefined();
    });

    it('rejects an unknown network and a bad --timeout, in text and JSON', async () => {
      await selfCheckCommand.parseAsync(['node', 'self-check', '-n', 'nope']);
      expect(errorSpy).toHaveBeenCalledWith(
        '❌ Error:',
        expect.stringContaining('Unknown network "nope"'),
      );
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      await selfCheckCommand.parseAsync([
        'node',
        'self-check',
        '--offline',
        '--timeout',
        '1.5',
        '--json',
      ]);
      const error = JSON.parse(String(errorSpy.mock.calls.at(-1)?.[0]));
      expect(error.error).toContain('--timeout must be a whole number');
      expect(Array.isArray(error.hint)).toBe(true);
      expect(process.exitCode).toBe(1);
    });
  });
});
