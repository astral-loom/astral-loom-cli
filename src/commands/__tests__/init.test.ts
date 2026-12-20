import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { VALID_INIT_TEMPLATES, initCommand, isInitTemplate, scaffoldProject } from '../init.js';

describe('loom init command (#122)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'loom-init-test-'));
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('scaffolds all three templates cleanly into isolated directories with valid JSON and zero secrets', () => {
    expect(VALID_INIT_TEMPLATES).toEqual(['minimal', 'soroban-dapp', 'ci-scripts']);
    expect(isInitTemplate('minimal')).toBe(true);
    expect(isInitTemplate('unknown')).toBe(false);

    for (const template of VALID_INIT_TEMPLATES) {
      const target = join(tempDir, template);
      const res = scaffoldProject({ template, network: 'testnet', dir: target });
      expect(res.template).toBe(template);
      expect(res.network).toBe('testnet');
      expect(res.created).toContain('.loomrc.json');
      expect(res.created).toContain('.env.example');
      expect(res.overwritten).toEqual([]);

      const rc = JSON.parse(readFileSync(join(target, '.loomrc.json'), 'utf-8')) as Record<
        string,
        string
      >;
      expect(rc.network).toBe('testnet');
      expect(rc.template).toBe(template);
      expect(rc.rpcUrl).toContain('https://');
      expect(rc.horizonUrl).toContain('https://');

      const envContent = readFileSync(join(target, '.env.example'), 'utf-8');
      expect(envContent).toContain('LOOM_NETWORK=testnet');
      expect(envContent).not.toMatch(/\bS[A-Z2-7]{55}\b/);
    }

    expect(existsSync(join(tempDir, 'minimal', 'scripts/check-balance.sh'))).toBe(true);
    expect(existsSync(join(tempDir, 'soroban-dapp', 'scripts/invoke-contract.sh'))).toBe(true);
    expect(existsSync(join(tempDir, 'ci-scripts', 'scripts/ci-verify.sh'))).toBe(true);
  });

  it('refuses to overwrite existing .loomrc.json without --force and overwrites when --force is set', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const target = join(tempDir, 'project');
    await initCommand.parseAsync([
      'node',
      'init',
      '--template',
      'minimal',
      '--network',
      'futurenet',
      '--dir',
      target,
    ]);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Initialized Astral Loom'));
    expect(process.exitCode).toBeUndefined();

    // Second run without --force must fail
    await initCommand.parseAsync(['node', 'init', '--dir', target]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Refusing to overwrite'));
    expect(process.exitCode).toBe(1);

    // Run with --force succeeds and tracks overwritten files
    process.exitCode = undefined;
    logSpy.mockClear();
    await initCommand.parseAsync([
      'node',
      'init',
      '--template',
      'soroban-dapp',
      '--network',
      'mainnet',
      '--dir',
      target,
      '--force',
    ]);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('overwritten: .loomrc.json'));
    expect(process.exitCode).toBeUndefined();

    // --json mode outputs structured scaffold result
    logSpy.mockClear();
    await initCommand.parseAsync([
      'node',
      'init',
      '--template',
      'ci-scripts',
      '--dir',
      join(tempDir, 'json-proj'),
      '--json',
    ]);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({
      template: 'ci-scripts',
      network: 'testnet',
    });
  });

  it('rejects invalid template and invalid network with exitCode 1', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await initCommand.parseAsync([
      'node',
      'init',
      '--template',
      'nonexistent',
      '--dir',
      join(tempDir, 'bad1'),
    ]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Unknown template'));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await initCommand.parseAsync([
      'node',
      'init',
      '--network',
      'mars',
      '--dir',
      join(tempDir, 'bad2'),
      '--json',
    ]);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0]))).toHaveProperty('error');
    expect(process.exitCode).toBe(1);
  });
});
