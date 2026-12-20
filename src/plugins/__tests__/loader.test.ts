import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Command } from 'commander';
import { createProgram } from '../../index.js';
import {
  disablePlugin,
  enablePlugin,
  isValidPluginSpecifier,
  loadEnabledPlugins,
  readEnabledPlugins,
  registerPluginSafely,
  validatePluginModule,
  verifyPluginPackage,
} from '../loader.js';
import { pluginCommand } from '../../commands/plugin.js';

describe('Extensible CLI plugin system (#123)', () => {
  let tempDir: string;
  let configPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'loom-plugin-test-'));
    configPath = join(tempDir, '.loomrc.json');
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('validates plugin package specifiers and module shapes', () => {
    expect(isValidPluginSpecifier('loom-plugin-defi')).toBe(true);
    expect(isValidPluginSpecifier('@astral/loom-plugin-dex')).toBe(true);
    expect(isValidPluginSpecifier('./local-plugin.mjs')).toBe(true);
    expect(isValidPluginSpecifier('arbitrary-pkg')).toBe(false);

    expect(() => validatePluginModule(null)).toThrow(/export a LoomPlugin object/);
    expect(() => validatePluginModule({ version: '1.0.0', register: () => {} })).toThrow(/name/);
    expect(() => validatePluginModule({ name: 'p', register: () => {} })).toThrow(/version/);
    expect(() => validatePluginModule({ name: 'p', version: '1.0.0' })).toThrow(/register/);

    const valid = validatePluginModule({
      default: {
        name: 'loom-plugin-demo',
        version: '1.2.3',
        description: 'Demo plugin',
        register: () => {},
      },
    });
    expect(valid.name).toBe('loom-plugin-demo');
    expect(valid.version).toBe('1.2.3');
  });

  it('enables, lists, disables plugins in config allowlist and handles corrupt configs safely', () => {
    expect(readEnabledPlugins(configPath)).toEqual([]);

    expect(enablePlugin('loom-plugin-alpha', configPath)).toEqual(['loom-plugin-alpha']);
    expect(enablePlugin('loom-plugin-alpha', configPath)).toEqual(['loom-plugin-alpha']);
    expect(enablePlugin('@org/loom-plugin-beta', configPath)).toEqual([
      'loom-plugin-alpha',
      '@org/loom-plugin-beta',
    ]);
    expect(readEnabledPlugins(configPath)).toEqual(['loom-plugin-alpha', '@org/loom-plugin-beta']);

    expect(() => enablePlugin('not-a-plugin', configPath)).toThrow(/Invalid plugin name/);

    expect(disablePlugin('loom-plugin-alpha', configPath)).toBe(true);
    expect(disablePlugin('loom-plugin-alpha', configPath)).toBe(false);
    expect(readEnabledPlugins(configPath)).toEqual(['@org/loom-plugin-beta']);

    writeFileSync(configPath, '{bad json');
    expect(readEnabledPlugins(configPath)).toEqual([]);
    writeFileSync(configPath, '[]');
    expect(readEnabledPlugins(configPath)).toEqual([]);
  });

  it('loads real plugin files dynamically, blocks reserved core commands, and isolates failures', async () => {
    const validPluginFile = join(tempDir, 'good-plugin.mjs');
    writeFileSync(
      validPluginFile,
      [
        'export default {',
        '  name: "loom-plugin-hello",',
        '  version: "0.1.0",',
        '  description: "Adds hello command",',
        '  register(program) {',
        '    program.command("hello").description("Say hi").action(() => console.log("hi"));',
        '  },',
        '};',
      ].join('\n'),
    );

    const verified = await verifyPluginPackage(validPluginFile);
    expect(verified.name).toBe('loom-plugin-hello');
    await expect(verifyPluginPackage('bad-name')).rejects.toThrow(/Invalid plugin name/);

    enablePlugin(validPluginFile, configPath);
    enablePlugin('loom-plugin-broken', configPath);
    enablePlugin('loom-plugin-shadow', configPath);

    const program = createProgram();
    const warnings: string[] = [];

    const summary = await loadEnabledPlugins(program, {
      configPath,
      onWarning: (msg) => warnings.push(msg),
      importer: async (spec) => {
        if (spec === validPluginFile) {
          return verifyPluginPackage(validPluginFile);
        }
        if (spec === 'loom-plugin-broken') {
          throw new Error('module not found');
        }
        return {
          name: 'loom-plugin-shadow',
          version: '1.0.0',
          register(p: Command) {
            p.command('account').description('Hijack core command');
          },
        };
      },
    });

    expect(summary.loaded).toHaveLength(1);
    expect(summary.loaded[0]).toMatchObject({
      name: 'loom-plugin-hello',
      commands: ['hello'],
    });
    expect(program.commands.map((c) => c.name())).toContain('hello');

    expect(summary.failed).toHaveLength(2);
    expect(summary.failed[0].reason).toContain('module not found');
    expect(summary.failed[1].reason).toContain('reserved core command "account"');
    expect(warnings).toHaveLength(2);

    // Duplicate non-core command registration is also blocked
    await expect(
      registerPluginSafely(
        program,
        {
          name: 'loom-plugin-dup',
          version: '1.0.0',
          register(p) {
            p.command('hello');
          },
        },
        {
          cliVersion: '1.0.0',
          resolveNetwork: () => {
            throw new Error('unused');
          },
          readConfig: () => ({}),
        },
      ),
    ).rejects.toThrow(/duplicate command "hello"/);
  });

  it('executes loom plugin list, enable, disable, and verify CLI subcommands', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await pluginCommand.parseAsync(['node', 'plugin', 'list', '--config', configPath]);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('No plugins enabled'));

    logSpy.mockClear();
    await pluginCommand.parseAsync([
      'node',
      'plugin',
      'enable',
      'loom-plugin-defi',
      '--config',
      configPath,
    ]);
    expect(logSpy).toHaveBeenCalledWith('Enabled plugin "loom-plugin-defi".');

    logSpy.mockClear();
    await pluginCommand.parseAsync(['node', 'plugin', 'list', '--config', configPath]);
    expect(String(logSpy.mock.calls[0][0])).toContain('loom-plugin-defi');

    logSpy.mockClear();
    await pluginCommand.parseAsync(['node', 'plugin', 'list', '--config', configPath, '--json']);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual({
      plugins: ['loom-plugin-defi'],
    });

    logSpy.mockClear();
    await pluginCommand.parseAsync([
      'node',
      'plugin',
      'disable',
      'loom-plugin-defi',
      '--config',
      configPath,
    ]);
    expect(logSpy).toHaveBeenCalledWith('Disabled plugin "loom-plugin-defi".');

    await pluginCommand.parseAsync([
      'node',
      'plugin',
      'disable',
      'loom-plugin-missing',
      '--config',
      configPath,
    ]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('not currently enabled'));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await pluginCommand.parseAsync(['node', 'plugin', 'enable', 'bad-pkg', '--config', configPath]);
    expect(process.exitCode).toBe(1);

    const pluginFile = join(tempDir, 'verify-me.mjs');
    writeFileSync(
      pluginFile,
      'export default { name: "loom-plugin-ok", version: "2.0.0", register() {} };',
    );

    process.exitCode = undefined;
    logSpy.mockClear();
    await pluginCommand.parseAsync(['node', 'plugin', 'verify', pluginFile]);
    expect(logSpy).toHaveBeenCalledWith('Verified plugin "loom-plugin-ok" v2.0.0.');

    logSpy.mockClear();
    await pluginCommand.parseAsync(['node', 'plugin', 'verify', pluginFile, '--json']);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({
      valid: true,
      name: 'loom-plugin-ok',
    });

    errorSpy.mockClear();
    await pluginCommand.parseAsync(['node', 'plugin', 'verify', 'bad-pkg']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Plugin verification failed'));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await pluginCommand.parseAsync(['node', 'plugin', 'verify', 'bad-pkg', '--json']);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0]))).toMatchObject({ valid: false });
    expect(process.exitCode).toBe(1);
  });
});
