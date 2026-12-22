import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import type { Argument, Command, Option } from 'commander';

export interface CliArgumentDoc {
  name: string;
  syntax: string;
  required: boolean;
  variadic: boolean;
  description: string;
  defaultValue?: string;
  choices?: string[];
}

export interface CliOptionDoc {
  flags: string;
  description: string;
  required: boolean;
  defaultValue?: string;
  choices?: string[];
  envVar?: string;
}

export interface CliCommandDoc {
  name: string;
  fullPath: string;
  aliases: string[];
  description: string;
  usage: string;
  version?: string;
  arguments: CliArgumentDoc[];
  options: CliOptionDoc[];
  subcommands: CliCommandDoc[];
}

export interface RunCliDocsOptions {
  program?: Command;
  docPath?: string;
}

function formatDefaultValue(
  defaultValue: unknown,
  defaultValueDescription?: string,
): string | undefined {
  if (defaultValueDescription && defaultValueDescription.length > 0) {
    return defaultValueDescription;
  }
  if (defaultValue === undefined) return undefined;
  if (typeof defaultValue === 'string') return defaultValue;
  if (typeof defaultValue === 'number' || typeof defaultValue === 'boolean') {
    return String(defaultValue);
  }
  return JSON.stringify(defaultValue);
}

function formatArgumentSyntax(arg: Argument): string {
  const base = `${arg.name()}${arg.variadic ? '...' : ''}`;
  return arg.required ? `<${base}>` : `[${base}]`;
}

function extractArgument(arg: Argument): CliArgumentDoc {
  return {
    name: arg.name(),
    syntax: formatArgumentSyntax(arg),
    required: arg.required,
    variadic: arg.variadic,
    description: arg.description,
    defaultValue: formatDefaultValue(arg.defaultValue, arg.defaultValueDescription),
    choices: arg.argChoices ? [...arg.argChoices] : undefined,
  };
}

function extractOption(opt: Option): CliOptionDoc {
  return {
    flags: opt.flags,
    description: opt.description,
    required: opt.mandatory,
    defaultValue: formatDefaultValue(opt.defaultValue, opt.defaultValueDescription),
    choices: opt.argChoices ? [...opt.argChoices] : undefined,
    envVar: opt.envVar,
  };
}

function isHiddenCommand(command: Command): boolean {
  return Boolean((command as unknown as { _hidden?: boolean })._hidden);
}

function compareByName(left: Command, right: Command): number {
  const leftName = left.name();
  const rightName = right.name();
  if (leftName < rightName) return -1;
  if (leftName > rightName) return 1;
  return 0;
}

/**
 * Recursively walk a Commander command tree and extract a deterministic,
 * serializable documentation model.
 */
export function extractCommandTree(command: Command, parentPath = ''): CliCommandDoc {
  const name = command.name();
  const fullPath = parentPath ? `${parentPath} ${name}` : name;
  const options = command.options.filter((opt) => !opt.hidden).map(extractOption);
  const args = command.registeredArguments.map(extractArgument);
  const subcommands = [...command.commands]
    .filter((sub) => !isHiddenCommand(sub))
    .sort(compareByName)
    .map((sub) => extractCommandTree(sub, fullPath));

  return {
    name,
    fullPath,
    aliases: [...command.aliases()],
    description: command.description(),
    usage: command.usage(),
    version: command.version() || undefined,
    arguments: args,
    options,
    subcommands,
  };
}

function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

function formatInlineCode(text: string): string {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\n/g, ' ');
  const matches = normalized.match(/`+/g);
  const longestRun = matches ? Math.max(...matches.map((match) => match.length)) : 0;
  const fence = '`'.repeat(longestRun + 1);
  const needsPadding =
    normalized.startsWith('`') || normalized.endsWith('`') || /^ +$/.test(normalized);
  const body = needsPadding ? ` ${normalized} ` : normalized;
  return `${fence}${body}${fence}`;
}

function formatTableCode(text: string): string {
  return formatInlineCode(text).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

function escapeTableText(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/\n/g, '<br>');
}

function formatPlainText(text: string): string {
  return text.replace(/\r\n/g, '\n').trimEnd();
}

