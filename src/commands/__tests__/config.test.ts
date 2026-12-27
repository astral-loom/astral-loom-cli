import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// A real home directory (with a space in its name) instead of a mocked `fs`, so
// these tests exercise the atomic write and the permission check for real.
let home: string;
let savedHome: string | undefined;
let savedProfile: string | undefined;
let mod: typeof import('../config.js');

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'loom home '));
  savedHome = process.env.HOME;
  savedProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  vi.resetModules();
  mod = await import('../config.js');
});

afterAll(() => {
  process.env.HOME = savedHome;
  process.env.USERPROFILE = savedProfile;
  rmSync(home, { recursive: true, force: true });
});

const leftovers = () => readdirSync(home).filter((name) => name.endsWith('.tmp'));

describe('config command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    rmSync(mod.CONFIG_PATH, { force: true });
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('stores the config under the resolved home directory, spaces included', () => {
    expect(mod.CONFIG_PATH).toBe(join(home, '.loomrc.json'));
  });

  it('readConfig handles missing, invalid JSON, non-object JSON, and valid JSON', () => {
    expect(mod.readConfig()).toEqual({});

    writeFileSync(mod.CONFIG_PATH, '{bad-json', { mode: 0o600 });
    expect(mod.readConfig()).toEqual({});

    writeFileSync(mod.CONFIG_PATH, '["array"]', { mode: 0o600 });
    expect(mod.readConfig()).toEqual({});

    writeFileSync(mod.CONFIG_PATH, '{"network":"mainnet","num":123}', { mode: 0o600 });
    expect(mod.readConfig()).toEqual({ network: 'mainnet' });
  });

  it('reads a config saved on Windows with a BOM and CRLF line endings', () => {
    writeFileSync(mod.CONFIG_PATH, '\uFEFF{\r\n  "network": "futurenet"\r\n}\r\n', { mode: 0o600 });
    expect(mod.readConfig()).toEqual({ network: 'futurenet' });
  });

  it('writeConfig replaces the file atomically with 0600 permissions and no temp files', () => {
    mod.writeConfig({ network: 'testnet' });
    expect(readFileSync(mod.CONFIG_PATH, 'utf-8')).toBe(
      JSON.stringify({ network: 'testnet' }, null, 2),
    );
    if (process.platform !== 'win32') {
      expect(statSync(mod.CONFIG_PATH).mode & 0o777).toBe(0o600);
    }
    mod.writeConfig({ network: 'mainnet' });
    expect(mod.readConfig()).toEqual({ network: 'mainnet' });
    expect(leftovers()).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'warns once per process when the config is readable by group or others',
    () => {
      writeFileSync(mod.CONFIG_PATH, '{"network":"testnet"}');
      chmodSync(mod.CONFIG_PATH, 0o644);
      expect(mod.readConfig()).toEqual({ network: 'testnet' });
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('permissions 644'));
      errorSpy.mockClear();
      mod.readConfig();
      expect(errorSpy).not.toHaveBeenCalled();
      // Rewriting goes through a fresh 0600 temp file, which also tightens the mode.
      mod.writeConfig({ network: 'testnet' });
      expect(statSync(mod.CONFIG_PATH).mode & 0o777).toBe(0o600);
    },
  );

  it('sets valid values and rejects invalid network names', async () => {
    await mod.configCommand.parseAsync(['node', 'config', 'set', 'network', 'mainnet']);
    expect(mod.readConfig()).toEqual({ network: 'mainnet' });
    expect(logSpy).toHaveBeenCalledWith('Set network = mainnet');

    await mod.configCommand.parseAsync(['node', 'config', 'set', 'network', 'bogus']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid network "bogus"'));
    expect(process.exitCode).toBe(2);
    expect(mod.readConfig()).toEqual({ network: 'mainnet' });
  });

  it('gets existing keys, ignores prototype properties, and unsets keys', async () => {
    mod.writeConfig({ network: 'testnet' });

    await mod.configCommand.parseAsync(['node', 'config', 'get', 'network']);
    expect(logSpy).toHaveBeenCalledWith('testnet');

    await mod.configCommand.parseAsync(['node', 'config', 'get', 'toString']);
    expect(logSpy).toHaveBeenCalledWith("Key 'toString' not set.");

    await mod.configCommand.parseAsync(['node', 'config', 'unset', 'network']);
    expect(readFileSync(mod.CONFIG_PATH, 'utf-8')).toBe('{}');
    expect(logSpy).toHaveBeenCalledWith("Removed 'network'.");

    await mod.configCommand.parseAsync(['node', 'config', 'unset', 'missing']);
    expect(logSpy).toHaveBeenCalledWith("Key 'missing' not set.");
  });

  it('lists empty and populated configs', async () => {
    await mod.configCommand.parseAsync(['node', 'config', 'list']);
    expect(logSpy).toHaveBeenCalledWith('No configuration values set.');

    mod.writeConfig({ network: 'futurenet' });
    await mod.configCommand.parseAsync(['node', 'config', 'list']);
    expect(logSpy).toHaveBeenCalledWith('network = futurenet');
  });
});
