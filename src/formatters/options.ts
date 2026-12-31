/**
 * Output-format option helpers. Kept free of heavy imports (no `cli-table3`)
 * so command metadata can use them without slowing down `loom --help`.
 */
import type { Command } from 'commander';
import { CliError, ExitCode } from '../exit-codes.js';

export const OUTPUT_FORMATS = ['table', 'json', 'compact-json', 'csv', 'ndjson'] as const;
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];

export function isOutputFormat(value: unknown): value is OutputFormat {
  return typeof value === 'string' && (OUTPUT_FORMATS as readonly string[]).includes(value);
}

/** Adds the shared `--format <a|b|c>` option to a command. */
export function addFormatOption(
  command: Command,
  formats: readonly OutputFormat[] = ['table', 'json', 'csv'],
): Command {
  return command.option('--format <format>', `Output format (${formats.join(', ')})`);
}

/**
 * Resolves the format a command should print in. An explicit `--format` wins;
 * `--json` means compact JSON (the repo's existing `--json` shape); otherwise
 * the command's `fallback`.
 *
 * @throws CliError (validation) for an unknown or not-allowed format.
 */
export function resolveOutputFormat(
  options: { format?: string; json?: boolean },
  fallback: OutputFormat = 'table',
  allowed: readonly OutputFormat[] = OUTPUT_FORMATS,
): OutputFormat {
  if (options.format === undefined) return options.json ? 'compact-json' : fallback;
  if (!isOutputFormat(options.format) || !allowed.includes(options.format)) {
    throw new CliError(
      `Unsupported --format "${options.format}". Use one of: ${allowed.join(', ')}`,
      ExitCode.VALIDATION_ERROR,
    );
  }
  return options.format;
}
