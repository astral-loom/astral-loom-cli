import { readFileSync } from 'node:fs';
import { Command } from 'commander';
import { authorizeEntry, Address, Keypair, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { decryptSecret, KeystoreError } from '../keystore/store.js';
import { resolveNetwork, savedEndpoint } from '../network.js';
import { readConfig } from './config.js';
import { promptHidden } from './keys.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';

export interface AuthSignOptions {
  network: string;
  rpcUrl?: string;
  file?: string;
  secret?: string;
  signer?: string;
  passwordEnv?: string;
  expirationLedger?: string;
  offline?: boolean;
  json?: boolean;
}

export interface AuthSignDependencies {
  readFile?: (path: string) => string;
  prompt?: (label: string) => Promise<string>;
  getLatestLedger?: (rpcUrl: string) => Promise<number>;
  signEntry?: typeof authorizeEntry;
  summarizeInvocation?: (invocation: xdr.SorobanAuthorizedInvocation) => unknown;
  getConfig?: () => Record<string, string>;
  getSecret?: (name: string, passphrase: string) => string;
  env?: NodeJS.ProcessEnv;
}

/** Strictly decode a base64-encoded Soroban authorization entry. */
export function decodeAuthorizationEntry(value: string): xdr.SorobanAuthorizationEntry {
  const encoded = value.trim();
  if (
    encoded.length === 0 ||
    encoded.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)
  ) {
    throw new Error('Authorization entry must be valid base64 XDR.');
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length === 0 || bytes.toString('base64') !== encoded) {
    throw new Error('Authorization entry must be valid base64 XDR.');
  }
  try {
    return xdr.SorobanAuthorizationEntry.fromXDR(encoded, 'base64');
  } catch {
    throw new Error('Invalid SorobanAuthorizationEntry XDR.');
  }
}

/** Convert an authorization invocation tree into a readable JSON-safe summary. */
export function summarizeAuthorizationInvocation(
  invocation: xdr.SorobanAuthorizedInvocation,
): Record<string, unknown> {
  const fn = invocation.function;
  let operation: Record<string, unknown>;
  if (fn.type === 'sorobanAuthorizedFunctionTypeContractFn') {
    const call = fn.contractFn;
    operation = {
      type: 'contract_call',
      contractId: Address.fromScAddress(call.contractAddress).toString(),
      method: call.functionName.toString(),
      args: call.args.map((arg) => scValToNative(arg)),
    };
  } else {
    operation = {
      type: fn.type,
      details: fn.value.toXdrObject(),
    };
  }
  return {
    ...operation,
    subInvocations: invocation.subInvocations.map(summarizeAuthorizationInvocation),
  };
}

/** Resolve an explicit expiration or fetch the current ledger and add 100. */
export async function resolveExpirationLedger(
  value: string | undefined,
  offline: boolean,
  rpcUrl: string,
  getLatestLedger: (rpcUrl: string) => Promise<number> = async (url) => {
    const response = await new rpc.Server(url).getLatestLedger();
    return response.sequence;
  },
): Promise<number> {
  if (value !== undefined) {
    if (!/^\d+$/.test(value)) {
      throw new Error('--expiration-ledger must be a positive safe integer.');
    }
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > 0xffffffff) {
      throw new Error('--expiration-ledger must be a positive safe integer.');
    }
    return parsed;
  }
  if (offline) {
    throw new Error('--expiration-ledger is required when --offline is used.');
  }
  const latestLedger = await getLatestLedger(rpcUrl);
  if (!Number.isSafeInteger(latestLedger) || latestLedger <= 0 || latestLedger > 0xffffffff - 100) {
    throw new Error('RPC returned an invalid latest ledger sequence.');
  }
  return latestLedger + 100;
}

function resolveKeypair(
  options: AuthSignOptions,
  dependencies: AuthSignDependencies,
): Promise<Keypair> | Keypair {
  if (options.secret !== undefined) {
    try {
      return Keypair.fromSecret(options.secret.trim());
    } catch {
      throw new Error('Invalid signer secret key.');
    }
  }
  if (options.signer !== undefined) {
    return (async () => {
      const env = dependencies.env ?? process.env;
      const passphrase =
        options.passwordEnv !== undefined
          ? env[options.passwordEnv]
          : await (dependencies.prompt ?? promptHidden)('Keystore passphrase: ');
      if (!passphrase) {
        throw new KeystoreError(
          options.passwordEnv
            ? `Environment variable ${options.passwordEnv} is not set or is empty.`
            : 'A non-empty keystore passphrase is required.',
        );
      }
      const secret = (dependencies.getSecret ?? decryptSecret)(
        options.signer as string,
        passphrase,
      );
      try {
        return Keypair.fromSecret(secret);
      } catch {
        throw new Error('Stored signer key is invalid.');
      }
    })();
  }
  throw new Error('Provide exactly one signer using --secret or --signer.');
}

