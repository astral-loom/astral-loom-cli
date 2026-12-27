import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command, Argument, Option } from 'commander';
import { mkdtempSync, readFileSync, readdirSync, rmSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createProgram } from '../../index.js';
import {
  EXIT_CODES,
  escapeMarkdown,
  escapeMarkdownTableCell,
  escapeRoff,
  escapeRoffQuoted,
  exportHelpDocument,
  extractCommandDoc,
  formatInlineCode,
  getRootCommand,
  renderManPage,
  renderMarkdown,
  validateFormat,
  writeFileAtomic,
} from '../help-export.js';

function buildNestedTestProgram(): Command {
  const root = new Command('testcli')
    .description('CLI with *special* <chars>, |pipes|, and \\backslashes\\')
    .version('2.3.4')
    .argument('[rootArg]', 'Root optional arg', 'root-default')
    .option('-v, --verbose', 'Enable verbose output', false)
    .addOption(new Option('--hidden-opt', 'Should not appear').hideHelp());

  const group = root
    .command('group')
    .alias('grp')
    .description('Top-level group with `backticks` and _underscores_');

  const nested = group
    .command('sub')
    .description(".Leading dot line\n'Leading quote line with --flag & \\path");

  const deep = nested
    .command('deep')
    .description('Depth 5 heading test')
    .command('leaf')
    .alias('lf')
    .description('Depth 6+ leaf command with "quotes" and |pipe|')
    .addArgument(new Argument('<target>', 'Target <name> | path').choices(['alpha', 'beta']))
    .addArgument(new Argument('[items...]', 'Optional variadic items').default(['a', 'b']))
    .addOption(
      new Option('-m, --mode <mode>', 'Execution mode\nsecond line')
        .choices(['fast', 'safe'])
        .default('safe')
        .env('TESTCLI_MODE')
        .makeOptionMandatory(),
    )
    .addOption(new Option('-c, --count <n>', 'Numeric count').default(42, 'forty-two'))
    .addOption(new Option('--plain', ''));

  // Reference deep so ESLint sees it used
  expect(deep.name()).toBe('leaf');

  // Hidden subcommand should be excluded
  root.command('secret-internal', { hidden: true }).description('Hidden command');

  return root;
}

