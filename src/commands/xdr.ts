/**
 * Command metadata only. The handler lives in `src/handlers/xdr.ts` and is
 * imported when the command runs, so `loom --help` never loads the Stellar SDK.
 */
import { Command } from 'commander';

export interface DecodeOptions {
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
    const { runXdrDecode } = await import('../handlers/xdr.js');
    await runXdrDecode(xdrArg, options);
  });
