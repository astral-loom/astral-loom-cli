import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { VALID_NETWORK_NAMES } from '../../network.js';
import {
  INIT_TEMPLATES,
  VALID_INIT_TEMPLATES,
  VALID_TEMPLATES,
  generateScaffoldFiles,
  initCommand,
  scaffoldProject,
  validateTemplate,
} from '../init.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'loom-init-'));
  tempDirs.push(dir);
  return dir;
}

describe('init command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    initCommand.setOptionValue('json', false);
    initCommand.setOptionValue('force', false);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  afterAll(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  describe('templates and generated files', () => {
    it('validates template names', () => {
      expect(VALID_INIT_TEMPLATES).toEqual(['minimal', 'soroban-dapp', 'ci-scripts']);
      expect(INIT_TEMPLATES).toBe(VALID_INIT_TEMPLATES);
      expect(VALID_TEMPLATES).toBe(VALID_INIT_TEMPLATES);
      expect(validateTemplate(' minimal ')).toBe('minimal');
      expect(validateTemplate('soroban-dapp')).toBe('soroban-dapp');
      expect(validateTemplate('ci-scripts')).toBe('ci-scripts');
      expect(() => validateTemplate('unknown')).toThrow('Invalid template "unknown"');
    });

    it('generates minimal files with a valid config and safe env example', () => {
      const files = generateScaffoldFiles('minimal', 'testnet');
      expect(files.map((file) => file.path)).toEqual([
        '.loomrc.json',
        '.env.example',
        'scripts/check-balance.sh',
        'scripts/create-testnet-account.sh',
      ]);
      const config = JSON.parse(files[0].content) as Record<string, unknown>;
      expect(config.schemaVersion).toBe(1);
      expect(config.network).toBe('testnet');
      expect(config.rpcUrl).toContain('soroban-testnet.stellar.org');
      expect(config.horizonUrl).toContain('horizon-testnet.stellar.org');
      expect(config.profiles).toEqual({
        testnet: {
          network: 'testnet',
          rpcUrl: config.rpcUrl,
          horizonUrl: config.horizonUrl,
        },
      });
      expect(config.aliases).toBeUndefined();

      const env = files[1].content;
      expect(env).toContain('LOOM_NETWORK=testnet');
      expect(env).toContain('STELLAR_RPC_URL=');
      expect(env).toContain('STELLAR_SECRET_KEY=\n');
      expect(env).toContain('# LOOM_RPC_AUTH_HEADER=');
      expect(env).not.toMatch(/S[A-Z2-7]{55}/);

      const checkBalance = files[2];
      expect(checkBalance.executable).toBe(true);
      expect(checkBalance.content.startsWith('#!/usr/bin/env bash')).toBe(true);
      expect(checkBalance.content).toContain('set -euo pipefail');
      expect(checkBalance.content).toContain('loom balance');
      expect(files[3].content).toContain('loom account create');
    });

    it('generates soroban-dapp and ci-scripts variants for every network', () => {
      for (const network of VALID_NETWORK_NAMES) {
        const soroban = generateScaffoldFiles('soroban-dapp', network);
        const sorobanConfig = JSON.parse(soroban[0].content) as {
          network: string;
          aliases: { contract: string };
        };
        expect(sorobanConfig.network).toBe(network);
        expect(sorobanConfig.aliases.contract).toMatch(/^C/);
        const sorobanPaths = soroban.map((file) => file.path);
        expect(sorobanPaths).toContain('scripts/generate-bindings.sh');
        expect(sorobanPaths).toContain('scripts/invoke-contract.sh');
        expect(sorobanPaths).toContain('scripts/encode-arg.sh');
        expect(soroban.every((file) => file.executable ?? !file.path.startsWith('scripts/'))).toBe(
          true,
        );
        expect(soroban.find((file) => file.path === 'scripts/encode-arg.sh')?.content).toContain(
          'loom xdr encode',
        );

        const ci = generateScaffoldFiles('ci-scripts', network);
        const ciConfig = JSON.parse(ci[0].content) as {
          network: string;
          aliases: { ci: string };
        };
        expect(ciConfig.network).toBe(network);
        expect(ciConfig.aliases.ci).toBe(network);
        expect(ci.map((file) => file.path)).toContain('scripts/ci-check.sh');
        expect(ci.map((file) => file.path)).toContain('scripts/ci-smoke.sh');
        expect(ci.find((file) => file.path === 'scripts/ci-check.sh')?.content).toContain(
          'loom config validate',
        );
      }
    });
  });

  describe('scaffoldProject', () => {
    it('creates files with defaults and handles relative/default directories', () => {
      const dir = makeTempDir();
      const result = scaffoldProject({ dir });
      expect(result.template).toBe('minimal');
      expect(result.network).toBe('testnet');
      expect(result.directory).toBe(resolve(dir));
      expect(result.created).toEqual(result.files);
      expect(result.skipped).toEqual([]);
      expect(existsSync(join(dir, '.loomrc.json'))).toBe(true);
      expect(existsSync(join(dir, '.env.example'))).toBe(true);
      expect(existsSync(join(dir, 'scripts', 'check-balance.sh'))).toBe(true);

      const cwd = process.cwd();
      const defaultDir = makeTempDir();
      try {
        process.chdir(defaultDir);
        const defaultResult = scaffoldProject();
        expect(defaultResult.directory).toBe(resolve(defaultDir));
        expect(existsSync(join(defaultDir, '.loomrc.json'))).toBe(true);
      } finally {
        process.chdir(cwd);
      }
    });

    it('skips existing non-config files unless force is set', () => {
      const dir = makeTempDir();
      mkdirSync(join(dir, 'scripts'), { recursive: true });
      writeFileSync(join(dir, 'scripts', 'check-balance.sh'), 'custom script');
      const result = scaffoldProject({ dir });
      expect(result.created).toContain('.loomrc.json');
      expect(result.skipped).toEqual(['scripts/check-balance.sh']);
      expect(readFileSync(join(dir, 'scripts', 'check-balance.sh'), 'utf8')).toBe('custom script');

      const forced = scaffoldProject({ dir, force: true });
      expect(forced.skipped).toEqual([]);
      expect(forced.created).toContain('scripts/check-balance.sh');
      expect(readFileSync(join(dir, 'scripts', 'check-balance.sh'), 'utf8')).toContain(
        'loom balance',
      );
    });

    it('refuses to overwrite an existing config without force', () => {
      const dir = makeTempDir();
      writeFileSync(join(dir, '.loomrc.json'), '{"custom":true}');
      expect(() => scaffoldProject({ dir })).toThrow('Refusing to overwrite existing');
      expect(readFileSync(join(dir, '.loomrc.json'), 'utf8')).toBe('{"custom":true}');

      const result = scaffoldProject({ dir, force: true, template: 'ci-scripts' });
      expect(result.created).toContain('.loomrc.json');
      expect(readFileSync(join(dir, '.loomrc.json'), 'utf8')).toContain('"schemaVersion": 1');
    });

    it('rejects invalid templates and networks', () => {
      const dir = makeTempDir();
      expect(() => scaffoldProject({ dir, template: 'bogus' })).toThrow('Invalid template "bogus"');
      expect(() => scaffoldProject({ dir, network: 'bogus' })).toThrow('Invalid network "bogus"');
    });
  });

  describe('CLI action', () => {
    it('prints human-readable output and skipped files', async () => {
      const dir = makeTempDir();
      mkdirSync(join(dir, 'scripts'), { recursive: true });
      writeFileSync(join(dir, 'scripts', 'check-balance.sh'), 'existing');
      await initCommand.parseAsync([
        'node',
        'init',
        '--dir',
        dir,
        '--template',
        'minimal',
        '--network',
        'testnet',
      ]);
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Initialized minimal project for testnet in ${resolve(dir)}`),
      );
      expect(logSpy).toHaveBeenCalledWith('  created .loomrc.json');
      expect(logSpy).toHaveBeenCalledWith(
        '  skipped scripts/check-balance.sh (already exists; use --force to overwrite)',
      );
      expect(logSpy).toHaveBeenCalledWith(
        'Next: copy .env.example to .env and review the workflows in scripts/.',
      );
      expect(process.exitCode).toBeUndefined();

      logSpy.mockClear();
      const cleanDir = makeTempDir();
      await initCommand.parseAsync(['node', 'init', '--dir', cleanDir]);
      expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('skipped'));
      expect(existsSync(join(cleanDir, 'scripts', 'check-balance.sh'))).toBe(true);
    });

    it('reports human-readable errors with exitCode 1', async () => {
      const dir = makeTempDir();
      await initCommand.parseAsync(['node', 'init', '--dir', dir, '--template', 'nope']);
      expect(errorSpy).toHaveBeenCalledWith(
        '❌ Failed to initialize project:',
        expect.stringContaining('Invalid template "nope"'),
      );
      expect(process.exitCode).toBe(1);
      expect(existsSync(join(dir, '.loomrc.json'))).toBe(false);
    });

    it('supports JSON success output', async () => {
      const dir = makeTempDir();
      await initCommand.parseAsync([
        'node',
        'init',
        '--dir',
        dir,
        '--template',
        'soroban-dapp',
        '--network',
        'futurenet',
        '--json',
      ]);
      const payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0])) as {
        ok: boolean;
        template: string;
        network: string;
        directory: string;
        created: string[];
        skipped: string[];
        files: string[];
      };
      expect(payload.ok).toBe(true);
      expect(payload.template).toBe('soroban-dapp');
      expect(payload.network).toBe('futurenet');
      expect(payload.directory).toBe(resolve(dir));
      expect(payload.created).toEqual(payload.files);
      expect(payload.skipped).toEqual([]);
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('supports JSON error output and force overwrites', async () => {
      const dir = makeTempDir();
      writeFileSync(join(dir, '.loomrc.json'), '{}');
      await initCommand.parseAsync(['node', 'init', '--dir', dir, '--json']);
      expect(process.exitCode).toBe(1);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('"ok": false'));
      const errorPayload = JSON.parse(String(errorSpy.mock.calls[0][0])) as {
        ok: boolean;
        error: string;
      };
      expect(errorPayload.ok).toBe(false);
      expect(errorPayload.error).toContain('Refusing to overwrite');

      process.exitCode = undefined;
      errorSpy.mockClear();
      logSpy.mockClear();
      await initCommand.parseAsync(['node', 'init', '--dir', dir, '--force', '--json']);
      const successPayload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0])) as {
        ok: boolean;
        created: string[];
      };
      expect(successPayload.ok).toBe(true);
      expect(successPayload.created).toContain('.loomrc.json');
    });
  });
});
