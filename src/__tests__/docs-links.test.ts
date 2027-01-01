import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { dirname, resolve } from 'path';
import type { Command } from 'commander';
import { createProgram } from '../index.js';

const REPO_ROOT = resolve(__dirname, '../..');

interface ParsedInvocation {
  source: string;
  raw: string;
  tokens: string[];
}

function getAllowedFlags(cmd: Command): Set<string> {
  const flags = new Set<string>(['-h', '--help']);
  for (const opt of cmd.options) {
    if (opt.short) flags.add(opt.short);
    if (opt.long) flags.add(opt.long);
  }
  return flags;
}

function findSubcommand(parent: Command, name: string): Command | undefined {
  return parent.commands.find((c) => c.name() === name || c.aliases().includes(name));
}

/**
 * Tokenizes a single `loom ...` command invocation up to any shell pipe/redirect/delimiter.
 */
function tokenizeLoomInvocation(raw: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }

    // Stop at shell pipes, redirections, command terminators, or closing subshell parens
    if (ch === '|' || ch === ';' || ch === ')' || ch === '>' || ch === '<') {
      // Allow `<arg>`, `<a|b>`, and `[a|b]` placeholders in documentation tables
      if (
        ch === '<' ||
        (ch === '|' && (current.includes('[') || current.includes('<'))) ||
        (ch === '>' && current.includes('<'))
      ) {
        current += ch;
        continue;
      }
      break;
    }

    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }

    current += ch;
  }

  if (current.length > 0) {
    tokens.push(current);
  }

  return tokens;
}

/**
 * Extracts all `loom <cmd> ...` invocations from fenced code blocks and inline code spans.
 */
