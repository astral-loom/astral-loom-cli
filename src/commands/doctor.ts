import { Command } from 'commander';
import { readFileSync, statSync } from 'node:fs';
import { findProjectConfig, readLayerFile, resolveConfig } from '../config/loader.js';
import { homeFile } from '../io/paths.js';
import { resolveKeystoreDir } from '../keystore/store.js';
import { resolveNetwork, VALID_NETWORK_NAMES } from '../network.js';
import { validateEndpointUrl } from '../security/url-guard.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';
import { REQUIRED_NODE, displayUrl, isSupportedNodeVersion } from './self-check.js';

export const DEFAULT_DOCTOR_TIMEOUT_MS = 10_000;

export type DoctorCheckStatus = 'pass' | 'warn' | 'fail' | 'skip';

export interface DoctorCheck {
  name: string;
  status: DoctorCheckStatus;
  message: string;
  remediation?: string;
  required: boolean;
}

export interface DoctorSummary {
  pass: number;
  warn: number;
  fail: number;
  skip: number;
}

export interface DoctorReport {
  ok: boolean;
  offline: boolean;
  network: string | null;
  checks: DoctorCheck[];
  summary: DoctorSummary;
}

export interface DoctorInputs {
  offline?: boolean;
  configPath?: string;
  keystoreDir?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

interface GlobalConfigResult {
  values: Record<string, string>;
  check: DoctorCheck;
  permissions: DoctorCheck;
}

function checkNode(nodeVersion: string): DoctorCheck {
  if (isSupportedNodeVersion(nodeVersion)) {
    return {
      name: 'node',
      status: 'pass',
      message: `Node.js ${nodeVersion} meets >=${REQUIRED_NODE}`,
      required: true,
    };
  }
  return {
    name: 'node',
    status: 'fail',
    message: `Node.js ${nodeVersion} is older than the required >=${REQUIRED_NODE}`,
    remediation: `Upgrade Node.js to ${REQUIRED_NODE} or newer and reinstall loom.`,
    required: true,
  };
}

function permissionBits(mode: number): string {
  return (mode & 0o777).toString(8).padStart(3, '0');
}

function readGlobalConfigFile(configPath: string, platform: NodeJS.Platform): GlobalConfigResult {
  let mode: number;
  try {
    mode = statSync(configPath).mode;
  } catch (error: unknown) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? String((error as { code?: unknown }).code)
        : '';
    if (code === 'ENOENT') {
      return {
        values: {},
        check: {
          name: 'config',
          status: 'pass',
          message: `No ${configPath} found; built-in defaults will be used`,
          required: true,
        },
        permissions: {
          name: 'config-permissions',
          status: 'skip',
          message: 'No config file to check permissions on',
          required: false,
        },
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      values: {},
      check: {
        name: 'config',
        status: 'fail',
        message: `Could not read ${configPath}: ${message}`,
        remediation: `Make sure ${configPath} is readable by your user, or remove it to reset.`,
        required: true,
      },
      permissions: {
        name: 'config-permissions',
        status: 'skip',
        message: 'Config file could not be inspected',
        required: false,
      },
    };
  }

  const octal = permissionBits(mode);
  const permissions: DoctorCheck =
    platform === 'win32'
      ? {
          name: 'config-permissions',
          status: 'skip',
          message: 'POSIX file permission checks are skipped on Windows',
          required: false,
        }
      : (mode & 0o077) === 0
        ? {
            name: 'config-permissions',
            status: 'pass',
            message: `${configPath} has restrictive permissions ${octal}`,
            required: false,
          }
        : {
            name: 'config-permissions',
            status: 'warn',
            message: `${configPath} has overly permissive mode ${octal}; other users can read or modify it`,
            remediation: `Run \`chmod 600 ${configPath}\` to restrict it to your user.`,
            required: false,
          };

  let raw: string;
  try {
    raw = readFileSync(configPath, 'utf-8').replace(/^\uFEFF/, '');
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      values: {},
      check: {
        name: 'config',
        status: 'fail',
        message: `Could not read ${configPath}: ${message}`,
        remediation: `Make sure ${configPath} is readable by your user, or remove it to reset.`,
        required: true,
      },
      permissions,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      values: {},
      check: {
        name: 'config',
        status: 'fail',
        message: `${configPath} is not valid JSON: ${detail}`,
        remediation: `Fix the JSON syntax in ${configPath} or remove the file to reset to defaults.`,
        required: true,
      },
      permissions,
    };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      values: {},
      check: {
        name: 'config',
        status: 'fail',
        message: `${configPath} must contain a JSON object of settings`,
        remediation: `Rewrite ${configPath} as a JSON object, for example {"network":"testnet"}.`,
        required: true,
      },
      permissions,
    };
  }

  const values: Record<string, string> = {};
  const ignored: string[] = [];
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value === 'string') values[key] = value;
    // Saved by `loom config profile`, which validates it.
    else if (key !== 'profiles') ignored.push(key);
  }
  return {
    values,
    check: {
      name: 'config',
      status: ignored.length > 0 ? 'warn' : 'pass',
      message:
        ignored.length > 0
          ? `${configPath} is valid JSON but non-string settings are ignored: ${ignored.join(', ')}`
          : `${configPath} is valid JSON`,
      remediation: ignored.length > 0 ? `Store only string values in ${configPath}.` : undefined,
      required: true,
    },
    permissions,
  };
}

