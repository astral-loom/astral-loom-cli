import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StrKey } from '@stellar/stellar-sdk';
import { createKeysCommand } from '../keys.js';
import { deriveSep5Keypair, validateMnemonic } from '../../keystore/hd.js';

interface AccountLine {
  index: number;
  path: string;
  publicKey: string;
}

describe('keys generate-hd command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  function loggedText(): string {
    return logSpy.mock.calls.map((call: unknown[]) => call.join(' ')).join('\n');
  }

  function errorText(): string {
    return errorSpy.mock.calls.map((call: unknown[]) => call.join(' ')).join('\n');
  }

  async function run(args: string[]): Promise<void> {
    await createKeysCommand({ env: {} }).parseAsync(['node', 'keys', 'generate-hd', ...args]);
  }

  function extractMnemonic(text: string): string {
    const line = text.split('\n').find((entry) => entry.startsWith('Mnemonic: '));
    return line?.slice('Mnemonic: '.length) ?? '';
  }

  function parseAccounts(text: string): AccountLine[] {
    const accounts: AccountLine[] = [];
    for (const line of text.split('\n')) {
      const match = /^ {2}(\d+) {2}(m\/44'\/148'\/\d+') {2}(G[A-Z2-7]{55})$/.exec(line);
      if (match) {
        accounts.push({
          index: Number(match[1]),
          path: match[2],
          publicKey: match[3],
        });
      }
    }
    return accounts;
  }

  it('masks the mnemonic by default and previews account 0', async () => {
    await run([]);

    expect(process.exitCode).toBeUndefined();
    const text = loggedText();
    expect(text).toContain('Mnemonic: [hidden]  Pass --reveal-mnemonic to print it.');
    expect(text).toContain('Accounts:');
    const accounts = parseAccounts(text);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toEqual({
      index: 0,
      path: "m/44'/148'/0'",
      publicKey: expect.any(String),
    });
    expect(StrKey.isValidEd25519PublicKey(accounts[0].publicKey)).toBe(true);
    expect(logSpy).toHaveBeenCalledTimes(3);
  });

  it('reveals a checksum-valid mnemonic with a security warning and matching keys', async () => {
    await run(['--reveal-mnemonic']);

    expect(process.exitCode).toBeUndefined();
    const text = loggedText();
    const mnemonic = extractMnemonic(text);
    expect(mnemonic.split(' ')).toHaveLength(12);
    expect(validateMnemonic(mnemonic)).toBe(true);
    expect(text).not.toContain('[hidden]');
    expect(text).toContain(
      '⚠️  Anyone with this mnemonic controls all derived accounts. Never share it or commit it.',
    );
    const accounts = parseAccounts(text);
    expect(accounts).toHaveLength(1);
    expect(accounts[0].publicKey).toBe(deriveSep5Keypair(mnemonic, 0).publicKey());
  });

  it('supports 24-word phrases and multiple SEP-0005 account previews', async () => {
    await run(['--words', '24', '--accounts', '3', '--reveal-mnemonic']);

    expect(process.exitCode).toBeUndefined();
    const text = loggedText();
    const mnemonic = extractMnemonic(text);
    expect(mnemonic.split(' ')).toHaveLength(24);
    expect(validateMnemonic(mnemonic)).toBe(true);
    const accounts = parseAccounts(text);
    expect(accounts).toHaveLength(3);
    for (let index = 0; index < accounts.length; index += 1) {
      expect(accounts[index].index).toBe(index);
      expect(accounts[index].path).toBe(`m/44'/148'/${index}'`);
      expect(accounts[index].publicKey).toBe(deriveSep5Keypair(mnemonic, index).publicKey());
      expect(StrKey.isValidEd25519PublicKey(accounts[index].publicKey)).toBe(true);
    }
  });

  it('emits canonical deterministic JSON with the mnemonic and derived accounts', async () => {
    await run(['--words', '24', '--accounts', '3', '--json']);

    expect(process.exitCode).toBeUndefined();
    const text = loggedText();
    const parsed = JSON.parse(text) as {
      words: number;
      mnemonic: string;
      accounts: AccountLine[];
    };
    expect(Object.keys(parsed)).toEqual(['words', 'mnemonic', 'accounts']);
    expect(parsed.words).toBe(24);
    expect(parsed.mnemonic.split(' ')).toHaveLength(24);
    expect(validateMnemonic(parsed.mnemonic)).toBe(true);
    expect(parsed.accounts).toEqual(
      [0, 1, 2].map((index) => ({
        index,
        path: `m/44'/148'/${index}'`,
        publicKey: deriveSep5Keypair(parsed.mnemonic, index).publicKey(),
      })),
    );
    expect(text).toBe(JSON.stringify(parsed, null, 2));
    expect(text).not.toContain('[hidden]');
  });

  it('defaults JSON output to a 12-word phrase and one account', async () => {
    await run(['--json']);

    expect(process.exitCode).toBeUndefined();
    const parsed = JSON.parse(loggedText()) as {
      words: number;
      mnemonic: string;
      accounts: AccountLine[];
    };
    expect(parsed.words).toBe(12);
    expect(parsed.mnemonic.split(' ')).toHaveLength(12);
    expect(validateMnemonic(parsed.mnemonic)).toBe(true);
    expect(parsed.accounts).toHaveLength(1);
    expect(parsed.accounts[0].path).toBe("m/44'/148'/0'");
  });

  it('rejects invalid word and account counts without generating output', async () => {
    const cases: Array<[string[], RegExp]> = [
      [['--words', '15'], /Invalid --words/],
      [['--words', 'abc'], /Invalid --words/],
      [['--accounts', '0'], /Invalid --accounts/],
      [['--accounts', '-1'], /Invalid --accounts/],
      [['--accounts', '2.5'], /Invalid --accounts/],
      [['--accounts', 'abc'], /Invalid --accounts/],
      [['--accounts', '1001'], /Invalid --accounts/],
    ];
    for (const [args, expected] of cases) {
      process.exitCode = undefined;
      logSpy.mockClear();
      errorSpy.mockClear();
      await run(args);
      expect(process.exitCode).toBe(1);
      expect(errorText()).toMatch(expected);
      expect(logSpy).not.toHaveBeenCalled();
    }
  });
});
