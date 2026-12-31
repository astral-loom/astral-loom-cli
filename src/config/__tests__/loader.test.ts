import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONFIG_FILE_NAME,
  findProjectConfig,
  loadEffectiveConfig,
  readLayerFile,
  resetWarnings,
  resolveConfig,
  warnOnce,
} from '../loader.js';

let root: string;
const write = (dir: string, content: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, CONFIG_FILE_NAME), content);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'loom-loader-'));
  resetWarnings();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('findProjectConfig', () => {
  it('finds the nearest file walking up from a nested directory', () => {
    write(root, '{}');
    mkdirSync(join(root, 'a', 'b'), { recursive: true });
    write(join(root, 'a'), '{}');
    expect(findProjectConfig(join(root, 'a', 'b'))).toBe(join(root, 'a', CONFIG_FILE_NAME));
  });

  it('finds the file in the git root itself but never searches above it', () => {
    write(root, '{"network":"mainnet"}');
    mkdirSync(join(root, 'repo', '.git'), { recursive: true });
    mkdirSync(join(root, 'repo', 'src'), { recursive: true });
    // The config above the git root belongs to a different project.
    expect(findProjectConfig(join(root, 'repo', 'src'))).toBeUndefined();
    write(join(root, 'repo'), '{}');
    expect(findProjectConfig(join(root, 'repo', 'src'))).toBe(join(root, 'repo', CONFIG_FILE_NAME));
  });

  it('returns undefined when nothing is found before the filesystem root', () => {
    expect(findProjectConfig(root)).toBeUndefined();
  });

  it('defaults to the current working directory', () => {
    expect(() => findProjectConfig()).not.toThrow();
  });

  it('ignores a directory that happens to be named .loomrc.json', () => {
    mkdirSync(join(root, CONFIG_FILE_NAME));
    expect(findProjectConfig(root)).toBeUndefined();
  });
});

describe('readLayerFile', () => {
  it('reads string settings and tolerates a BOM', () => {
    write(root, '\uFEFF{"network":"mainnet","rpcUrl":"https://rpc.example"}');
    expect(readLayerFile(join(root, CONFIG_FILE_NAME))).toEqual({
      values: { network: 'mainnet', rpcUrl: 'https://rpc.example' },
    });
  });

  it('warns about malformed JSON instead of failing silently', () => {
    write(root, '{ not json');
    const layer = readLayerFile(join(root, CONFIG_FILE_NAME));
    expect(layer.values).toEqual({});
    expect(layer.warning).toContain('not valid JSON');
  });

  it('warns about a file that is not an object', () => {
    for (const body of ['[]', '"x"', 'null', '7']) {
      write(root, body);
      expect(readLayerFile(join(root, CONFIG_FILE_NAME)).warning).toContain(
        'expected a JSON object',
      );
    }
  });

  it('keeps string settings and warns about the rest', () => {
    write(root, '{"network":"testnet","retries":3,"flag":true}');
    const layer = readLayerFile(join(root, CONFIG_FILE_NAME));
    expect(layer.values).toEqual({ network: 'testnet' });
    expect(layer.warning).toContain('retries, flag');
  });

  it('warns about a file that cannot be read', () => {
    expect(readLayerFile(join(root, 'missing.json')).warning).toContain('Ignoring');
  });
});

