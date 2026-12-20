import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import { createProgram } from '../../index.js';
import {
  SUPPORTED_SHELLS,
  generateCompletionScript,
  getInstallHelp,
  introspectCommandTree,
  isSupportedShell,
} from '../completion.js';

describe('loom completion command (#124)', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('dynamically introspects live Commander trees including newly added commands and flags', () => {
    const program = createProgram();
    program
      .command('custom-dynamic')
      .description('Dynamic test command')
      .option('-f, --flag', 'Sample flag')
      .command('sub')
      .description('Nested subcommand');

    const tree = introspectCommandTree(program);
    expect(tree.name).toBe('loom');
    const dyn = tree.subcommands.find((c) => c.name === 'custom-dynamic');
    expect(dyn).toBeDefined();
    expect(dyn?.subcommands.map((s) => s.name)).toContain('sub');
    expect(dyn?.options.map((o) => o.long)).toContain('--flag');

    for (const shell of SUPPORTED_SHELLS) {
      expect(isSupportedShell(shell)).toBe(true);
      const script = generateCompletionScript(shell, program, ['network', 'rpcUrl']);
      expect(script).toContain('custom-dynamic');
      expect(script).toContain('testnet');
      expect(script).toContain('mainnet');
      expect(script).toContain('futurenet');
      expect(script).toContain('rpcUrl');
    }
    expect(isSupportedShell('tcsh')).toBe(false);
  });

  it('generates valid completion scripts for bash, zsh, fish, and powershell via CLI', async () => {
    const program = createProgram();

    for (const shell of SUPPORTED_SHELLS) {
      logSpy.mockClear();
      await program.parseAsync(['node', 'loom', 'completion', shell]);
      const out = String(logSpy.mock.calls[0][0]);
      expect(out).toContain('account');
      expect(out).toContain('balance');
      expect(out).toContain('completion');
      expect(out).toContain('testnet');
      expect(process.exitCode).toBeUndefined();
    }
  });

  it('prints per-shell installation instructions with --install-help', async () => {
    const program = createProgram();

    for (const shell of SUPPORTED_SHELLS) {
      logSpy.mockClear();
      await program.parseAsync(['node', 'loom', 'completion', shell, '--install-help']);
      expect(logSpy).toHaveBeenCalledWith(getInstallHelp(shell));
      expect(process.exitCode).toBeUndefined();
    }
  });

  it('rejects unsupported shell names with exitCode 1', async () => {
    const program = createProgram();
    await program.parseAsync(['node', 'loom', 'completion', 'cmd.exe']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Unsupported shell "cmd.exe"'));
    expect(process.exitCode).toBe(1);
  });

  it('handles standalone command execution without parent gracefully', () => {
    const standalone = new Command('mini').option('--alpha', 'Alpha flag');
    const script = generateCompletionScript('fish', standalone, []);
    expect(script).toContain('complete -c mini');
  });
});
