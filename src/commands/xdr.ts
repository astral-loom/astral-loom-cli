import { Command } from 'commander';
import { xdr } from '@stellar/stellar-sdk';
import { CliError, ExitCode, errorMessage, handleCommandError } from '../exit-codes.js';
import { InputError, readTextInput } from '../io/input.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe, logSafe } from '../utils/logger.js';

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
      const message = redactSecrets(errorMessage(error));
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
      const message = redactSecrets(errorMessage(error));
      errorSafe('Failed to decode XDR as TransactionEnvelope:', message);
      handleCommandError(
        new CliError(
          'Failed to decode XDR as TransactionEnvelope: ' + errorMessage(error),
          ExitCode.VALIDATION_ERROR,
          { cause: error },
        ),
      );
    }
  });
