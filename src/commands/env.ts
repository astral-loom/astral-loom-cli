import { Command } from 'commander';
import { StrKey } from '@stellar/stellar-sdk';
import Table from 'cli-table3';
import { CLI_NETWORKS, VALID_NETWORK_NAMES, resolveNetwork } from '../network.js';
import { errorSafe } from '../utils/logger.js';

const ENV_PREFIX_PATTERN = /^(?:LOOM_|STELLAR_)/;
const SENSITIVE_NAME_PATTERN = /SECRET|KEY|SEED|TOKEN|PASSWORD/i;
const STELLAR_SECRET_PATTERN = /\bS[A-Z2-7]{55}\b/;
const PUBLIC_KEY_VAR_NAMES = new Set([
  'LOOM_PUBLIC_KEY',
  'STELLAR_PUBLIC_KEY',
  'LOOM_ACCOUNT',
  'STELLAR_ACCOUNT',
]);
const URL_VAR_NAMES = new Set([
  'LOOM_RPC_URL',
  'STELLAR_RPC_URL',
  'LOOM_HORIZON_URL',
  'STELLAR_HORIZON_URL',
]);
const NETWORK_VAR_NAMES = new Set(['LOOM_NETWORK', 'STELLAR_NETWORK']);

export interface EnvEntry {
  name: string;
  value: string;
  masked: boolean;
}

export interface EnvCheckIssue {
  variable: string;
  message: string;
}

export interface EnvCheckResult {
  valid: boolean;
  checked: string[];
  issues: EnvCheckIssue[];
}

export function isSensitiveEnvVar(name: string, value: string): boolean {
  if (STELLAR_SECRET_PATTERN.test(value)) {
    return true;
  }
  if (PUBLIC_KEY_VAR_NAMES.has(name) && StrKey.isValidEd25519PublicKey(value)) {
    return false;
  }
  return SENSITIVE_NAME_PATTERN.test(name);
}

export function maskEnvValue(value: string): string {
  if (STELLAR_SECRET_PATTERN.test(value)) {
    return `${value.slice(0, 1)}***...***`;
  }
  return 'S***...***';
}

