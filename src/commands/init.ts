import { Command } from 'commander';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import {
  resolveNetwork,
  VALID_NETWORK_NAMES,
  type CliNetworkConfig,
  type CliNetworkName,
} from '../network.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';

export type InitTemplate = 'minimal' | 'soroban-dapp' | 'ci-scripts';

export const VALID_INIT_TEMPLATES: readonly InitTemplate[] = [
  'minimal',
  'soroban-dapp',
  'ci-scripts',
] as const;

export const INIT_TEMPLATES = VALID_INIT_TEMPLATES;
export const VALID_TEMPLATES = VALID_INIT_TEMPLATES;

export interface ScaffoldFile {
  path: string;
  content: string;
  executable?: boolean;
}

export interface InitOptions {
  template?: string;
  network?: string;
  dir?: string;
  force?: boolean;
  json?: boolean;
}

export interface ScaffoldResult {
  template: InitTemplate;
  network: CliNetworkName;
  directory: string;
  created: string[];
  skipped: string[];
  files: string[];
}

export function validateTemplate(template: string): InitTemplate {
  const normalized = template.trim();
  if ((VALID_INIT_TEMPLATES as readonly string[]).includes(normalized)) {
    return normalized as InitTemplate;
  }
  throw new Error(
    `Invalid template "${template}". Supported templates: ${VALID_INIT_TEMPLATES.join(', ')}.`,
  );
}

function validateInitNetwork(network: string): CliNetworkName {
  const normalized = network.trim();
  if ((VALID_NETWORK_NAMES as readonly string[]).includes(normalized)) {
    return normalized as CliNetworkName;
  }
  throw new Error(
    `Invalid network "${network}". Valid networks: ${VALID_NETWORK_NAMES.join(', ')}.`,
  );
}

function buildLoomConfig(template: InitTemplate, net: CliNetworkConfig): Record<string, unknown> {
  const config: Record<string, unknown> = {
    schemaVersion: 1,
    network: net.name,
    rpcUrl: net.rpcUrl,
    horizonUrl: net.horizonUrl,
    profiles: {
      [net.name]: {
        network: net.name,
        rpcUrl: net.rpcUrl,
        horizonUrl: net.horizonUrl,
      },
    },
  };

  if (template === 'soroban-dapp') {
    config.aliases = {
      contract: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
    };
  } else if (template === 'ci-scripts') {
    config.aliases = {
      ci: net.name,
    };
  }

  return config;
}

function buildEnvExample(net: CliNetworkConfig): string {
  return [
    '# Loom project environment template',
    '# Copy this file to .env and fill in values locally. Never commit real secrets.',
    `LOOM_NETWORK=${net.name}`,
    `STELLAR_RPC_URL=${net.rpcUrl}`,
    `STELLAR_HORIZON_URL=${net.horizonUrl}`,
    '',
    '# Public account key used by the example workflow scripts.',
    'STELLAR_PUBLIC_KEY=',
    '',
    '# Keep secret keys out of version control. Leave this placeholder empty.',
    'STELLAR_SECRET_KEY=',
    '',
    '# Optional custom auth header for third-party RPC providers (never commit values).',
    '# LOOM_RPC_AUTH_HEADER=',
    '',
  ].join('\n');
}

function minimalScripts(): ScaffoldFile[] {
  return [
    {
      path: 'scripts/check-balance.sh',
      executable: true,
      content: [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'NETWORK="${LOOM_NETWORK:-testnet}"',
        'PUBLIC_KEY="${STELLAR_PUBLIC_KEY:-}"',
        'if [[ -z "$PUBLIC_KEY" ]]; then',
        '  echo "Set STELLAR_PUBLIC_KEY before running this script." >&2',
        '  exit 1',
        'fi',
        'loom balance "$PUBLIC_KEY" --network "$NETWORK" --json',
        '',
      ].join('\n'),
    },
    {
      path: 'scripts/create-testnet-account.sh',
      executable: true,
      content: [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'NETWORK="${LOOM_NETWORK:-testnet}"',
        'loom account create --network "$NETWORK"',
        '',
      ].join('\n'),
    },
  ];
}

function sorobanDappScripts(): ScaffoldFile[] {
  return [
    {
      path: 'scripts/generate-bindings.sh',
      executable: true,
      content: [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'NETWORK="${LOOM_NETWORK:-testnet}"',
        'CONTRACT_ID="${CONTRACT_ID:-}"',
        'if [[ -z "$CONTRACT_ID" ]]; then',
        '  echo "Set CONTRACT_ID to a deployed Soroban contract ID." >&2',
        '  exit 1',
        'fi',
        'loom soroban-bindings "$CONTRACT_ID" --network "$NETWORK" --out ./bindings',
        '',
      ].join('\n'),
    },
    {
      path: 'scripts/invoke-contract.sh',
      executable: true,
      content: [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'NETWORK="${LOOM_NETWORK:-testnet}"',
        'CONTRACT_ID="${CONTRACT_ID:-}"',
        'METHOD="${METHOD:-hello}"',
        'if [[ -z "$CONTRACT_ID" ]]; then',
        '  echo "Set CONTRACT_ID to a deployed Soroban contract ID." >&2',
        '  exit 1',
        'fi',
        'loom soroban-invoke "$CONTRACT_ID" "$METHOD" --network "$NETWORK" --json',
        '',
      ].join('\n'),
    },
    {
      path: 'scripts/encode-arg.sh',
      executable: true,
      content: [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'loom xdr encode "${1:-hello}" --json',
        '',
      ].join('\n'),
    },
  ];
}

