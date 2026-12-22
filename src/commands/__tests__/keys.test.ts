import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { Keypair } from '@stellar/stellar-sdk';
import { createKeysCommand, promptHidden, type PromptInput } from '../keys.js';
import { decryptSecret, keyExists } from '../../keystore/store.js';

const PASSPHRASE = 'correct horse battery staple';

describe('keys command', () => {
  let dir: string;
  let keypair: Keypair;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'loom-keys-cmd-'));
    rmSync(dir, { recursive: true, force: true });
    keypair = Keypair.random();
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function envCommand(env: Record<string, string> = {}) {
    return createKeysCommand({ keystoreDir: dir, env });
  }

  function loggedText(): string {
    return logSpy.mock.calls.map((call: unknown[]) => call.join(' ')).join('\n');
  }

  it('adds a key from environment variables and never prints the secret', async () => {
    const command = envCommand({ MY_SECRET: keypair.secret(), MY_PASS: PASSPHRASE });
    await command.parseAsync([
      'node',
      'keys',
      'add',
      'alice',
      '--secret-env',
      'MY_SECRET',
      '--password-env',
      'MY_PASS',
    ]);
    expect(process.exitCode).toBeUndefined();
    expect(loggedText()).toContain('Added key "alice".');
    expect(loggedText()).toContain(keypair.publicKey());
    expect(loggedText()).not.toContain(keypair.secret());
    expect(loggedText()).not.toContain(PASSPHRASE);
    expect(decryptSecret('alice', PASSPHRASE, dir)).toBe(keypair.secret());
  });

  it('adds and generates keys through hidden prompts with confirmation', async () => {
    const answers = [keypair.secret(), PASSPHRASE, PASSPHRASE];
    const labels: string[] = [];
    const command = createKeysCommand({
      keystoreDir: dir,
      env: {},
      prompt: async (label) => {
        labels.push(label);
        return answers.shift() ?? '';
      },
    });
    await command.parseAsync(['node', 'keys', 'add', 'alice']);
    expect(labels).toEqual(['Secret key: ', 'Passphrase: ', 'Confirm passphrase: ']);
    expect(decryptSecret('alice', PASSPHRASE, dir)).toBe(keypair.secret());
    expect(loggedText()).not.toContain(keypair.secret());

    const generateAnswers = [PASSPHRASE, PASSPHRASE];
    const generate = createKeysCommand({
      keystoreDir: dir,
      env: {},
      prompt: async () => generateAnswers.shift() ?? '',
    });
    await generate.parseAsync(['node', 'keys', 'generate', 'fresh', '--json']);
    const entry = JSON.parse(loggedText().slice(loggedText().indexOf('{')));
    expect(entry.name).toBe('fresh');
    expect(Keypair.fromSecret(decryptSecret('fresh', PASSPHRASE, dir)).publicKey()).toBe(
      entry.publicKey,
    );
  });

  it('stores nothing when the passphrase confirmation does not match', async () => {
    const answers = [keypair.secret(), PASSPHRASE, 'something else'];
    const command = createKeysCommand({
      keystoreDir: dir,
      env: {},
      prompt: async () => answers.shift() ?? '',
    });
    await command.parseAsync(['node', 'keys', 'add', 'alice']);
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Passphrases do not match'));
    expect(keyExists('alice', dir)).toBe(false);
  });

  it('generates a key with --password-env and --json', async () => {
    const command = envCommand({ MY_PASS: PASSPHRASE });
    await command.parseAsync([
      'node',
      'keys',
      'generate',
      'fresh',
      '--password-env',
      'MY_PASS',
      '--json',
    ]);
    const entry = JSON.parse(loggedText());
    expect(entry.name).toBe('fresh');
    expect(entry.publicKey).toMatch(/^G[A-Z2-7]{55}$/);
    expect(loggedText()).not.toContain(decryptSecret('fresh', PASSPHRASE, dir));
  });

  it('lists and shows public keys without decrypting, in human and JSON form', async () => {
    const setup = envCommand({ MY_SECRET: keypair.secret(), MY_PASS: PASSPHRASE });
    await setup.parseAsync([
      'node',
      'keys',
      'add',
      'alice',
      '--secret-env',
      'MY_SECRET',
      '--password-env',
      'MY_PASS',
    ]);
    logSpy.mockClear();

    await envCommand().parseAsync(['node', 'keys', 'list']);
    expect(loggedText()).toBe(`alice  ${keypair.publicKey()}`);

    logSpy.mockClear();
    await envCommand().parseAsync(['node', 'keys', 'list', '--json']);
    expect(JSON.parse(loggedText())).toEqual([
      { name: 'alice', publicKey: keypair.publicKey(), createdAt: expect.any(String) },
    ]);

    logSpy.mockClear();
    await envCommand().parseAsync(['node', 'keys', 'address', 'alice']);
    expect(loggedText()).toBe(keypair.publicKey());

    logSpy.mockClear();
    await envCommand().parseAsync(['node', 'keys', 'show', 'alice', '--json']);
    expect(JSON.parse(loggedText()).publicKey).toBe(keypair.publicKey());
    expect(loggedText()).not.toContain(keypair.secret());
  });

  it('reports an empty keystore and removes keys', async () => {
    await envCommand().parseAsync(['node', 'keys', 'list']);
    expect(loggedText()).toBe('No keys stored.');
    logSpy.mockClear();
    await envCommand().parseAsync(['node', 'keys', 'list', '--json']);
    expect(JSON.parse(loggedText())).toEqual([]);

    const setup = envCommand({ MY_PASS: PASSPHRASE });
    await setup.parseAsync(['node', 'keys', 'generate', 'fresh', '--password-env', 'MY_PASS']);
    logSpy.mockClear();
    await envCommand().parseAsync(['node', 'keys', 'remove', 'fresh']);
    expect(loggedText()).toMatch(/^Removed key "fresh" \(G[A-Z2-7]{55}\)\.$/);
    expect(existsSync(join(dir, 'fresh.json'))).toBe(false);

    const setupAgain = envCommand({ MY_PASS: PASSPHRASE });
    await setupAgain.parseAsync(['node', 'keys', 'generate', 'fresh', '--password-env', 'MY_PASS']);
    logSpy.mockClear();
    await envCommand().parseAsync(['node', 'keys', 'remove', 'fresh', '--json']);
    expect(JSON.parse(loggedText()).name).toBe('fresh');
  });

  it('fails cleanly on duplicates, bad names, missing keys and missing env vars', async () => {
    const setup = envCommand({ MY_SECRET: keypair.secret(), MY_PASS: PASSPHRASE });
    const addAlice = [
      'node',
      'keys',
      'add',
      'alice',
      '--secret-env',
      'MY_SECRET',
      '--password-env',
      'MY_PASS',
    ];
    await setup.parseAsync(addAlice);

    await envCommand({ MY_SECRET: keypair.secret(), MY_PASS: PASSPHRASE }).parseAsync(addAlice);
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('already exists'));
    process.exitCode = undefined;

    await envCommand({ MY_PASS: PASSPHRASE }).parseAsync([
      'node',
      'keys',
      'generate',
      '../escape',
      '--password-env',
      'MY_PASS',
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid key name'));
    process.exitCode = undefined;

    await envCommand().parseAsync(['node', 'keys', 'address', 'missing']);
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('No key named "missing"'));
    process.exitCode = undefined;

    await envCommand().parseAsync(['node', 'keys', 'remove', 'missing']);
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;

    await envCommand({}).parseAsync([
      'node',
      'keys',
      'generate',
      'fresh',
      '--password-env',
      'NOT_SET',
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Environment variable NOT_SET is not set'),
    );
    expect(keyExists('fresh', dir)).toBe(false);
    process.exitCode = undefined;

    await envCommand({ MY_PASS: PASSPHRASE }).parseAsync([
      'node',
      'keys',
      'add',
      'bob',
      '--secret-env',
      'NOT_SET',
      '--password-env',
      'MY_PASS',
    ]);
    expect(process.exitCode).toBe(1);
    expect(keyExists('bob', dir)).toBe(false);
  });

  it('rejects an invalid secret without echoing it', async () => {
    const command = envCommand({ MY_SECRET: 'not-a-real-secret', MY_PASS: PASSPHRASE });
    await command.parseAsync([
      'node',
      'keys',
      'add',
      'alice',
      '--secret-env',
      'MY_SECRET',
      '--password-env',
      'MY_PASS',
    ]);
    expect(process.exitCode).toBe(1);
    const errors = errorSpy.mock.calls.map((call: unknown[]) => call.join(' ')).join('\n');
    expect(errors).toContain('not a valid Stellar secret seed');
    expect(errors).not.toContain('not-a-real-secret');
    expect(keyExists('alice', dir)).toBe(false);
  });
});

