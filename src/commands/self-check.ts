import { Command } from 'commander';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Horizon, rpc } from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { resolveNetwork, savedEndpoint } from '../network.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';
import { CLI_VERSION } from '../version.js';

/**
 * The `@stellar/stellar-sdk` range this CLI is built against: `^17.4.0` in
 * package.json. A unit test keeps the two in step.
 */
export const SUPPORTED_SDK = { minimum: '17.4.0', major: 17 } as const;

/**
 * The newest network protocol the supported SDK range can decode. SDK 17.3.0
 * regenerated its XDR from stellar-xdr with CAP-84, CAP-87 and CAP-88 enabled,
 * the Protocol 30 changes, so every SDK this CLI accepts covers Protocol 30.
 * Raise it together with the SDK dependency once a newer protocol's XDR is in
 * the SDK.
 */
export const SDK_MAX_PROTOCOL = 30;

/** The Node.js floor, from `engines.node` in package.json (SDK 17 needs it too). */
export const REQUIRED_NODE = '22.12.0';

export const DEFAULT_TIMEOUT_MS = 10_000;

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skipped';

export interface CheckResult {
  name: 'node' | 'sdk' | 'horizon' | 'rpc' | 'protocol';
  status: CheckStatus;
  message: string;
}

export interface HorizonReport {
  url: string;
  reachable: boolean;
  currentProtocolVersion?: number;
  coreSupportedProtocolVersion?: number;
  horizonVersion?: string;
  coreVersion?: string;
  error?: string;
}

export interface RpcReport {
  url: string;
  reachable: boolean;
  protocolVersion?: number;
  version?: string;
  commitHash?: string;
  buildTimestamp?: string;
  captiveCoreVersion?: string;
  error?: string;
}

export interface SelfCheckReport {
  ok: boolean;
  network: string;
  offline: boolean;
  cli: { version: string };
  node: { version: string; required: string };
  sdk: { version: string | null; required: string; maxSupportedProtocol: number };
  horizon: HorizonReport | null;
  rpc: RpcReport | null;
  checks: CheckResult[];
}

export interface SelfCheckInputs {
  network: string;
  horizonUrl: string;
  rpcUrl: string;
  offline: boolean;
  timeoutMs: number;
  nodeVersion: string;
  sdkVersion: string | null;
}

type Version = [number, number, number];

/** Parses `x.y.z`, with an optional leading `v` and prerelease or build suffix. */
export function parseVersion(version: string): Version | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareVersions(left: Version, right: Version): number {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

/** True when `version` is in `^SUPPORTED_SDK.minimum`. */
export function isSupportedSdkVersion(version: string): boolean {
  const parsed = parseVersion(version);
  const minimum = parseVersion(SUPPORTED_SDK.minimum) as Version;
  return (
    parsed !== null && parsed[0] === SUPPORTED_SDK.major && compareVersions(parsed, minimum) >= 0
  );
}

/** True when `version` is at least `REQUIRED_NODE`. */
export function isSupportedNodeVersion(version: string): boolean {
  const parsed = parseVersion(version);
  return parsed !== null && compareVersions(parsed, parseVersion(REQUIRED_NODE) as Version) >= 0;
}

export interface PackageReader {
  resolve(id: string): string;
  readFile(path: string): string;
}

const nodePackageReader: PackageReader = {
  resolve: (id) => require.resolve(id),
  readFile: (path) => readFileSync(path, 'utf-8'),
};

/**
 * The version of the `@stellar/stellar-sdk` package that is actually loaded,
 * read from its package.json. The SDK's `exports` map does not expose
 * `./package.json`, so it is found by walking up from the resolved entry
 * point. `null` when the package cannot be found.
 */
export function readInstalledSdkVersion(reader: PackageReader = nodePackageReader): string | null {
  let directory: string;
  try {
    directory = dirname(reader.resolve('@stellar/stellar-sdk'));
  } catch {
    return null;
  }
  for (;;) {
    try {
      const manifest = JSON.parse(reader.readFile(join(directory, 'package.json'))) as {
        name?: unknown;
        version?: unknown;
      };
      if (manifest.name === '@stellar/stellar-sdk' && typeof manifest.version === 'string') {
        return manifest.version;
      }
    } catch {
      // No readable package.json at this level; keep walking up.
    }
    const parent = dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

/** An endpoint as it is safe to print: no credentials, no query string. */
export function displayUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const hadQuery = parsed.search !== '';
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString().replace(/\/$/, '') + (hadQuery ? '?…' : '');
  } catch {
    return redactSecrets(url);
  }
}

/** Plain HTTP is only allowed for a node on this machine, as in `loom local`. */
function isLocalHttp(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
    );
  } catch {
    return false;
  }
}

