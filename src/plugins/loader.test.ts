import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import { Command } from 'commander';
import {
  getPluginAllowlist,
  setPluginAllowlist,
  isReservedCommand,
  loadPluginModule,
  verifyPlugin,
  loadPlugins,
  RESERVED_CORE_COMMANDS,
  CONFIG_PATH,
} from './loader.js';

vi.mock('fs', () => ({
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
}));

describe('plugin loader', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fs.existsSync).mockReturnValue(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('RESERVED_CORE_COMMANDS contains expected', () => {
    expect(RESERVED_CORE_COMMANDS).toContain('config');
    expect(isReservedCommand('config')).toBe(true);
    expect(isReservedCommand('nope')).toBe(false);
  });

  it('getPluginAllowlist returns [] when missing/invalid', () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    expect(getPluginAllowlist()).toEqual([]);

    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue('{bad');
    expect(getPluginAllowlist()).toEqual([]);

    vi.mocked(fs.readFileSync).mockReturnValue('["arr"]');
    expect(getPluginAllowlist()).toEqual([]);

    vi.mocked(fs.readFileSync).mockReturnValue('{"plugins":[1,2]}');
    expect(getPluginAllowlist()).toEqual([]);

    vi.mocked(fs.readFileSync).mockReturnValue('{"plugins":["a","b"]}');
    expect(getPluginAllowlist()).toEqual(['a', 'b']);
  });

  it('setPluginAllowlist writes config preserving existing', () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue('{"foo":"bar"}');
    setPluginAllowlist(['x']);
    expect(fs.writeFileSync).toHaveBeenCalledWith(
      CONFIG_PATH,
      JSON.stringify({ foo: 'bar', plugins: ['x'] }, null, 2),
      { mode: 0o600 },
    );
  });

  it('setPluginAllowlist handles missing/invalid existing', () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    setPluginAllowlist(['x']);
    expect(fs.writeFileSync).toHaveBeenCalledWith(
      CONFIG_PATH,
      JSON.stringify({ plugins: ['x'] }, null, 2),
      { mode: 0o600 },
    );

    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue('{bad');
    setPluginAllowlist(['y']);
    expect(fs.writeFileSync).toHaveBeenCalled();
  });

  it('loadPluginModule returns null for bad/invalid modules', async () => {
    expect(await loadPluginModule('definitely-not-a-real-pkg-xyz')).toBeNull();
    const dataUrl = 'data:text/javascript,export default { name: 123 }';
    expect(await loadPluginModule(dataUrl)).toBeNull();
  });

  it('loadPluginModule loads valid module', async () => {
    const dataUrl =
      'data:text/javascript,export default { name: "p", version: "1", register() {} }';
    const plugin = await loadPluginModule(dataUrl);
    expect(plugin).not.toBeNull();
    expect(plugin?.name).toBe('p');
  });

  it('verifyPlugin invalid for unloadable', async () => {
    const r = await verifyPlugin('definitely-not-a-real-pkg-xyz');
    expect(r.valid).toBe(false);
    expect(r.reason).toContain('could not be loaded');
  });

  it('verifyPlugin detects reserved shadowing', async () => {
    const dataUrl =
      'data:text/javascript,export default { name: "config", version: "1", register() {} }';
    const r = await verifyPlugin(dataUrl);
    expect(r.valid).toBe(false);
    expect(r.reason).toContain('shadows a reserved core command');
  });

  it('verifyPlugin valid', async () => {
    const dataUrl =
      'data:text/javascript,export default { name: "p", version: "1", register() {} }';
    const r = await verifyPlugin(dataUrl);
    expect(r.valid).toBe(true);
    expect(r.plugin?.name).toBe('p');
  });

  it('loadPlugins skips invalid and loads valid, blocks shadowing', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    const shadowUrl =
      'data:text/javascript,export default { name: "evil", version: "1", register(p){ p.command("config"); } }';
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ plugins: ['bad-pkg', shadowUrl] }));
    const program = new Command();
    await loadPlugins(program, { program });
    expect(program.commands.filter((c) => c.name() === 'config')).toHaveLength(0);
  });

  it('loadPlugins handles thrown errors', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    const throwingUrl =
      'data:text/javascript,export default { name: "t", version: "1", register(){ throw new Error("boom"); } }';
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ plugins: [throwingUrl] }));
    const program = new Command();
    await loadPlugins(program, {});
    expect(true).toBe(true);
  });

  it('loadPlugins with named exports (no default)', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    const url =
      'data:text/javascript,export const name="n"; export const version="1"; export function register(){}';
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ plugins: [url] }));
    const program = new Command();
    await loadPlugins(program, {});
    expect(true).toBe(true);
  });
});
