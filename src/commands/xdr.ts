import { Command } from 'commander';
import { xdr } from '@stellar/stellar-sdk';
import { InputError, readTextInput } from '../io/input.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe, logSafe } from '../utils/logger.js';
import { diffEnvelopes, type DiffEntry, type DiffResult, type JsonValue } from '../xdr/diff.js';

interface DecodeOptions {
  json?: boolean;
  file?: string;
  xdrFile?: string;
  stdin?: boolean;
}

export const xdrCommand = new Command('xdr').description('Utilities for working with XDR');

export const decodeXdrCommand = xdrCommand
  .command('decode')
  .description('Pretty-print an XDR string (TransactionEnvelope)')
  .argument('[xdrString]', 'Base64 encoded XDR string (or - to read from stdin)')
  .option('--file <path>', 'Read XDR from a file')
  .option('--xdr-file <path>', 'Alias for --file <path>')
  .option('--stdin', 'Read XDR from stdin')
  .option('--json', 'Output compact single-line JSON for piping into tools like jq')
  .action(async (xdrArg: string | undefined, options: DecodeOptions) => {
    let xdrInput: string;
    try {
      if (options.file !== undefined && options.xdrFile !== undefined) {
        throw new InputError('Provide only one of --file or --xdr-file.');
      }
      xdrInput = await readTextInput({
        positional: xdrArg,
        filePath: options.file ?? options.xdrFile,
        stdin: options.stdin,
      });
    } catch (error: unknown) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      errorSafe('❌ Input error:', message);
      process.exitCode = 1;
      return;
    }

    try {
      const envelope = xdr.TransactionEnvelope.fromXDR(xdrInput, 'base64');
      const spacing = options.json ? undefined : 2;
      logSafe(
        JSON.stringify(
          envelope,
          (_key, value) => (typeof value === 'bigint' ? value.toString() : value),
          spacing,
        ),
      );
    } catch (error: unknown) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      errorSafe('Failed to decode XDR as TransactionEnvelope:', message);
      process.exitCode = 1;
    }
  });

interface DiffCommandOptions {
  json?: boolean;
  ignoreSignatures?: boolean;
  exitCode?: boolean;
}

function formatValue(value: JsonValue | undefined): string {
  return JSON.stringify(value);
}

function formatEntry(entry: DiffEntry): string {
  const path = entry.path === '' ? '(root)' : entry.path;
  const flag = entry.risk === undefined ? '  ' : '⚠ ';
  const tag = entry.risk === undefined ? '' : ` [HIGH-RISK: ${entry.risk}]`;
  if (entry.kind === 'added') return `${flag}+ ${path}: ${formatValue(entry.after)}${tag}`;
  if (entry.kind === 'removed') return `${flag}- ${path}: ${formatValue(entry.before)}${tag}`;
  return `${flag}~ ${path}: ${formatValue(entry.before)} -> ${formatValue(entry.after)}${tag}`;
}

export const diffXdrCommand = xdrCommand
  .command('diff')
  .description('Structurally compare two base64 TransactionEnvelope XDR strings')
  .argument('<xdrA>', 'First base64 encoded XDR envelope')
  .argument('<xdrB>', 'Second base64 encoded XDR envelope')
  .option('--json', 'Output machine-readable JSON')
  .option('--ignore-signatures', 'Ignore signature differences (compare transaction payloads only)')
  .option('--exit-code', 'Exit with code 1 if differences exist')
  .action((xdrA: string, xdrB: string, options: DiffCommandOptions) => {
    let result: DiffResult;
    try {
      result = diffEnvelopes(xdrA, xdrB, { ignoreSignatures: options.ignoreSignatures });
    } catch (error: unknown) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      errorSafe('Failed to decode XDR as TransactionEnvelope:', message);
      process.exitCode = 1;
      return;
    }

    if (options.json) {
      logSafe(JSON.stringify(result));
    } else if (result.identical) {
      logSafe('No differences found.');
    } else {
      logSafe(`${result.differences.length} difference(s) found:`);
      for (const entry of result.differences) logSafe(formatEntry(entry));
    }

    if (options.exitCode && !result.identical) process.exitCode = 1;
  });
