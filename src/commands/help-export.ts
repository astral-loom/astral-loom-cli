import { Command, type Argument, type Option } from 'commander';
import { randomBytes } from 'crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'fs';
import { basename, dirname, join, resolve } from 'path';
import { redactSecrets } from '../security/redact.js';
import { errorSafe, logSafe } from '../utils/logger.js';

export type HelpExportFormat = 'markdown' | 'man';

export const VALID_FORMATS: readonly HelpExportFormat[] = ['markdown', 'man'] as const;

export interface ExitCodeDoc {
  code: number;
  meaning: string;
}

export const EXIT_CODES: readonly ExitCodeDoc[] = [
  { code: 0, meaning: 'Success' },
  { code: 1, meaning: 'General error, validation failure, or command execution error' },
  { code: 2, meaning: 'Invalid CLI usage, unknown option, or missing required argument' },
] as const;

export interface ArgumentDoc {
  name: string;
  syntax: string;
  required: boolean;
  variadic: boolean;
  description: string;
  defaultValue?: string;
  choices?: string[];
}

export interface OptionDoc {
  flags: string;
  description: string;
  required: boolean;
  defaultValue?: string;
  choices?: string[];
  envVar?: string;
}

export interface CommandDoc {
  name: string;
  fullPath: string;
  aliases: string[];
  description: string;
  usage: string;
  version?: string;
  arguments: ArgumentDoc[];
  options: OptionDoc[];
  subcommands: CommandDoc[];
}

/**
 * Validate and normalize the requested export format.
 */
export function validateFormat(rawFormat: string): HelpExportFormat {
  const normalized = rawFormat.trim().toLowerCase();
  if ((VALID_FORMATS as readonly string[]).includes(normalized)) {
    return normalized as HelpExportFormat;
  }
  throw new Error(`Invalid format "${rawFormat}". Supported formats: ${VALID_FORMATS.join(', ')}.`);
}

/**
 * Walk up the Commander hierarchy to retrieve the root program command.
 */
export function getRootCommand(command: Command): Command {
  let current = command;
  while (current.parent) {
    current = current.parent;
  }
  return current;
}

/**
 * Escape special Markdown characters in inline prose.
 */
