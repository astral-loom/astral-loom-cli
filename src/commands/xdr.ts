import { Command } from 'commander';
import { StrKey, TransactionBuilder } from '@stellar/stellar-sdk';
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
