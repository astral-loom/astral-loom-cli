import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import { createKeysCommand } from '../keys.js';
import { addKey, decryptSecret, keyExists } from '../../keystore/store.js';
import { deriveSep5Keypair } from '../../keystore/hd.js';

const PASSPHRASE = 'correct horse battery staple';
const TEST1_MNEMONIC = 'illness spike retreat truth genius clock brain pass fit cave bargain toe';
const TEST1_PUBLIC_KEYS = [
  'GDRXE2BQUC3AZNPVFSCEZ76NJ3WWL25FYFK6RGZGIEKWE4SOOHSUJUJ6',
  'GBAW5XGWORWVFE2XTJYDTLDHXTY2Q2MO73HYCGB3XMFMQ562Q2W2GJQX',
  'GAY5PRAHJ2HIYBYCLZXTHID6SPVELOOYH2LBPH3LD4RUMXUW3DOYTLXW',
];
const TEST4_MNEMONIC =
  'cable spray genius state float twenty onion head street palace net private method loan turn phrase state blanket interest dry amazing dress blast tube';
const TEST4_PASSPHRASE = 'p4ssphr4se';
const TEST4_PUBLIC_KEY_2 = 'GCLAQF5H5LGJ2A6ACOMNEHSWYDJ3VKVBUBHDWFGRBEPAVZ56L4D7JJID';

