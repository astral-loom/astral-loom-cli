import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command, Option } from 'commander';
import { createProgram } from '../../index.js';
import { resetLogger } from '../../logger.js';
import { resetTransportConfig } from '../../http/transport.js';
import {
  INSTALL_INSTRUCTIONS,
  SHELL_ALIASES,
  SUPPORTED_SHELLS,
  collectCompletionTree,
  completionCommand,
  generateBashCompletion,
  generateCompletionScript,
  generateFishCompletion,
  generatePowerShellCompletion,
  generateZshCompletion,
  getInstallHelp,
  getRootCommand,
  networkNamesForCompletion,
  validateShell,
} from '../completion.js';

describe('completion command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let writeSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    resetLogger();
    resetTransportConfig();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    process.exitCode = undefined;
    resetLogger();
    resetTransportConfig();
    vi.restoreAllMocks();
  });

  describe('shell validation and install help', () => {
    it('normalizes supported shell names and aliases', () => {
      expect(SUPPORTED_SHELLS).toEqual(['bash', 'zsh', 'fish', 'powershell']);
      expect(SHELL_ALIASES.pwsh).toBe('powershell');
      expect(validateShell(' Bash ')).toBe('bash');
      expect(validateShell('ZSH')).toBe('zsh');
      expect(validateShell('fish')).toBe('fish');
      expect(validateShell('powershell')).toBe('powershell');
      expect(validateShell('pwsh')).toBe('powershell');
      expect(validateShell('ps')).toBe('powershell');
      expect(() => validateShell('')).toThrow('Shell is required');
      expect(() => validateShell('   ')).toThrow('Shell is required');
      expect(() => validateShell('tcsh')).toThrow('Unsupported shell "tcsh"');
    });

    it('returns targeted and combined installation instructions', () => {
      for (const shell of SUPPORTED_SHELLS) {
        expect(getInstallHelp(shell)).toBe(INSTALL_INSTRUCTIONS[shell]);
      }
      expect(getInstallHelp('pwsh')).toBe(INSTALL_INSTRUCTIONS.powershell);
      expect(getInstallHelp('')).toContain('# Bash completion');
      expect(getInstallHelp()).toContain('# PowerShell completion');
      expect(getInstallHelp(' ')).toContain('# Fish completion');
      expect(() => getInstallHelp('unknown')).toThrow('Unsupported shell');
    });
  });

  describe('tree introspection and script generation', () => {
    it('introspects live commands, options, aliases, and hidden entries', () => {
      const custom = new Command('demo')
        .description('Demo CLI')
        .version('2.0.0')
        .option('-q, --quiet-mode', 'Quiet mode')
        .addOption(new Option('--mode <mode>', 'Execution mode').choices(['fast', 'slow']))
        .addOption(new Option('--secret <value>', 'Hidden option').hideHelp())
        .addOption(new Option('--nodesc'))
        .addOption(new Option('--with-short <value>', 'Value option'))
        .addOption(new Option('-s, --short-value <value>', 'Short and long value'))
        .addOption(new Option('-n, --network <network>', 'Network selection'));

      const nested = custom
        .command('nested')
        .description("Run 'nested'\nsecond line")
        .alias('n')
        .option('-f, --file <file>', 'File path');
      nested.command('leaf').description('Leaf command').option('--extra <value>', 'Extra');
      custom.command('only-long').description('Long only').option('--only <value>', 'Only');
      custom.command('no-desc');
      const hidden = custom.command('hidden').description('Hidden command');
      (hidden as unknown as { _hidden?: boolean })._hidden = true;

      const tree = collectCompletionTree(custom);
      expect(tree.name).toBe('demo');
      expect(tree.path).toBe('demo');
      expect(tree.description).toBe('Demo CLI');
      expect(tree.options.map((opt) => opt.flags)).toContain('-h, --help');
      expect(tree.options.map((opt) => opt.flags)).toContain('-V, --version');
      expect(tree.options.map((opt) => opt.flags)).toContain('--mode <mode>');
      expect(tree.options.map((opt) => opt.flags)).not.toContain('--secret <value>');
      expect(tree.options.find((opt) => opt.flags === '--mode <mode>')?.choices).toEqual([
        'fast',
        'slow',
      ]);
      expect(tree.options.find((opt) => opt.flags === '--nodesc')?.description).toBe('');
      expect(tree.subcommands.map((sub) => sub.name)).toEqual(['nested', 'only-long', 'no-desc']);
      const nestedInfo = tree.subcommands[0];
      expect(nestedInfo.aliases).toEqual(['n']);
      expect(nestedInfo.subcommands[0].path).toBe('demo nested leaf');
      expect(collectCompletionTree(custom, 'outer').path).toBe('outer demo');

      const bash = generateBashCompletion(custom);
      expect(bash).toContain('_loom_completion()');
      expect(bash).toContain('nested leaf');
      expect(bash).toContain('--mode');
      expect(bash).toContain('testnet mainnet futurenet');
      expect(bash).toContain('_loom_config_keys');
      expect(bash).not.toContain('hidden)');

      const zsh = generateZshCompletion(custom);
      expect(zsh).toContain('#compdef loom');
      expect(zsh).toContain('_loom_networks');
      expect(zsh).toContain('fast slow');
      expect(zsh).toContain('case "${words[2]}" in');
      expect(zsh).toContain('subcommands_nested');
      expect(zsh).toContain('leaf)');
      expect(zsh).not.toContain('--secret');

      const fish = generateFishCompletion(custom);
      expect(fish).toContain('# fish completion for loom');
      expect(fish).toContain('function __loom_config_keys');
      expect(fish).toContain("-a 'fast slow'");
      expect(fish).toContain("Run \\'nested\\' second line");
      expect(fish).toContain(
        '__fish_seen_subcommand_from nested; and __fish_seen_subcommand_from leaf',
      );
      expect(fish).toContain(
        '__fish_seen_subcommand_from nested; and not __fish_seen_subcommand_from leaf',
      );

      const powershell = generatePowerShellCompletion(custom);
      expect(powershell).toContain('# PowerShell completion for loom');
      expect(powershell).toContain("'nested leaf' = @('-h', '--help', '--extra')");
      expect(powershell).toContain("'config get', 'config unset'");
      expect(powershell).toContain('Register-ArgumentCompleter');
      expect(networkNamesForCompletion()).toContain('testnet');
    });

    it('produces shell scripts from the full CLI program', () => {
      const program = createProgram();
      const tree = collectCompletionTree(program);
      expect(tree.name).toBe('loom');
      expect(tree.subcommands.map((sub) => sub.name)).toEqual(
        expect.arrayContaining(['account', 'balance', 'config', 'init', 'completion']),
      );
      const names = tree.subcommands.map((sub) => sub.name);
      expect(names).toContain('help-export');
      const account = tree.subcommands.find((sub) => sub.name === 'account');
      expect(account?.options.map((opt) => opt.flags)).toContain('--quiet');

      const bash = generateBashCompletion(program);
      expect(bash).toContain('account create');
      expect(bash).toContain('soroban-invoke');
      expect(bash).toContain('config get');
      expect(bash).toContain('__loom_config_keys');
      expect(bash).toContain('--network|-n');
      expect(bash).toContain('testnet mainnet futurenet');
      expect(bash).toContain('--quiet');

      const zsh = generateZshCompletion(program);
      expect(zsh).toContain('compdef _loom loom');
      expect(zsh).toContain('account)');
      expect(zsh).toContain('create)');
      expect(zsh).toContain('_loom_config_keys');
      expect(zsh).toContain('_loom_networks');
      expect(zsh).toContain('network');

      const fish = generateFishCompletion(program);
      expect(fish).toContain('complete -c loom');
      expect(fish).toContain('-l quiet');
      expect(fish).toContain('__loom_config_keys');
      expect(fish).toContain('__loom_networks');

      const powershell = generatePowerShellCompletion(program);
      expect(powershell).toContain("'account create'");
      expect(powershell).toContain('$script:loomCommands');
      expect(powershell).toContain('$script:loomNetworks');

      expect(generateCompletionScript('bash', program)).toBe(bash);
      expect(generateCompletionScript('zsh', program)).toBe(zsh);
      expect(generateCompletionScript('fish', program)).toBe(fish);
      expect(generateCompletionScript('powershell', program)).toBe(powershell);
    });

    it('finds the root command from nested descendants', () => {
      const root = new Command('root');
      const child = root.command('child');
      const leaf = child.command('leaf');
      expect(getRootCommand(leaf)).toBe(root);
      expect(getRootCommand(root)).toBe(root);
      expect(completionCommand.name()).toBe('completion');
    });
  });

  describe('CLI action', () => {
    it('writes completion scripts for positional and option shells', async () => {
      const program = createProgram();
      await program.parseAsync(['node', 'loom', 'completion', 'bash']);
      expect(writeSpy).toHaveBeenCalledWith(expect.stringContaining('_loom_completion'));
      expect(process.exitCode).toBeUndefined();

      writeSpy.mockClear();
      await program.parseAsync(['node', 'loom', 'completion', '--shell', 'zsh']);
      expect(writeSpy).toHaveBeenCalledWith(expect.stringContaining('compdef _loom'));

      writeSpy.mockClear();
      await program.parseAsync(['node', 'loom', 'completion', 'fish']);
      expect(writeSpy).toHaveBeenCalledWith(expect.stringContaining('fish completion'));

      writeSpy.mockClear();
      await program.parseAsync(['node', 'loom', 'completion', 'pwsh']);
      expect(writeSpy).toHaveBeenCalledWith(expect.stringContaining('PowerShell completion'));
    });

    it('prints install help for all shells or a requested shell', async () => {
      const program = createProgram();
      await program.parseAsync(['node', 'loom', 'completion', '--install-help']);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('# Bash completion'));
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('# Fish completion'));
      expect(writeSpy).not.toHaveBeenCalled();

      logSpy.mockClear();
      await program.parseAsync(['node', 'loom', 'completion', '--install-help', 'zsh']);
      expect(logSpy).toHaveBeenCalledTimes(1);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('# Zsh completion'));
    });

    it('exits 1 for missing or unsupported shells', async () => {
      const program = createProgram();
      await program.parseAsync(['node', 'loom', 'completion']);
      expect(errorSpy).toHaveBeenCalledWith(
        '❌ Failed to generate shell completion:',
        expect.stringContaining('Shell is required'),
      );
      expect(process.exitCode).toBe(1);
      expect(writeSpy).not.toHaveBeenCalled();

      process.exitCode = undefined;
      errorSpy.mockClear();
      await program.parseAsync(['node', 'loom', 'completion', 'tcsh']);
      expect(errorSpy).toHaveBeenCalledWith(
        '❌ Failed to generate shell completion:',
        expect.stringContaining('Unsupported shell "tcsh"'),
      );
      expect(process.exitCode).toBe(1);
      expect(writeSpy).not.toHaveBeenCalled();
    });
  });
});
