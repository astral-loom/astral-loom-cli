import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { CONFIG_PATH, configCommand, readConfig, writeConfig } from '../config.js';

vi.mock('fs', () => ({
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
}));

describe('config command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('readConfig handles missing, invalid JSON, non-object JSON, and valid JSON', () => {
    vi.mocked(existsSync).mockReturnValueOnce(false);
    expect(readConfig()).toEqual({});

    vi.mocked(existsSync).mockReturnValueOnce(true);
    vi.mocked(readFileSync).mockReturnValueOnce('{bad-json');
    expect(readConfig()).toEqual({});

    vi.mocked(existsSync).mockReturnValueOnce(true);
    vi.mocked(readFileSync).mockReturnValueOnce('["array"]');
    expect(readConfig()).toEqual({});

    vi.mocked(existsSync).mockReturnValueOnce(true);
    vi.mocked(readFileSync).mockReturnValueOnce('{"network":"mainnet","num":123}');
    expect(readConfig()).toEqual({ network: 'mainnet' });
  });

  it('writeConfig writes with 0o600 permissions', () => {
    writeConfig({ network: 'testnet' });
    expect(writeFileSync).toHaveBeenCalledWith(
      CONFIG_PATH,
      JSON.stringify({ network: 'testnet' }, null, 2),
      { mode: 0o600 },
    );
  });

  it('sets valid values and rejects invalid network names', async () => {
    vi.mocked(existsSync).mockReturnValue(false);
    await configCommand.parseAsync(['node', 'config', 'set', 'network', 'mainnet']);
    expect(writeFileSync).toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith('Set network = mainnet');

    await configCommand.parseAsync(['node', 'config', 'set', 'network', 'bogus']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid network "bogus"'));
    expect(process.exitCode).toBe(2);
  });

  it('validates endpoint config values and supports --allow-http for localhost', async () => {
    vi.mocked(existsSync).mockReturnValue(false);
    await configCommand.parseAsync(['node', 'config', 'set', 'rpcUrl', 'https://rpc.example.com']);
    expect(logSpy).toHaveBeenCalledWith('Set rpcUrl = https://rpc.example.com');
    expect(process.exitCode).toBeUndefined();

    await configCommand.parseAsync(['node', 'config', 'set', 'rpcUrl', 'http://rpc.example.com']);
    expect(errorSpy).toHaveBeenCalledWith(
      'Invalid configuration:',
      expect.stringContaining('http://'),
    );
    expect(process.exitCode).toBe(2);

    process.exitCode = undefined;
    await configCommand.parseAsync([
      'node',
      'config',
      'set',
      'horizonUrl',
      'http://localhost:8000',
    ]);
    expect(process.exitCode).toBe(2);

    process.exitCode = undefined;
    await configCommand.parseAsync([
      'node',
      'config',
      'set',
      'horizonUrl',
      'http://localhost:8000',
      '--allow-http',
    ]);
    expect(process.exitCode).toBeUndefined();
    expect(logSpy).toHaveBeenCalledWith('Set horizonUrl = http://localhost:8000');

    await configCommand.parseAsync([
      'node',
      'config',
      'set',
      'rpc_url',
      'https://rpc2.example.com',
    ]);
    expect(logSpy).toHaveBeenCalledWith('Set rpc_url = https://rpc2.example.com');
  });

  it('gets existing keys, ignores prototype properties, and unsets keys', async () => {
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(readFileSync).mockReturnValue(JSON.stringify({ network: 'testnet' }));

    await configCommand.parseAsync(['node', 'config', 'get', 'network']);
    expect(logSpy).toHaveBeenCalledWith('testnet');

    await configCommand.parseAsync(['node', 'config', 'get', 'toString']);
    expect(logSpy).toHaveBeenCalledWith("Key 'toString' not set.");

    await configCommand.parseAsync(['node', 'config', 'unset', 'network']);
    expect(writeFileSync).toHaveBeenCalledWith(CONFIG_PATH, '{}', { mode: 0o600 });
    expect(logSpy).toHaveBeenCalledWith("Removed 'network'.");

    await configCommand.parseAsync(['node', 'config', 'unset', 'missing']);
    expect(logSpy).toHaveBeenCalledWith("Key 'missing' not set.");
  });

  it('lists empty and populated configs', async () => {
    vi.mocked(existsSync).mockReturnValueOnce(false);
    await configCommand.parseAsync(['node', 'config', 'list']);
    expect(logSpy).toHaveBeenCalledWith('No configuration values set.');

    vi.mocked(existsSync).mockReturnValueOnce(true);
    vi.mocked(readFileSync).mockReturnValueOnce(JSON.stringify({ network: 'futurenet' }));
    await configCommand.parseAsync(['node', 'config', 'list']);
    expect(logSpy).toHaveBeenCalledWith('network = futurenet');
  });
});