function errorMessage(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error));
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} did not answer within ${timeoutMs} ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Reads the Horizon root document: protocol and software versions. */
export async function inspectHorizon(url: string, timeoutMs: number): Promise<HorizonReport> {
  const shown = displayUrl(url);
  try {
    const server = new Horizon.Server(url, { allowHttp: isLocalHttp(url) });
    const root = await withTimeout(server.root(), timeoutMs, 'Horizon');
    return {
      url: shown,
      reachable: true,
      currentProtocolVersion: root.current_protocol_version,
      coreSupportedProtocolVersion: root.core_supported_protocol_version,
      horizonVersion: root.horizon_version,
      coreVersion: root.core_version,
    };
  } catch (error) {
    return { url: shown, reachable: false, error: errorMessage(error) };
  }
}

/** Calls Soroban RPC `getVersionInfo`: protocol, build and captive-core versions. */
export async function inspectRpc(url: string, timeoutMs: number): Promise<RpcReport> {
  const shown = displayUrl(url);
  try {
    const server = new rpc.Server(url, { allowHttp: isLocalHttp(url) });
    const info = await withTimeout(server.getVersionInfo(), timeoutMs, 'Soroban RPC');
    return {
      url: shown,
      reachable: true,
      protocolVersion: info.protocolVersion,
      version: info.version,
      commitHash: info.commitHash,
      buildTimestamp: info.buildTimestamp,
      captiveCoreVersion: info.captiveCoreVersion,
    };
  } catch (error) {
    return { url: shown, reachable: false, error: errorMessage(error) };
  }
}

function remoteProtocolCheck(
  name: 'horizon' | 'rpc',
  label: string,
  reachable: boolean,
  url: string,
  protocol: number | undefined,
  error: string | undefined,
  sdkLabel: string,
): CheckResult {
  if (!reachable) {
    return { name, status: 'fail', message: `${label} at ${url} is unreachable: ${error}` };
  }
  if (typeof protocol !== 'number') {
    return {
      name,
      status: 'fail',
      message: `${label} at ${url} did not report a protocol version`,
    };
  }
  if (protocol > SDK_MAX_PROTOCOL) {
    return {
      name,
      status: 'fail',
      message:
        `${label} reports protocol ${protocol}, newer than protocol ${SDK_MAX_PROTOCOL}, the ` +
        `newest ${sdkLabel} can decode. Its responses may fail to decode; upgrade loom before ` +
        `relying on this network.`,
    };
  }
  return { name, status: 'ok', message: `${label} reports protocol ${protocol}` };
}

/** Runs every check and returns the report; never throws for a network failure. */
export async function runSelfCheck(inputs: SelfCheckInputs): Promise<SelfCheckReport> {
  const checks: CheckResult[] = [];

  checks.push(
    isSupportedNodeVersion(inputs.nodeVersion)
      ? {
          name: 'node',
          status: 'ok',
          message: `Node.js ${inputs.nodeVersion} meets >=${REQUIRED_NODE}`,
        }
      : {
          name: 'node',
          status: 'fail',
          message: `Node.js ${inputs.nodeVersion} is older than the required >=${REQUIRED_NODE}`,
        },
  );

  const sdkLabel = inputs.sdkVersion
    ? `@stellar/stellar-sdk ${inputs.sdkVersion}`
    : '@stellar/stellar-sdk';
  if (inputs.sdkVersion === null) {
    checks.push({
      name: 'sdk',
      status: 'fail',
      message: 'Could not find the installed @stellar/stellar-sdk package',
    });
  } else if (!isSupportedSdkVersion(inputs.sdkVersion)) {
    checks.push({
      name: 'sdk',
      status: 'fail',
      message:
        `${sdkLabel} is outside the range this CLI is built against ` +
        `(^${SUPPORTED_SDK.minimum}); reinstall loom so its dependencies match`,
    });
  } else {
    checks.push({
      name: 'sdk',
      status: 'ok',
      message: `${sdkLabel} matches ^${SUPPORTED_SDK.minimum} and decodes up to protocol ${SDK_MAX_PROTOCOL}`,
    });
  }

  let horizon: HorizonReport | null = null;
  let rpcReport: RpcReport | null = null;
  if (inputs.offline) {
    checks.push({ name: 'horizon', status: 'skipped', message: 'Horizon skipped (--offline)' });
    checks.push({ name: 'rpc', status: 'skipped', message: 'Soroban RPC skipped (--offline)' });
  } else {
    [horizon, rpcReport] = await Promise.all([
      inspectHorizon(inputs.horizonUrl, inputs.timeoutMs),
      inspectRpc(inputs.rpcUrl, inputs.timeoutMs),
    ]);
    checks.push(
      remoteProtocolCheck(
        'horizon',
        'Horizon',
        horizon.reachable,
        horizon.url,
        horizon.currentProtocolVersion,
        horizon.error,
        sdkLabel,
      ),
    );
    checks.push(
      remoteProtocolCheck(
        'rpc',
        'Soroban RPC',
        rpcReport.reachable,
        rpcReport.url,
        rpcReport.protocolVersion,
        rpcReport.error,
        sdkLabel,
      ),
    );
    if (
      typeof horizon.currentProtocolVersion === 'number' &&
      typeof rpcReport.protocolVersion === 'number' &&
      horizon.currentProtocolVersion !== rpcReport.protocolVersion
    ) {
      checks.push({
        name: 'protocol',
        status: 'warn',
        message:
          `Horizon reports protocol ${horizon.currentProtocolVersion} but Soroban RPC reports ` +
          `${rpcReport.protocolVersion}; one of them may not have upgraded yet, or they serve ` +
          `different networks`,
      });
    }
  }

  return {
    ok: !checks.some((check) => check.status === 'fail'),
    network: inputs.network,
    offline: inputs.offline,
    cli: { version: CLI_VERSION },
    node: { version: inputs.nodeVersion, required: `>=${REQUIRED_NODE}` },
    sdk: {
      version: inputs.sdkVersion,
      required: `^${SUPPORTED_SDK.minimum}`,
      maxSupportedProtocol: SDK_MAX_PROTOCOL,
    },
    horizon,
    rpc: rpcReport,
    checks,
  };
}

