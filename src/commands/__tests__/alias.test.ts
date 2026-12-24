import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, unlinkSync } from 'fs';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { ALIASES_PATH } from '../../config/aliases.js';
import { aliasCommand } from '../alias.js';
import { accountCommand } from '../account.js';
import { parseCliScValArg } from '../../soroban/scval-parser.js';

const VALID_G = Keypair.random().publicKey();
const VALID_C = StrKey.encodeContract(Buffer.alloc(32, 9));

describe('loom alias command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let savedAliases: string | null = null;

  beforeEach(async () => {
    const fs = await import('fs');
    if (existsSync(ALIASES_PATH)) {
      savedAliases = fs.readFileSync(ALIASES_PATH, 'utf-8');
      unlinkSync(ALIASES_PATH);
    }
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.exitCode = undefined;
  });

  afterEach(async () => {
    const fs = await import('fs');
    vi.restoreAllMocks();
    process.exitCode = undefined;
    if (savedAliases !== null) {
      fs.writeFileSync(ALIASES_PATH, savedAliases, { mode: 0o600 });
      savedAliases = null;
    } else if (existsSync(ALIASES_PATH)) {
      unlinkSync(ALIASES_PATH);
    }
  });

  it('sets, gets, lists, and removes aliases in human and JSON modes', async () => {
    await aliasCommand.parseAsync(['node', 'alias', 'list']);
    expect(logSpy).toHaveBeenCalledWith('No aliases saved.');

    await aliasCommand.parseAsync(['node', 'alias', 'set', 'treasury', VALID_G]);
    expect(logSpy).toHaveBeenCalledWith(`Saved alias @treasury (global) = ${VALID_G}`);

    await aliasCommand.parseAsync([
      'node',
      'alias',
      'set',
      'usdc',
      VALID_C,
      '--network',
      'testnet',
      '--json',
    ]);
    expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]))).toEqual({
      name: 'usdc',
      address: VALID_C,
      scope: 'testnet',
    });

    await aliasCommand.parseAsync(['node', 'alias', 'get', 'treasury']);
    expect(logSpy).toHaveBeenCalledWith(VALID_G);

    await aliasCommand.parseAsync(['node', 'alias', 'get', 'usdc', '-n', 'testnet', '--json']);
    expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]))).toEqual({
      name: 'usdc',
      address: VALID_C,
      scope: 'testnet',
    });

    await aliasCommand.parseAsync(['node', 'alias', 'list']);
    expect(String(logSpy.mock.calls.at(-1)?.[0])).toContain('@treasury');

    await aliasCommand.parseAsync(['node', 'alias', 'list', '--json']);
    expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]))).toHaveLength(2);

    // Works transparently via account resolve & soroban-invoke parseCliScValArg
    await accountCommand.parseAsync(['node', 'account', 'resolve', '@treasury']);
    expect(logSpy).toHaveBeenCalledWith(VALID_G);

    await accountCommand.parseAsync([
      'node',
      'account',
      'resolve',
      '@usdc',
      '-n',
      'testnet',
      '--json',
    ]);
    expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]))).toEqual({
      input: '@usdc',
      address: VALID_C,
    });

    expect(parseCliScValArg('@treasury', 'testnet').type).toBe('scvAddress');
    expect(parseCliScValArg('address:@usdc', 'testnet').type).toBe('scvAddress');

    await aliasCommand.parseAsync(['node', 'alias', 'remove', 'treasury']);
    expect(logSpy).toHaveBeenCalledWith('Removed alias @treasury.');

    await aliasCommand.parseAsync(['node', 'alias', 'remove', 'usdc', '-n', 'testnet', '--json']);
    expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]))).toEqual({
      removed: true,
      name: 'usdc',
      scope: 'testnet',
    });
  });

  it('handles invalid inputs and missing aliases with exitCode = 1', async () => {
    await aliasCommand.parseAsync(['node', 'alias', 'set', 'bad!', 'invalid']);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await aliasCommand.parseAsync(['node', 'alias', 'set', 'bad!', 'invalid', '--json']);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(errorSpy.mock.calls.at(-1)?.[0])).error).toContain('Invalid');

    process.exitCode = undefined;
    await aliasCommand.parseAsync(['node', 'alias', 'get', 'nope']);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await aliasCommand.parseAsync(['node', 'alias', 'get', 'nope', '--json']);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await aliasCommand.parseAsync(['node', 'alias', 'get', 'nope', '-n', 'bogus']);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await aliasCommand.parseAsync(['node', 'alias', 'list', '-n', 'bogus', '--json']);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await aliasCommand.parseAsync(['node', 'alias', 'remove', 'nope']);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await aliasCommand.parseAsync(['node', 'alias', 'remove', 'nope', '--json']);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await aliasCommand.parseAsync(['node', 'alias', 'remove', 'nope', '-n', 'bogus']);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await accountCommand.parseAsync(['node', 'account', 'resolve', '@missing']);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await accountCommand.parseAsync(['node', 'account', 'resolve', '@missing', '--json']);
    expect(process.exitCode).toBe(1);
  });
});
