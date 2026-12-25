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
  VerifySigOptions,
} from '../handlers/xdr.js';

const TYPE_OPTION_DESCRIPTION = `XDR type (${SUPPORTED_XDR_TYPES.join('|')})`;

function collectSigner(value: string, previous: string[]): string[] {
  return [...previous, value];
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
