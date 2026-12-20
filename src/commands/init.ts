import { Command } from 'commander';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { resolveNetwork, type CliNetworkConfig } from '../network.js';
import { errorSafe } from '../utils/logger.js';

export type InitTemplateName = 'minimal' | 'soroban-dapp' | 'ci-scripts';

export const VALID_INIT_TEMPLATES: readonly InitTemplateName[] = [
  'minimal',
  'soroban-dapp',
  'ci-scripts',
] as const;

export interface ScaffoldFile {
  relativePath: string;
  content: string;
  executable?: boolean;
}

export interface ScaffoldResult {
  directory: string;
  template: InitTemplateName;
  network: string;
  created: string[];
  overwritten: string[];
}

export function isInitTemplate(value: string): value is InitTemplateName {
  return (VALID_INIT_TEMPLATES as readonly string[]).includes(value);
}

function buildEnvExample(net: CliNetworkConfig): string {
  return [
    '# Astral Loom project environment template (do NOT commit real secrets)',
    `LOOM_NETWORK=${net.name}`,
    `LOOM_HORIZON_URL=${net.horizonUrl}`,
    `LOOM_RPC_URL=${net.rpcUrl}`,
    `STELLAR_NETWORK_PASSPHRASE="${net.networkPassphrase}"`,
    '# LOOM_RPC_AUTH_HEADER=',
    '# LOOM_PUBLIC_KEY=G...',
    '',
  ].join('\n');
}

function buildLoomRc(net: CliNetworkConfig, template: InitTemplateName): string {
  return `${JSON.stringify(
    {
      network: net.name,
      horizonUrl: net.horizonUrl,
      rpcUrl: net.rpcUrl,
      template,
    },
    null,
    2,
  )}\n`;
}

export function getTemplateFiles(
  template: InitTemplateName,
  net: CliNetworkConfig,
): ScaffoldFile[] {
  const base: ScaffoldFile[] = [
    { relativePath: '.loomrc.json', content: buildLoomRc(net, template) },
    { relativePath: '.env.example', content: buildEnvExample(net) },
  ];

  if (template === 'minimal') {
    base.push({
      relativePath: 'scripts/check-balance.sh',
      executable: true,
      content: [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'ACCOUNT="${1:?Usage: check-balance.sh <G_PUBLIC_KEY>}"',
        `loom balance "$ACCOUNT" --network ${net.name}`,
        '',
      ].join('\n'),
    });
  } else if (template === 'soroban-dapp') {
    base.push(
      {
        relativePath: 'scripts/invoke-contract.sh',
        executable: true,
        content: [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'CONTRACT_ID="${1:?Usage: invoke-contract.sh <C_CONTRACT_ID> <method> [args...]}"',
          'METHOD="${2:?Method name required}"',
          'shift 2',
          `loom soroban-invoke "$CONTRACT_ID" "$METHOD" "$@" --network ${net.name}`,
          '',
        ].join('\n'),
      },
      {
        relativePath: 'scripts/inspect-footprint.sh',
        executable: true,
        content: [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'CONTRACT_ID="${1:?Usage: inspect-footprint.sh <C_CONTRACT_ID> <method>}"',
          'METHOD="${2:?Method name required}"',
          `loom contract footprint-analyze "$CONTRACT_ID" "$METHOD" --network ${net.name}`,
          '',
        ].join('\n'),
      },
    );
  } else {
    base.push(
      {
        relativePath: 'scripts/ci-verify.sh',
        executable: true,
        content: [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'loom config list',
          `echo "Verified loom CI configuration for ${net.name}"`,
          '',
        ].join('\n'),
      },
      {
        relativePath: 'scripts/ci-simulate.sh',
        executable: true,
        content: [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'CONTRACT_ID="${CONTRACT_ID:?Set CONTRACT_ID in CI environment}"',
          'METHOD="${METHOD:-hello}"',
          `loom soroban-invoke "$CONTRACT_ID" "$METHOD" --network ${net.name} --json`,
          '',
        ].join('\n'),
      },
    );
  }

  return base;
}

export function scaffoldProject(options: {
  template: InitTemplateName;
  network: string;
  dir: string;
  force?: boolean;
}): ScaffoldResult {
  const net = resolveNetwork(options.network);
  const targetDir = resolve(options.dir);
  const files = getTemplateFiles(options.template, net);

  const existing = files
    .map((f) => f.relativePath)
    .filter((rel) => existsSync(join(targetDir, rel)));

  if (existing.length > 0 && !options.force) {
    throw new Error(
      `Refusing to overwrite existing file(s): ${existing.join(', ')}. Pass --force to overwrite.`,
    );
  }

  mkdirSync(targetDir, { recursive: true });
  const created: string[] = [];
  const overwritten: string[] = [];

  for (const file of files) {
    const fullPath = join(targetDir, file.relativePath);
    const alreadyExists = existsSync(fullPath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, file.content, {
      mode: file.executable ? 0o755 : 0o644,
    });
    if (alreadyExists) {
      overwritten.push(file.relativePath);
    } else {
      created.push(file.relativePath);
    }
  }

  return {
    directory: targetDir,
    template: options.template,
    network: net.name,
    created,
    overwritten,
  };
}

export const initCommand = new Command('init')
  .description('Scaffold Stellar and Soroban project configurations (.loomrc.json, .env.example)')
  .option(
    '-t, --template <template>',
    `Project template (${VALID_INIT_TEMPLATES.join(', ')})`,
    'minimal',
  )
  .option(
    '-n, --network <network>',
    'Default Stellar network (testnet, mainnet, futurenet)',
    'testnet',
  )
  .option('-d, --dir <path>', 'Target directory to scaffold into', '.')
  .option('-f, --force', 'Overwrite existing configuration files')
  .option('--json', 'Output scaffold result as JSON')
  .action(
    (options: {
      template: string;
      network: string;
      dir: string;
      force?: boolean;
      json?: boolean;
    }) => {
      try {
        if (!isInitTemplate(options.template)) {
          throw new Error(
            `Unknown template "${options.template}". Valid templates: ${VALID_INIT_TEMPLATES.join(', ')}`,
          );
        }

        const result = scaffoldProject({
          template: options.template,
          network: options.network,
          dir: options.dir,
          force: options.force,
        });

        if (options.json) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }

        console.log(
          `Initialized Astral Loom "${result.template}" project (${result.network}) in ${result.directory}`,
        );
        for (const file of result.created) {
          console.log(`  created: ${file}`);
        }
        for (const file of result.overwritten) {
          console.log(`  overwritten: ${file}`);
        }
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        if (options.json) {
          errorSafe(JSON.stringify({ error: message }));
        } else {
          errorSafe(message);
        }
        process.exitCode = 1;
      }
    },
  );
