import { Command } from 'commander';
import { readFile } from 'node:fs/promises';
import Table from 'cli-table3';
import { StrKey, TransactionBuilder } from '@stellar/stellar-sdk';
import { buildSep7TransactionUri, parseSep7Uri } from '../xdr/sep7.js';
import { InputError, readTextInput } from '../io/input.js';
import { resolveNetwork } from '../network.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe, logSafe } from '../utils/logger.js';
import {
  DEFAULT_XDR_TYPE,
  SUPPORTED_XDR_TYPES,
  decodeXdr,
  encodeXdr,
  resolveXdrType,
  type SupportedXdrType,
} from '../xdr/codec.js';

interface DecodeOptions {
  type: string;
  json?: boolean;
  file?: string;
  xdrFile?: string;
  stdin?: boolean;
}

interface EncodeOptions {
  type: string;
  json?: boolean;
  file?: string;
  stdin?: boolean;
}

interface HashOptions {
  network: string;
  networkPassphrase?: string;
  signatureBase?: boolean;
  json?: boolean;
}

const TYPE_OPTION_DESCRIPTION = `XDR type (${SUPPORTED_XDR_TYPES.join('|')})`;

function formatRedactedError(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error));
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
    let xdrType: SupportedXdrType;
    try {
      xdrType = resolveXdrType(options.type);
    } catch (error: unknown) {
      errorSafe('❌ Invalid XDR type:', formatRedactedError(error));
      process.exitCode = 1;
      return;
    }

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
      errorSafe('❌ Input error:', formatRedactedError(error));
      process.exitCode = 1;
      return;
    }

    try {
      const decoded = decodeXdr(xdrInput, xdrType);
      const spacing = options.json ? undefined : 2;
      logSafe(JSON.stringify(decoded.value, undefined, spacing));
    } catch (error: unknown) {
      errorSafe(`Failed to decode XDR as ${xdrType}:`, formatRedactedError(error));
      process.exitCode = 1;
    }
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
    let xdrType: SupportedXdrType;
    try {
      xdrType = resolveXdrType(options.type);
    } catch (error: unknown) {
      errorSafe('❌ Invalid XDR type:', formatRedactedError(error));
      process.exitCode = 1;
      return;
    }

    let jsonInput: string;
    try {
      jsonInput = await readTextInput({
        positional: jsonArg,
        filePath: options.file,
        stdin: options.stdin,
      });
    } catch (error: unknown) {
      errorSafe('❌ Input error:', formatRedactedError(error));
      process.exitCode = 1;
      return;
    }

    try {
      const encoded = encodeXdr(jsonInput, xdrType);
      if (options.json) {
        logSafe(JSON.stringify(encoded));
      } else {
        logSafe(encoded.xdr);
      }
    } catch (error: unknown) {
      errorSafe(`Failed to encode XDR as ${xdrType}:`, formatRedactedError(error));
      process.exitCode = 1;
    }
  });

export const hashXdrCommand = xdrCommand
  .command('hash')
  .description('Compute a Stellar transaction hash and pre-authorized transaction signer')
  .argument('[xdrString]', 'Base64 encoded transaction envelope XDR (or - to read from stdin)')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--network-passphrase <passphrase>', 'Custom network passphrase (overrides --network)')
  .option('--signature-base', 'Include the raw signature-base bytes as hexadecimal')
  .option('--json', 'Output the result as compact JSON')
  .action(async (xdrArg: string | undefined, options: HashOptions) => {
    let xdrInput: string;
    try {
      xdrInput = await readTextInput({ positional: xdrArg });
    } catch (error: unknown) {
      errorSafe('❌ Input error:', formatRedactedError(error));
      process.exitCode = 1;
      return;
    }

    try {
      const network = resolveNetwork(options.network);
      const networkPassphrase = options.networkPassphrase ?? network.networkPassphrase;
      if (networkPassphrase.length === 0) {
        throw new Error('Network passphrase must not be empty.');
      }

      const transaction = TransactionBuilder.fromXdr(xdrInput, networkPassphrase);
      const hashBytes = transaction.hash();
      const result = {
        hash: Buffer.from(hashBytes).toString('hex'),
        preAuthTxSigner: StrKey.encodePreAuthTx(hashBytes),
        ...(options.signatureBase
          ? { signatureBase: Buffer.from(transaction.signatureBase()).toString('hex') }
          : {}),
      };

      if (options.json) {
        logSafe(JSON.stringify(result));
        return;
      }

      logSafe('Transaction hash: ' + result.hash);
      logSafe('Pre-auth transaction signer: ' + result.preAuthTxSigner);
      if (result.signatureBase !== undefined) {
        logSafe('Signature base: ' + result.signatureBase);
      }
    } catch (error: unknown) {
      errorSafe('Failed to compute transaction hash:', formatRedactedError(error));
      process.exitCode = 1;
    }
  });

interface Sep7Options {
  fromXdr?: string;
  parse?: string;
  callback?: string;
  msg?: string;
  originDomain?: string;
  networkPassphrase?: string;
  signingKeyFile?: string;
  verifyKey?: string;
  json?: boolean;
}

