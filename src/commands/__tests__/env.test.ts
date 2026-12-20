import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';
import {
  buildEnvTemplate,
  checkLoomEnv,
  collectLoomEnv,
  envCommand,
  formatEnvDotenv,
  isSensitiveEnvVar,
} from '../env.js';

const VALID_PUB = Keypair.random().publicKey();
const VALID_SEC = Keypair.random().secret();

describe('loom env command (#125)', () => {
  const savedEnv: Record<string, string | undefined> = {};
  const touchedKeys = [
    'LOOM_NETWORK',
    'LOOM_RPC_URL',
    'LOOM_HORIZON_URL',
    'LOOM_PUBLIC_KEY',
    'LOOM_SECRET_SEED',
    'LOOM_AUTH_TOKEN',
    'STELLAR_RAW_VAR',
    'STELLAR_PASSWORD',
  ];

  beforeEach(() => {
    process.exitCode = undefined;
    for (const k of touchedKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    process.exitCode = undefined;
    for (const k of touchedKeys) {
      if (savedEnv[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = savedEnv[k];
      }
    }
    vi.restoreAllMocks();
  });

  it('masks secret variable names and S-key values while keeping valid public keys readable', () => {
    expect(isSensitiveEnvVar('LOOM_SECRET', 'anything')).toBe(true);
    expect(isSensitiveEnvVar('LOOM_API_TOKEN', 'tok-123')).toBe(true);
    expect(isSensitiveEnvVar('STELLAR_PASSWORD', 'pw')).toBe(true);
    expect(isSensitiveEnvVar('STELLAR_UNRELATED', VALID_SEC)).toBe(true);
    expect(isSensitiveEnvVar('LOOM_PUBLIC_KEY', VALID_PUB)).toBe(false);
    expect(isSensitiveEnvVar('LOOM_NETWORK', 'testnet')).toBe(false);

    const entries = collectLoomEnv({
      LOOM_NETWORK: 'testnet',
      LOOM_PUBLIC_KEY: VALID_PUB,
      LOOM_SECRET_SEED: VALID_SEC,
      STELLAR_PASSWORD: 'my-password',
      STELLAR_RAW_VAR: VALID_SEC,
      UNRELATED_VAR: 'ignored',
    });

    expect(entries).toEqual([
      { name: 'LOOM_NETWORK', value: 'testnet', masked: false },
      { name: 'LOOM_PUBLIC_KEY', value: VALID_PUB, masked: false },
      { name: 'LOOM_SECRET_SEED', value: 'S***...***', masked: true },
      { name: 'STELLAR_PASSWORD', value: 'S***...***', masked: true },
      { name: 'STELLAR_RAW_VAR', value: 'S***...***', masked: true },
    ]);

    expect(formatEnvDotenv(entries)).toContain('LOOM_NETWORK="testnet"');
    expect(formatEnvDotenv(entries)).not.toContain(VALID_SEC);
  });

  it('validates LOOM_NETWORK, URLs, and public keys in checkLoomEnv', () => {
    const ok = checkLoomEnv({
      LOOM_NETWORK: 'mainnet',
      LOOM_RPC_URL: 'https://mainnet.sorobanrpc.com',
      LOOM_HORIZON_URL: 'https://horizon.stellar.org',
      LOOM_PUBLIC_KEY: VALID_PUB,
    });
    expect(ok.valid).toBe(true);
    expect(ok.checked).toHaveLength(4);

    const bad = checkLoomEnv({
      LOOM_NETWORK: 'badnet',
      LOOM_RPC_URL: 'ftp://invalid.url',
      LOOM_HORIZON_URL: 'not-a-url',
      LOOM_PUBLIC_KEY: 'GNOTAVALIDKEY',
    });
    expect(bad.valid).toBe(false);
    expect(bad.issues.map((i) => i.variable)).toEqual([
      'LOOM_NETWORK',
      'LOOM_RPC_URL',
      'LOOM_HORIZON_URL',
      'LOOM_PUBLIC_KEY',
    ]);
  });

  it('renders show in table, --json, and --dotenv modes without leaking secrets', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await envCommand.parseAsync(['node', 'env', 'show']);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('No LOOM_*'));

    process.env.LOOM_NETWORK = 'testnet';
    process.env.LOOM_SECRET_SEED = VALID_SEC;

    logSpy.mockClear();
    await envCommand.parseAsync(['node', 'env', 'show']);
    const tableOut = String(logSpy.mock.calls[0][0]);
    expect(tableOut).toContain('LOOM_NETWORK');
    expect(tableOut).toContain('S***...***');
    expect(tableOut).not.toContain(VALID_SEC);

    logSpy.mockClear();
    await envCommand.parseAsync(['node', 'env', 'show', '--json']);
    const jsonOut = String(logSpy.mock.calls[0][0]);
    expect(jsonOut).not.toContain(VALID_SEC);
    expect(JSON.parse(jsonOut)).toMatchObject({
      variables: expect.arrayContaining([
        { name: 'LOOM_SECRET_SEED', value: 'S***...***', masked: true },
      ]),
    });

    logSpy.mockClear();
    await envCommand.parseAsync(['node', 'env', 'show', '--dotenv']);
    const dotenvOut = String(logSpy.mock.calls[0][0]);
    expect(dotenvOut).toContain('LOOM_SECRET_SEED="S***...***"');
    expect(dotenvOut).not.toContain(VALID_SEC);
  });

  it('runs check and export-template CLI subcommands with expected exit codes', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    process.env.LOOM_NETWORK = 'testnet';
    await envCommand.parseAsync(['node', 'env', 'check']);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Environment check passed'));
    expect(process.exitCode).toBeUndefined();

    logSpy.mockClear();
    await envCommand.parseAsync(['node', 'env', 'check', '--json']);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({ valid: true });

    process.env.LOOM_NETWORK = 'invalid';
    await envCommand.parseAsync(['node', 'env', 'check']);
    expect(errorSpy).toHaveBeenCalledWith('Environment check failed:');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    logSpy.mockClear();
    await envCommand.parseAsync(['node', 'env', 'export-template', '-n', 'futurenet']);
    const tpl = String(logSpy.mock.calls[0][0]);
    expect(tpl).toContain('LOOM_NETWORK=futurenet');
    expect(tpl).toContain('# Astral Loom CLI');
    expect(buildEnvTemplate('testnet')).toContain('LOOM_HORIZON_URL=');

    logSpy.mockClear();
    await envCommand.parseAsync(['node', 'env', 'export-template', '--json']);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({
      LOOM_NETWORK: 'testnet',
    });

    await envCommand.parseAsync(['node', 'env', 'export-template', '-n', 'unknown']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Unknown network'));
    expect(process.exitCode).toBe(1);
  });
});
