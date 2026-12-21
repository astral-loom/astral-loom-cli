import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import {
  CONFIG_PATH,
  BACKUP_PATH,
  readConfigRaw,
  validateConfigFile,
  migrateConfigFile,
  configCommand,
} from '../config.js';

vi.mock('fs', () => ({
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
  copyFileSync: vi.fn(),
  chmodSync: vi.fn(),
}));

describe('config extra', () => {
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

  it('readConfigRaw returns {} when missing', () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    expect(readConfigRaw()).toEqual({});
  });

  it('readConfigRaw parses valid JSON', () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue('{"a":1}');
    expect(readConfigRaw()).toEqual({ a: 1 });
  });

  it('readConfigRaw throws on invalid JSON', () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue('{bad');
    expect(() => readConfigRaw()).toThrow(/Invalid JSON/);
  });

  it('validateConfigFile works', () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue('{}');
    const r = validateConfigFile();
    expect(r.valid).toBe(true);
    expect(r.errors).toEqual([]);
  });

  it('migrateConfigFile backups and migrates', () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue('{"network":"testnet"}');
    const r = migrateConfigFile();
    expect(r.migrated).toBe(true);
    expect(r.backupPath).toBe(BACKUP_PATH);
    expect(fs.copyFileSync).toHaveBeenCalled();
    expect(fs.chmodSync).toHaveBeenCalled();
    expect(fs.writeFileSync).toHaveBeenCalled();
  });

  it('migrateConfigFile skips backup when missing', () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(fs.readFileSync).mockReturnValue('{}');
    const r = migrateConfigFile();
    expect(r.migrated).toBe(true);
    expect(fs.copyFileSync).not.toHaveBeenCalled();
  });

  it('config validate command', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue('{}');
    await configCommand.parseAsync(['node', 'config', 'validate']);
    expect(logSpy).toHaveBeenCalledWith('Config is valid.');

    vi.clearAllMocks();
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue('{}');
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await configCommand.parseAsync(['node', 'config', 'validate', '--json']);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('"valid": true'));
  });

  it('config validate command invalid', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue('{bad');
    await configCommand.parseAsync(['node', 'config', 'validate']);
    expect(errorSpy).toHaveBeenCalled();
    expect(process.exitCode).toBe(1);

    vi.clearAllMocks();
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue('{bad');
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await configCommand.parseAsync(['node', 'config', 'validate', '--json']);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('"valid": false'));
  });

  it('config migrate command', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue('{"network":"testnet"}');
    await configCommand.parseAsync(['node', 'config', 'migrate']);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Migrated config'));
  });

  it('config migrate command error', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue('{bad');
    await configCommand.parseAsync(['node', 'config', 'migrate']);
    expect(errorSpy).toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });
});
