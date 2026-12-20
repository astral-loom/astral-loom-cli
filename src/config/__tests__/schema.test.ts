import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  extractFlatConfigValues,
  isAllowedConfigUrl,
  isLegacyV0Config,
  migrateConfigFile,
  migrateV0ToV1,
  parseAndValidateConfigJson,
  validateConfigObject,
} from '../schema.js';
import { configCommand } from '../../commands/config.js';

describe('Config schema validation and versioned migration (#126)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'loom-config-schema-'));
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('validateConfigObject & parseAndValidateConfigJson', () => {
    it('accepts valid v0 flat and v1 structured configs', () => {
      expect(isAllowedConfigUrl('https://soroban-testnet.stellar.org')).toBe(true);
      expect(isAllowedConfigUrl('http://localhost:8000')).toBe(true);
      expect(isAllowedConfigUrl('javascript:alert(1)')).toBe(false);
      expect(isAllowedConfigUrl('not-a-url')).toBe(false);

      const v0 = validateConfigObject({
        network: 'testnet',
        rpcUrl: 'https://soroban-testnet.stellar.org',
        horizonUrl: 'https://horizon-testnet.stellar.org',
        customKey: 'customVal',
      });
      expect(v0).toEqual({ valid: true, schemaVersion: 0, issues: [] });

      const v1 = validateConfigObject({
        schemaVersion: 1,
        network: 'mainnet',
        profiles: {
          staging: {
            network: 'testnet',
            rpcUrl: 'https://soroban-testnet.stellar.org',
            horizonUrl: 'https://horizon-testnet.stellar.org',
            timeoutMs: 12000,
          },
        },
        aliases: { treasury: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF' },
        plugins: ['loom-plugin-defi'],
        extra: { team: 'core' },
      });
      expect(v1).toEqual({ valid: true, schemaVersion: 1, issues: [] });
    });

    it('reports exact field-level validation issues on invalid configs and corrupt JSON', () => {
      const corrupt = parseAndValidateConfigJson('{ invalid json');
      expect(corrupt.valid).toBe(false);
      expect(corrupt.issues[0]?.path).toBe('$');
      expect(corrupt.issues[0]?.message).toContain('Invalid JSON syntax');

      const nonObject = validateConfigObject(['array']);
      expect(nonObject.valid).toBe(false);
      expect(nonObject.issues[0]?.path).toBe('$');

      const invalid = validateConfigObject({
        schemaVersion: 99,
        network: 'invalid-net',
        rpcUrl: 'ftp://bad.example.com',
        horizonUrl: 123,
        profiles: {
          badPrimitive: 'nope',
          broken: {
            network: 'wrong',
            rpcUrl: 'not-a-url',
            horizonUrl: 'file:///etc/passwd',
            timeoutMs: -5,
          },
        },
        aliases: { empty: '' },
        plugins: ['ok-plugin', ''],
        extra: { badNum: 42 },
      });

      expect(invalid.valid).toBe(false);
      const paths = invalid.issues.map((i) => i.path);
      expect(paths).toContain('schemaVersion');
      expect(paths).toContain('network');
      expect(paths).toContain('rpcUrl');
      expect(paths).toContain('horizonUrl');
      expect(paths).toContain('profiles.badPrimitive');
      expect(paths).toContain('profiles.broken.network');
      expect(paths).toContain('profiles.broken.rpcUrl');
      expect(paths).toContain('profiles.broken.horizonUrl');
      expect(paths).toContain('profiles.broken.timeoutMs');
      expect(paths).toContain('aliases.empty');
      expect(paths).toContain('plugins[1]');
      expect(paths).toContain('extra.badNum');

      const badContainers = validateConfigObject({
        profiles: 'bad',
        aliases: [],
        plugins: 'not-array',
        extra: [],
        legacyNumber: 123,
      });
      const containerPaths = badContainers.issues.map((i) => i.path);
      expect(containerPaths).toEqual(['profiles', 'aliases', 'plugins', 'extra', 'legacyNumber']);
    });
  });

  describe('v0 to v1 migration and 0600 permissions', () => {
    it('losslessly migrates legacy flat configs and preserves 0600 permissions on file and .bak', () => {
      const configFile = join(tempDir, '.loomrc.json');
      const legacy = {
        network: 'testnet',
        rpcUrl: 'https://soroban-testnet.stellar.org',
        horizonUrl: 'https://horizon-testnet.stellar.org',
        teamTag: 'alpha',
      };
      writeFileSync(configFile, JSON.stringify(legacy, null, 2), { mode: 0o600 });

      expect(isLegacyV0Config(legacy)).toBe(true);
      const result = migrateConfigFile(configFile);
      expect(result.migrated).toBe(true);
      expect(result.backupPath).toBe(`${configFile}.bak`);
      expect(result.config).toEqual({
        schemaVersion: 1,
        network: 'testnet',
        rpcUrl: 'https://soroban-testnet.stellar.org',
        horizonUrl: 'https://horizon-testnet.stellar.org',
        extra: { teamTag: 'alpha' },
      });

      const migratedMode = statSync(configFile).mode & 0o777;
      const backupMode = statSync(`${configFile}.bak`).mode & 0o777;
      expect(migratedMode).toBe(0o600);
      expect(backupMode).toBe(0o600);
      expect(JSON.parse(readFileSync(`${configFile}.bak`, 'utf-8'))).toEqual(legacy);

      // Re-running migration on already-v1 file is a clean no-op
      const second = migrateConfigFile(configFile);
      expect(second.migrated).toBe(false);

      // Backward-compatible flat extraction reads both top-level and extra keys
      const parsedV1 = JSON.parse(readFileSync(configFile, 'utf-8')) as Record<string, unknown>;
      expect(extractFlatConfigValues(parsedV1)).toEqual({
        network: 'testnet',
        rpcUrl: 'https://soroban-testnet.stellar.org',
        horizonUrl: 'https://horizon-testnet.stellar.org',
        teamTag: 'alpha',
      });

      // migrateV0ToV1 preserves profiles, aliases, plugins, and existing extra
      expect(
        migrateV0ToV1({
          profiles: { dev: { network: 'futurenet' } },
          aliases: { me: 'GABC' },
          plugins: ['loom-plugin-a'],
          extra: { a: '1' },
          b: '2',
        }),
      ).toEqual({
        schemaVersion: 1,
        profiles: { dev: { network: 'futurenet' } },
        aliases: { me: 'GABC' },
        plugins: ['loom-plugin-a'],
        extra: { a: '1', b: '2' },
      });
    });

    it('refuses to migrate missing or invalid config files', () => {
      expect(() => migrateConfigFile(join(tempDir, 'missing.json'))).toThrow(/not found/);

      const invalidPath = join(tempDir, 'bad.json');
      writeFileSync(invalidPath, JSON.stringify({ network: 'bogus' }));
      expect(() => migrateConfigFile(invalidPath)).toThrow(/Cannot migrate invalid config/);
    });
  });

  describe('loom config validate & migrate CLI subcommands', () => {
    it('validates missing, valid, and invalid config files in text and --json modes', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const missingPath = join(tempDir, 'none.json');
      await configCommand.parseAsync(['node', 'config', 'validate', '--file', missingPath]);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('defaults apply'));
      expect(process.exitCode).toBeUndefined();

      logSpy.mockClear();
      await configCommand.parseAsync([
        'node',
        'config',
        'validate',
        '--file',
        missingPath,
        '--json',
      ]);
      expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({ valid: true });

      const validPath = join(tempDir, 'valid.json');
      writeFileSync(validPath, JSON.stringify({ schemaVersion: 1, network: 'testnet' }));
      logSpy.mockClear();
      await configCommand.parseAsync(['node', 'config', 'validate', '--file', validPath]);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Config is valid'));
      expect(process.exitCode).toBeUndefined();

      const invalidPath = join(tempDir, 'invalid.json');
      writeFileSync(invalidPath, JSON.stringify({ network: 'mars' }));
      await configCommand.parseAsync(['node', 'config', 'validate', '--file', invalidPath]);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('network:'));
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      logSpy.mockClear();
      await configCommand.parseAsync([
        'node',
        'config',
        'validate',
        '--file',
        invalidPath,
        '--json',
      ]);
      expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({ valid: false });
      expect(process.exitCode).toBe(1);
    });

    it('runs loom config migrate in text and --json modes and sets exitCode 1 on errors', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const filePath = join(tempDir, '.loomrc.json');
      writeFileSync(filePath, JSON.stringify({ network: 'testnet' }), { mode: 0o600 });

      await configCommand.parseAsync(['node', 'config', 'migrate', '--file', filePath]);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Migrated'));
      expect(process.exitCode).toBeUndefined();

      logSpy.mockClear();
      await configCommand.parseAsync(['node', 'config', 'migrate', '--file', filePath]);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('already at schemaVersion 1'));

      logSpy.mockClear();
      await configCommand.parseAsync(['node', 'config', 'migrate', '--file', filePath, '--json']);
      expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({ migrated: false });

      await configCommand.parseAsync([
        'node',
        'config',
        'migrate',
        '--file',
        join(tempDir, 'absent.json'),
      ]);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('not found'));
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      errorSpy.mockClear();
      await configCommand.parseAsync([
        'node',
        'config',
        'migrate',
        '--file',
        join(tempDir, 'absent.json'),
        '--json',
      ]);
      expect(JSON.parse(String(errorSpy.mock.calls[0][0]))).toHaveProperty('error');
      expect(process.exitCode).toBe(1);
    });
  });
});
