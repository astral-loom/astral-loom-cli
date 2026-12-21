import { Command } from 'commander';
import { VALID_NETWORK_NAMES } from '../network.js';

const SECRET_NAME_RE = /SECRET|KEY|SEED|TOKEN|PASSWORD/i;
const SECRET_VALUE_RE = /S[A-Z2-7]{55}/;

export function isSecretName(name: string): boolean {
  return SECRET_NAME_RE.test(name);
}

export function isSecretValue(value: string): boolean {
  return SECRET_VALUE_RE.test(value);
}

export function maskSecret(_value: string): string {
  return 'S***...***';
}

export function maskValue(name: string, value: string): string {
  if (isSecretName(name) || isSecretValue(value)) {
    return maskSecret(value);
  }
  return value;
}

export function collectEnvVars(): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('LOOM_') && !key.startsWith('STELLAR_')) continue;
    if (value === undefined) continue;
    result[key] = value;
  }
  return result;
}

export function validateEnv(config: Record<string, string>): string[] {
  const errors: string[] = [];
  const network = config.LOOM_NETWORK || config.STELLAR_NETWORK;
  if (network && !(VALID_NETWORK_NAMES as string[]).includes(network)) {
    errors.push(`LOOM_NETWORK must be one of: ${VALID_NETWORK_NAMES.join(', ')}`);
  }
  const rpcUrl = config.LOOM_RPC_URL || config.STELLAR_RPC_URL;
  if (rpcUrl) {
    try {
      const u = new URL(rpcUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol');
    } catch {
      errors.push('LOOM_RPC_URL must be a valid http(s) URL.');
    }
  }
  const horizonUrl = config.LOOM_HORIZON_URL || config.STELLAR_HORIZON_URL;
  if (horizonUrl) {
    try {
      const u = new URL(horizonUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol');
    } catch {
      errors.push('LOOM_HORIZON_URL must be a valid http(s) URL.');
    }
  }
  return errors;
}

function renderTable(vars: Record<string, string>): void {
  for (const [k, v] of Object.entries(vars)) {
    console.log(`${k}=${v}`);
  }
}

export const envCommand = new Command('env').description(
  'Inspect and validate Stellar environment variables',
);

envCommand
  .command('show')
  .description('Show active LOOM_*/STELLAR_* environment variables (secrets masked)')
  .option('--json', 'Output as JSON')
  .option('--dotenv', 'Output as dotenv lines')
  .action((options: { json?: boolean; dotenv?: boolean }) => {
    const raw = collectEnvVars();
    const masked: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      masked[k] = maskValue(k, v);
    }
    if (options.json) {
      console.log(JSON.stringify(masked, null, 2));
      return;
    }
    if (options.dotenv) {
      for (const [k, v] of Object.entries(masked)) {
        console.log(`${k}=${v}`);
      }
      return;
    }
    renderTable(masked);
  });

envCommand
  .command('check')
  .description('Validate configured environment variables')
  .option('--json', 'Output as JSON')
  .action((options: { json?: boolean }) => {
    const raw = collectEnvVars();
    const masked: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) masked[k] = maskValue(k, v);
    const errors = validateEnv(raw);
    if (options.json) {
      console.log(JSON.stringify({ valid: errors.length === 0, errors }, null, 2));
    } else if (errors.length === 0) {
      console.log('Environment configuration is valid.');
    } else {
      for (const e of errors) console.error(e);
    }
    if (errors.length > 0) process.exitCode = 1;
  });

envCommand
  .command('export-template')
  .description('Generate a .env.example template')
  .option('--json', 'Output as JSON')
  .action((options: { json?: boolean }) => {
    const template = [
      '# Stellar / Loom environment template',
      'LOOM_NETWORK=testnet',
      'LOOM_RPC_URL=https://soroban-testnet.stellar.org',
      'LOOM_HORIZON_URL=https://horizon-testnet.stellar.org',
      '# LOOM_SECRET_KEY=S... (never commit real secrets)',
      '',
    ].join('\n');
    if (options.json) {
      console.log(JSON.stringify({ template }, null, 2));
    } else {
      console.log(template);
    }
  });