function ciScripts(): ScaffoldFile[] {
  return [
    {
      path: 'scripts/ci-check.sh',
      executable: true,
      content: [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'NETWORK="${LOOM_NETWORK:-testnet}"',
        'loom config validate',
        'loom env check --json',
        'if [[ -n "${STELLAR_PUBLIC_KEY:-}" ]]; then',
        '  loom balance "$STELLAR_PUBLIC_KEY" --network "$NETWORK" --json',
        'fi',
        '',
      ].join('\n'),
    },
    {
      path: 'scripts/ci-smoke.sh',
      executable: true,
      content: [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'NETWORK="${LOOM_NETWORK:-testnet}"',
        'loom account generate',
        'loom config get network || true',
        '',
      ].join('\n'),
    },
  ];
}

/**
 * Generate all files for a template/network combination without touching disk.
 */
export function generateScaffoldFiles(
  template: InitTemplate,
  network: CliNetworkName,
): ScaffoldFile[] {
  const net = resolveNetwork(network);
  const config = `${JSON.stringify(buildLoomConfig(template, net), null, 2)}\n`;
  const envExample = buildEnvExample(net);
  const scripts =
    template === 'soroban-dapp'
      ? sorobanDappScripts()
      : template === 'ci-scripts'
        ? ciScripts()
        : minimalScripts();

  return [
    { path: '.loomrc.json', content: config },
    { path: '.env.example', content: envExample },
    ...scripts,
  ];
}

/**
 * Scaffold a new Loom project configuration in the target directory.
 * Existing `.loomrc.json` files are protected unless `force` is true.
 */
export function scaffoldProject(options: InitOptions = {}): ScaffoldResult {
  const template = validateTemplate(options.template ?? 'minimal');
  const network = validateInitNetwork(options.network ?? 'testnet');
  const directory = resolve(options.dir ?? process.cwd());
  const files = generateScaffoldFiles(template, network);
  const force = Boolean(options.force);

  const configPath = join(directory, '.loomrc.json');
  if (existsSync(configPath) && !force) {
    throw new Error(
      `Refusing to overwrite existing ${configPath}. Pass --force to replace existing project files.`,
    );
  }

  mkdirSync(directory, { recursive: true });
  const created: string[] = [];
  const skipped: string[] = [];

  for (const file of files) {
    const targetPath = join(directory, file.path);
    if (existsSync(targetPath) && !force) {
      skipped.push(file.path);
      continue;
    }
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, file.content, {
      encoding: 'utf8',
      mode: file.executable ? 0o755 : 0o644,
    });
    if (file.executable) {
      try {
        chmodSync(targetPath, 0o755);
      } catch {
        // chmod is not available on every platform (for example Windows).
      }
    }
    created.push(file.path);
  }

  return {
    template,
    network,
    directory,
    created,
    skipped,
    files: files.map((file) => file.path),
  };
}

export const initCommand = new Command('init')
  .description('Scaffold a Stellar/Soroban project configuration')
  .option(
    '-t, --template <template>',
    `Project template (${VALID_INIT_TEMPLATES.join(' | ')})`,
    'minimal',
  )
  .option(
    '-n, --network <network>',
    `Target network (${VALID_NETWORK_NAMES.join(' | ')})`,
    'testnet',
  )
  .option('-d, --dir <path>', 'Target directory (defaults to the current directory)')
  .option('--force', 'Overwrite existing scaffold files')
  .option('--json', 'Output scaffold results as JSON')
  .action((options: InitOptions) => {
    try {
      const result = scaffoldProject(options);
      if (options.json) {
        console.log(JSON.stringify({ ok: true, ...result }, null, 2));
        return;
      }
      console.log(
        `Initialized ${result.template} project for ${result.network} in ${result.directory}`,
      );
      for (const file of result.created) {
        console.log(`  created ${file}`);
      }
      for (const file of result.skipped) {
        console.log(`  skipped ${file} (already exists; use --force to overwrite)`);
      }
      console.log('Next: copy .env.example to .env and review the workflows in scripts/.');
    } catch (error: unknown) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      if (options.json) {
        errorSafe(JSON.stringify({ ok: false, error: message }, null, 2));
      } else {
        errorSafe('❌ Failed to initialize project:', message);
      }
      process.exitCode = 1;
    }
  });
