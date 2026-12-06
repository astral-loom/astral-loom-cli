import { Command } from 'commander';
import { xdr } from '@stellar/stellar-sdk';

export const xdrCommand = new Command('xdr').description('Utilities for working with XDR');

export const decodeXdrCommand = xdrCommand
  .command('decode')
  .description('Pretty-print an XDR string (TransactionEnvelope)')
  .argument('<xdrString>', 'Base64 encoded XDR string')
  .option('--json', 'Output compact single-line JSON for piping into tools like jq')
  .action((xdrString: string, options: { json?: boolean }) => {
    try {
      const envelope = xdr.TransactionEnvelope.fromXDR(xdrString, 'base64');
      const spacing = options.json ? undefined : 2;
      console.log(
        JSON.stringify(
          envelope,
          (_key, value) => (typeof value === 'bigint' ? value.toString() : value),
          spacing,
        ),
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('Failed to decode XDR as TransactionEnvelope:', message);
      process.exitCode = 1;
    }
  });