describe('promptHidden', () => {
  it('reads piped stdin line by line', async () => {
    const stream = new PassThrough();
    const input = stream as PromptInput;
    const written: string[] = [];
    const output = { write: (chunk: string) => written.push(chunk) };
    const first = promptHidden('Secret key: ', input, output);
    const second = promptHidden('Passphrase: ', input, output);
    stream.end('first-line\nsecond-line\n');
    await expect(first).resolves.toBe('first-line');
    await expect(second).resolves.toBe('second-line');
    expect(written).toEqual(['Secret key: ', 'Passphrase: ']);
  });

  it('fails when piped stdin runs out of lines', async () => {
    const stream = new PassThrough();
    const input = stream as PromptInput;
    const output = { write: () => true };
    const pending = promptHidden('Passphrase: ', input, output);
    stream.end('');
    await expect(pending).rejects.toThrow(/No input received on stdin/);
  });

  it('reads a TTY in raw mode without echoing, handling backspace', async () => {
    const stream = new PassThrough();
    const input = stream as PromptInput;
    input.isTTY = true;
    const rawModes: boolean[] = [];
    input.setRawMode = (mode: boolean) => rawModes.push(mode);
    const written: string[] = [];
    const output = { write: (chunk: string) => written.push(chunk) };
    const pending = promptHidden('Passphrase: ', input, output);
    stream.write('hunter2x\u007f');
    stream.write('\r');
    await expect(pending).resolves.toBe('hunter2');
    expect(written).toEqual(['Passphrase: ', '\n']);
    expect(rawModes).toEqual([true, false]);
  });

  it('cancels on Ctrl-C and restores the terminal', async () => {
    const stream = new PassThrough();
    const input = stream as PromptInput;
    input.isTTY = true;
    const rawModes: boolean[] = [];
    input.setRawMode = (mode: boolean) => rawModes.push(mode);
    const output = { write: () => true };
    const pending = promptHidden('Passphrase: ', input, output);
    stream.write('abc\u0003');
    await expect(pending).rejects.toThrow(/Cancelled/);
    expect(rawModes).toEqual([true, false]);
  });
});
