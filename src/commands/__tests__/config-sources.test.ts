import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

let home: string;
let project: string;
let saved: Record<string, string | undefined>;
let mod: typeof import('../config.js');
let cwdSpy: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'loom-home-'));
  project = mkdtempSync(join(tmpdir(), 'loom-project-'));
  mkdirSync(join(project, '.git'));
  saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  vi.resetModules();
  mod = await import('../config.js');
});

afterAll(() => {
  process.env.HOME = saved.HOME;
  process.env.USERPROFILE = saved.USERPROFILE;
  rmSync(home, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
});

describe('project-local config and sources', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  const out = () => logSpy.mock.calls.map((c: unknown[]) => c.map(String).join(' ')).join('\n');
  const run = (...args: string[]) => mod.configCommand.parseAsync(['node', 'loom', ...args]);

  beforeEach(() => {
    for (const sub of mod.configCommand.commands) {
      for (const option of sub.options) {
        sub.setOptionValueWithSource(option.attributeName(), undefined, 'default');
      }
    }
    rmSync(mod.CONFIG_PATH, { force: true });
    rmSync(join(project, '.loomrc.json'), { force: true });
    delete process.env.LOOM_NETWORK;
    delete process.env.LOOM_RPC_URL;
    delete process.env.LOOM_HORIZON_URL;
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(project);
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    cwdSpy.mockRestore();
    vi.restoreAllMocks();
    delete process.env.LOOM_NETWORK;
    process.exitCode = undefined;
  });

  it('readConfig applies global < project < env', () => {
    writeFileSync(
      mod.CONFIG_PATH,
      JSON.stringify({ network: 'global-net', source: 'S1', rpcUrl: 'https://g' }),
    );
    writeFileSync(
      join(project, '.loomrc.json'),
      JSON.stringify({ network: 'project-net', rpcUrl: 'https://p' }),
    );
    expect(mod.readConfig()).toMatchObject({
      network: 'project-net',
      rpcUrl: 'https://p',
      source: 'S1',
    });
    process.env.LOOM_NETWORK = 'env-net';
    expect(mod.readConfig().network).toBe('env-net');
    expect(mod.readGlobalConfig().network).toBe('global-net');
  });

  it('config set never writes project or env values into the global file', async () => {
    writeFileSync(join(project, '.loomrc.json'), JSON.stringify({ network: 'project-net' }));
    process.env.LOOM_NETWORK = 'env-net';
    await run('set', 'source', 'S2');
    const saved = JSON.parse(readFileSync(mod.CONFIG_PATH, 'utf8'));
    expect(saved).toEqual({ source: 'S2' });
  });

  it('list --sources attributes every setting to its layer', async () => {
    writeFileSync(mod.CONFIG_PATH, JSON.stringify({ horizonUrl: 'https://global-horizon' }));
    writeFileSync(join(project, '.loomrc.json'), JSON.stringify({ network: 'mainnet' }));
    process.env.LOOM_RPC_URL = 'https://env-rpc';
    await run('list', '--sources', '--json');
    const rows = JSON.parse(out()) as Array<{
      key: string;
      source: string;
      value: string;
      path: string;
    }>;
    const by = Object.fromEntries(rows.map((r) => [r.key, r]));
    expect(by.network).toMatchObject({
      value: 'mainnet',
      source: 'project',
      path: join(project, '.loomrc.json'),
    });
    expect(by.rpcUrl).toMatchObject({ value: 'https://env-rpc', source: 'env', path: '' });
    expect(by.horizonUrl).toMatchObject({ source: 'global', path: mod.CONFIG_PATH });
    delete process.env.LOOM_RPC_URL;
  });

  it('shows the defaults and the cli layer with where', async () => {
    await run('where', '--network', 'futurenet', '--format', 'csv');
    const lines = out().split('\r\n');
    expect(lines[0]).toBe('key,value,source,path');
    expect(lines[1]).toBe('network,futurenet,cli,');
    expect(out()).toContain('default');
  });

  it('renders a table by default', async () => {
    await run('where');
    expect(out()).toContain('source');
    expect(out()).toContain('testnet');
  });

  it('plain list still prints only the global file', async () => {
    writeFileSync(join(project, '.loomrc.json'), JSON.stringify({ network: 'project-net' }));
    await run('list');
    expect(out()).toContain('No configuration values set.');
    writeFileSync(mod.CONFIG_PATH, JSON.stringify({ source: 'S3' }));
    logSpy.mockClear();
    await run('list');
    expect(out()).toContain('source = S3');
  });

  it('warns clearly about a malformed project file and falls back to global values', async () => {
    writeFileSync(join(project, '.loomrc.json'), '{ broken');
    writeFileSync(mod.CONFIG_PATH, JSON.stringify({ network: 'global-net' }));
    const { resetWarnings } = await import('../../config/loader.js');
    resetWarnings();
    expect(mod.readConfig().network).toBe('global-net');
    expect(errorSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')).toContain(
      'not valid JSON',
    );
  });

  it('rejects an unknown --format', async () => {
    await run('where', '--format', 'xml');
    expect(process.exitCode).not.toBe(0);
  });
});
