import { Command } from 'commander';
import { readConfig, writeConfig } from './config.js';
import { errorSafe, logSafe } from '../utils/logger.js';
import { redactSecrets } from '../security/redact.js';

export const LOCAL_HORIZON_URL = 'http://localhost:8000';
export const LOCAL_RPC_URLS = [
  'http://localhost:8000/soroban/rpc',
  'http://localhost:8000/rpc',
] as const;
export const LOCAL_FRIENDBOT_URL = 'http://localhost:8000/friendbot';
export const LOCAL_SETUP_HINT =
  'Start Stellar Quickstart in standalone mode: docker run --rm -it -p 8000:8000 stellar/quickstart:latest --local';

export interface LocalProfile {
  horizonUrl: string;
  rpcUrl: string;
  networkPassphrase: string;
}

export interface LocalNodeStatus {
  running: boolean;
  horizonRunning: boolean;
  rpcRunning: boolean;
  horizonUrl: string;
  rpcUrl?: string;
  networkPassphrase?: string;
  horizonVersion?: string;
  hint?: string;
}

export interface DetectLocalOptions {
  horizonUrl?: string;
  rpcUrls?: readonly string[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const PROFILE_KEYS = {
  horizonUrl: 'local.horizonUrl',
  rpcUrl: 'local.rpcUrl',
  networkPassphrase: 'local.networkPassphrase',
} as const;

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

/**
 * Validate an endpoint URL. HTTPS is required for remote hosts; plain HTTP is
 * permitted only for localhost / 127.0.0.1 (and IPv6 loopback).
 */
export function validateEndpointUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid URL "${raw}".`);
  }
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return url;
  throw new Error(
    `Insecure endpoint "${raw}". Use HTTPS for remote hosts; HTTP is allowed only for localhost or 127.0.0.1.`,
  );
}

function stoppedStatus(horizonUrl: string, hint: string): LocalNodeStatus {
  return { running: false, horizonRunning: false, rpcRunning: false, horizonUrl, hint };
}

async function probeRpc(
  rpcUrl: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<boolean> {
  try {
    validateEndpointUrl(rpcUrl);
    const response = await fetchImpl(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getHealth' }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return false;
    const payload = (await response.json()) as { result?: unknown; error?: unknown };
    return payload.result !== undefined && payload.error === undefined;
  } catch {
    return false;
  }
}

/**
 * Detect a running Stellar Quickstart standalone node. Fetches the live
 * `network_passphrase` from Horizon `/` and probes the Soroban RPC health
 * endpoint at `/soroban/rpc` or `/rpc`.
 */
export async function detectLocalQuickstart(
  options: DetectLocalOptions = {},
): Promise<LocalNodeStatus> {
  const horizonUrl = options.horizonUrl ?? LOCAL_HORIZON_URL;
  const rpcUrls = options.rpcUrls ?? LOCAL_RPC_URLS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 2000;

  let response: Response;
  try {
    validateEndpointUrl(horizonUrl);
    response = await fetchImpl(horizonUrl, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return stoppedStatus(horizonUrl, LOCAL_SETUP_HINT);
  }

  if (!response.ok) {
    return stoppedStatus(
      horizonUrl,
      `Horizon returned HTTP ${response.status}. ${LOCAL_SETUP_HINT}`,
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return stoppedStatus(horizonUrl, `Horizon returned invalid JSON. ${LOCAL_SETUP_HINT}`);
  }

  const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const networkPassphrase =
    typeof record.network_passphrase === 'string' ? record.network_passphrase : undefined;
  if (!networkPassphrase) {
    return stoppedStatus(
      horizonUrl,
      `Horizon did not report network_passphrase. ${LOCAL_SETUP_HINT}`,
    );
  }

  const horizonVersion =
    typeof record.horizon_version === 'string' ? record.horizon_version : undefined;
  let rpcUrl: string | undefined;
  for (const candidate of rpcUrls) {
    if (await probeRpc(candidate, fetchImpl, timeoutMs)) {
      rpcUrl = candidate;
      break;
    }
  }

  if (!rpcUrl) {
    return {
      running: false,
      horizonRunning: true,
      rpcRunning: false,
      horizonUrl,
      networkPassphrase,
      horizonVersion,
      hint: `Horizon is running but Soroban RPC was not detected. ${LOCAL_SETUP_HINT}`,
    };
  }

  return {
    running: true,
    horizonRunning: true,
    rpcRunning: true,
    horizonUrl,
    rpcUrl,
    networkPassphrase,
    horizonVersion,
  };
}

/** Persist the discovered `local` profile in `~/.loomrc.json`. */
export function saveLocalProfile(profile: LocalProfile): void {
  const config = readConfig();
  config[PROFILE_KEYS.horizonUrl] = profile.horizonUrl;
  config[PROFILE_KEYS.rpcUrl] = profile.rpcUrl;
  config[PROFILE_KEYS.networkPassphrase] = profile.networkPassphrase;
  writeConfig(config);
}

/** Read the saved `local` profile from `~/.loomrc.json`, if present. */
export function readLocalProfile(): LocalProfile | undefined {
  const config = readConfig();
  const horizonUrl = config[PROFILE_KEYS.horizonUrl];
  const rpcUrl = config[PROFILE_KEYS.rpcUrl];
  const networkPassphrase = config[PROFILE_KEYS.networkPassphrase];
  if (!horizonUrl || !rpcUrl || !networkPassphrase) return undefined;
  return { horizonUrl, rpcUrl, networkPassphrase };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const localCommand = new Command('local').description(
  'Work with a local Stellar Quickstart standalone Docker environment',
);

localCommand
  .command('status')
  .description('Detect the local Quickstart Horizon and Soroban RPC endpoints')
  .option('--json', 'Output status as JSON')
  .action(async (options: { json?: boolean }) => {
    const status = await detectLocalQuickstart();
    if (options.json) {
      const { networkPassphrase: _networkPassphrase, ...publicStatus } = status;
      logSafe(JSON.stringify(publicStatus, null, 2));
    } else if (status.running) {
      logSafe('✅ Local Stellar Quickstart is running.');
      logSafe(`Horizon: ${status.horizonUrl}`);
      logSafe(`Soroban RPC: ${status.rpcUrl}`);
      if (status.horizonVersion) logSafe(`Horizon version: ${status.horizonVersion}`);
    } else {
      errorSafe('❌ Local Stellar Quickstart node is not ready.');
      errorSafe(
        `Horizon: ${status.horizonUrl} (${status.horizonRunning ? 'running' : 'unreachable'})`,
      );
      errorSafe(
        status.rpcRunning && status.rpcUrl
          ? `Soroban RPC: ${status.rpcUrl} (running)`
          : 'Soroban RPC: not detected',
      );
      errorSafe(`Hint: ${status.hint}`);
    }
    if (!status.running) process.exitCode = 1;
  });

localCommand
  .command('config')
  .description('Detect the local node and save its profile to ~/.loomrc.json')
  .option('--json', 'Output saved profile as JSON')
  .action(async (options: { json?: boolean }) => {
    const status = await detectLocalQuickstart();
    if (!status.running || !status.rpcUrl || !status.networkPassphrase) {
      if (options.json) {
        errorSafe(
          JSON.stringify(
            {
              saved: false,
              error: 'Local Stellar Quickstart node is not running or RPC was not detected.',
              hint: status.hint ?? LOCAL_SETUP_HINT,
            },
            null,
            2,
          ),
        );
      } else {
        errorSafe('❌ Cannot save local profile: local Quickstart node is not ready.');
        errorSafe(`Hint: ${status.hint ?? LOCAL_SETUP_HINT}`);
      }
      process.exitCode = 1;
      return;
    }

    const profile: LocalProfile = {
      horizonUrl: status.horizonUrl,
      rpcUrl: status.rpcUrl,
      networkPassphrase: status.networkPassphrase,
    };
    saveLocalProfile(profile);
    if (options.json) {
      logSafe(
        JSON.stringify(
          {
            saved: true,
            profile: {
              name: 'local',
              horizonUrl: profile.horizonUrl,
              rpcUrl: profile.rpcUrl,
            },
          },
          null,
          2,
        ),
      );
    } else {
      logSafe('✅ Saved local profile to ~/.loomrc.json');
      logSafe(`Horizon: ${profile.horizonUrl}`);
      logSafe(`Soroban RPC: ${profile.rpcUrl}`);
    }
  });

localCommand
  .command('fund <publicKey>')
  .description('Fund an account using the local Quickstart Friendbot endpoint')
  .option('--json', 'Output result as JSON')
  .action(async (publicKey: string, options: { json?: boolean }) => {
    try {
      const { StrKey } = await import('@stellar/stellar-sdk');
      if (!StrKey.isValidEd25519PublicKey(publicKey)) {
        throw new Error(`Invalid Stellar public key: "${publicKey}"`);
      }
      const friendbotUrl = validateEndpointUrl(LOCAL_FRIENDBOT_URL);
      const response = await fetch(
        `${friendbotUrl.toString()}?addr=${encodeURIComponent(publicKey)}`,
        { signal: AbortSignal.timeout(5000) },
      );
      const raw = await response.text();
      if (!response.ok) {
        let detail = raw || response.statusText;
        try {
          const parsed = JSON.parse(raw) as { detail?: string };
          if (parsed.detail) detail = parsed.detail;
        } catch {
          // Keep the raw response body when it is not JSON.
        }
        throw new Error(`Friendbot returned HTTP ${response.status}: ${detail}`);
      }
      const result = { publicKey, funded: true, friendbotUrl: friendbotUrl.toString() };
      if (options.json) logSafe(JSON.stringify(result, null, 2));
      else logSafe(`✅ Funded ${publicKey} via local Friendbot (${friendbotUrl.toString()}).`);
    } catch (error: unknown) {
      const message = redactSecrets(errorMessage(error));
      if (options.json) {
        errorSafe(JSON.stringify({ publicKey, funded: false, error: message }, null, 2));
      } else {
        errorSafe('❌ Failed to fund account via local Friendbot:', message);
        errorSafe(`Hint: ${LOCAL_SETUP_HINT}`);
      }
      process.exitCode = 1;
    }
  });
