import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { pluginCommand } from './plugin.js';
import * as loader from '../plugins/loader.js';
import type { LoomPlugin } from '../plugins/types.js';

vi.mock('../plugins/loader.js', () => ({
  getPluginAllowlist: vi.fn(() => []),
  setPluginAllowlist: vi.fn(),
  verifyPlugin: vi.fn(),
  RESERVED_CORE_COMMANDS: ['account'],
}));

vi.mock('fs', () => ({
  existsSync: vi.fn(),
  readdirSync: vi.fn(),
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
}));

describe('plugin command', () => {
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

  it('list shows no plugins when none discovered', async () => {
    vi.mocked(loader.getPluginAllowlist).mockReturnValue([]);
    const fs = await import('fs');
    vi.mocked(fs.existsSync).mockReturnValue(false);
    await pluginCommand.parseAsync(['node', 'plugin', 'list']);
    expect(logSpy).toHaveBeenCalledWith('No plugins discovered.');
  });

  it('list shows discovered plugins with enabled state', async () => {
    vi.mocked(loader.getPluginAllowlist).mockReturnValue(['loom-plugin-a']);
    const fs = await import('fs');
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readdirSync).mockReturnValue(['loom-plugin-b'] as unknown as ReturnType<
      typeof fs.readdirSync
    >);
    await pluginCommand.parseAsync(['node', 'plugin', 'list']);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('loom-plugin-a [enabled]'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('loom-plugin-b [disabled]'));
  });

  it('verify valid plugin', async () => {
    vi.mocked(loader.verifyPlugin).mockResolvedValue({
      valid: true,
      plugin: {
        name: 'p',
        version: '1.0',
        register: async () => {},
      } as unknown as LoomPlugin,
    });
    await pluginCommand.parseAsync(['node', 'plugin', 'verify', 'pkg']);
    expect(logSpy).toHaveBeenCalledWith('Plugin "pkg" is valid (p@1.0).');
  });

  it('verify invalid plugin sets exitCode', async () => {
    vi.mocked(loader.verifyPlugin).mockResolvedValue({ valid: false, reason: 'bad' });
    await pluginCommand.parseAsync(['node', 'plugin', 'verify', 'pkg']);
    expect(errorSpy).toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('enable adds to allowlist', async () => {
    vi.mocked(loader.getPluginAllowlist).mockReturnValue([]);
    await pluginCommand.parseAsync(['node', 'plugin', 'enable', 'pkg']);
    expect(loader.setPluginAllowlist).toHaveBeenCalledWith(['pkg']);
    expect(logSpy).toHaveBeenCalledWith('Enabled pkg.');
  });

  it('enable does not duplicate', async () => {
    vi.mocked(loader.getPluginAllowlist).mockReturnValue(['pkg']);
    await pluginCommand.parseAsync(['node', 'plugin', 'enable', 'pkg']);
    expect(logSpy).toHaveBeenCalledWith('Enabled pkg.');
  });

  it('disable removes from allowlist', async () => {
    vi.mocked(loader.getPluginAllowlist).mockReturnValue(['pkg', 'other']);
    await pluginCommand.parseAsync(['node', 'plugin', 'disable', 'pkg']);
    expect(loader.setPluginAllowlist).toHaveBeenCalledWith(['other']);
    expect(logSpy).toHaveBeenCalledWith('Disabled pkg.');
  });
});
