import { Command } from 'commander';
import { Keypair } from '@stellar/stellar-sdk';
import { readFileSync } from 'node:fs';
import type { Readable } from 'node:stream';
import {
  addKey,
  decryptSecret,
  generateKey,
  getKeyEntry,
  keyExists,
  KeystoreError,
  listKeys,
  removeKey,
  resolveKeystoreDir,
  rotateAllKeyPasswords,
  rotateKeyPassword,
  validateKeyName,
  type KeystoreEntry,
} from '../keystore/store.js';
import {
  deriveSep5Keypair,
  deriveSep5Node,
  generateMnemonic,
  MAX_INDEX,
  mnemonicToSeed,
  sep5Path,
  type MnemonicWordCount,
} from '../keystore/hd.js';
import { hashMessage, signMessage, verifyMessage } from '../keystore/sep53.js';
import { errorSafe } from '../utils/logger.js';

export interface KeysCommandDeps {
  /** Hidden prompt used for secrets and passphrases (injectable for tests). */
  prompt?: (label: string) => Promise<string>;
  env?: NodeJS.ProcessEnv;
  keystoreDir?: string;
}

export interface PromptInput extends Readable {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
}

export interface PromptOutput {
  write: (chunk: string) => unknown;
}

const stdinLineQueues = new WeakMap<Readable, Promise<string[]>>();

function readStdinLines(input: Readable): Promise<string[]> {
  let pending = stdinLineQueues.get(input);
  if (!pending) {
    pending = (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of input) {
        chunks.push(
          typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk as Uint8Array),
        );
      }
      const lines = Buffer.concat(chunks).toString('utf8').split(/\r?\n/);
      if (lines[lines.length - 1] === '') lines.pop();
      return lines;
    })();
    stdinLineQueues.set(input, pending);
  }
  return pending;
}

/**
 * Prompt without echoing what is typed. On a TTY the terminal is switched to
 * raw mode and characters are read one by one; piped stdin is read line by
 * line instead, so scripts can still feed a secret or passphrase. The prompt
 * itself goes to stderr, keeping stdout clean for `--json` output.
 */
export async function promptHidden(
  label: string,
  input: PromptInput = process.stdin,
  output: PromptOutput = process.stderr,
): Promise<string> {
  output.write(label);
  if (!input.isTTY || typeof input.setRawMode !== 'function') {
    const lines = await readStdinLines(input);
    const line = lines.shift();
    if (line === undefined) {
      throw new KeystoreError('No input received on stdin. Aborting.');
    }
    return line;
  }
  const setRawMode = input.setRawMode.bind(input);
  return new Promise<string>((resolve, reject) => {
    let value = '';
    const cleanup = (): void => {
      input.removeListener('data', onData);
      setRawMode(false);
      input.pause();
    };
    const onData = (chunk: Buffer | string): void => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\r' || char === '\n' || char === '\u0004') {
          cleanup();
          output.write('\n');
          resolve(value);
          return;
        }
        if (char === '\u0003') {
          cleanup();
          output.write('\n');
          reject(new KeystoreError('Cancelled.'));
          return;
        }
        if (char === '\u007f' || char === '\b') {
          value = value.slice(0, -1);
        } else if (char >= ' ') {
          value += char;
        }
      }
    };
    setRawMode(true);
    input.on('data', onData);
    input.resume();
  });
}

function fail(error: unknown, json?: boolean): void {
  const message = error instanceof Error ? error.message : String(error);
  if (json) {
    errorSafe(JSON.stringify({ error: message }));
  } else {
    errorSafe(`Error: ${message}`);
  }
  process.exitCode = 1;
}

function loadMessage(message: string | undefined, file: string | undefined): string | Uint8Array {
  if (message !== undefined && file !== undefined) {
    throw new KeystoreError('Provide either a message argument or --file <path>, not both.');
  }
  if (file !== undefined) {
    try {
      return readFileSync(file);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new KeystoreError(`Could not read message file "${file}": ${detail}`);
    }
  }
  if (message === undefined) {
    throw new KeystoreError('A message is required. Pass a message argument or --file <path>.');
  }
  return message;
}