describe('resolveConfig precedence', () => {
  const all = {
    cli: { network: 'cli-net' },
    env: { LOOM_NETWORK: 'env-net' } as NodeJS.ProcessEnv,
    project: { network: 'project-net' },
    global: { network: 'global-net' },
  };

  it('resolves each of the five layers in order', () => {
    expect(resolveConfig(all).network).toEqual({ value: 'cli-net', source: 'cli' });
    expect(resolveConfig({ ...all, cli: {} }).network).toEqual({ value: 'env-net', source: 'env' });
    expect(resolveConfig({ ...all, cli: {}, env: {} }).network).toEqual({
      value: 'project-net',
      source: 'project',
    });
    expect(resolveConfig({ ...all, cli: {}, env: {}, project: {} }).network).toEqual({
      value: 'global-net',
      source: 'global',
    });
    expect(resolveConfig({ env: {} }).network).toEqual({ value: 'testnet', source: 'default' });
  });

  it('treats empty values as unset', () => {
    expect(
      resolveConfig({ cli: { network: '' }, env: { LOOM_NETWORK: '' }, project: { network: 'p' } })
        .network.source,
    ).toBe('project');
  });

  it('attributes the endpoint settings to their own layers', () => {
    const resolved = resolveConfig({
      env: { LOOM_RPC_URL: 'https://env-rpc' } as NodeJS.ProcessEnv,
      project: { horizonUrl: 'https://project-horizon' },
      global: { network: 'mainnet' },
    });
    expect(resolved.rpcUrl).toEqual({ value: 'https://env-rpc', source: 'env' });
    expect(resolved.horizonUrl).toEqual({ value: 'https://project-horizon', source: 'project' });
    expect(resolved.network.source).toBe('global');
  });

  it('derives endpoint defaults from the effective network', () => {
    const testnet = resolveConfig({ env: {} });
    const mainnet = resolveConfig({ env: {}, global: { network: 'mainnet' } });
    expect(testnet.rpcUrl.source).toBe('default');
    expect(testnet.horizonUrl.value).toContain('testnet');
    expect(mainnet.horizonUrl.value).not.toBe(testnet.horizonUrl.value);
  });

  it('has no endpoint default for an unknown network', () => {
    const resolved = resolveConfig({ env: {}, global: { network: 'nowhere' } });
    expect(resolved.rpcUrl).toBeUndefined();
    expect(resolved.horizonUrl).toBeUndefined();
  });

  it('includes extra keys from files, sorted after the known ones', () => {
    const resolved = resolveConfig({ env: {}, project: { zeta: '1' }, global: { alpha: '2' } });
    expect(Object.keys(resolved)).toEqual(['network', 'rpcUrl', 'horizonUrl', 'alpha', 'zeta']);
    expect(resolved.alpha.source).toBe('global');
    expect(resolved.zeta.source).toBe('project');
  });

  it('reads process.env when none is passed', () => {
    vi.stubEnv('LOOM_NETWORK', 'futurenet');
    expect(resolveConfig().network).toEqual({ value: 'futurenet', source: 'env' });
    vi.unstubAllEnvs();
  });
});

describe('loadEffectiveConfig', () => {
  it('overlays project on global and env on both', () => {
    write(root, '{"network":"project-net","rpcUrl":"https://project-rpc"}');
    const merged = loadEffectiveConfig({
      cwd: root,
      global: { network: 'global-net', source: 'S...', horizonUrl: 'https://g' },
      env: { LOOM_NETWORK: 'env-net' } as NodeJS.ProcessEnv,
    });
    expect(merged).toEqual({
      network: 'env-net',
      rpcUrl: 'https://project-rpc',
      source: 'S...',
      horizonUrl: 'https://g',
    });
  });

  it('warns once about a malformed project file and keeps using global settings', () => {
    write(root, 'nope');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const input = { cwd: root, global: { network: 'mainnet' }, env: {} };
    expect(loadEffectiveConfig(input)).toEqual({ network: 'mainnet' });
    loadEffectiveConfig(input);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0][0])).toContain('not valid JSON');
    errors.mockRestore();
  });

  it('works with no project file and the real environment', () => {
    expect(loadEffectiveConfig({ cwd: root, global: { a: 'b' } })).toMatchObject({ a: 'b' });
  });
});

describe('warnOnce', () => {
  it('prints each distinct message once', () => {
    const print = vi.fn();
    warnOnce('x', print);
    warnOnce('x', print);
    warnOnce('y', print);
    expect(print).toHaveBeenCalledTimes(2);
  });
});
