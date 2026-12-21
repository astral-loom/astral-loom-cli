import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Keypair, MuxedAccount, Account, StrKey } from '@stellar/stellar-sdk';
import {
  getAlias,
  isValidAliasName,
  isValidStellarAddress,
  listAliases,
  normalizeAliasName,
  readAliasStore,
  removeAlias,
  resolveAddressOrAlias,
  setAlias,
  validateAliasNetwork,
} from '../aliases.js';

const VALID_G = Keypair.random().publicKey();
const VALID_G2 = Keypair.random().publicKey();
const VALID_C = StrKey.encodeContract(Buffer.alloc(32, 7));
const VALID_M = new MuxedAccount(new Account(VALID_G, '0'), '42').accountId();

describe('aliases registry', () => {
  let tempDir: string;
  let storePath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'loom-aliases-'));
    storePath = join(tempDir, 'aliases.json');
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('validates alias names, Stellar addresses (G/C/M), and networks', () => {
    expect(normalizeAliasName('@treasury')).toBe('treasury');
    expect(isValidAliasName('treasury')).toBe(true);
    expect(isValidAliasName('@usdc-sac_1.0')).toBe(true);
    expect(isValidAliasName('-bad')).toBe(false);
    expect(isValidAliasName('bad space')).toBe(false);
    expect(isValidAliasName('')).toBe(false);

    expect(isValidStellarAddress(VALID_G)).toBe(true);
    expect(isValidStellarAddress(VALID_C)).toBe(true);
    expect(isValidStellarAddress(VALID_M)).toBe(true);
    expect(isValidStellarAddress('NOT_A_KEY')).toBe(false);

    expect(validateAliasNetwork('TESTNET')).toBe('testnet');
    expect(() => validateAliasNetwork('invalidnet')).toThrow('Invalid network');
  });

  it('handles missing, corrupt, and non-object store files gracefully', () => {
    expect(readAliasStore(storePath)).toEqual({ global: {}, networks: {} });

    writeFileSync(storePath, '{bad-json', 'utf-8');
    expect(readAliasStore(storePath)).toEqual({ global: {}, networks: {} });

    writeFileSync(storePath, '["array"]', 'utf-8');
    expect(readAliasStore(storePath)).toEqual({ global: {}, networks: {} });

    writeFileSync(
      storePath,
      JSON.stringify({
        global: { good: VALID_G, bad: 123 },
        networks: { testnet: { sac: VALID_C, bad: null }, broken: 'nope' },
      }),
      'utf-8',
    );
    expect(readAliasStore(storePath)).toEqual({
      global: { good: VALID_G },
      networks: { testnet: { sac: VALID_C } },
    });
  });

  it('sets, gets, lists, and removes global and network-scoped aliases', () => {
    expect(setAlias('treasury', VALID_G, undefined, storePath)).toEqual({
      name: 'treasury',
      address: VALID_G,
      scope: 'global',
    });
    expect(setAlias('@treasury', VALID_G2, 'testnet', storePath)).toEqual({
      name: 'treasury',
      address: VALID_G2,
      scope: 'testnet',
    });
    expect(setAlias('usdc-sac', VALID_C, 'mainnet', storePath)).toEqual({
      name: 'usdc-sac',
      address: VALID_C,
      scope: 'mainnet',
    });
    expect(setAlias('muxed', VALID_M, undefined, storePath).address).toBe(VALID_M);

    // Network-scoped overrides global
    expect(getAlias('treasury', 'testnet', storePath)?.address).toBe(VALID_G2);
    // Falls back to global when not defined on requested network
    expect(getAlias('treasury', 'futurenet', storePath)?.address).toBe(VALID_G);
    expect(getAlias('missing', 'testnet', storePath)).toBeUndefined();

    expect(listAliases('testnet', storePath)).toEqual([
      { name: 'treasury', address: VALID_G2, scope: 'testnet' },
    ]);
    expect(listAliases('futurenet', storePath)).toEqual([]);
    expect(listAliases(undefined, storePath)).toHaveLength(4);

    // Remove network-scoped alias and clean empty bucket
    expect(removeAlias('treasury', 'testnet', storePath)).toBe(true);
    expect(removeAlias('treasury', 'testnet', storePath)).toBe(false);
    expect(removeAlias('treasury', undefined, storePath)).toBe(true);
    expect(removeAlias('treasury', undefined, storePath)).toBe(false);
  });

  it('rejects invalid alias names and invalid StrKeys on setAlias', () => {
    expect(() => setAlias('bad name!', VALID_G, undefined, storePath)).toThrow(
      'Invalid alias name',
    );
    expect(() => setAlias('treasury', 'INVALID', undefined, storePath)).toThrow(
      'Invalid Stellar address',
    );
  });

  it('resolves @alias references and passes raw StrKeys through unchanged', () => {
    setAlias('treasury', VALID_G, undefined, storePath);
    setAlias('usdc', VALID_C, 'testnet', storePath);

    expect(resolveAddressOrAlias(VALID_G, 'testnet', storePath)).toBe(VALID_G);
    expect(resolveAddressOrAlias('@treasury', 'testnet', storePath)).toBe(VALID_G);
    expect(resolveAddressOrAlias('@usdc', 'testnet', storePath)).toBe(VALID_C);
    expect(() => resolveAddressOrAlias('@missing', 'testnet', storePath)).toThrow(
      'Unknown alias "@missing" on network "testnet" or globally',
    );
    expect(() => resolveAddressOrAlias('@missing', undefined, storePath)).toThrow(
      'Run "loom alias list"',
    );
    expect(() => resolveAddressOrAlias('@ bad', 'testnet', storePath)).toThrow(
      'Invalid alias reference',
    );
  });
});
