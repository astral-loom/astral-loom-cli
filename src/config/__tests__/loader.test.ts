import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { findProjectConfigFile, loadResolvedConfig } from '../loader.js';
import { configCommand } from '../../commands/config.js';

describe('Project-local .loomrc.json loader and precedence chain (#120)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'loom-loader-test-'));
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('walks upward to find nearest .loomrc.json and stops at git root', () => {
    const outer = join(tempDir, 'outer');
    const repo = join(outer, 'repo');
    const nested = join(repo, 'packages', 'app');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(nested, { recursive: true });

    // Outer .loomrc.json beyond repo/.git must NOT be picked up
    writeFileSync(join(outer, '.loomrc.json'), JSON.stringify({ network: 'mainnet' }));
    expect(findProjectConfigFile(nested, join(tempDir, 'global.json'))).toBeUndefined();

    // Project .loomrc.json inside repo IS picked up from nested child dir
    const projectRc = join(repo, '.loomrc.json');
    writeFileSync(projectRc, JSON.stringify({ network: 'futurenet' }));
    expect(findProjectConfigFile(nested, join(tempDir, 'global.json'))).toBe(projectRc);
  });

  it('enforces strict 5-layer precedence: cli > env > project > global > default', () => {
    const repo = join(tempDir, 'workspace');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const projectRc = join(repo, '.loomrc.json');
    const globalRc = join(tempDir, 'global-loomrc.json');

    writeFileSync(
      projectRc,
      JSON.stringify({
        network: 'futurenet',
        rpcUrl: 'https://project-rpc.example.com',
        projectOnly: 'yes',
      }),
    );

    const globalConfig = {
      network: 'mainnet',
      rpcUrl: 'https://global-rpc.example.com',
      horizonUrl: 'https://global-horizon.example.com',
      globalOnly: 'gval',
    };

    // 1. Default layer when nothing set
    const emptyRepo = join(tempDir, 'empty');
    mkdirSync(join(emptyRepo, '.git'), { recursive: true });
    const defRes = loadResolvedConfig({
      cwd: emptyRepo,
      env: {},
      globalConfig: {},
      globalConfigPath: globalRc,
    });
    expect(defRes.sources.network).toEqual({
      key: 'network',
      value: 'testnet',
      source: 'default',
    });
    expect(defRes.sources.horizonUrl.source).toBe('default');
    expect(defRes.sources.rpcUrl.source).toBe('default');

    // 2. Project overrides global, global fills horizonUrl, extra keys preserved
    const projRes = loadResolvedConfig({
      cwd: repo,
      env: {},
      globalConfig,
      globalConfigPath: globalRc,
    });
    expect(projRes.sources.network).toMatchObject({
      value: 'futurenet',
      source: 'project',
      filePath: projectRc,
    });
    expect(projRes.sources.rpcUrl).toMatchObject({
      value: 'https://project-rpc.example.com',
      source: 'project',
    });
    expect(projRes.sources.horizonUrl).toMatchObject({
      value: 'https://global-horizon.example.com',
      source: 'global',
      filePath: globalRc,
    });
    expect(projRes.sources.projectOnly).toMatchObject({ value: 'yes', source: 'project' });
    expect(projRes.sources.globalOnly).toMatchObject({ value: 'gval', source: 'global' });

    // 3. Env overrides project, CLI overrides env
    const fullRes = loadResolvedConfig({
      cwd: repo,
      env: {
        LOOM_NETWORK: 'mainnet',
        LOOM_RPC_URL: 'https://env-rpc.example.com',
        LOOM_HORIZON_URL: 'https://env-horizon.example.com',
      },
      cli: {
        network: 'testnet',
        horizonUrl: 'https://cli-horizon.example.com',
      },
      globalConfig,
      globalConfigPath: globalRc,
    });

    expect(fullRes.sources.network).toEqual({ key: 'network', value: 'testnet', source: 'cli' });
    expect(fullRes.sources.rpcUrl).toEqual({
      key: 'rpcUrl',
      value: 'https://env-rpc.example.com',
      source: 'env',
    });
    expect(fullRes.sources.horizonUrl).toEqual({
      key: 'horizonUrl',
      value: 'https://cli-horizon.example.com',
      source: 'cli',
    });
  });

  it('emits a clear warning when project .loomrc.json is malformed or non-object JSON', () => {
    const repo = join(tempDir, 'broken-repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    writeFileSync(join(repo, '.loomrc.json'), '{bad json');

    const warnings: string[] = [];
    const res1 = loadResolvedConfig({
      cwd: repo,
      env: {},
      globalConfig: {},
      onWarning: (msg) => warnings.push(msg),
    });
    expect(res1.warnings).toHaveLength(1);
    expect(warnings[0]).toContain('malformed project config');

    writeFileSync(join(repo, '.loomrc.json'), '["not-an-object"]');
    const warnings2: string[] = [];
    const res2 = loadResolvedConfig({
      cwd: repo,
      env: {},
      globalConfig: {},
      onWarning: (msg) => warnings2.push(msg),
    });
    expect(res2.warnings).toHaveLength(1);
    expect(warnings2[0]).toContain('expected JSON object');
  });

  it('runs loom config list --sources and loom config where in text and --json modes', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await configCommand.parseAsync(['node', 'config', 'list', '--sources']);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('network ='));

    logSpy.mockClear();
    await configCommand.parseAsync(['node', 'config', 'list', '--sources', '--json']);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toHaveProperty('sources');

    logSpy.mockClear();
    await configCommand.parseAsync(['node', 'config', 'where']);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('horizonUrl ='));

    logSpy.mockClear();
    await configCommand.parseAsync(['node', 'config', 'where', '--json']);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toHaveProperty('values');
  });
});