function checkKeystore(keystoreDir: string, platform: NodeJS.Platform): DoctorCheck {
  let mode: number;
  let isDirectory: boolean;
  try {
    const stats = statSync(keystoreDir);
    mode = stats.mode;
    isDirectory = stats.isDirectory();
  } catch (error: unknown) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? String((error as { code?: unknown }).code)
        : '';
    if (code === 'ENOENT') {
      return {
        name: 'keystore',
        status: 'pass',
        message: `Keystore directory ${keystoreDir} does not exist yet`,
        required: false,
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      name: 'keystore',
      status: 'warn',
      message: `Could not inspect keystore directory ${keystoreDir}: ${message}`,
      remediation: `Check that ${keystoreDir} is accessible, or run \`loom keys list\` to initialise it.`,
      required: false,
    };
  }

  if (!isDirectory) {
    return {
      name: 'keystore',
      status: 'warn',
      message: `${keystoreDir} exists but is not a directory`,
      remediation: `Remove or rename ${keystoreDir} so loom can create a keystore directory.`,
      required: false,
    };
  }

  if (platform === 'win32') {
    return {
      name: 'keystore',
      status: 'skip',
      message: 'POSIX directory permission checks are skipped on Windows',
      required: false,
    };
  }

  const octal = permissionBits(mode);
  if ((mode & 0o077) !== 0) {
    return {
      name: 'keystore',
      status: 'warn',
      message: `Keystore directory ${keystoreDir} has overly permissive mode ${octal}`,
      remediation: `Run \`chmod 700 ${keystoreDir}\` to keep other users out of the keystore.`,
      required: false,
    };
  }
  return {
    name: 'keystore',
    status: 'pass',
    message: `Keystore directory ${keystoreDir} has restrictive permissions ${octal}`,
    required: false,
  };
}

interface NetworkResolution {
  check: DoctorCheck;
  networkName: string | null;
  horizonUrl: string | null;
  rpcUrl: string | null;
}

function resolveDoctorNetwork(
  globalValues: Record<string, string>,
  inputs: DoctorInputs,
): NetworkResolution {
  const env = inputs.env ?? process.env;
  let projectValues: Record<string, string> = {};
  try {
    const projectPath =
      inputs.cwd === undefined ? findProjectConfig() : findProjectConfig(inputs.cwd);
    if (projectPath) projectValues = readLayerFile(projectPath).values;
  } catch {
    projectValues = {};
  }
  const resolved = resolveConfig({ global: globalValues, project: projectValues, env });
  const networkName = resolved.network.value;
  try {
    const netConfig = resolveNetwork(networkName);
    const horizonUrl = resolved.horizonUrl?.value ?? netConfig.horizonUrl;
    const rpcUrl = resolved.rpcUrl?.value ?? netConfig.rpcUrl;
    validateEndpointUrl(horizonUrl, { allowHttpLocalhost: true });
    validateEndpointUrl(rpcUrl, { allowHttpLocalhost: true });
    return {
      networkName,
      horizonUrl,
      rpcUrl,
      check: {
        name: 'network',
        status: 'pass',
        message: `Network "${networkName}" resolves to Horizon ${displayUrl(horizonUrl)} and Soroban RPC ${displayUrl(rpcUrl)}`,
        required: true,
      },
    };
  } catch (error: unknown) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    return {
      networkName: null,
      horizonUrl: null,
      rpcUrl: null,
      check: {
        name: 'network',
        status: 'fail',
        message: `Could not resolve network configuration: ${message}`,
        remediation: `Set a valid network with \`loom config set network <${VALID_NETWORK_NAMES.join('|')}>\` and check rpcUrl/horizonUrl.`,
        required: true,
      },
    };
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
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
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function checkHorizon(
  url: string,
  timeoutMs: number,
  fetchImpl: typeof globalThis.fetch,
): Promise<DoctorCheck> {
  const shown = displayUrl(url);
  try {
    const response = await withTimeout(
      fetchImpl(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      }),
      timeoutMs,
      'Horizon',
    );
    if (response.ok === false || response.status >= 400) {
      return {
        name: 'horizon',
        status: 'fail',
        message: `Horizon at ${shown} returned HTTP ${response.status}`,
        remediation: `Check the Horizon endpoint or configure another with \`loom config set horizonUrl <url>\`.`,
        required: true,
      };
    }
    return {
      name: 'horizon',
      status: 'pass',
      message: `Horizon at ${shown} is reachable (HTTP ${response.status})`,
      required: true,
    };
  } catch (error: unknown) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    return {
      name: 'horizon',
      status: 'fail',
      message: `Horizon at ${shown} is unreachable: ${message}`,
      remediation: `Check your network connection, DNS or firewall, or configure another endpoint with \`loom config set horizonUrl <url>\`.`,
      required: true,
    };
  }
}