function renderArgumentsTable(args: readonly CliArgumentDoc[], lines: string[]): void {
  lines.push('| Argument | Required | Description | Default |');
  lines.push('| --- | --- | --- | --- |');
  for (const arg of args) {
    const extras: string[] = [];
    if (arg.choices && arg.choices.length > 0) {
      extras.push(`Choices: ${arg.choices.map(formatTableCode).join(', ')}.`);
    }
    const base = arg.description ? escapeTableText(arg.description) : '—';
    const description = extras.length > 0 ? `${base} ${extras.join(' ')}` : base;
    const defaultValue = arg.defaultValue !== undefined ? formatTableCode(arg.defaultValue) : '—';
    lines.push(
      `| ${formatTableCode(arg.syntax)} | ${arg.required ? 'Yes' : 'No'} | ${description} | ${defaultValue} |`,
    );
  }
}

function renderOptionsTable(options: readonly CliOptionDoc[], lines: string[]): void {
  lines.push('| Option | Description | Default |');
  lines.push('| --- | --- | --- |');
  for (const opt of options) {
    const extras: string[] = [];
    if (opt.required) {
      extras.push('Required.');
    }
    if (opt.choices && opt.choices.length > 0) {
      extras.push(`Choices: ${opt.choices.map(formatTableCode).join(', ')}.`);
    }
    if (opt.envVar) {
      extras.push(`Env: ${formatTableCode(opt.envVar)}.`);
    }
    const base = opt.description ? escapeTableText(opt.description) : '—';
    const description = extras.length > 0 ? `${base} ${extras.join(' ')}` : base;
    const defaultValue = opt.defaultValue !== undefined ? formatTableCode(opt.defaultValue) : '—';
    lines.push(`| ${formatTableCode(opt.flags)} | ${description} | ${defaultValue} |`);
  }
}

function buildExamples(cmd: CliCommandDoc): string[] {
  if (cmd.subcommands.length > 0) {
    return [`${cmd.fullPath} --help`];
  }

  const requiredArgs = cmd.arguments
    .filter((arg) => arg.required)
    .map((arg) => arg.syntax)
    .join(' ');
  const base = requiredArgs ? `${cmd.fullPath} ${requiredArgs}` : cmd.fullPath;
  const examples = [base];
  if (cmd.options.some((opt) => opt.flags.includes('--json'))) {
    examples.push(`${base} --json`);
  }
  examples.push(`${cmd.fullPath} --help`);
  return [...new Set(examples)];
}

function collectTocEntries(cmd: CliCommandDoc, depth: number, lines: string[]): void {
  const indent = '  '.repeat(depth);
  lines.push(`${indent}- [${cmd.fullPath}](#${slugifyHeading(cmd.fullPath)})`);
  for (const sub of cmd.subcommands) {
    collectTocEntries(sub, depth + 1, lines);
  }
}

function renderCommandSection(cmd: CliCommandDoc, depth: number, lines: string[]): void {
  const headingLevel = Math.min(2 + depth, 6);
  lines.push(`${'#'.repeat(headingLevel)} ${cmd.fullPath}`);
  lines.push('');

  if (cmd.description) {
    lines.push(formatPlainText(cmd.description));
    lines.push('');
  }

  if (cmd.aliases.length > 0) {
    lines.push(`**Aliases:** ${cmd.aliases.map(formatInlineCode).join(', ')}`);
    lines.push('');
  }

  lines.push('**Usage**');
  lines.push('');
  lines.push('```sh');
  const usage = cmd.usage ? `${cmd.fullPath} ${cmd.usage}` : cmd.fullPath;
  lines.push(usage);
  lines.push('```');
  lines.push('');

  if (cmd.arguments.length > 0) {
    lines.push('**Arguments**');
    lines.push('');
    renderArgumentsTable(cmd.arguments, lines);
    lines.push('');
  }

  if (cmd.options.length > 0) {
    lines.push('**Options**');
    lines.push('');
    renderOptionsTable(cmd.options, lines);
    lines.push('');
  }

  lines.push('**Examples**');
  lines.push('');
  lines.push('```sh');
  for (const example of buildExamples(cmd)) {
    lines.push(example);
  }
  lines.push('```');
  lines.push('');

  if (cmd.subcommands.length > 0) {
    lines.push('**Subcommands**');
    lines.push('');
    for (const sub of cmd.subcommands) {
      const summary = sub.description ? ` — ${formatPlainText(sub.description)}` : '';
      lines.push(
        `- [${formatInlineCode(sub.fullPath)}](#${slugifyHeading(sub.fullPath)})${summary}`,
      );
    }
    lines.push('');
    for (const sub of cmd.subcommands) {
      renderCommandSection(sub, depth + 1, lines);
    }
  }
}