describe('help-export utilities', () => {
  describe('validateFormat', () => {
    it('accepts valid formats case-insensitively with whitespace', () => {
      expect(validateFormat('markdown')).toBe('markdown');
      expect(validateFormat('man')).toBe('man');
      expect(validateFormat('  MARKDOWN  ')).toBe('markdown');
      expect(validateFormat('Man')).toBe('man');
    });

    it('throws on unsupported formats', () => {
      expect(() => validateFormat('html')).toThrow(
        'Invalid format "html". Supported formats: markdown, man.',
      );
      expect(() => validateFormat('')).toThrow('Supported formats: markdown, man.');
    });
  });

  describe('Markdown escaping', () => {
    it('escapes Markdown special characters and normalizes CRLF', () => {
      expect(escapeMarkdown('a*b_c`d[e](f)<g>|h\\i\r\nj')).toBe(
        'a\\*b\\_c\\`d\\[e\\]\\(f\\)\\<g\\>\\|h\\\\i\nj',
      );
    });

    it('escapes newlines as <br> in table cells', () => {
      expect(escapeMarkdownTableCell('line1\nline2|col')).toBe('line1<br>line2\\|col');
    });

    it('formats inline code spans safely even with backticks', () => {
      expect(formatInlineCode('loom balance')).toBe('`loom balance`');
      expect(formatInlineCode('use `flag` here')).toBe('``use `flag` here``');
      expect(formatInlineCode('`leading`')).toBe('`` `leading` ``');
      expect(formatInlineCode('   ')).toBe('`     `');
    });
  });

  describe('roff/man escaping', () => {
    it('escapes backslashes, hyphens, and leading dots/quotes', () => {
      const input = ".dot-start\r\n'quote-start\npath\\to\\file --flag";
      const expected = "\\&.dot\\-start\n\\&'quote\\-start\npath\\\\to\\\\file \\-\\-flag";
      expect(escapeRoff(input)).toBe(expected);
    });

    it('escapes double quotes and collapses newlines for quoted roff args', () => {
      expect(escapeRoffQuoted('say "hi"\nnext-line')).toBe('say \\(dqhi\\(dq next\\-line');
    });
  });

  describe('getRootCommand', () => {
    it('walks up nested parents to find the root command', () => {
      const root = buildNestedTestProgram();
      const leaf = root.commands[0].commands[0].commands[0].commands[0];
      expect(getRootCommand(leaf)).toBe(root);
      expect(getRootCommand(root)).toBe(root);
    });
  });

  describe('extractCommandDoc', () => {
    it('extracts nested commands, arguments, options, and excludes hidden items', () => {
      const root = buildNestedTestProgram();
      const doc = extractCommandDoc(root);

      expect(doc.name).toBe('testcli');
      expect(doc.version).toBe('2.3.4');
      expect(doc.options.map((o) => o.flags)).not.toContain('--hidden-opt');
      expect(doc.subcommands.map((c) => c.name)).toEqual(['group']);

      const leaf = doc.subcommands[0].subcommands[0].subcommands[0].subcommands[0];
      expect(leaf.fullPath).toBe('testcli group sub deep leaf');
      expect(leaf.aliases).toEqual(['lf']);
      expect(leaf.arguments).toEqual([
        {
          name: 'target',
          syntax: '<target>',
          required: true,
          variadic: false,
          description: 'Target <name> | path',
          defaultValue: undefined,
          choices: ['alpha', 'beta'],
        },
        {
          name: 'items',
          syntax: '[items...]',
          required: false,
          variadic: true,
          description: 'Optional variadic items',
          defaultValue: '["a","b"]',
          choices: undefined,
        },
      ]);

      const modeOpt = leaf.options.find((o) => o.flags.includes('--mode'));
      expect(modeOpt).toEqual({
        flags: '-m, --mode <mode>',
        description: 'Execution mode\nsecond line',
        required: true,
        defaultValue: 'safe',
        choices: ['fast', 'safe'],
        envVar: 'TESTCLI_MODE',
      });

      const countOpt = leaf.options.find((o) => o.flags.includes('--count'));
      expect(countOpt?.defaultValue).toBe('forty-two');
    });
  });

  describe('renderMarkdown and renderManPage', () => {
    it('renders nested subcommands and properly escaped content in Markdown', () => {
      const root = buildNestedTestProgram();
      const md = exportHelpDocument(root, 'markdown');

      expect(md).toContain('# testcli');
      expect(md).toContain('**Version:** `2.3.4`');
      expect(md).toContain('## Table of Contents');
      expect(md).toContain('### testcli group');
      expect(md).toContain('#### testcli group sub');
      expect(md).toContain('##### testcli group sub deep');
      expect(md).toContain('###### testcli group sub deep leaf');
      expect(md).toContain('**Aliases:** `lf`');
      expect(md).toContain('`<target>`');
      expect(md).toContain('`[items...]`');
      expect(md).toContain('Required.');
      expect(md).toContain('Choices: `fast`, `safe`.');
      expect(md).toContain('Env: `TESTCLI_MODE`.');
      expect(md).toContain('Execution mode<br>second line');
      expect(md).toContain('## Exit Codes');
      for (const exitCode of EXIT_CODES) {
        expect(md).toContain(`| \`${exitCode.code}\` |`);
      }
      expect(md).not.toContain('secret-internal');
      expect(md).not.toContain('--hidden-opt');
    });

    it('renders nested subcommands and properly escaped troff in man format', () => {
      const root = buildNestedTestProgram();
      const man = exportHelpDocument(root, 'man');

      expect(man).toContain('.\\" Generated by loom help-export');
      expect(man).toContain('.TH "TESTCLI" 1 "" "testcli 2.3.4" "User Commands"');
      expect(man).toContain('.SH NAME');
      expect(man).toContain('.SH SYNOPSIS');
      expect(man).toContain('.SH DESCRIPTION');
      expect(man).toContain('.SH ARGUMENTS');
      expect(man).toContain('.SH "GLOBAL OPTIONS"');
      expect(man).toContain('.SH COMMANDS');
      expect(man).toContain('.SS "testcli group sub deep leaf"');
      expect(man).toContain('\\&.Leading dot line');
      expect(man).toContain("\\&'Leading quote line with \\-\\-flag & \\\\path");
      expect(man).toContain('.B \\-m, \\-\\-mode <mode>');
      expect(man).toContain('(required)');
      expect(man).toContain('(default: safe)');
      expect(man).toContain('(choices: fast, safe)');
      expect(man).toContain('(env: TESTCLI_MODE)');
      expect(man).toContain('.SH "EXIT CODES"');
      expect(man).not.toContain('secret-internal');
      expect(man).not.toContain('--hidden-opt');
    });

    it('handles minimal commands with no description, version, options, or subcommands', () => {
      const minimal = new Command('bare').usage('');
      const doc = extractCommandDoc(minimal);

      const md = renderMarkdown(doc);
      expect(md).toContain('# bare');
      expect(md).not.toContain('**Version:**');
      expect(md).not.toContain('## Global Options');
      expect(md).not.toContain('## Commands');
      expect(md).toContain('## Exit Codes');

      const man = renderManPage(doc);
      expect(man).toContain('.TH "BARE" 1 "" "bare" "User Commands"');
      expect(man).not.toContain('.SH DESCRIPTION');
      expect(man).not.toContain('.SH COMMANDS');
      expect(man).toContain('.SH "EXIT CODES"');
    });

    it('generates deterministic output covering every registered loom command and subcommand', () => {
      const program = createProgram();
      const md1 = exportHelpDocument(program, 'markdown');
      const md2 = exportHelpDocument(program, 'markdown');
      expect(md1).toBe(md2);

      const man1 = exportHelpDocument(program, 'man');
      const man2 = exportHelpDocument(program, 'man');
      expect(man1).toBe(man2);

      const expectedCommands = [
        'loom account',
        'loom account generate',
        'loom account create',
        'loom xdr',
        'loom xdr decode',
        'loom balance',
        'loom submit',
        'loom soroban-invoke',
        'loom config',
        'loom config set',
        'loom config get',
        'loom config unset',
        'loom config list',
        'loom contract',
        'loom contract trace',
        'loom local',
        'loom local status',
        'loom local config',
        'loom local fund',
        'loom help-export',
      ];

      for (const cmdPath of expectedCommands) {
        expect(md1).toContain(` ${cmdPath}\n`);
        expect(man1).toContain(`.SS "${escapeRoffQuoted(cmdPath)}"`);
      }
    });
  });

  describe('writeFileAtomic', () => {
    let tempDir: string;

    beforeEach(() => {
      tempDir = mkdtempSync(join(tmpdir(), 'loom-help-export-'));
    });

    afterEach(() => {
      rmSync(tempDir, { recursive: true, force: true });
    });

    it('creates parent directories, writes content atomically, and leaves no temp files', () => {
      const outPath = join(tempDir, 'nested', 'docs', 'loom.md');
      writeFileAtomic(outPath, '# loom\n');

      expect(readFileSync(outPath, 'utf8')).toBe('# loom\n');
      expect(readdirSync(join(tempDir, 'nested', 'docs'))).toEqual(['loom.md']);

      // Overwrite existing file cleanly
      writeFileAtomic(outPath, '# loom updated\n');
      expect(readFileSync(outPath, 'utf8')).toBe('# loom updated\n');
      expect(readdirSync(join(tempDir, 'nested', 'docs'))).toEqual(['loom.md']);
    });

    it('cleans up temporary file and rethrows when rename fails', () => {
      const existingDir = join(tempDir, 'as-dir');
      mkdirSync(existingDir);
      // Put a file inside so rename over non-empty directory fails on all platforms
      writeFileSync(join(existingDir, 'keep.txt'), 'keep');

      expect(() => writeFileAtomic(existingDir, 'content')).toThrow();
      // Ensure no leftover .tmp files in tempDir
      const leftoverTmp = readdirSync(tempDir).filter((name) => name.endsWith('.tmp'));
      expect(leftoverTmp).toEqual([]);
    });
  });
});

