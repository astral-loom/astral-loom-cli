import { Command } from 'commander';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { basename, join, resolve } from 'path';
import { StrKey, contract, rpc } from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { resolveNetwork, savedEndpoint } from '../network.js';
import { generateBindings, type ClientStyle } from '../soroban/codegen.js';
import { printErrorHints } from '../errors/hints.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';

export const DEFAULT_BINDINGS_OUT_DIR = './bindings';

/** Derives a deterministic .ts file name for the given contract ID or wasm path. */
export function bindingsFileName(source: string, isContractId: boolean): string {
  const rawName = isContractId ? source : basename(source).replace(/\.wasm$/i, '');
  const safeName = rawName.replace(/[^A-Za-z0-9._-]/g, '_') || 'contract';
  return `${safeName}.ts`;
}

interface SorobanBindingsOptions {
  wasm?: string;
  out: string;
  network: string;
  rpcUrl?: string;
  clientStyle: string;
  dryRun?: boolean;
  force?: boolean;
}

export const sorobanBindingsCommand = new Command('soroban-bindings')
  .description('Generate typed TypeScript client bindings from a Soroban contract spec')
  .argument('[contractId]', 'Contract ID (C...) to fetch WASM and spec from RPC')
  .option('--wasm <path>', 'Path to a compiled Soroban .wasm file containing contractspecv0')
  .option('--out <dir>', 'Directory for generated TypeScript files', DEFAULT_BINDINGS_OUT_DIR)
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option('--client-style <style>', 'Generated client style: sdk or kit', 'sdk')
  .option('--dry-run', 'Print generated TypeScript to stdout without writing files')
  .option('--force', 'Overwrite an existing generated file')
  .action(
    async (contractId: string | undefined, options: SorobanBindingsOptions, command: Command) => {
      try {
        if (options.wasm && contractId) {
          errorSafe('❌ Specify either a <contractId> or --wasm <path>, not both.');
          process.exitCode = 1;
          return;
        }
        if (!options.wasm && !contractId) {
          errorSafe('❌ Provide either a <contractId> or --wasm <path>.');
          process.exitCode = 1;
          return;
        }
        if (options.clientStyle !== 'sdk' && options.clientStyle !== 'kit') {
          errorSafe(`❌ Invalid --client-style "${options.clientStyle}". Expected "sdk" or "kit".`);
          process.exitCode = 1;
          return;
        }
        if (contractId && !StrKey.isValidContract(contractId)) {
          errorSafe(`❌ Invalid Soroban contract ID: "${contractId}"`);
          process.exitCode = 1;
          return;
        }

        let wasmBytes: Uint8Array;
        if (options.wasm) {
          const wasmPath = resolve(options.wasm);
          if (!existsSync(wasmPath)) {
            throw new Error(`WASM file not found: ${options.wasm}`);
          }
          wasmBytes = readFileSync(wasmPath);
        } else {
          const savedConfig = readConfig();
          const isCliNetwork = command.getOptionValueSource('network') === 'cli';
          const targetNetwork = isCliNetwork
            ? options.network
            : savedConfig.network || options.network || 'testnet';
          const netConfig = resolveNetwork(targetNetwork);
          const rpcUrl =
            options.rpcUrl || savedEndpoint(savedConfig, netConfig, 'rpcUrl') || netConfig.rpcUrl;
          const server = new rpc.Server(rpcUrl);
          wasmBytes = await server.getContractWasmByContractId(contractId!);
        }

        const spec = contract.Spec.fromWasm(wasmBytes);
        const source = contractId ?? options.wasm!;
        const fileName = bindingsFileName(source, Boolean(contractId));
        const { content } = generateBindings(spec.entries, {
          clientStyle: options.clientStyle as ClientStyle,
          source,
          fileName,
        });

        if (options.dryRun) {
          console.log(content);
          return;
        }

        const outDir = resolve(options.out);
        const outPath = join(outDir, fileName);
        if (existsSync(outPath) && !options.force) {
          throw new Error(
            `Refusing to overwrite existing file ${outPath}. Pass --force to overwrite.`,
          );
        }
        mkdirSync(outDir, { recursive: true });
        writeFileSync(outPath, content, 'utf-8');
        console.log(`✅ Generated TypeScript bindings: ${outPath}`);
      } catch (error: unknown) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        errorSafe('❌ Error:', message);
        printErrorHints(error);
        process.exitCode = 1;
      }
    },
  );