/**
 * Render the live Commander program tree as a deterministic Markdown reference.
 */
export function renderCliReference(program: Command): string {
  const doc = extractCommandTree(program);
  const lines: string[] = [];

  lines.push('<!-- Generated by `npm run docs:generate`. Do not edit this file by hand. -->');
  lines.push('');
  lines.push('# CLI Reference');
  lines.push('');

  if (doc.description) {
    lines.push(formatPlainText(doc.description));
    lines.push('');
  }

  lines.push(`- Command: ${formatInlineCode(doc.name)}`);
  if (doc.version) {
    lines.push(`- Version: ${formatInlineCode(doc.version)}`);
  }
  lines.push('');

  lines.push('## Table of Contents');
  lines.push('');
  collectTocEntries(doc, 0, lines);
  lines.push('');

  renderCommandSection(doc, 0, lines);

  return `${lines.join('\n').trimEnd()}\n`;
}

/**
 * Load `createProgram()` from src/index.ts without triggering the CLI entry
 * point's top-level parse hook.
 */
export async function loadProgram(): Promise<Command> {
  const previous = process.env.VITEST;
  process.env.VITEST = 'true';
  try {
    const { createProgram } = await import('../src/index.js');
    return createProgram();
  } finally {
    if (previous === undefined) {
      delete process.env.VITEST;
    } else {
      process.env.VITEST = previous;
    }
  }
}

function firstDifferenceLine(expected: string, actual: string): string | undefined {
  const expectedLines = expected.split('\n');
  const actualLines = actual.split('\n');
  const maxLines = Math.max(expectedLines.length, actualLines.length);
  for (let index = 0; index < maxLines; index += 1) {
    if (expectedLines[index] !== actualLines[index]) {
      return `line ${index + 1}: expected ${JSON.stringify(expectedLines[index] ?? '')}, found ${JSON.stringify(actualLines[index] ?? '')}`;
    }
  }
  return undefined;
}

/**
 * Generate or check docs/CLI_REFERENCE.md. Returns a process exit code.
 */
export async function runCliDocs(argv: string[], options: RunCliDocsOptions = {}): Promise<number> {
  const program = options.program ?? (await loadProgram());
  const docPath = options.docPath ?? resolve(process.cwd(), 'docs', 'CLI_REFERENCE.md');
  const expected = renderCliReference(program);

  if (argv.includes('--check')) {
    if (!existsSync(docPath)) {
      console.error(`CLI reference is missing: ${relative(process.cwd(), docPath)}`);
      console.error('Run `npm run docs:generate` to create it.');
      return 1;
    }
    const actual = readFileSync(docPath, 'utf8');
    if (actual !== expected) {
      console.error(`CLI reference is out of date: ${relative(process.cwd(), docPath)}`);
      const difference = firstDifferenceLine(expected, actual);
      if (difference) {
        console.error(difference);
      }
      console.error('Run `npm run docs:generate` to update it.');
      return 1;
    }
    console.log(`CLI reference is up to date: ${relative(process.cwd(), docPath)}`);
    return 0;
  }

  mkdirSync(dirname(docPath), { recursive: true });
  writeFileSync(docPath, expected, 'utf8');
  console.log(`Generated CLI reference: ${relative(process.cwd(), docPath)}`);
  return 0;
}

if (
  process.env.VITEST !== 'true' &&
  typeof require !== 'undefined' &&
  require.main === module
) {
  runCliDocs(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