function extractLoomInvocations(markdown: string, filePath: string): ParsedInvocation[] {
  const results: ParsedInvocation[] = [];

  // 1. Fenced code blocks
  const fenceRegex = /```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(markdown)) !== null) {
    const lang = match[1].toLowerCase();
    const body = match[2];
    if (
      !['bash', 'sh', 'shell', 'console', 'powershell', 'pwsh', 'yaml', 'yml', ''].includes(lang)
    ) {
      continue;
    }

    // Join Bash (`\`) and PowerShell (`` ` ``) line continuations
    const joined = body.replace(/(?:\\|`)\r?\n/g, ' ');
    for (const line of joined.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;

      // Find `loom ` at command position (start of line, after `$ `, after `=`, `$(`, `(`)
      const cmdRegex = /(?:^|[\s($=])loom\s+([^\r\n]+)/g;
      let cmdMatch: RegExpExecArray | null;
      while ((cmdMatch = cmdRegex.exec(trimmed)) !== null) {
        const rawArgs = cmdMatch[1].trim();
        const tokens = tokenizeLoomInvocation(rawArgs);
        if (tokens.length > 0) {
          results.push({ source: filePath, raw: `loom ${rawArgs}`, tokens });
        }
      }
    }
  }

  // 2. Inline code spans (excluding fenced blocks)
  const withoutFences = markdown.replace(fenceRegex, '');
  const inlineRegex = /`([^`\r\n]+)`/g;
  while ((match = inlineRegex.exec(withoutFences)) !== null) {
    const content = match[1].trim();
    if (!content.startsWith('loom ')) continue;
    const rawArgs = content.slice('loom '.length).trim();
    const tokens = tokenizeLoomInvocation(rawArgs);
    if (tokens.length > 0) {
      results.push({ source: filePath, raw: content, tokens });
    }
  }

  return results;
}

/**
 * Extracts relative file links from markdown (ignoring fenced code blocks, URLs, and pure anchors).
 */
function extractRelativeLinks(markdown: string): string[] {
  const withoutFences = markdown.replace(/```[\s\S]*?```/g, '');
  const linkRegex = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  const links: string[] = [];
  let match: RegExpExecArray | null;

  while ((match = linkRegex.exec(withoutFences)) !== null) {
    const target = match[1];
    if (
      target.startsWith('http://') ||
      target.startsWith('https://') ||
      target.startsWith('mailto:') ||
      target.startsWith('#')
    ) {
      continue;
    }
    const pathWithoutAnchor = target.split('#')[0];
    if (pathWithoutAnchor.length > 0) {
      links.push(pathWithoutAnchor);
    }
  }

  return links;
}

function collectMarkdownFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectMarkdownFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      files.push(full);
    }
  }
  return files;
}

describe('Documentation CLI verification & link integrity', () => {
  const docFiles = [resolve(REPO_ROOT, 'README.md'), resolve(REPO_ROOT, 'docs/COOKBOOK.md')];

  it('verifies every documented loom command and flag in README.md and docs/COOKBOOK.md exists in createProgram()', () => {
    const program = createProgram();
    const programFlags = getAllowedFlags(program);
    programFlags.add('-V');
    programFlags.add('--version');

    let totalChecked = 0;

    for (const filePath of docFiles) {
      expect(existsSync(filePath), `Expected documentation file to exist: ${filePath}`).toBe(true);
      const content = readFileSync(filePath, 'utf-8');
      const invocations = extractLoomInvocations(content, filePath);
      expect(invocations.length, `Expected loom commands in ${filePath}`).toBeGreaterThan(0);

      for (const inv of invocations) {
        totalChecked++;
        const firstToken = inv.tokens[0].replace(/^\[|\]$/g, '');

        // Skip top-level flag-only invocations like `loom --version` or `loom --help`
        if (firstToken.startsWith('-')) {
          expect(
            programFlags.has(firstToken),
            `Unknown root flag "${firstToken}" in ${inv.source}: ${inv.raw}`,
          ).toBe(true);
          continue;
        }

        const topCmd = findSubcommand(program, firstToken);
        expect(
          topCmd,
          `Unknown loom command "${firstToken}" in ${inv.source}: ${inv.raw}`,
        ).toBeDefined();
        if (!topCmd) continue;

        let activeCmd: Command = topCmd;
        let argStartIndex = 1;

        if (topCmd.commands.length > 0 && inv.tokens.length > 1) {
          const secondRaw = inv.tokens[1];
          // Support template syntax like `<set|get|unset|list>` or `<set\|get\|unset\|list>`
          const normalizedSecond = secondRaw.replace(/\\\|/g, '|');
          const templateMatch = normalizedSecond.match(/^<([^>]+)>$/);
          if (templateMatch && templateMatch[1].includes('|')) {
            const subNames = templateMatch[1].split('|').map((s) => s.trim());
            for (const subName of subNames) {
              const sub = findSubcommand(topCmd, subName);
              expect(
                sub,
                `Unknown subcommand "${firstToken} ${subName}" in ${inv.source}: ${inv.raw}`,
              ).toBeDefined();
            }
            argStartIndex = 2;
          } else if (!secondRaw.startsWith('-')) {
            const sub = findSubcommand(topCmd, secondRaw);
            expect(
              sub,
              `Unknown subcommand "${firstToken} ${secondRaw}" in ${inv.source}: ${inv.raw}`,
            ).toBeDefined();
            if (sub) {
              activeCmd = sub;
            }
            argStartIndex = 2;
            // Follow deeper nesting: `loom <group> <subgroup> <command>`.
            while (argStartIndex < inv.tokens.length) {
              const nested = findSubcommand(activeCmd, inv.tokens[argStartIndex]);
              if (!nested) break;
              activeCmd = nested;
              argStartIndex++;
            }
          }
        }

        const allowedFlags = getAllowedFlags(activeCmd);
        for (let i = argStartIndex; i < inv.tokens.length; i++) {
          const cleaned = inv.tokens[i].replace(/^\[|\]$/g, '');
          if (cleaned.startsWith('--') || /^-[a-zA-Z]$/.test(cleaned)) {
            const flagName = cleaned.split('=')[0];
            expect(
              allowedFlags.has(flagName),
              `Unknown flag "${flagName}" for "loom ${activeCmd.name()}" in ${inv.source}: ${inv.raw}`,
            ).toBe(true);
          }
        }
      }
    }

    expect(totalChecked).toBeGreaterThan(10);
  });

  it('has zero dead relative file links across README.md and docs/', () => {
    const markdownFiles = [
      resolve(REPO_ROOT, 'README.md'),
      ...collectMarkdownFiles(resolve(REPO_ROOT, 'docs')),
    ];

    expect(markdownFiles.length).toBeGreaterThanOrEqual(2);

    for (const filePath of markdownFiles) {
      const content = readFileSync(filePath, 'utf-8');
      const relativeLinks = extractRelativeLinks(content);
      const baseDir = dirname(filePath);

      for (const link of relativeLinks) {
        const resolvedTarget = resolve(baseDir, link);
        expect(
          existsSync(resolvedTarget),
          `Dead relative link "${link}" in ${filePath} (resolved to ${resolvedTarget})`,
        ).toBe(true);
      }
    }
  });
});