function renderSep7Table(
  result: ReturnType<typeof buildSep7TransactionUri> | ReturnType<typeof parseSep7Uri>,
): string {
  const table = new Table({ head: ['Field', 'Value'], style: { head: ['cyan'] } });
  table.push(
    ['Operation', result.operation],
    ['URI', result.uri],
    ['Parameters', JSON.stringify(result.parameters)],
  );
  if (result.transaction !== null) {
    table.push(
      ['Embedded XDR type', result.transaction.type],
      ['Transaction hash', result.transaction.hash],
      ['Source', result.transaction.source],
      ['Sequence', result.transaction.sequence],
      ['Fee (stroops)', result.transaction.fee],
      [
        'Operations',
        result.transaction.operationCount + ': ' + result.transaction.operationTypes.join(', '),
      ],
    );
  }
  if (result.signature !== null) {
    table.push(
      ['Signature present', String(result.signature.present)],
      [
        'Signature verified',
        result.signature.verified === null ? 'not checked' : String(result.signature.verified),
      ],
      ['Signing public key', result.signature.publicKey ?? 'not supplied'],
    );
  }
  if (result.warnings.length > 0) {
    table.push(['Warnings', result.warnings.join('\n')]);
  }
  return table.toString();
}

export const sep7XdrCommand = xdrCommand
  .command('sep7')
  .description('Create and inspect SEP-0007 Stellar URI requests')
  .option('--from-xdr <base64>', 'Create a web+stellar:tx URI from a base64 TransactionEnvelope')
  .option('--parse <uri>', 'Parse and validate a web+stellar:tx or web+stellar:pay URI')
  .option(
    '--callback <callback>',
    'Optional SEP-0007 callback, for example url:https://example.com/callback',
  )
  .option('--msg <message>', 'Optional message shown to the wallet user (maximum 300 characters)')
  .option(
    '--origin-domain <domain>',
    'Originating fully qualified domain name (requires a signing key)',
  )
  .option(
    '--network-passphrase <passphrase>',
    'Network passphrase used for the embedded transaction',
  )
  .option('--signing-key-file <path>', 'Read the Ed25519 URI signing secret from a protected file')
  .option('--verify-key <G...>', 'Verify a parsed URI signature against this Ed25519 public key')
  .option('--json', 'Output decoded parameters and transaction summary as JSON')
  .action(async (options: Sep7Options) => {
    try {
      if ((options.fromXdr === undefined) === (options.parse === undefined)) {
        throw new Error('Provide exactly one of --from-xdr or --parse.');
      }

      let result: ReturnType<typeof buildSep7TransactionUri> | ReturnType<typeof parseSep7Uri>;
      if (options.fromXdr !== undefined) {
        if (options.verifyKey !== undefined) {
          throw new Error('--verify-key can only be used with --parse.');
        }

        const environmentSecret = process.env.LOOM_SEP7_SIGNING_SECRET;
        if (options.signingKeyFile !== undefined && environmentSecret !== undefined) {
          throw new Error('Use either --signing-key-file or LOOM_SEP7_SIGNING_SECRET, not both.');
        }
        let signingSecret: string | undefined;
        if (options.signingKeyFile !== undefined) {
          signingSecret = (await readFile(options.signingKeyFile, 'utf8')).trim();
          if (!signingSecret) throw new Error('Signing key file is empty.');
        } else if (environmentSecret !== undefined) {
          signingSecret = environmentSecret.trim();
          if (!signingSecret) throw new Error('LOOM_SEP7_SIGNING_SECRET is empty.');
        }

        if (options.originDomain !== undefined && signingSecret === undefined) {
          throw new Error('Signed URIs require a key file or LOOM_SEP7_SIGNING_SECRET.');
        }
        if (signingSecret !== undefined && options.originDomain === undefined) {
          throw new Error('A signing key requires --origin-domain.');
        }

        result = buildSep7TransactionUri(options.fromXdr, {
          callback: options.callback,
          msg: options.msg,
          originDomain: options.originDomain,
          networkPassphrase: options.networkPassphrase,
          signingSecret,
        });
      } else {
        if (
          options.callback !== undefined ||
          options.msg !== undefined ||
          options.originDomain !== undefined ||
          options.networkPassphrase !== undefined ||
          options.signingKeyFile !== undefined
        ) {
          throw new Error('Generation options can only be used with --from-xdr.');
        }
        result = parseSep7Uri(options.parse!, { verifyPublicKey: options.verifyKey });
      }

      if (options.json) {
        logSafe(JSON.stringify(result));
      } else {
        logSafe(renderSep7Table(result));
      }
    } catch (error: unknown) {
      const message = formatRedactedError(error);
      const inputError = message === 'Provide exactly one of --from-xdr or --parse.';
      errorSafe(
        inputError ? '❌ SEP-0007 input error:' : 'Failed to process SEP-0007 URI:',
        message,
      );
      process.exitCode = 1;
    }
  });
