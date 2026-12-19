/**
 * Command metadata only. The handler lives in `src/handlers/xdr.ts` and is
 * imported when the command runs, so `loom --help` never loads the Stellar SDK.
 */
import { Command } from 'commander';

export const xdrCommand = new Command('xdr').description('Utilities for working with XDR');

export const decodeXdrCommand = xdrCommand
  .command('decode')
  .description('Pretty-print an XDR string (TransactionEnvelope)')
  .argument('<xdrString>', 'Base64 encoded XDR string')
  .option('--json', 'Output compact single-line JSON for piping into tools like jq')
  .action(async (xdrString: string, options: { json?: boolean }) => {
    const { runXdrDecode } = await import('../handlers/xdr.js');
    runXdrDecode(xdrString, options);
  });