async function checkRpc(
  url: string,
  timeoutMs: number,
  fetchImpl: typeof globalThis.fetch,
): Promise<DoctorCheck> {
  const shown = displayUrl(url);
  try {
    const response = await withTimeout(
      fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getHealth', params: [] }),
        signal: AbortSignal.timeout(timeoutMs),
      }),
      timeoutMs,
      'Soroban RPC',
    );
    if (response.ok === false || response.status >= 400) {
      return {
        name: 'rpc',
        status: 'fail',
        message: `Soroban RPC at ${shown} returned HTTP ${response.status}`,
        remediation: `Check the RPC endpoint or configure another with \`loom config set rpcUrl <url>\`.`,
        required: true,
      };
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return {
        name: 'rpc',
        status: 'fail',
        message: `Soroban RPC at ${shown} returned invalid JSON`,
        remediation: `Confirm the endpoint speaks Soroban JSON-RPC, or set another with \`loom config set rpcUrl <url>\`.`,
        required: true,
      };
    }
    const record =
      typeof payload === 'object' && payload !== null
        ? (payload as Record<string, unknown>)
        : undefined;
    if (record?.error !== undefined && record.error !== null) {
      const message =
        typeof record.error === 'object' && record.error !== null
          ? String((record.error as Record<string, unknown>).message ?? 'unknown error')
          : String(record.error);
      return {
        name: 'rpc',
        status: 'fail',
        message: `Soroban RPC at ${shown} returned JSON-RPC error: ${message}`,
        remediation: `Check the RPC endpoint URL and network selection with \`loom config list\`.`,
        required: true,
      };
    }
    const result =
      typeof record?.result === 'object' && record.result !== null
        ? (record.result as Record<string, unknown>)
        : undefined;
    if (!result) {
      return {
        name: 'rpc',
        status: 'fail',
        message: `Soroban RPC at ${shown} did not return a getHealth result`,
        remediation: `Confirm the endpoint is a Soroban RPC server, or set another with \`loom config set rpcUrl <url>\`.`,
        required: true,
      };
    }
    if (typeof result.status === 'string' && result.status !== 'healthy') {
      return {
        name: 'rpc',
        status: 'fail',
        message: `Soroban RPC at ${shown} reports status "${result.status}"`,
        remediation: `Wait for the RPC node to recover or configure another with \`loom config set rpcUrl <url>\`.`,
        required: true,
      };
    }
    const ledger =
      typeof result.latestLedger === 'number' ? ` (latest ledger ${result.latestLedger})` : '';
    return {
      name: 'rpc',
      status: 'pass',
      message: `Soroban RPC at ${shown} is healthy${ledger}`,
      required: true,
    };
  } catch (error: unknown) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    return {
      name: 'rpc',
      status: 'fail',
      message: `Soroban RPC at ${shown} is unreachable: ${message}`,
      remediation: `Check your network connection, DNS or firewall, or configure another endpoint with \`loom config set rpcUrl <url>\`.`,
      required: true,
    };
  }
}