function printEntry(entry: KeystoreEntry, json: boolean | undefined, verb: string): void {
  if (json) {
    console.log(JSON.stringify(entry, null, 2));
    return;
  }
  console.log(`${verb} key "${entry.name}".`);
  console.log(`Public key: ${entry.publicKey}`);
}

interface PasswordOptions {
  passwordEnv?: string;
  json?: boolean;
}

interface ImportMnemonicOptions extends PasswordOptions {
  index?: string;
  mnemonicEnv?: string;
  passphraseEnv?: string;
  dryRun?: boolean;
}

function parseIndex(raw: string | undefined): number {
  if (raw === undefined) return 0;
  if (!/^\d+$/.test(raw)) {
    throw new KeystoreError(`Invalid --index: expected a non-negative integer up to ${MAX_INDEX}.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > MAX_INDEX) {
    throw new KeystoreError(`Invalid --index: expected a non-negative integer up to ${MAX_INDEX}.`);
  }
  return value;
}

const MAX_HD_ACCOUNTS = 1000;

interface GenerateHdOptions {
  words?: string;
  accounts?: string;
  revealMnemonic?: boolean;
  json?: boolean;
}

interface HdAccountPreview {
  index: number;
  path: string;
  publicKey: string;
}

function parseWordCount(raw: string = '12'): MnemonicWordCount {
  if (raw === '12') return 12;
  if (raw === '24') return 24;
  throw new KeystoreError('Invalid --words: expected 12 or 24.');
}

function parseAccountCount(raw: string = '1'): number {
  if (!/^\d+$/.test(raw)) {
    throw new KeystoreError(
      `Invalid --accounts: expected an integer from 1 to ${MAX_HD_ACCOUNTS}.`,
    );
  }
  const count = Number(raw);
  if (!Number.isSafeInteger(count) || count < 1 || count > MAX_HD_ACCOUNTS) {
    throw new KeystoreError(
      `Invalid --accounts: expected an integer from 1 to ${MAX_HD_ACCOUNTS}.`,
    );
  }
  return count;
}

export function createKeysCommand(deps: KeysCommandDeps = {}): Command {
  const env = deps.env ?? process.env;
  const prompt = deps.prompt ?? ((label: string) => promptHidden(label));
  const dir = (): string => deps.keystoreDir ?? resolveKeystoreDir(env);

  const fromEnv = (varName: string, what: string): string => {
    const value = env[varName];
    if (value === undefined || value.length === 0) {
      throw new KeystoreError(
        `Environment variable ${varName} is not set or is empty, so there is no ${what} to use.`,
      );
    }
    return value;
  };

  const resolvePassphrase = async (options: PasswordOptions): Promise<string> => {
    if (options.passwordEnv !== undefined) {
      return fromEnv(options.passwordEnv, 'passphrase');
    }
    const passphrase = await prompt('Passphrase: ');
    const confirmation = await prompt('Confirm passphrase: ');
    if (passphrase !== confirmation) {
      throw new KeystoreError('Passphrases do not match. Nothing was stored.');
    }
    return passphrase;
  };

  const assertAbsent = (name: string): void => {
    validateKeyName(name);
    if (keyExists(name, dir())) {
      throw new KeystoreError(
        `A key named "${name}" already exists. Remove it first if you want to replace it.`,
      );
    }
  };

  const keys = new Command('keys').description(
    'Manage named Stellar keys in the encrypted local keystore (~/.loom/keys)',
  );

  keys
    .command('add <name>')
    .description('Encrypt an existing secret key under a name')
    .option('--secret-env <envVar>', 'Read the secret key from this environment variable')
    .option('--password-env <envVar>', 'Read the passphrase from this environment variable')
    .option('--json', 'Output the stored key entry as JSON')
    .action(
      async (name: string, options: PasswordOptions & { secretEnv?: string }): Promise<void> => {
        try {
          assertAbsent(name);
          const secret =
            options.secretEnv !== undefined
              ? fromEnv(options.secretEnv, 'secret key').trim()
              : (await prompt('Secret key: ')).trim();
          const passphrase = await resolvePassphrase(options);
          printEntry(addKey(name, secret, passphrase, dir()), options.json, 'Added');
        } catch (error) {
          fail(error);
        }
      },
    );

  keys
    .command('generate <name>')
    .description('Generate a new keypair and store it encrypted under a name')
    .option('--password-env <envVar>', 'Read the passphrase from this environment variable')
    .option('--json', 'Output the stored key entry as JSON')
    .action(async (name: string, options: PasswordOptions): Promise<void> => {
      try {
        assertAbsent(name);
        const passphrase = await resolvePassphrase(options);
        printEntry(generateKey(name, passphrase, dir()), options.json, 'Generated');
      } catch (error) {
        fail(error);
      }
    });

  keys
    .command('import-mnemonic <name>')
    .description('Derive a Stellar key from a BIP-39 mnemonic using SEP-0005')
    .option('--index <n>', "Account index for m/44'/148'/<n>'", '0')
    .option('--mnemonic-env <envVar>', 'Read the BIP-39 mnemonic from this environment variable')
    .option(
      '--passphrase-env <envVar>',
      'Read the optional BIP-39 passphrase from this environment variable',
    )
    .option(
      '--password-env <envVar>',
      'Read the keystore passphrase from this environment variable',
    )
    .option('--dry-run', 'Print derived public keys for indices 0..N without storing')
    .option('--json', 'Output the stored key entry as JSON')
    .action(async (name: string, options: ImportMnemonicOptions): Promise<void> => {
      try {
        const index = parseIndex(options.index);
        if (options.dryRun) validateKeyName(name);
        else assertAbsent(name);
        const mnemonic =
          options.mnemonicEnv !== undefined
            ? fromEnv(options.mnemonicEnv, 'mnemonic')
            : await prompt('Mnemonic: ');
        const mnemonicPassphrase =
          options.passphraseEnv !== undefined
            ? fromEnv(options.passphraseEnv, 'BIP-39 passphrase')
            : '';
        if (options.dryRun) {
          const derived: { index: number; publicKey: string }[] = [];
          for (let account = 0; account <= index; account += 1) {
            const keypair = deriveSep5Keypair(mnemonic, account, mnemonicPassphrase);
            derived.push({ index: account, publicKey: keypair.publicKey() });
          }
          if (options.json) {
            console.log(JSON.stringify(derived, null, 2));
          } else {
            for (const item of derived) console.log(item.publicKey);
          }
          return;
        }
        const keypair = deriveSep5Keypair(mnemonic, index, mnemonicPassphrase);
        const password = await resolvePassphrase({ passwordEnv: options.passwordEnv });
        const entry = addKey(name, keypair.secret(), password, dir());
        printEntry(entry, options.json, 'Imported');
      } catch (error) {
        fail(error);
      }
    });

  keys
    .command('generate-hd')
    .description('Generate an offline BIP-39 mnemonic and preview SEP-0005 accounts')
    .option('--words <12|24>', 'Mnemonic word count', '12')
    .option('--accounts <count>', 'Number of SEP-0005 accounts to preview (1-1000)', '1')
    .option('--reveal-mnemonic', 'Print the mnemonic instead of masking it')
    .option('--json', 'Output the mnemonic and derived public keys as JSON')
    .action((options: GenerateHdOptions): void => {
      try {
        const wordCount = parseWordCount(options.words);
        const accountCount = parseAccountCount(options.accounts);
        const mnemonic = generateMnemonic(wordCount);
        const seed = mnemonicToSeed(mnemonic);
        const accounts: HdAccountPreview[] = Array.from({ length: accountCount }, (_, index) => {
          const node = deriveSep5Node(seed, index);
          const keypair = Keypair.fromRawEd25519Seed(node.privateKey);
          return { index, path: sep5Path(index), publicKey: keypair.publicKey() };
        });
        if (options.json) {
          console.log(JSON.stringify({ words: wordCount, mnemonic, accounts }, null, 2));
          return;
        }
        if (options.revealMnemonic) {
          console.log(`Mnemonic: ${mnemonic}`);
          console.log(
            '⚠️  Anyone with this mnemonic controls all derived accounts. Never share it or commit it.',
          );
        } else {
          console.log('Mnemonic: [hidden]  Pass --reveal-mnemonic to print it.');
        }
        console.log('Accounts:');
        for (const account of accounts) {
          console.log(`  ${account.index}  ${account.path}  ${account.publicKey}`);
        }
      } catch (error) {
        fail(error);
      }
    });

  keys
    .command('list')
    .description('List stored key names and public keys (never decrypts)')
    .option('--json', 'Output the key entries as JSON')
    .action((options: { json?: boolean }): void => {
      try {
        const entries = listKeys(dir());
        if (options.json) {
          console.log(JSON.stringify(entries, null, 2));
        } else if (entries.length === 0) {
          console.log('No keys stored.');
        } else {
          for (const entry of entries) {
            console.log(`${entry.name}  ${entry.publicKey}`);
          }
        }
      } catch (error) {
        fail(error);
      }
    });

  keys
    .command('address <name>')
    .alias('show')
    .description('Show the public key for a stored key (never decrypts)')
    .option('--json', 'Output the key entry as JSON')
    .action((name: string, options: { json?: boolean }): void => {
      try {
        const entry = getKeyEntry(name, dir());
        if (options.json) {
          console.log(JSON.stringify(entry, null, 2));
        } else {
          console.log(entry.publicKey);
        }
      } catch (error) {
        fail(error);
      }
    });

  keys
    .command('rotate-password [name]')
    .description('Re-encrypt stored key(s) with a new passphrase and fresh salt and IV')
    .option('--all', 'Rotate every stored key')
    .option(
      '--old-password-env <envVar>',
      'Read the current passphrase from this environment variable',
    )
    .option('--new-password-env <envVar>', 'Read the new passphrase from this environment variable')
    .option('--json', 'Output the rotated key entries as JSON')
    .action(
      async (
        name: string | undefined,
        options: {
          all?: boolean;
          oldPasswordEnv?: string;
          newPasswordEnv?: string;
          json?: boolean;
        },
      ): Promise<void> => {
        try {
          if (options.all && name !== undefined) {
            throw new KeystoreError('Provide either a key name or --all, not both.');
          }
          if (!options.all && name === undefined) {
            throw new KeystoreError('A key name or --all is required.');
          }
          const oldPassphrase =
            options.oldPasswordEnv !== undefined
              ? fromEnv(options.oldPasswordEnv, 'current passphrase')
              : await prompt('Current passphrase: ');
          let newPassphrase: string;
          if (options.newPasswordEnv !== undefined) {
            newPassphrase = fromEnv(options.newPasswordEnv, 'new passphrase');
          } else {
            newPassphrase = await prompt('New passphrase: ');
            const confirmation = await prompt('Confirm new passphrase: ');
            if (newPassphrase !== confirmation) {
              throw new KeystoreError('New passphrases do not match. Nothing was rotated.');
            }
          }
          if (options.all) {
            const entries = rotateAllKeyPasswords(oldPassphrase, newPassphrase, dir());
            if (options.json) {
              console.log(JSON.stringify(entries, null, 2));
            } else if (entries.length === 0) {
              console.log('No keys stored.');
            } else {
              console.log(`Rotated passwords for ${entries.length} key(s).`);
              for (const entry of entries) {
                console.log(`${entry.name}  ${entry.publicKey}`);
              }
            }
            return;
          }
          const entry = rotateKeyPassword(name as string, oldPassphrase, newPassphrase, dir());
          if (options.json) {
            console.log(JSON.stringify(entry, null, 2));
          } else {
            console.log(`Rotated password for key "${entry.name}".`);
            console.log(`Public key: ${entry.publicKey}`);
          }
        } catch (error) {
          fail(error);
        }
      },
    );

  keys
    .command('sign-message [message]')
    .description('Sign a message with a stored key using SEP-0053')
    .option('--key <name>', 'Stored key name to sign with')
    .option('--file <path>', 'Read the message bytes from a file')
    .option('--password-env <envVar>', 'Read the passphrase from this environment variable')
    .option('--json', 'Output the signature as JSON')
    .action(
      async (
        message: string | undefined,
        options: PasswordOptions & { key?: string; file?: string },
      ): Promise<void> => {
        try {
          if (options.key === undefined) {
            throw new KeystoreError('A key name is required. Pass --key <name>.');
          }
          validateKeyName(options.key);
          const payload = loadMessage(message, options.file);
          const passphrase =
            options.passwordEnv !== undefined
              ? fromEnv(options.passwordEnv, 'passphrase')
              : await prompt('Passphrase: ');
          const secret = decryptSecret(options.key, passphrase, dir());
          const entry = getKeyEntry(options.key, dir());
          const signature = signMessage(secret, payload).toString('base64');
          const messageHash = hashMessage(payload).toString('hex');
          if (options.json) {
            console.log(
              JSON.stringify({ publicKey: entry.publicKey, signature, messageHash }, null, 2),
            );
          } else {
            console.log(`Public key: ${entry.publicKey}`);
            console.log(`Message hash: ${messageHash}`);
            console.log(`Signature: ${signature}`);
          }
        } catch (error) {
          fail(error, options.json);
        }
      },
    );

  keys
    .command('verify-message <publicKey> <messageOrSignature> [signatureBase64]')
    .description('Verify a SEP-0053 signed message')
    .option('--file <path>', 'Read the message bytes from a file')
    .option('--json', 'Output the verification result as JSON')
    .action(
      (
        publicKey: string,
        messageOrSignature: string,
        signatureBase64: string | undefined,
        options: { file?: string; json?: boolean },
      ): void => {
        try {
          let message: string | undefined;
          let signature: string;
          if (options.file !== undefined) {
            if (signatureBase64 !== undefined) {
              throw new KeystoreError(
                'Provide either a message argument or --file <path>, not both.',
              );
            }
            signature = messageOrSignature;
          } else {
            if (signatureBase64 === undefined) {
              throw new KeystoreError(
                'Missing <signatureBase64>. Usage: loom keys verify-message <publicKey> <message> <signatureBase64>',
              );
            }
            message = messageOrSignature;
            signature = signatureBase64;
          }
          const payload = loadMessage(message, options.file);
          const valid = verifyMessage(publicKey, payload, signature);
          if (options.json) {
            console.log(JSON.stringify({ publicKey, valid }, null, 2));
          } else if (valid) {
            console.log(`✅ Signature is valid for ${publicKey}.`);
          } else {
            console.log(`❌ Invalid signature for ${publicKey}.`);
          }
          if (!valid) {
            process.exitCode = 1;
          }
        } catch (error) {
          fail(error, options.json);
        }
      },
    );

  keys
    .command('remove <name>')
    .description('Delete a stored key')
    .option('--json', 'Output the removed key entry as JSON')
    .action((name: string, options: { json?: boolean }): void => {
      try {
        const entry = removeKey(name, dir());
        if (options.json) {
          console.log(JSON.stringify(entry, null, 2));
        } else {
          console.log(`Removed key "${entry.name}" (${entry.publicKey}).`);
        }
      } catch (error) {
        fail(error);
      }
    });

  return keys;
}

export const keysCommand = createKeysCommand();
