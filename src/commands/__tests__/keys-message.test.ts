import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import { createKeysCommand } from '../keys.js';
import { addKey } from '../../keystore/store.js';
import { hashMessage, signMessage, verifyMessage } from '../../keystore/sep53.js';

const PASSPHRASE = 'correct horse battery staple';

describe('keys sign-message and verify-message', () => {
  let dir: string;
  let keypair: Keypair;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'loom-keys-message-'));
    keypair = Keypair.random();
    addKey('alice', keypair.secret(), PASSPHRASE, dir);
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function command(env: Record<string, string> = {}) {
    return createKeysCommand({ keystoreDir: dir, env });
  }

  function loggedText(): string {
    return logSpy.mock.calls.map((call: unknown[]) => call.join(' ')).join('\n');
  }

  function errorText(): string {
    return errorSpy.mock.calls.map((call: unknown[]) => call.join(' ')).join('\n');
  }

  function lastJson(): Record<string, unknown> {
    return JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
  }

  function signArgs(message: string, extra: string[] = []) {
    return [
      'node',
      'keys',
      'sign-message',
      message,
      '--key',
      'alice',
      '--password-env',
      'MY_PASS',
      ...extra,
    ];
  }

  it('signs a UTF-8 message with a stored key and outputs human-readable fields', async () => {
    await command({ MY_PASS: PASSPHRASE }).parseAsync(signArgs('Hello, 世界!'));
    expect(process.exitCode).toBeUndefined();
    const signature = signMessage(keypair.secret(), 'Hello, 世界!').toString('base64');
    expect(loggedText()).toContain(`Public key: ${keypair.publicKey()}`);
    expect(loggedText()).toContain(`Message hash: ${hashMessage('Hello, 世界!').toString('hex')}`);
    expect(loggedText()).toContain(`Signature: ${signature}`);
    expect(verifyMessage(keypair.publicKey(), 'Hello, 世界!', signature)).toBe(true);
  });

  it('signs with --json output and matches SEP-0053 hashing', async () => {
    await command({ MY_PASS: PASSPHRASE }).parseAsync(signArgs('hello', ['--json']));
    expect(process.exitCode).toBeUndefined();
    const result = lastJson();
    const expected = signMessage(keypair.secret(), 'hello').toString('base64');
    expect(result).toEqual({
      publicKey: keypair.publicKey(),
      signature: expected,
      messageHash: hashMessage('hello').toString('hex'),
    });
    expect(verifyMessage(keypair.publicKey(), 'hello', expected)).toBe(true);
  });

  it('prompts once for the passphrase when --password-env is omitted', async () => {
    const labels: string[] = [];
    const commandWithPrompt = createKeysCommand({
      keystoreDir: dir,
      env: {},
      prompt: async (label) => {
        labels.push(label);
        return PASSPHRASE;
      },
    });
    await commandWithPrompt.parseAsync([
      'node',
      'keys',
      'sign-message',
      'prompted message',
      '--key',
      'alice',
      '--json',
    ]);
    expect(labels).toEqual(['Passphrase: ']);
    expect(process.exitCode).toBeUndefined();
    expect(lastJson().publicKey).toBe(keypair.publicKey());
  });

  it('signs and verifies binary and multi-line file payloads without altering bytes', async () => {
    const binaryPath = join(dir, 'message.bin');
    const binary = Buffer.from([0x00, 0xff, 0x0a, 0x0d, 0x80, 0x41, 0x42]);
    writeFileSync(binaryPath, binary);

    await command({ MY_PASS: PASSPHRASE }).parseAsync([
      'node',
      'keys',
      'sign-message',
      '--key',
      'alice',
      '--password-env',
      'MY_PASS',
      '--file',
      binaryPath,
      '--json',
    ]);
    expect(process.exitCode).toBeUndefined();
    const signature = String(lastJson().signature);
    expect(verifyMessage(keypair.publicKey(), binary, signature)).toBe(true);
    expect(verifyMessage(keypair.publicKey(), binary.toString('utf8'), signature)).toBe(false);

    const textPath = join(dir, 'message.txt');
    const text = 'line one\r\nline two\nこんにちは\n';
    writeFileSync(textPath, text, 'utf8');
    logSpy.mockClear();
    await command({ MY_PASS: PASSPHRASE }).parseAsync([
      'node',
      'keys',
      'sign-message',
      '--key',
      'alice',
      '--password-env',
      'MY_PASS',
      '--file',
      textPath,
      '--json',
    ]);
    const textSignature = String(lastJson().signature);
    expect(verifyMessage(keypair.publicKey(), text, textSignature)).toBe(true);

    logSpy.mockClear();
    await command().parseAsync([
      'node',
      'keys',
      'verify-message',
      keypair.publicKey(),
      '--file',
      binaryPath,
      signature,
      '--json',
    ]);
    expect(process.exitCode).toBeUndefined();
    expect(lastJson()).toEqual({ publicKey: keypair.publicKey(), valid: true });

    logSpy.mockClear();
    await command().parseAsync([
      'node',
      'keys',
      'verify-message',
      keypair.publicKey(),
      '--file',
      textPath,
      textSignature,
    ]);
    expect(process.exitCode).toBeUndefined();
    expect(loggedText()).toContain(`Signature is valid for ${keypair.publicKey()}`);
  });

  it('verifies valid positional signatures with exit code 0 and JSON output', async () => {
    const signature = signMessage(keypair.secret(), 'hello').toString('base64');
    await command().parseAsync([
      'node',
      'keys',
      'verify-message',
      keypair.publicKey(),
      'hello',
      signature,
    ]);
    expect(process.exitCode).toBeUndefined();
    expect(loggedText()).toContain(`Signature is valid for ${keypair.publicKey()}`);

    logSpy.mockClear();
    await command().parseAsync([
      'node',
      'keys',
      'verify-message',
      keypair.publicKey(),
      'hello',
      signature,
      '--json',
    ]);
    expect(process.exitCode).toBeUndefined();
    expect(lastJson()).toEqual({ publicKey: keypair.publicKey(), valid: true });
  });

  it('exits with code 1 for a validly encoded signature over a different message', async () => {
    const signature = signMessage(keypair.secret(), 'hello').toString('base64');
    await command().parseAsync([
      'node',
      'keys',
      'verify-message',
      keypair.publicKey(),
      'tampered',
      signature,
    ]);
    expect(process.exitCode).toBe(1);
    expect(loggedText()).toContain(`Invalid signature for ${keypair.publicKey()}`);
    expect(errorSpy).not.toHaveBeenCalled();

    process.exitCode = undefined;
    logSpy.mockClear();
    await command().parseAsync([
      'node',
      'keys',
      'verify-message',
      keypair.publicKey(),
      'tampered',
      signature,
      '--json',
    ]);
    expect(process.exitCode).toBe(1);
    expect(lastJson()).toEqual({ publicKey: keypair.publicKey(), valid: false });
  });

  it('rejects missing, conflicting and unreadable message inputs cleanly', async () => {
    await command({ MY_PASS: PASSPHRASE }).parseAsync([
      'node',
      'keys',
      'sign-message',
      '--key',
      'alice',
      '--password-env',
      'MY_PASS',
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('A message is required');

    process.exitCode = undefined;
    errorSpy.mockClear();
    await command({ MY_PASS: PASSPHRASE }).parseAsync([
      'node',
      'keys',
      'sign-message',
      'hello',
      '--key',
      'alice',
      '--password-env',
      'MY_PASS',
      '--file',
      join(dir, 'unused.txt'),
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('Provide either a message argument or --file');
    expect(errorText()).not.toContain('unused.txt');

    process.exitCode = undefined;
    errorSpy.mockClear();
    await command({ MY_PASS: PASSPHRASE }).parseAsync([
      'node',
      'keys',
      'sign-message',
      '--key',
      'alice',
      '--password-env',
      'MY_PASS',
      '--file',
      join(dir, 'missing.bin'),
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('Could not read message file');

    process.exitCode = undefined;
    errorSpy.mockClear();
    await command({ MY_PASS: PASSPHRASE }).parseAsync([
      'node',
      'keys',
      'sign-message',
      '--file',
      join(dir, 'missing.bin'),
      '--json',
    ]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(errorSpy.mock.calls.at(-1)?.[0])).error).toContain(
      'A key name is required',
    );
  });

  it('rejects invalid key names, missing passphrases and wrong passphrases', async () => {
    await command({ MY_PASS: PASSPHRASE }).parseAsync([
      'node',
      'keys',
      'sign-message',
      'hello',
      '--key',
      '../escape',
      '--password-env',
      'MY_PASS',
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('Invalid key name');

    process.exitCode = undefined;
    errorSpy.mockClear();
    await command({}).parseAsync([
      'node',
      'keys',
      'sign-message',
      'hello',
      '--key',
      'alice',
      '--password-env',
      'NOT_SET',
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('Environment variable NOT_SET is not set');

    process.exitCode = undefined;
    errorSpy.mockClear();
    await command({ MY_PASS: 'wrong' }).parseAsync(signArgs('hello'));
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('wrong passphrase');
    expect(errorText()).not.toContain(keypair.secret());
  });

  it('rejects malformed verify inputs and reports JSON errors', async () => {
    const signature = signMessage(keypair.secret(), 'hello').toString('base64');

    await command().parseAsync([
      'node',
      'keys',
      'verify-message',
      'not-a-public-key',
      'hello',
      signature,
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('Invalid Stellar public key');

    process.exitCode = undefined;
    errorSpy.mockClear();
    await command().parseAsync([
      'node',
      'keys',
      'verify-message',
      keypair.publicKey(),
      'hello',
      'not base64!',
      '--json',
    ]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(errorSpy.mock.calls.at(-1)?.[0])).error).toContain('not valid base64');

    process.exitCode = undefined;
    errorSpy.mockClear();
    await command().parseAsync(['node', 'keys', 'verify-message', keypair.publicKey(), 'hello']);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('Missing <signatureBase64>');

    process.exitCode = undefined;
    errorSpy.mockClear();
    await command().parseAsync([
      'node',
      'keys',
      'verify-message',
      keypair.publicKey(),
      'hello',
      signature,
      '--file',
      join(dir, 'message.txt'),
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('Provide either a message argument or --file');

    process.exitCode = undefined;
    errorSpy.mockClear();
    await command().parseAsync([
      'node',
      'keys',
      'verify-message',
      keypair.publicKey(),
      '--file',
      join(dir, 'missing.bin'),
      signature,
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('Could not read message file');
  });
});