/** Runs every environment/config/connectivity diagnostic and never throws on check failures. */
export async function runDoctor(inputs: DoctorInputs = {}): Promise<DoctorReport> {
  const env = inputs.env ?? process.env;
  const platform = inputs.platform ?? process.platform;
  const configPath = inputs.configPath ?? homeFile('.loomrc.json', { env, platform });
  const keystoreDir = inputs.keystoreDir ?? resolveKeystoreDir(env);
  const timeoutMs = inputs.timeoutMs ?? DEFAULT_DOCTOR_TIMEOUT_MS;
  const fetchImpl = inputs.fetch ?? globalThis.fetch;

  const globalConfig = readGlobalConfigFile(configPath, platform);
  const checks: DoctorCheck[] = [
    checkNode(inputs.nodeVersion ?? process.version),
    globalConfig.check,
    globalConfig.permissions,
    checkKeystore(keystoreDir, platform),
  ];

  const network = resolveDoctorNetwork(globalConfig.values, { ...inputs, env });
  checks.push(network.check);

  if (inputs.offline === true) {
    checks.push({
      name: 'horizon',
      status: 'skip',
      message: 'Horizon reachability skipped (--offline)',
      required: true,
    });
    checks.push({
      name: 'rpc',
      status: 'skip',
      message: 'Soroban RPC health skipped (--offline)',
      required: true,
    });
  } else if (
    network.check.status !== 'pass' ||
    network.horizonUrl === null ||
    network.rpcUrl === null
  ) {
    checks.push({
      name: 'horizon',
      status: 'skip',
      message: 'Horizon reachability skipped because network configuration is invalid',
      required: true,
    });
    checks.push({
      name: 'rpc',
      status: 'skip',
      message: 'Soroban RPC health skipped because network configuration is invalid',
      required: true,
    });
  } else {
    const [horizonCheck, rpcCheck] = await Promise.all([
      checkHorizon(network.horizonUrl, timeoutMs, fetchImpl),
      checkRpc(network.rpcUrl, timeoutMs, fetchImpl),
    ]);
    checks.push(horizonCheck, rpcCheck);
  }

  const summary: DoctorSummary = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const check of checks) summary[check.status] += 1;
  const ok = !checks.some((check) => check.status === 'fail' && check.required);

  return {
    ok,
    offline: inputs.offline === true,
    network: network.networkName,
    checks,
    summary,
  };
}

const STATUS_BADGES: Record<DoctorCheckStatus, string> = {
  pass: '✅ PASS',
  warn: '⚠️  WARN',
  fail: '❌ FAIL',
  skip: '⏭️  SKIP',
};

/** Renders the human-readable doctor report with pass/warn/fail badges and remediation hints. */
export function renderDoctorReport(report: DoctorReport): string {
  const lines: string[] = [`Astral Loom doctor${report.offline ? ' (offline)' : ''}`, ''];
  for (const check of report.checks) {
    lines.push(`${STATUS_BADGES[check.status]}  ${check.name}: ${check.message}`);
    if (check.remediation && (check.status === 'warn' || check.status === 'fail')) {
      lines.push(`          Fix: ${check.remediation}`);
    }
  }
  lines.push('');
  lines.push(
    `Summary: ${report.summary.pass} passed, ${report.summary.warn} warning(s), ` +
      `${report.summary.fail} failed, ${report.summary.skip} skipped.`,
  );
  lines.push(
    report.ok
      ? 'All required checks passed.'
      : `Doctor found ${report.summary.fail} required failure(s).`,
  );
  return lines.join('\n');
}

export function createDoctorCommand(deps: { fetch?: typeof globalThis.fetch } = {}): Command {
  return new Command('doctor')
    .description(
      'Diagnose Node.js, config, keystore, network, Horizon and Soroban RPC setup problems',
    )
    .option('--offline', 'Skip Horizon and Soroban RPC network checks')
    .option(
      '--timeout <ms>',
      'Network check timeout in milliseconds',
      String(DEFAULT_DOCTOR_TIMEOUT_MS),
    )
    .option('--json', 'Output the diagnostic report as JSON')
    .action(async (options: { offline?: boolean; timeout?: string; json?: boolean }) => {
      try {
        const timeoutText = options.timeout ?? String(DEFAULT_DOCTOR_TIMEOUT_MS);
        const timeoutMs = Number(timeoutText);
        if (
          !/^\d+$/.test(timeoutText.trim()) ||
          !Number.isSafeInteger(timeoutMs) ||
          timeoutMs < 1 ||
          timeoutMs > 2_147_483_647
        ) {
          throw new Error(
            `--timeout must be a positive whole number of milliseconds (received "${timeoutText}").`,
          );
        }
        const report = await runDoctor({
          offline: options.offline === true,
          timeoutMs,
          fetch: deps.fetch,
        });
        console.log(options.json ? JSON.stringify(report) : renderDoctorReport(report));
        if (!report.ok) process.exitCode = 1;
      } catch (error: unknown) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        if (options.json) {
          errorSafe(JSON.stringify(sanitizeError({ error: message })));
        } else {
          errorSafe(`❌ Doctor failed: ${message}`);
        }
        process.exitCode = 1;
      }
    });
}

export const doctorCommand = createDoctorCommand();