describe('loom help-export CLI command', () => {
  let tempDir: string;
  let stdoutChunks: string[];

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'loom-help-export-cli-'));
    stdoutChunks = [];
    process.exitCode = undefined;
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stdoutChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('writes Markdown to stdout by default', async () => {
    const program = createProgram();
    await program.parseAsync(['node', 'loom', 'help-export']);

    const output = stdoutChunks.join('');
    expect(output).toContain('# loom');
    expect(output).toContain('### loom help-export');
    expect(process.exitCode).toBeUndefined();
  });

  it('writes troff man page to stdout when --format man is passed', async () => {
    const program = createProgram();
    await program.parseAsync(['node', 'loom', 'help-export', '--format', 'man']);

    const output = stdoutChunks.join('');
    expect(output).toContain('.TH "LOOM" 1 "" "loom 1.0.0" "User Commands"');
    expect(output).toContain('.SS "loom help\\-export"');
    expect(process.exitCode).toBeUndefined();
  });

  it('writes documentation atomically to --out <file>', async () => {
    const outFile = join(tempDir, 'docs', 'loom.1');
    const program = createProgram();
    await program.parseAsync(['node', 'loom', 'help-export', '--format', 'man', '--out', outFile]);

    expect(stdoutChunks.join('')).toBe('');
    const written = readFileSync(outFile, 'utf8');
    expect(written).toContain('.TH "LOOM" 1 "" "loom 1.0.0" "User Commands"');
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Exported man documentation'));
    expect(process.exitCode).toBeUndefined();
  });

  it('fails with exit code 1 on invalid format', async () => {
    const program = createProgram();
    await program.parseAsync(['node', 'loom', 'help-export', '--format', 'pdf']);

    expect(console.error).toHaveBeenCalledWith(
      '❌ Failed to export help documentation:',
      expect.stringContaining('Invalid format "pdf"'),
    );
    expect(process.exitCode).toBe(1);
  });

  it('fails with exit code 1 when --out is empty whitespace', async () => {
    const program = createProgram();
    await program.parseAsync(['node', 'loom', 'help-export', '--out', '   ']);

    expect(console.error).toHaveBeenCalledWith(
      '❌ Failed to export help documentation:',
      expect.stringContaining('--out must not be empty'),
    );
    expect(process.exitCode).toBe(1);
  });
});
