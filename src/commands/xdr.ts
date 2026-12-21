import { Command } from 'commander';
import { writeFile } from 'node:fs/promises';
import { Keypair, StrKey, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import { InputError, readTextInput } from '../io/input.js';
import { resolveNetwork } from '../network.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe, logSafe } from '../utils/logger.js';
import { readConfig } from './config.js';

interface DecodeOptions {
  json?: boolean;
  file?: string;
  xdrFile?: string;
  stdin?: boolean;
}

interface SignOptions {
  network: string;
  secretEnv?: string;
  secretStdin?: boolean;
  keystore?: string;
  secret?: string;
  file?: string;
  xdrFile?: string;
  stdin?: boolean;
  out?: string;
  json?: boolean;
}

export interface SignXdrResult {
  hash: string;
  signedXdr: string;
  signatureCount: number;
  signerPublicKey: string;
}

export function signTransactionEnvelope(
  xdrInput: string,
  secret: string,
  networkPassphrase: string,
): SignXdrResult {
  const trimmedSecret = secret.trim();
  if (!StrKey.isValidEd25519SecretSeed(trimmedSecret)) {
    throw new InputError('Invalid Stellar Ed25519 secret key.');
  }

  const keypair = Keypair.fromSecret(trimmedSecret);
  const transaction = TransactionBuilder.fromXDR(xdrInput, networkPassphrase);
  const hashBuffer = transaction.hash();
  const decorated = keypair.signDecorated(hashBuffer);

  const hint = Buffer.from(decorated.hint());
  const sig = Buffer.from(decorated.signature());
  const alreadyPresent = transaction.signatures.some(
    (existing) =>
      Buffer.from(existing.hint()).equals(hint) && Buffer.from(existing.signature()).equals(sig),
  );

  if (!alreadyPresent) {
    transaction.signatures.push(decorated);
  }

  return {
    hash: hashBuffer.toString('hex'),
    signedXdr: transaction.toXDR(),
    signatureCount: transaction.signatures.length,
    signerPublicKey: keypair.publicKey(),
  };
}

async function resolveSigningSecret(options: SignOptions): Promise<string> {
  const sources = [
    options.secretEnv !== undefined,
    Boolean(options.secretStdin),
    options.keystore !== undefined,
    options.secret !== undefined,
  ].filter(Boolean).length;

  if (sources === 0) {
    throw new InputError(
      'No signing secret provided. Use --secret-env <ENV_VAR>, --secret-stdin, or --keystore <alias>.',
    );
  }
  if (sources > 1) {
    throw new InputError(
      'Provide only one signing secret source: --secret-env, --secret-stdin, --keystore, or --secret.',
    );
  }

  if (options.secretEnv !== undefined) {
    const value = process.env[options.secretEnv]?.trim();
    if (!value) {
      throw new InputError(`Environment variable "${options.secretEnv}" is not set or empty.`);
    }
    return value;
  }

  if (options.secretStdin) {
    return await readTextInput({ stdin: true });
  }

  if (options.keystore !== undefined) {
    const config = readConfig();
    const alias = options.keystore;
    const value = (config[`keystore.${alias}`] ?? config[alias])?.trim();
    if (!value) {
      throw new InputError(`Keystore alias "${alias}" was not found in configuration.`);
    }
    return value;
  }

  errorSafe(
    '⚠️  Warning: Passing --secret on the command line may expose your key in shell history. Prefer --secret-env, --secret-stdin, or --keystore.',
  );
  return options.secret!.trim();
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

export const signXdrCommand = xdrCommand
  .command('sign')
  .description('Sign an XDR TransactionEnvelope offline with an Ed25519 secret key')
  .argument('[xdrString]', 'Base64 encoded XDR string (or - to read from stdin)')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--secret-env <envVar>', 'Read the Ed25519 secret key from an environment variable')
  .option('--secret-stdin', 'Read the Ed25519 secret key from stdin')
  .option('--keystore <alias>', 'Read the Ed25519 secret key from a configured keystore alias')
  .option('--secret <seed>', 'Ed25519 secret key (discouraged; prefer --secret-env or --secret-stdin)')
  .option('--file <path>', 'Read XDR from a file')
  .option('--xdr-file <path>', 'Alias for --file <path>')
  .option('--stdin', 'Read XDR from stdin')
  .option('--out <file>', 'Write the signed XDR to a file')
  .option('--json', 'Output signing result as JSON')
  .action(async (xdrArg: string | undefined, options: SignOptions, command: Command) => {
    let xdrInput: string;
    let secret: string;
    try {
      if (options.file !== undefined && options.xdrFile !== undefined) {
        throw new InputError('Provide only one of --file or --xdr-file.');
      }
      if (options.secretStdin && (xdrArg === '-' || options.stdin)) {
        throw new InputError('Cannot read both XDR and secret key from stdin.');
      }
      xdrInput = await readTextInput({
        positional: xdrArg,
        filePath: options.file ?? options.xdrFile,
        stdin: options.stdin,
      });
      secret = await resolveSigningSecret(options);
    } catch (error: unknown) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      errorSafe('❌ Input error:', message);
      process.exitCode = 1;
      return;
    }

    try {
      const isCliOption = command.getOptionValueSource('network') === 'cli';
      const targetNetwork = isCliOption
        ? options.network
        : readConfig().network || options.network || 'testnet';
      const netConfig = resolveNetwork(targetNetwork);

      const result = signTransactionEnvelope(xdrInput, secret, netConfig.networkPassphrase);

      if (options.out !== undefined) {
        await writeFile(options.out, `${result.signedXdr}\n`, 'utf8');
      }

      if (options.json) {
        logSafe(JSON.stringify(result));
      } else if (options.out !== undefined) {
        logSafe(
          `✅ Signed by ${result.signerPublicKey} (${result.signatureCount} signature(s)); written to ${options.out}`,
        );
      } else {
        logSafe(result.signedXdr);
      }
    } catch (error: unknown) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      errorSafe('Failed to sign XDR:', message);
      process.exitCode = 1;
    }
  });
