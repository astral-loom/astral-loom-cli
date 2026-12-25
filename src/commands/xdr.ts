/**
 * Command metadata only. Handlers live in `src/handlers/xdr.ts` and are
 * imported when a command runs, so `loom --help` never loads the Stellar SDK.
 */
import { Command } from 'commander';
import { DEFAULT_XDR_TYPE, SUPPORTED_XDR_TYPES } from '../xdr/types.js';
import type {
  DecodeOptions,
  EncodeOptions,
  FeeBumpOptions,
  InspectMetaOptions,
  SanitizeCommandOptions,
  VerifySigOptions,
} from '../handlers/xdr.js';

const TYPE_OPTION_DESCRIPTION = `XDR type (${SUPPORTED_XDR_TYPES.join('|')})`;

function collectSigner(value: string, previous: string[]): string[] {
  return [...previous, value];
}

export const xdrCommand = new Command('xdr').description('Utilities for working with XDR');

export const decodeXdrCommand = xdrCommand
  .command('decode')
  .description('Decode a base64 XDR string into JSON')
  .argument('[xdrString]', 'Base64 encoded XDR string (or - to read from stdin)')
  .option('-t, --type <type>', TYPE_OPTION_DESCRIPTION, DEFAULT_XDR_TYPE)
  .option('--file <path>', 'Read XDR from a file')
  .option('--xdr-file <path>', 'Alias for --file <path>')
  .option('--stdin', 'Read XDR from stdin')
  .option('--json', 'Output compact single-line JSON for piping into tools like jq')
  .action(async (xdrArg: string | undefined, options: DecodeOptions) => {
    const { runDecodeXdr } = await import('../handlers/xdr.js');
    await runDecodeXdr(xdrArg, options);
  });

export const encodeXdrCommand = xdrCommand
  .command('encode')
  .description('Encode JSON into a canonical base64 XDR string')
  .argument('[jsonString]', 'JSON string representing an XDR value (or - to read from stdin)')
  .option('-t, --type <type>', TYPE_OPTION_DESCRIPTION, DEFAULT_XDR_TYPE)
  .option('--file <path>', 'Read JSON input from a file')
  .option('--stdin', 'Read JSON input from stdin')
  .option('--json', 'Output { type, xdr, byteLength } as JSON')
  .action(async (jsonArg: string | undefined, options: EncodeOptions) => {
    const { runEncodeXdr } = await import('../handlers/xdr.js');
    await runEncodeXdr(jsonArg, options);
  });

export const verifySigCommand = xdrCommand
  .command('verify-sig')
  .description('Verify which public keys signed an envelope and whether weights meet thresholds')
  .argument('<xdrString>', 'Base64 encoded TransactionEnvelope XDR string')
  .option('--signer <G...>', 'Signer public key to check (repeatable)', collectSigner, [])
  .option(
    '--check-thresholds',
    'Fetch source account signers and thresholds from Horizon and check operation weights',
  )
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--json', 'Output verification result as JSON')
  .action(async (xdrString: string, options: VerifySigOptions, command: Command) => {
    const { runVerifySig } = await import('../handlers/xdr.js');
    await runVerifySig(xdrString, options, command);
  });

export const inspectMetaCommand = xdrCommand
  .command('inspect-meta')
  .description('Decode TransactionMeta and TransactionResult XDR into ledger changes and events')
  .argument('[xdrString]', 'Base64 encoded TransactionMeta XDR string')
  .option('--result <resultXdr>', 'Base64 encoded TransactionResult XDR string to decode')
  .option('--json', 'Output the decoded metadata and results as structured JSON')
  .action(async (xdrString: string | undefined, options: InspectMetaOptions) => {
    const { runInspectMeta } = await import('../handlers/xdr.js');
    await runInspectMeta(xdrString, options);
  });

export const feeBumpCommand = xdrCommand
  .command('fee-bump')
  .description('Wrap a signed transaction envelope in a FeeBumpTransaction paid by a fee source')
  .argument('<innerXdr>', 'Base64 encoded signed TransactionEnvelope XDR to wrap')
  .requiredOption('--fee-source <publicKey>', 'Public key (G...) of the account that pays the fee')
  .requiredOption(
    '--max-fee <stroops>',
    'Per-operation fee in stroops the fee source will pay (at least the inner per-operation fee)',
  )
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option(
    '--sign-env <ENV_VAR>',
    'Sign the fee-bump envelope with the secret seed in this environment variable',
  )
  .option('--json', 'Output the fee-bump envelope and hashes as JSON')
  .action(async (innerXdr: string, options: FeeBumpOptions, command: Command) => {
    const { runFeeBump } = await import('../handlers/xdr.js');
    runFeeBump(innerXdr, options, command);
  });

export const sanitizeXdrCommand = xdrCommand
  .command('sanitize')
  .description(
    'Redact memos, signatures and (optionally) account keys from a transaction XDR so it can be shared safely',
  )
  .argument('<xdrString>', 'Base64 transaction envelope XDR')
  .option('--redact-memos', 'Replace the memo value (default when no redaction flag is given)')
  .option(
    '--redact-signatures',
    'Replace signatures and hints (default when no redaction flag is given)',
  )
  .option(
    '--anonymize-accounts',
    'Replace account keys with deterministic pseudonyms (G_REDACTED_1, ...)',
  )
  .option('--json', 'Print compact single-line JSON (errors are JSON too)')
  .option('--out <file>', 'Write the report to a file instead of stdout')
  .action(async (xdrString: string, options: SanitizeCommandOptions) => {
    const { runSanitizeXdr } = await import('../handlers/xdr.js');
    runSanitizeXdr(xdrString, options);
  });