const STATUS_ICONS: Record<CheckStatus, string> = {
  ok: '✅',
  warn: '⚠️ ',
  fail: '❌',
  skipped: '⏭️ ',
};

function describeHorizon(report: HorizonReport | null): string {
  if (report === null) return 'skipped (--offline)';
  if (!report.reachable) return `${report.url}: unreachable`;
  return (
    `${report.url}: protocol ${report.currentProtocolVersion}, horizon ${report.horizonVersion}` +
    `, core ${report.coreVersion}`
  );
}

function describeRpc(report: RpcReport | null): string {
  if (report === null) return 'skipped (--offline)';
  if (!report.reachable) return `${report.url}: unreachable`;
  const commit = report.commitHash ? ` (commit ${report.commitHash.slice(0, 12)})` : '';
  return (
    `${report.url}: protocol ${report.protocolVersion}, rpc ${report.version}${commit}` +
    `, captive core ${report.captiveCoreVersion}`
  );
}

/** Prints the human-readable report. */
export function printReport(report: SelfCheckReport): void {
  console.log(`Astral Loom self-check (${report.network})`);
  console.log('');
  console.log(`  loom CLI              ${report.cli.version}`);
  console.log(
    `  @stellar/stellar-sdk  ${report.sdk.version ?? 'not found'} ` +
      `(CLI requires ${report.sdk.required}, decodes up to protocol ${report.sdk.maxSupportedProtocol})`,
  );
  console.log(`  Node.js               ${report.node.version} (requires ${report.node.required})`);
  console.log(`  Horizon               ${describeHorizon(report.horizon)}`);
  console.log(`  Soroban RPC           ${describeRpc(report.rpc)}`);
  console.log('');
  for (const check of report.checks) {
    console.log(`${STATUS_ICONS[check.status]} ${check.message}`);
  }
  console.log('');
  const failures = report.checks.filter((check) => check.status === 'fail').length;
  if (failures === 0) {
    console.log('Compatible.');
  } else {
    console.log(`Not compatible: ${failures} check(s) failed.`);
  }
}

function parseTimeout(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 2_147_483_647) {
    throw new Error(`--timeout must be a whole number of milliseconds above 0, got "${value}"`);
  }
  return parsed;
}

export const selfCheckCommand = new Command('self-check')
  .description(
    'Check that the CLI, its Stellar SDK and Node.js versions match, and that the target ' +
      'Horizon and Soroban RPC protocol is one the SDK can decode',
  )
  .option('-n, --network <network>', 'Network to check (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option('--horizon-url <url>', 'Custom Horizon endpoint URL')
  .option('--offline', 'Check local versions only; do not contact Horizon or Soroban RPC')
  .option(
    '--timeout <ms>',
    'How long to wait for each endpoint, in milliseconds',
    String(DEFAULT_TIMEOUT_MS),
  )
  .option('--json', 'Output the report as JSON')
  .action(
    async (
      options: {
        network: string;
        rpcUrl?: string;
        horizonUrl?: string;
        offline?: boolean;
        timeout: string;
        json?: boolean;
      },
      command: Command,
    ) => {
      try {
        const savedConfig = readConfig();
        const isCliNetwork = command.getOptionValueSource('network') === 'cli';
        const targetNetwork = isCliNetwork
          ? options.network
          : savedConfig.network || options.network || 'testnet';
        const netConfig = resolveNetwork(targetNetwork);

        const report = await runSelfCheck({
          network: netConfig.name,
          horizonUrl:
            options.horizonUrl ||
            savedEndpoint(savedConfig, netConfig, 'horizonUrl') ||
            netConfig.horizonUrl,
          rpcUrl:
            options.rpcUrl || savedEndpoint(savedConfig, netConfig, 'rpcUrl') || netConfig.rpcUrl,
          offline: options.offline === true,
          timeoutMs: parseTimeout(options.timeout),
          nodeVersion: process.version,
          sdkVersion: readInstalledSdkVersion(),
        });

        if (options.json) {
          console.log(JSON.stringify(report));
        } else {
          printReport(report);
        }
        if (!report.ok) {
          process.exitCode = 1;
        }
      } catch (error: unknown) {
        const message = errorMessage(error);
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
