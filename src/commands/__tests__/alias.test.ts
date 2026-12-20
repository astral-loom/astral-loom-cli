import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import {
  getAlias,
  isValidAliasName,
  isValidStellarAddress,
  listAliases,
  readAliasStore,
  removeAlias,
  resolveAddressOrAlias,
  setAlias,
} from '../../config/aliases.js';
import { aliasCommand } from '../alias.js';

const ACCOUNT_ADDR = Keypair.random().publicKey();
const CONTRACT_ADDR = StrKey.encodeContract(Buffer.alloc(32, 7));

describe('loom alias registry and command (#121)', () => {
  let tempDir: string;
  let storePath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'loom-alias-test-'));
    storePath = join(tempDir, 'aliases.json');
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('validates alias names and Stellar G/C/M StrKeys', () => {
    expect(isValidAliasName('treasury')).toBe(true);
    expect(isValidAliasName('usdc-sac_1')).toBe(true);
    expect(isValidAliasName('-bad')).toBe(false);
    expect(isValidAliasName('has space')).toBe(false);

    expect(isValidStellarAddress(ACCOUNT_ADDR)).toBe(true);
    expect(isValidStellarAddress(CONTRACT_ADDR)).toBe(true);
    expect(isValidStellarAddress('NOT_A_KEY')).toBe(false);
  });

  it('sets, gets, lists, resolves, and removes global and network-scoped aliases', () => {
    setAlias('treasury', ACCOUNT_ADDR, { filePath: storePath });
    setAlias('@usdc-sac', CONTRACT_ADDR, { network: 'testnet', filePath: storePath });

    expect(getAlias('treasury', { filePath: storePath })).toEqual({
      name: 'treasury',
      address: ACCOUNT_ADDR,
    });
    expect(getAlias('usdc-sac', { network: 'testnet', filePath: storePath })).toEqual({
      name: 'usdc-sac',
      address: CONTRACT_ADDR,
      network: 'testnet',
    });
    expect(getAlias('missing', { filePath: storePath })).toBeUndefined();

    // Resolves @alias (network-scoped first, then global) and passes raw StrKey unchanged
    expect(resolveAddressOrAlias('@treasury', 'testnet', { filePath: storePath })).toBe(
      ACCOUNT_ADDR,
    );
    expect(resolveAddressOrAlias('@usdc-sac', 'testnet', { filePath: storePath })).toBe(
      CONTRACT_ADDR,
    );
    expect(resolveAddressOrAlias(ACCOUNT_ADDR, 'testnet', { filePath: storePath })).toBe(
      ACCOUNT_ADDR,
    );

    expect(() => resolveAddressOrAlias('@', 'testnet', { filePath: storePath })).toThrow(
      /cannot be empty/,
    );
    expect(() => resolveAddressOrAlias('@ghost', 'testnet', { filePath: storePath })).toThrow(
      /Unknown alias "@ghost" on network "testnet"/,
    );

    expect(listAliases({ filePath: storePath })).toHaveLength(2);
    expect(listAliases({ network: 'testnet', filePath: storePath })).toHaveLength(1);
    expect(listAliases({ network: 'mainnet', filePath: storePath })).toEqual([]);

    expect(removeAlias('usdc-sac', { network: 'testnet', filePath: storePath })).toBe(true);
    expect(removeAlias('usdc-sac', { network: 'testnet', filePath: storePath })).toBe(false);
    expect(removeAlias('treasury', { filePath: storePath })).toBe(true);
    expect(removeAlias('treasury', { filePath: storePath })).toBe(false);
  });

  it('rejects invalid alias names, invalid addresses, invalid networks, and corrupt store files gracefully', () => {
    expect(() => setAlias('bad name!', ACCOUNT_ADDR, { filePath: storePath })).toThrow(
      /Invalid alias name/,
    );
    expect(() => setAlias('ok', 'INVALID', { filePath: storePath })).toThrow(
      /Invalid Stellar address/,
    );
    expect(() => setAlias('ok', ACCOUNT_ADDR, { network: 'mars', filePath: storePath })).toThrow(
      /Invalid network/,
    );

    writeFileSync(storePath, '{bad json');
    expect(readAliasStore(storePath)).toEqual({ global: {}, networks: {} });

    writeFileSync(storePath, '[]');
    expect(readAliasStore(storePath)).toEqual({ global: {}, networks: {} });
  });

  it('executes loom alias set, get, list, and remove CLI subcommands', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await aliasCommand.parseAsync(['node', 'alias', 'list', '--file', storePath]);
    expect(logSpy).toHaveBeenCalledWith('No aliases configured.');

    logSpy.mockClear();
    await aliasCommand.parseAsync([
      'node',
      'alias',
      'set',
      'treasury',
      ACCOUNT_ADDR,
      '--file',
      storePath,
    ]);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Saved alias @treasury'));

    logSpy.mockClear();
    await aliasCommand.parseAsync([
      'node',
      'alias',
      'set',
      'pool',
      CONTRACT_ADDR,
      '-n',
      'testnet',
      '--file',
      storePath,
    ]);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('[testnet]'));

    logSpy.mockClear();
    await aliasCommand.parseAsync(['node', 'alias', 'get', 'treasury', '--file', storePath]);
    expect(logSpy).toHaveBeenCalledWith(ACCOUNT_ADDR);

    logSpy.mockClear();
    await aliasCommand.parseAsync([
      'node',
      'alias',
      'get',
      'treasury',
      '--file',
      storePath,
      '--json',
    ]);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual({
      name: 'treasury',
      address: ACCOUNT_ADDR,
    });

    logSpy.mockClear();
    await aliasCommand.parseAsync(['node', 'alias', 'list', '--file', storePath]);
    expect(String(logSpy.mock.calls[0][0])).toContain('@treasury');

    logSpy.mockClear();
    await aliasCommand.parseAsync(['node', 'alias', 'list', '--file', storePath, '--json']);
    expect(JSON.parse(String(logSpy.mock.calls[0][0])).aliases).toHaveLength(2);

    logSpy.mockClear();
    await aliasCommand.parseAsync(['node', 'alias', 'remove', 'treasury', '--file', storePath]);
    expect(logSpy).toHaveBeenCalledWith('Removed alias @treasury.');

    await aliasCommand.parseAsync(['node', 'alias', 'get', 'missing', '--file', storePath]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('not found'));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await aliasCommand.parseAsync([
      'node',
      'alias',
      'get',
      'missing',
      '--file',
      storePath,
      '--json',
    ]);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0]))).toHaveProperty('error');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await aliasCommand.parseAsync(['node', 'alias', 'remove', 'missing', '--file', storePath]);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await aliasCommand.parseAsync(['node', 'alias', 'set', 'bad!', 'BAD', '--file', storePath]);
    expect(process.exitCode).toBe(1);
  });
});