export function escapeMarkdown(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/([\\`*_{}[\]()#+\-.!|<>])/g, '\\$1');
}

/**
 * Escape text for safe inclusion inside a Markdown table cell.
 */
export function escapeMarkdownTableCell(text: string): string {
  return escapeMarkdown(text).replace(/\n/g, '<br>');
}

/**
 * Format text as a Markdown inline code span, choosing a backtick fence that
 * will not collide with backticks inside the text.
 */
export function formatInlineCode(text: string): string {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\n/g, ' ');
  const matches = normalized.match(/`+/g);
  const longestRun = matches ? Math.max(...matches.map((m) => m.length)) : 0;
  const fence = '`'.repeat(longestRun + 1);
  const needsPadding =
    normalized.startsWith('`') || normalized.endsWith('`') || /^ +$/.test(normalized);
  const body = needsPadding ? ` ${normalized} ` : normalized;
  return `${fence}${body}${fence}`;
}

/**
 * Format an inline code span safely inside a Markdown table cell.
 */
function formatTableCode(text: string): string {
  return formatInlineCode(text).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

/**
 * Escape text for troff/groff man-page output.
 * - Escapes backslashes (`\` -> `\\`)
 * - Escapes hyphens/minuses (`-` -> `\-`) so flags remain ASCII minus signs
 * - Guards leading `.` and `'` at the start of lines with `\&`
 */
export function escapeRoff(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\\/g, '\\\\')
    .replace(/-/g, '\\-')
    .replace(/^([.'])/gm, '\\&$1');
}

/**
 * Escape text for use inside double-quoted roff macro arguments (e.g. `.TH`).
 */
export function escapeRoffQuoted(text: string): string {
  return escapeRoff(text).replace(/"/g, '\\(dq').replace(/\n/g, ' ');
}

function formatDefaultValue(
  defaultValue: unknown,
  defaultValueDescription?: string,
): string | undefined {
  if (defaultValueDescription && defaultValueDescription.length > 0) {
    return defaultValueDescription;
  }
  if (defaultValue === undefined) {
    return undefined;
  }
  if (typeof defaultValue === 'string') {
    return defaultValue;
  }
  if (typeof defaultValue === 'number' || typeof defaultValue === 'boolean') {
    return String(defaultValue);
  }
  return JSON.stringify(defaultValue);
}

function formatArgumentSyntax(arg: Argument): string {
  const base = `${arg.name()}${arg.variadic ? '...' : ''}`;
  return arg.required ? `<${base}>` : `[${base}]`;
}

function extractArgument(arg: Argument): ArgumentDoc {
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

function extractOption(opt: Option): OptionDoc {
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

/**
 * Extract a deterministic, serializable documentation tree from live Commander metadata.
 */
export function extractCommandDoc(command: Command, parentPath = ''): CommandDoc {
  const name = command.name();
  const fullPath = parentPath ? `${parentPath} ${name}` : name;
  const options = command.options.filter((opt) => !opt.hidden).map(extractOption);
  const args = command.registeredArguments.map(extractArgument);
  const subcommands = command.commands
    .filter((sub) => !isHiddenCommand(sub))
    .map((sub) => extractCommandDoc(sub, fullPath));

  return {
    name,
    fullPath,
    aliases: [...command.aliases()],
    description: command.description(),
    usage: command.usage(),
    version: command.version(),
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

function collectTocEntries(commands: readonly CommandDoc[], depth: number, lines: string[]): void {
  const indent = '  '.repeat(depth);
  for (const cmd of commands) {
    const anchor = slugifyHeading(cmd.fullPath);
    lines.push(`${indent}- [${formatInlineCode(cmd.fullPath)}](#${anchor})`);
    if (cmd.subcommands.length > 0) {
      collectTocEntries(cmd.subcommands, depth + 1, lines);
    }
  }
}

function renderMarkdownOptionsTable(options: readonly OptionDoc[], lines: string[]): void {
  lines.push('| Option | Description | Default |');
  lines.push('| --- | --- | --- |');
  for (const opt of options) {
    const extras: string[] = [];
    if (opt.required) {
      extras.push('Required.');
    }
    if (opt.choices && opt.choices.length > 0) {
      extras.push(`Choices: ${opt.choices.map((c) => formatTableCode(c)).join(', ')}.`);
    }
    if (opt.envVar) {
      extras.push(`Env: ${formatTableCode(opt.envVar)}.`);
    }
    const baseDesc = opt.description ? escapeMarkdownTableCell(opt.description) : '—';
    const fullDesc = extras.length > 0 ? `${baseDesc} ${extras.join(' ')}` : baseDesc;
    const defaultCell = opt.defaultValue !== undefined ? formatTableCode(opt.defaultValue) : '—';
    lines.push(`| ${formatTableCode(opt.flags)} | ${fullDesc} | ${defaultCell} |`);
  }
}

function renderMarkdownArgumentsTable(args: readonly ArgumentDoc[], lines: string[]): void {
  lines.push('| Argument | Required | Description | Default |');
  lines.push('| --- | --- | --- | --- |');
  for (const arg of args) {
    const extras: string[] = [];
    if (arg.choices && arg.choices.length > 0) {
      extras.push(`Choices: ${arg.choices.map((c) => formatTableCode(c)).join(', ')}.`);
    }
    const baseDesc = arg.description ? escapeMarkdownTableCell(arg.description) : '—';
    const fullDesc = extras.length > 0 ? `${baseDesc} ${extras.join(' ')}` : baseDesc;
    const defaultCell = arg.defaultValue !== undefined ? formatTableCode(arg.defaultValue) : '—';
    lines.push(
      `| ${formatTableCode(arg.syntax)} | ${arg.required ? 'Yes' : 'No'} | ${fullDesc} | ${defaultCell} |`,
    );
  }
}

function renderMarkdownCommandSection(cmd: CommandDoc, depth: number, lines: string[]): void {
  const headingLevel = Math.min(depth, 6);
  lines.push(`${'#'.repeat(headingLevel)} ${cmd.fullPath}`);
  lines.push('');

  if (cmd.description) {
    lines.push(escapeMarkdown(cmd.description));
    lines.push('');
  }

  if (cmd.aliases.length > 0) {
    lines.push(`**Aliases:** ${cmd.aliases.map((a) => formatInlineCode(a)).join(', ')}`);
    lines.push('');
  }

  const usageLine = cmd.usage ? `${cmd.fullPath} ${cmd.usage}` : cmd.fullPath;
  lines.push(`**Usage:** ${formatInlineCode(usageLine)}`);
  lines.push('');

  if (cmd.arguments.length > 0) {
    lines.push('**Arguments:**');
    lines.push('');
    renderMarkdownArgumentsTable(cmd.arguments, lines);
    lines.push('');
  }

  if (cmd.options.length > 0) {
    lines.push('**Options:**');
    lines.push('');
    renderMarkdownOptionsTable(cmd.options, lines);
    lines.push('');
  }

  if (cmd.subcommands.length > 0) {
    lines.push('**Subcommands:**');
    lines.push('');
    for (const sub of cmd.subcommands) {
      const anchor = slugifyHeading(sub.fullPath);
      const summary = sub.description ? ` — ${escapeMarkdown(sub.description)}` : '';
      lines.push(`- [${formatInlineCode(sub.fullPath)}](#${anchor})${summary}`);
    }
    lines.push('');

    for (const sub of cmd.subcommands) {
      renderMarkdownCommandSection(sub, depth + 1, lines);
    }
  }
}

/**
 * Render the extracted command documentation tree as deterministic Markdown.
 */
export function renderMarkdown(doc: CommandDoc): string {
  const lines: string[] = [];

  lines.push(`# ${doc.name}`);
  lines.push('');

  if (doc.description) {
    lines.push(escapeMarkdown(doc.description));
    lines.push('');
  }

  if (doc.version) {
    lines.push(`**Version:** ${formatInlineCode(doc.version)}`);
    lines.push('');
  }

  const rootUsage = doc.usage ? `${doc.fullPath} ${doc.usage}` : doc.fullPath;
  lines.push('## Synopsis');
  lines.push('');
  lines.push('```sh');
  lines.push(rootUsage);
  lines.push('```');
  lines.push('');

  lines.push('## Table of Contents');
  lines.push('');
  if (doc.options.length > 0) {
    lines.push('- [Global Options](#global-options)');
  }
  if (doc.subcommands.length > 0) {
    lines.push('- [Commands](#commands)');
    collectTocEntries(doc.subcommands, 1, lines);
  }
  lines.push('- [Exit Codes](#exit-codes)');
  lines.push('');

  if (doc.arguments.length > 0) {
    lines.push('## Arguments');
    lines.push('');
    renderMarkdownArgumentsTable(doc.arguments, lines);
    lines.push('');
  }

  if (doc.options.length > 0) {
    lines.push('## Global Options');
    lines.push('');
    renderMarkdownOptionsTable(doc.options, lines);
    lines.push('');
  }

  if (doc.subcommands.length > 0) {
    lines.push('## Commands');
    lines.push('');
    for (const sub of doc.subcommands) {
      renderMarkdownCommandSection(sub, 3, lines);
    }
  }

  lines.push('## Exit Codes');
  lines.push('');
  lines.push('| Code | Meaning |');
  lines.push('| --- | --- |');
  for (const exitCode of EXIT_CODES) {
    lines.push(
      `| ${formatTableCode(String(exitCode.code))} | ${escapeMarkdownTableCell(exitCode.meaning)} |`,
    );
  }
  lines.push('');

  return `${lines.join('\n').trimEnd()}\n`;
}

function renderRoffOptionList(options: readonly OptionDoc[], lines: string[]): void {
  for (const opt of options) {
    lines.push('.TP');
    lines.push(`.B ${escapeRoff(opt.flags)}`);
    const parts: string[] = [];
    if (opt.description) {
      parts.push(escapeRoff(opt.description));
    }
    if (opt.required) {
      parts.push('(required)');
    }
    if (opt.defaultValue !== undefined) {
      parts.push(`(default: ${escapeRoff(opt.defaultValue)})`);
    }
    if (opt.choices && opt.choices.length > 0) {
      parts.push(`(choices: ${opt.choices.map((c) => escapeRoff(c)).join(', ')})`);
    }
    if (opt.envVar) {
      parts.push(`(env: ${escapeRoff(opt.envVar)})`);
    }
    lines.push(parts.length > 0 ? parts.join(' ') : 'No description.');
  }
}

function renderRoffArgumentList(args: readonly ArgumentDoc[], lines: string[]): void {
  for (const arg of args) {
    lines.push('.TP');
    lines.push(`.I ${escapeRoff(arg.syntax)}`);
    const parts: string[] = [];
    if (arg.description) {
      parts.push(escapeRoff(arg.description));
    }
    parts.push(arg.required ? '(required)' : '(optional)');
    if (arg.defaultValue !== undefined) {
      parts.push(`(default: ${escapeRoff(arg.defaultValue)})`);
    }
    if (arg.choices && arg.choices.length > 0) {
      parts.push(`(choices: ${arg.choices.map((c) => escapeRoff(c)).join(', ')})`);
    }
    lines.push(parts.join(' '));
  }
}

function renderRoffCommandSection(cmd: CommandDoc, lines: string[]): void {
  lines.push(`.SS "${escapeRoffQuoted(cmd.fullPath)}"`);

  if (cmd.description) {
    lines.push(escapeRoff(cmd.description));
  }

  const usageLine = cmd.usage ? `${cmd.fullPath} ${cmd.usage}` : cmd.fullPath;
  lines.push('.PP');
  lines.push(`.B Usage:`);
  lines.push(escapeRoff(usageLine));

  if (cmd.aliases.length > 0) {
    lines.push('.PP');
    lines.push('.B Aliases:');
    lines.push(cmd.aliases.map((a) => escapeRoff(a)).join(', '));
  }

  if (cmd.arguments.length > 0) {
    lines.push('.PP');
    lines.push('.B Arguments:');
    renderRoffArgumentList(cmd.arguments, lines);
  }

  if (cmd.options.length > 0) {
    lines.push('.PP');
    lines.push('.B Options:');
    renderRoffOptionList(cmd.options, lines);
  }

  for (const sub of cmd.subcommands) {
    renderRoffCommandSection(sub, lines);
  }
}

/**
 * Render the extracted command documentation tree as a deterministic troff/groff man page.
 */
export function renderManPage(doc: CommandDoc): string {
  const lines: string[] = [];
  const upperName = escapeRoffQuoted(doc.name.toUpperCase());
  const sourceLabel = doc.version
    ? `${escapeRoffQuoted(doc.name)} ${escapeRoffQuoted(doc.version)}`
    : escapeRoffQuoted(doc.name);

  lines.push('.\\" Generated by loom help-export');
  lines.push(`.TH "${upperName}" 1 "" "${sourceLabel}" "User Commands"`);

  lines.push('.SH NAME');
  if (doc.description) {
    lines.push(`${escapeRoff(doc.name)} \\- ${escapeRoff(doc.description)}`);
  } else {
    lines.push(escapeRoff(doc.name));
  }

  lines.push('.SH SYNOPSIS');
  lines.push(`.B ${escapeRoff(doc.name)}`);
  if (doc.usage) {
    lines.push(escapeRoff(doc.usage));
  }

  if (doc.description) {
    lines.push('.SH DESCRIPTION');
    lines.push(escapeRoff(doc.description));
  }

  if (doc.arguments.length > 0) {
    lines.push('.SH ARGUMENTS');
    renderRoffArgumentList(doc.arguments, lines);
  }

  if (doc.options.length > 0) {
    lines.push('.SH "GLOBAL OPTIONS"');
    renderRoffOptionList(doc.options, lines);
  }

  if (doc.subcommands.length > 0) {
    lines.push('.SH COMMANDS');
    for (const sub of doc.subcommands) {
      renderRoffCommandSection(sub, lines);
    }
  }

  lines.push('.SH "EXIT CODES"');
  for (const exitCode of EXIT_CODES) {
    lines.push('.TP');
    lines.push(`.B ${exitCode.code}`);
    lines.push(escapeRoff(exitCode.meaning));
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Generate offline documentation for a Commander program in the specified format.
 */
export function exportHelpDocument(program: Command, format: HelpExportFormat): string {
  const doc = extractCommandDoc(program);
  return format === 'man' ? renderManPage(doc) : renderMarkdown(doc);
}

/**
 * Atomically write UTF-8 content to `filePath` via a temporary file in the same
 * directory followed by `renameSync`, ensuring no partial writes on failure.
 */
export function writeFileAtomic(filePath: string, content: string): void {
  const targetPath = resolve(filePath);
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });

  const tmpPath = join(
    dir,
    `.${basename(targetPath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );

  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx' });
    renameSync(tmpPath, targetPath);
  } catch (error: unknown) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

export const helpExportCommand = new Command('help-export')
  .description('Export offline Markdown or troff man-page documentation for all CLI commands')
  .option('-f, --format <format>', 'Output format (markdown or man)', 'markdown')
  .option('-o, --out <file>', 'Write generated documentation atomically to a file')
  .action((options: { format: string; out?: string }, command: Command) => {
    try {
      const format = validateFormat(options.format);
      if (options.out !== undefined && options.out.trim().length === 0) {
        throw new Error('Output file path for --out must not be empty.');
      }

      const rootProgram = getRootCommand(command);
      const output = exportHelpDocument(rootProgram, format);

      if (options.out) {
        writeFileAtomic(options.out, output);
        logSafe(`Exported ${format} documentation to ${resolve(options.out)}`);
      } else {
        process.stdout.write(output);
      }
    } catch (error: unknown) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      errorSafe('❌ Failed to export help documentation:', message);
      process.exitCode = 1;
    }
  });