export function collectLoomEnv(env: NodeJS.ProcessEnv = process.env): EnvEntry[] {
  const entries: EnvEntry[] = [];
  const keys = Object.keys(env)
    .filter((key) => ENV_PREFIX_PATTERN.test(key) && env[key] !== undefined)
    .sort();

  for (const name of keys) {
    const raw = env[name] ?? '';
    const sensitive = isSensitiveEnvVar(name, raw);
    entries.push({
      name,
      value: sensitive ? maskEnvValue(raw) : raw,
      masked: sensitive,
    });
  }
  return entries;
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function checkLoomEnv(env: NodeJS.ProcessEnv = process.env): EnvCheckResult {
  const checked: string[] = [];
  const issues: EnvCheckIssue[] = [];

  for (const name of NETWORK_VAR_NAMES) {
    const val = env[name];
    if (val !== undefined && val !== '') {
      checked.push(name);
      if (!(VALID_NETWORK_NAMES as string[]).includes(val)) {
        issues.push({
          variable: name,
          message: `Invalid network "${val}". Valid networks: ${VALID_NETWORK_NAMES.join(', ')}`,
        });
      }
    }
  }

  for (const name of URL_VAR_NAMES) {
    const val = env[name];
    if (val !== undefined && val !== '') {
      checked.push(name);
      if (!isValidHttpUrl(val)) {
        issues.push({
          variable: name,
          message: `Invalid URL "${val}". Must be a valid http:// or https:// URL.`,
        });
      }
    }
  }

  for (const name of PUBLIC_KEY_VAR_NAMES) {
    const val = env[name];
    if (val !== undefined && val !== '') {
      checked.push(name);
      if (!StrKey.isValidEd25519PublicKey(val)) {
        issues.push({
          variable: name,
          message: 'Must be a valid Stellar Ed25519 public key (G...).',
        });
      }
    }
  }

  return {
    valid: issues.length === 0,
    checked,
    issues,
  };
}

export function buildEnvTemplate(networkName = 'testnet'): string {
  const net = resolveNetwork(networkName);
  const lines = [
    '# Astral Loom CLI environment configuration',
    '# Copy to .env and fill in values for your environment (never commit real secrets).',
    '',
    `# Target Stellar network (${VALID_NETWORK_NAMES.join(' | ')})`,
    `LOOM_NETWORK=${net.name}`,
    '',
    '# Horizon REST endpoint URL',
    `LOOM_HORIZON_URL=${net.horizonUrl}`,
    '',
    '# Soroban RPC endpoint URL',
    `LOOM_RPC_URL=${net.rpcUrl}`,
    '',
    '# Optional authenticated RPC header (e.g. "Bearer <token>")',
    '# LOOM_RPC_AUTH_HEADER=',
    '',
    '# Optional default Stellar public key (G...)',
    '# LOOM_PUBLIC_KEY=',
    '',
    '# Optional network passphrase override',
    `STELLAR_NETWORK_PASSPHRASE="${net.networkPassphrase}"`,
  ];
  return `${lines.join('\n')}\n`;
}

export function formatEnvDotenv(entries: EnvEntry[]): string {
  return entries.map((e) => `${e.name}=${JSON.stringify(e.value)}`).join('\n');
}

export const envCommand = new Command('env').description(
  'Inspect, validate, and export Stellar/Loom environment variables',
);

envCommand
  .command('show')
  .description('Display active LOOM_* and STELLAR_* environment variables with secrets masked')
  .option('--json', 'Output as JSON')
  .option('--dotenv', 'Output as KEY="VALUE" dotenv lines')
  .action((options: { json?: boolean; dotenv?: boolean }) => {
    const entries = collectLoomEnv();

    if (options.json) {
      console.log(JSON.stringify({ variables: entries }, null, 2));
      return;
    }

    if (options.dotenv) {
      console.log(formatEnvDotenv(entries));
      return;
    }

    if (entries.length === 0) {
      console.log('No LOOM_* or STELLAR_* environment variables are currently set.');
      return;
    }

    const table = new Table({
      head: ['Variable', 'Value', 'Masked'],
      style: { head: ['cyan'] },
    });
    for (const entry of entries) {
      table.push([entry.name, entry.value, entry.masked ? 'yes' : 'no']);
    }
    console.log(table.toString());
  });

envCommand
  .command('check')
  .description('Validate configured network, RPC/Horizon URLs, and Stellar public keys')
  .option('--json', 'Output validation result as JSON')
  .action((options: { json?: boolean }) => {
    const result = checkLoomEnv();

    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.valid) {
      console.log(`Environment check passed (${result.checked.length} variable(s) validated).`);
    } else {
      errorSafe('Environment check failed:');
      for (const issue of result.issues) {
        errorSafe(`  - ${issue.variable}: ${issue.message}`);
      }
    }

    if (!result.valid) {
      process.exitCode = 1;
    }
  });

envCommand
  .command('export-template')
  .description('Export a commented .env.example template for Stellar/Loom configuration')
  .option('-n, --network <network>', 'Network preset (testnet, mainnet, futurenet)', 'testnet')
  .option('--json', 'Output template fields as JSON')
  .option('--dotenv', 'Output as commented dotenv template (default)')
  .action((options: { network: string; json?: boolean; dotenv?: boolean }) => {
    try {
      const net = resolveNetwork(options.network);
      if (options.json) {
        console.log(
          JSON.stringify(
            {
              LOOM_NETWORK: net.name,
              LOOM_HORIZON_URL: net.horizonUrl,
              LOOM_RPC_URL: net.rpcUrl,
              STELLAR_NETWORK_PASSPHRASE: net.networkPassphrase,
              availableNetworks: Object.keys(CLI_NETWORKS),
            },
            null,
            2,
          ),
        );
        return;
      }
      console.log(buildEnvTemplate(net.name).trimEnd());
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      errorSafe(message);
      process.exitCode = 1;
    }
  });
