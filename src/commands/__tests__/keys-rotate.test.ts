import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import { createKeysCommand } from '../keys.js';
import { addKey, decryptSecret } from '../../keystore/store.js';

const OLD_PASSPHRASE = 'old correct horse battery staple';
const NEW_PASSPHRASE = 'new correct horse battery staple';
const NEXT_PASSPHRASE = 'next correct horse battery staple';

describe('keys rotate-password command', () => {
  let dir: string;
  let keypair: Keypair;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'loom-keys-rotate-cmd-'));
    rmSync(dir, { recursive: true, force: true });
    keypair = Keypair.random();
    addKey('alice', keypair.secret(), OLD_PASSPHRASE, dir);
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

  function errorText(): string {
    return errorSpy.mock.calls.map((call: unknown[]) => call.join(' ')).join('\n');
  }

  function resetOutcome(): void {
    process.exitCode = undefined;
    logSpy.mockClear();
    errorSpy.mockClear();
  }

  it('rotates one key from environment passphrases without leaking secrets', async () => {
    const beforeRaw = readFileSync(join(dir, 'alice.json'), 'utf8');
    await envCommand({ OLD_PASS: OLD_PASSPHRASE, NEW_PASS: NEW_PASSPHRASE }).parseAsync([
      'node',
      'keys',
      'rotate-password',
      'alice',
      '--old-password-env',
      'OLD_PASS',
      '--new-password-env',
      'NEW_PASS',
    ]);

    expect(process.exitCode).toBeUndefined();
    expect(loggedText()).toContain('Rotated password for key "alice".');
    expect(loggedText()).toContain(`Public key: ${keypair.publicKey()}`);
    expect(loggedText()).not.toContain(OLD_PASSPHRASE);
    expect(loggedText()).not.toContain(NEW_PASSPHRASE);
    expect(loggedText()).not.toContain(keypair.secret());
    expect(readFileSync(join(dir, 'alice.json'), 'utf8')).not.toBe(beforeRaw);
    expect(decryptSecret('alice', NEW_PASSPHRASE, dir)).toBe(keypair.secret());
    expect(() => decryptSecret('alice', OLD_PASSPHRASE, dir)).toThrow(/wrong passphrase/);
  });

  it('outputs a single rotated key entry with --json', async () => {
    await envCommand({ OLD_PASS: OLD_PASSPHRASE, NEW_PASS: NEW_PASSPHRASE }).parseAsync([
      'node',
      'keys',
      'rotate-password',
      'alice',
      '--old-password-env',
      'OLD_PASS',
      '--new-password-env',
      'NEW_PASS',
      '--json',
    ]);

    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(loggedText())).toEqual({
      name: 'alice',
      publicKey: keypair.publicKey(),
      createdAt: expect.any(String),
    });
    expect(decryptSecret('alice', NEW_PASSPHRASE, dir)).toBe(keypair.secret());
  });

  it('prompts for the old passphrase and confirms the new one', async () => {
    const answers = [OLD_PASSPHRASE, NEW_PASSPHRASE, NEW_PASSPHRASE];
    const labels: string[] = [];
    const command = createKeysCommand({
      keystoreDir: dir,
      env: {},
      prompt: async (label) => {
        labels.push(label);
        return answers.shift() ?? '';
      },
    });

    await command.parseAsync(['node', 'keys', 'rotate-password', 'alice']);
    expect(process.exitCode).toBeUndefined();
    expect(labels).toEqual([
      'Current passphrase: ',
      'New passphrase: ',
      'Confirm new passphrase: ',
    ]);
    expect(decryptSecret('alice', NEW_PASSPHRASE, dir)).toBe(keypair.secret());
  });

  it('rejects mismatched new passphrase confirmation without rotating', async () => {
    const beforeRaw = readFileSync(join(dir, 'alice.json'), 'utf8');
    const answers = [OLD_PASSPHRASE, NEW_PASSPHRASE, 'different passphrase'];
    const command = createKeysCommand({
      keystoreDir: dir,
      env: {},
      prompt: async () => answers.shift() ?? '',
    });

    await command.parseAsync(['node', 'keys', 'rotate-password', 'alice']);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('New passphrases do not match');
    expect(errorText()).not.toContain(OLD_PASSPHRASE);
    expect(errorText()).not.toContain(NEW_PASSPHRASE);
    expect(readFileSync(join(dir, 'alice.json'), 'utf8')).toBe(beforeRaw);
    expect(decryptSecret('alice', OLD_PASSPHRASE, dir)).toBe(keypair.secret());
  });

  it('rotates all keys in human-readable and JSON modes', async () => {
    const second = Keypair.random();
    addKey('bob', second.secret(), OLD_PASSPHRASE, dir);

    await envCommand({ OLD_PASS: OLD_PASSPHRASE, NEW_PASS: NEW_PASSPHRASE }).parseAsync([
      'node',
      'keys',
      'rotate-password',
      '--all',
      '--old-password-env',
      'OLD_PASS',
      '--new-password-env',
      'NEW_PASS',
    ]);
    expect(process.exitCode).toBeUndefined();
    expect(loggedText()).toContain('Rotated passwords for 2 key(s).');
    expect(loggedText()).toContain(`alice  ${keypair.publicKey()}`);
    expect(loggedText()).toContain(`bob  ${second.publicKey()}`);
    expect(decryptSecret('alice', NEW_PASSPHRASE, dir)).toBe(keypair.secret());
    expect(decryptSecret('bob', NEW_PASSPHRASE, dir)).toBe(second.secret());
    resetOutcome();

    await envCommand({ OLD_PASS: NEW_PASSPHRASE, NEW_PASS: NEXT_PASSPHRASE }).parseAsync([
      'node',
      'keys',
      'rotate-password',
      '--all',
      '--old-password-env',
      'OLD_PASS',
      '--new-password-env',
      'NEW_PASS',
      '--json',
    ]);
    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(loggedText())).toEqual([
      { name: 'alice', publicKey: keypair.publicKey(), createdAt: expect.any(String) },
      { name: 'bob', publicKey: second.publicKey(), createdAt: expect.any(String) },
    ]);
    expect(decryptSecret('alice', NEXT_PASSPHRASE, dir)).toBe(keypair.secret());
    expect(decryptSecret('bob', NEXT_PASSPHRASE, dir)).toBe(second.secret());
  });

  it('reports an empty keystore for --all in text and JSON modes', async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'loom-keys-rotate-empty-'));
    try {
      const env = { OLD_PASS: OLD_PASSPHRASE, NEW_PASS: NEW_PASSPHRASE };
      await createKeysCommand({ keystoreDir: emptyDir, env }).parseAsync([
        'node',
        'keys',
        'rotate-password',
        '--all',
        '--old-password-env',
        'OLD_PASS',
        '--new-password-env',
        'NEW_PASS',
      ]);
      expect(process.exitCode).toBeUndefined();
      expect(loggedText()).toBe('No keys stored.');
      resetOutcome();

      await createKeysCommand({ keystoreDir: emptyDir, env }).parseAsync([
        'node',
        'keys',
        'rotate-password',
        '--all',
        '--old-password-env',
        'OLD_PASS',
        '--new-password-env',
        'NEW_PASS',
        '--json',
      ]);
      expect(process.exitCode).toBeUndefined();
      expect(JSON.parse(loggedText())).toEqual([]);
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it('rejects missing, conflicting and invalid rotation targets and passphrases', async () => {
    const beforeRaw = readFileSync(join(dir, 'alice.json'), 'utf8');
    const env = { OLD_PASS: OLD_PASSPHRASE, NEW_PASS: NEW_PASSPHRASE };

    await envCommand(env).parseAsync([
      'node',
      'keys',
      'rotate-password',
      'alice',
      '--all',
      '--old-password-env',
      'OLD_PASS',
      '--new-password-env',
      'NEW_PASS',
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('Provide either a key name or --all, not both');
    resetOutcome();

    await envCommand(env).parseAsync([
      'node',
      'keys',
      'rotate-password',
      '--old-password-env',
      'OLD_PASS',
      '--new-password-env',
      'NEW_PASS',
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('A key name or --all is required');
    resetOutcome();

    await envCommand(env).parseAsync([
      'node',
      'keys',
      'rotate-password',
      '../escape',
      '--old-password-env',
      'OLD_PASS',
      '--new-password-env',
      'NEW_PASS',
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('Invalid key name');
    resetOutcome();

    await envCommand({ NEW_PASS: NEW_PASSPHRASE }).parseAsync([
      'node',
      'keys',
      'rotate-password',
      'alice',
      '--old-password-env',
      'OLD_PASS',
      '--new-password-env',
      'NEW_PASS',
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('Environment variable OLD_PASS is not set');
    resetOutcome();

    await envCommand({ OLD_PASS: OLD_PASSPHRASE }).parseAsync([
      'node',
      'keys',
      'rotate-password',
      'alice',
      '--old-password-env',
      'OLD_PASS',
      '--new-password-env',
      'NEW_PASS',
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('Environment variable NEW_PASS is not set');
    resetOutcome();

    await envCommand({ OLD_PASS: 'incorrect-secret', NEW_PASS: NEW_PASSPHRASE }).parseAsync([
      'node',
      'keys',
      'rotate-password',
      'alice',
      '--old-password-env',
      'OLD_PASS',
      '--new-password-env',
      'NEW_PASS',
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('wrong passphrase');
    expect(errorText()).not.toContain('incorrect-secret');
    resetOutcome();

    await envCommand(env).parseAsync([
      'node',
      'keys',
      'rotate-password',
      'missing',
      '--old-password-env',
      'OLD_PASS',
      '--new-password-env',
      'NEW_PASS',
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('No key named "missing"');

    expect(readFileSync(join(dir, 'alice.json'), 'utf8')).toBe(beforeRaw);
    expect(decryptSecret('alice', OLD_PASSPHRASE, dir)).toBe(keypair.secret());
  });
});
