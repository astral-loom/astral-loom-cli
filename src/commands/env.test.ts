import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  isSecretName,
  isSecretValue,
  maskSecret,
  maskValue,
  collectEnvVars,
  validateEnv,
  envCommand,
} from './env.js';

describe('env command', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    process.exitCode = undefined;
  });

  it('isSecretName matches secret-like names', () => {
    expect(isSecretName('LOOM_SECRET_KEY')).toBe(true);
    expect(isSecretName('API_TOKEN')).toBe(true);
    expect(isSecretName('PASSWORD')).toBe(true);
    expect(isSecretName('SEED')).toBe(true);
    expect(isSecretName('KEY')).toBe(true);
    expect(isSecretName('FOO')).toBe(false);
  });

  it('isSecretValue matches Stellar secret seeds', () => {
    const seed = 'S' + 'A'.repeat(55);
    expect(isSecretValue(seed)).toBe(true);
    expect(isSecretValue('hello')).toBe(false);
  });

  it('maskSecret returns masked form', () => {
    expect(maskSecret('anything')).toBe('S***...***');
  });

  it('maskValue masks secret names and values', () => {
    expect(maskValue('LOOM_SECRET_KEY', 'plain')).toBe('S***...***');
    const seed = 'S' + 'A'.repeat(55);
    expect(maskValue('FOO', seed)).toBe('S***...***');
    expect(maskValue('LOOM_NETWORK', 'testnet')).toBe('testnet');
  });

  it('collectEnvVars filters LOOM_/STELLAR_ keys', () => {
    process.env.LOOM_NETWORK = 'testnet';
    process.env.STELLAR_RPC_URL = 'https://x';
    process.env.OTHER = 'y';
    const r = collectEnvVars();
    expect(r.LOOM_NETWORK).toBe('testnet');
    expect(r.STELLAR_RPC_URL).toBe('https://x');
    expect(r.OTHER).toBeUndefined();
  });

  it('validateEnv checks network, rpc url, horizon url', () => {
    expect(validateEnv({})).toEqual([]);
    expect(validateEnv({ LOOM_NETWORK: 'bogus' })).toEqual([
      expect.stringContaining('LOOM_NETWORK must be one of'),
    ]);
    expect(validateEnv({ LOOM_RPC_URL: 'not-a-url' })).toEqual([
      'LOOM_RPC_URL must be a valid http(s) URL.',
    ]);
    expect(validateEnv({ LOOM_RPC_URL: 'ftp://x' })).toEqual([
      'LOOM_RPC_URL must be a valid http(s) URL.',
    ]);
    expect(validateEnv({ LOOM_HORIZON_URL: 'bad' })).toEqual([
      'LOOM_HORIZON_URL must be a valid http(s) URL.',
    ]);
    expect(
      validateEnv({
        LOOM_NETWORK: 'testnet',
        LOOM_RPC_URL: 'https://x',
        LOOM_HORIZON_URL: 'https://y',
      }),
    ).toEqual([]);
  });

  it('validateEnv accepts STELLAR_ aliases', () => {
    expect(validateEnv({ STELLAR_NETWORK: 'mainnet' })).toEqual([]);
    expect(validateEnv({ STELLAR_RPC_URL: 'https://x' })).toEqual([]);
    expect(validateEnv({ STELLAR_HORIZON_URL: 'https://y' })).toEqual([]);
  });

  it('env show command outputs json/dotenv/default', async () => {
    process.env.LOOM_NETWORK = 'testnet';
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await envCommand.parseAsync(['node', 'env', 'show', '--json']);
    expect(logSpy).toHaveBeenCalled();
    await envCommand.parseAsync(['node', 'env', 'show', '--dotenv']);
    expect(logSpy).toHaveBeenCalled();
    await envCommand.parseAsync(['node', 'env', 'show']);
    expect(logSpy).toHaveBeenCalled();
    logSpy.mockRestore();
  });

  it('env check command outputs valid/invalid', async () => {
    process.env.LOOM_NETWORK = 'bogus';
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await envCommand.parseAsync(['node', 'env', 'check', '--json']);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('"valid": false'));
    process.env.LOOM_NETWORK = 'testnet';
    vi.clearAllMocks();
    await envCommand.parseAsync(['node', 'env', 'check']);
    expect(logSpy).toHaveBeenCalledWith('Environment configuration is valid.');
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('env export-template command', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await envCommand.parseAsync(['node', 'env', 'export-template']);
    expect(logSpy).toHaveBeenCalled();
    await envCommand.parseAsync(['node', 'env', 'export-template', '--json']);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('template'));
    logSpy.mockRestore();
  });

  it('env check sets exitCode on invalid', async () => {
    process.env.LOOM_NETWORK = 'bogus';
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await envCommand.parseAsync(['node', 'env', 'check']);
    expect(process.exitCode).toBe(1);
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });
});