/** Build the auth-sign command; dependencies make RPC and signing testable. */
export function createSorobanAuthSignCommand(dependencies: AuthSignDependencies = {}): Command {
  const command = new Command('soroban-auth-sign')
    .description('Sign a Soroban authorization entry XDR payload')
    .argument('[entryXdr]', 'Base64-encoded SorobanAuthorizationEntry XDR')
    .option('--file <path>', 'Read the authorization entry XDR from a file')
    .option('--secret <key>', 'Signer Stellar secret seed (S...)')
    .option('--signer <alias>', 'Use a named key from the encrypted Loom keystore')
    .option(
      '--password-env <envVar>',
      'Read the keystore passphrase from this environment variable',
    )
    .option(
      '--expiration-ledger <number>',
      'Exclusive ledger sequence at which authorization expires',
    )
    .option('--offline', 'Do not query RPC; requires --expiration-ledger')
    .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
    .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
    .option('--json', 'Output the signed entry and invocation summary as JSON')
    .action(async (entryXdr: string | undefined, options: AuthSignOptions) => {
      try {
        if (Boolean(entryXdr) === Boolean(options.file)) {
          throw new Error('Provide exactly one entry XDR argument or --file <path>.');
        }
        if (Boolean(options.secret) === Boolean(options.signer)) {
          throw new Error('Provide exactly one signer using --secret or --signer.');
        }
        if (options.passwordEnv && !options.signer) {
          throw new Error('--password-env can only be used with --signer.');
        }

        const input = options.file
          ? (dependencies.readFile ?? ((path) => readFileSync(path, 'utf8')))(options.file)
          : (entryXdr as string);
        const entry = decodeAuthorizationEntry(input);
        if (entry.credentials.type === 'sorobanCredentialsSourceAccount') {
          throw new Error(
            'Source-account authorization entries are signed by the transaction source account; ' +
              'no separate auth signature is needed.',
          );
        }

        const config = (dependencies.getConfig ?? readConfig)();
        const targetNetwork =
          command.getOptionValueSource('network') === 'cli'
            ? options.network
            : config.network || options.network || 'testnet';
        const network = resolveNetwork(targetNetwork);
        const rpcUrl = options.rpcUrl || savedEndpoint(config, network, 'rpcUrl') || network.rpcUrl;
        const expirationLedger = await resolveExpirationLedger(
          options.expirationLedger,
          Boolean(options.offline),
          rpcUrl,
          dependencies.getLatestLedger,
        );
        const signer = await resolveKeypair(options, dependencies);
        const signed = await (dependencies.signEntry ?? authorizeEntry)(
          entry,
          signer,
          expirationLedger,
          network.networkPassphrase,
        );
        const invocation = (dependencies.summarizeInvocation ?? summarizeAuthorizationInvocation)(
          signed.rootInvocation,
        );
        const signedXdr = signed.toXDR('base64');
        const result = {
          network: network.name,
          signer: signer.publicKey(),
          expirationLedger,
          signedXdr,
          invocation,
        };

        if (options.json) {
          console.log(
            JSON.stringify(
              result,
              (_key, value) => (typeof value === 'bigint' ? value.toString() : value),
              2,
            ),
          );
        } else {
          console.log(
            `Signed Soroban authorization entry for ${result.signer} on ${network.name}.`,
          );
          console.log(`Expiration ledger: ${expirationLedger}`);
          console.log('Authorized contract invocations:');
          console.log(
            JSON.stringify(
              invocation,
              (_key, value) => (typeof value === 'bigint' ? value.toString() : value),
              2,
            ),
          );
          console.log('Signed authorization entry XDR:');
          console.log(signedXdr);
        }
      } catch (error: unknown) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        if (options.json) {
          errorSafe(JSON.stringify({ error: message }));
        } else {
          errorSafe('❌ Error:', message);
        }
        process.exitCode = 1;
      }
    });

  return command;
}

export const sorobanAuthSignCommand = createSorobanAuthSignCommand();