describe('keys import-mnemonic command', () => {
  let dir: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'loom-keys-mnemonic-'));
    rmSync(dir, { recursive: true, force: true });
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

  it('imports the default index 0 key from --mnemonic-env without exposing secrets', async () => {
    const env = {
      MNEMONIC: TEST1_MNEMONIC,
      KEY_PASS: PASSPHRASE,
    };
    await envCommand(env).parseAsync([
      'node',
      'keys',
      'import-mnemonic',
      'alice',
      '--mnemonic-env',
      'MNEMONIC',
      '--password-env',
      'KEY_PASS',
    ]);

    expect(process.exitCode).toBeUndefined();
    expect(loggedText()).toContain('Imported key "alice".');
    expect(loggedText()).toContain(TEST1_PUBLIC_KEYS[0]);
    expect(loggedText()).not.toContain(TEST1_MNEMONIC);
    expect(loggedText()).not.toContain('illness');
    expect(loggedText()).not.toContain(PASSPHRASE);
    const storedSecret = decryptSecret('alice', PASSPHRASE, dir);
    expect(Keypair.fromSecret(storedSecret).publicKey()).toBe(TEST1_PUBLIC_KEYS[0]);
    expect(loggedText()).not.toContain(storedSecret);
  });

  it('supports --index, BIP-39 passphrases and --json output', async () => {
    await envCommand({
      MNEMONIC: TEST4_MNEMONIC,
      MNEMONIC_PASS: TEST4_PASSPHRASE,
      KEY_PASS: PASSPHRASE,
    }).parseAsync([
      'node',
      'keys',
      'import-mnemonic',
      'vault',
      '--index',
      '2',
      '--mnemonic-env',
      'MNEMONIC',
      '--passphrase-env',
      'MNEMONIC_PASS',
      '--password-env',
      'KEY_PASS',
      '--json',
    ]);

    expect(process.exitCode).toBeUndefined();
    const entry = JSON.parse(loggedText());
    expect(entry).toEqual({
      name: 'vault',
      publicKey: TEST4_PUBLIC_KEY_2,
      createdAt: expect.any(String),
    });
    expect(decryptSecret('vault', PASSPHRASE, dir)).toBe(
      deriveSep5Keypair(TEST4_MNEMONIC, 2, TEST4_PASSPHRASE).secret(),
    );
    expect(loggedText()).not.toContain(TEST4_MNEMONIC);
    expect(loggedText()).not.toContain(TEST4_PASSPHRASE);
  });

  it('reads the mnemonic and password securely from hidden prompts', async () => {
    const answers = [TEST1_MNEMONIC, PASSPHRASE, PASSPHRASE];
    const labels: string[] = [];
    const command = createKeysCommand({
      keystoreDir: dir,
      env: {},
      prompt: async (label) => {
        labels.push(label);
        return answers.shift() ?? '';
      },
    });
    await command.parseAsync(['node', 'keys', 'import-mnemonic', 'prompted', '--index', '1']);

    expect(process.exitCode).toBeUndefined();
    expect(labels).toEqual(['Mnemonic: ', 'Passphrase: ', 'Confirm passphrase: ']);
    expect(Keypair.fromSecret(decryptSecret('prompted', PASSPHRASE, dir)).publicKey()).toBe(
      TEST1_PUBLIC_KEYS[1],
    );
    expect(loggedText()).not.toContain(TEST1_MNEMONIC);
    expect(loggedText()).not.toContain(PASSPHRASE);
  });

  it('prints only derived public keys for indices 0..N in --dry-run mode', async () => {
    await envCommand({ MNEMONIC: TEST1_MNEMONIC }).parseAsync([
      'node',
      'keys',
      'import-mnemonic',
      'preview',
      '--mnemonic-env',
      'MNEMONIC',
      '--index',
      '2',
      '--dry-run',
    ]);

    expect(process.exitCode).toBeUndefined();
    expect(loggedText().split('\n')).toEqual(TEST1_PUBLIC_KEYS);
    expect(loggedText()).not.toContain(TEST1_MNEMONIC);
    expect(loggedText()).not.toContain('SBGWSG6BTNCKCOB3DIFBGCVMUPQFYPA2G4O34RMTB343OYPXU5DJDVMN');
    expect(existsSync(dir)).toBe(false);
    expect(keyExists('preview', dir)).toBe(false);
  });

  it('supports --dry-run with JSON and BIP-39 passphrases without saving', async () => {
    await envCommand({
      MNEMONIC: TEST4_MNEMONIC,
      MNEMONIC_PASS: TEST4_PASSPHRASE,
    }).parseAsync([
      'node',
      'keys',
      'import-mnemonic',
      'preview',
      '--mnemonic-env',
      'MNEMONIC',
      '--passphrase-env',
      'MNEMONIC_PASS',
      '--index',
      '2',
      '--dry-run',
      '--json',
    ]);

    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(loggedText())).toEqual([
      { index: 0, publicKey: 'GDAHPZ2NSYIIHZXM56Y36SBVTV5QKFIZGYMMBHOU53ETUSWTP62B63EQ' },
      { index: 1, publicKey: 'GDY47CJARRHHL66JH3RJURDYXAMIQ5DMXZLP3TDAUJ6IN2GUOFX4OJOC' },
      { index: 2, publicKey: TEST4_PUBLIC_KEY_2 },
    ]);
    expect(keyExists('preview', dir)).toBe(false);
  });

  it('rejects invalid checksums, malformed passphrases and invalid indices', async () => {
    const badChecksum = TEST1_MNEMONIC.replace(/toe$/, 'zoo');
    await envCommand({ MNEMONIC: badChecksum, KEY_PASS: PASSPHRASE }).parseAsync([
      'node',
      'keys',
      'import-mnemonic',
      'alice',
      '--mnemonic-env',
      'MNEMONIC',
      '--password-env',
      'KEY_PASS',
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('Invalid mnemonic checksum');
    expect(errorText()).not.toContain('illness');
    expect(errorText()).not.toContain(badChecksum);
    expect(keyExists('alice', dir)).toBe(false);
    resetOutcome();

    await envCommand({
      MNEMONIC: TEST1_MNEMONIC,
      BAD_PASS: 'bad\tpassphrase',
      KEY_PASS: PASSPHRASE,
    }).parseAsync([
      'node',
      'keys',
      'import-mnemonic',
      'alice',
      '--mnemonic-env',
      'MNEMONIC',
      '--passphrase-env',
      'BAD_PASS',
      '--password-env',
      'KEY_PASS',
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('Malformed BIP-39 passphrase');
    expect(errorText()).not.toContain('bad');
    expect(errorText()).not.toContain(TEST1_MNEMONIC);
    expect(keyExists('alice', dir)).toBe(false);
    resetOutcome();

    for (const badIndex of ['-1', '1.5', '2147483648', 'abc']) {
      await envCommand({ MNEMONIC: TEST1_MNEMONIC }).parseAsync([
        'node',
        'keys',
        'import-mnemonic',
        'alice',
        '--mnemonic-env',
        'MNEMONIC',
        '--index',
        badIndex,
        '--dry-run',
      ]);
      expect(process.exitCode).toBe(1);
      expect(errorText()).toContain('Invalid --index');
      expect(errorText()).not.toContain(TEST1_MNEMONIC);
      resetOutcome();
    }
  });

  it('rejects missing environment variables, bad names and duplicates without overwriting', async () => {
    await envCommand({}).parseAsync([
      'node',
      'keys',
      'import-mnemonic',
      'alice',
      '--mnemonic-env',
      'MISSING_MNEMONIC',
      '--password-env',
      'KEY_PASS',
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('Environment variable MISSING_MNEMONIC is not set');
    resetOutcome();

    await envCommand({ MNEMONIC: TEST1_MNEMONIC }).parseAsync([
      'node',
      'keys',
      'import-mnemonic',
      'alice',
      '--mnemonic-env',
      'MNEMONIC',
      '--password-env',
      'MISSING_PASS',
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('Environment variable MISSING_PASS is not set');
    resetOutcome();

    await envCommand({ MNEMONIC: TEST1_MNEMONIC, KEY_PASS: PASSPHRASE }).parseAsync([
      'node',
      'keys',
      'import-mnemonic',
      'alice',
      '--mnemonic-env',
      'MNEMONIC',
      '--passphrase-env',
      'MISSING_BIP39_PASS',
      '--password-env',
      'KEY_PASS',
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('Environment variable MISSING_BIP39_PASS is not set');
    resetOutcome();

    await envCommand({ MNEMONIC: TEST1_MNEMONIC, KEY_PASS: PASSPHRASE }).parseAsync([
      'node',
      'keys',
      'import-mnemonic',
      '../escape',
      '--mnemonic-env',
      'MNEMONIC',
      '--password-env',
      'KEY_PASS',
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('Invalid key name');
    resetOutcome();

    const original = Keypair.random();
    addKey('alice', original.secret(), PASSPHRASE, dir);
    await envCommand({ MNEMONIC: TEST1_MNEMONIC, KEY_PASS: PASSPHRASE }).parseAsync([
      'node',
      'keys',
      'import-mnemonic',
      'alice',
      '--mnemonic-env',
      'MNEMONIC',
      '--password-env',
      'KEY_PASS',
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('already exists');
    expect(decryptSecret('alice', PASSPHRASE, dir)).toBe(original.secret());
  });

  it('stores nothing when interactive password confirmation does not match', async () => {
    const answers = [TEST1_MNEMONIC, PASSPHRASE, 'different passphrase'];
    const command = createKeysCommand({
      keystoreDir: dir,
      env: {},
      prompt: async () => answers.shift() ?? '',
    });
    await command.parseAsync(['node', 'keys', 'import-mnemonic', 'alice']);
    expect(process.exitCode).toBe(1);
    expect(errorText()).toContain('Passphrases do not match');
    expect(errorText()).not.toContain(TEST1_MNEMONIC);
    expect(keyExists('alice', dir)).toBe(false);
  });
});
