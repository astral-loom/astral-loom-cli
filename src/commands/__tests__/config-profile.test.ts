import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { Keypair, Networks } from '@stellar/stellar-sdk';

const horizon = vi.hoisted(() => ({
  servers: [] as { url: string; options?: { allowHttp?: boolean } }[],
}));

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  return {
    ...actual,
    Horizon: {
      ...actual.Horizon,
      Server: class {
        constructor(url: string, options?: { allowHttp?: boolean }) {
          horizon.servers.push({ url, options });
        }
        accounts() {
          return {
            accountId: () => ({ call: async () => Promise.reject(new Error('stop here')) }),
          };
        }
      },
    },
  };
});

// A real home directory: these tests are about what ends up in ~/.loomrc.json.
let home: string;
let file: string;
let config: typeof import('../config.js');
let network: typeof import('../../network.js');
let loader: typeof import('../../config/loader.js');
let aliases: typeof import('../../config/aliases.js');
let watch: typeof import('../contract-watch.js');
let balance: typeof import('../../handlers/balance.js');
let account: typeof import('../../handlers/account.js');

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'loom-profiles-'));
  file = join(home, '.loomrc.json');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.resetModules();
  config = await import('../config.js');
  network = await import('../../network.js');
  loader = await import('../../config/loader.js');
  aliases = await import('../../config/aliases.js');
  watch = await import('../contract-watch.js');
  balance = await import('../../handlers/balance.js');
  account = await import('../../handlers/account.js');
}, 120_000);

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const LOCAL = {
  horizonUrl: 'http://localhost:8000',
  rpcUrl: 'http://localhost:8000/rpc',
  networkPassphrase: 'Standalone Network ; February 2017',
};
const PRIVATE = {
  horizonUrl: 'https://horizon.example.org',
  rpcUrl: 'https://rpc.example.org',
  networkPassphrase: 'Example Network',
};
const KEY = Keypair.random().publicKey();

describe('network profiles', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  const printed = (spy: ReturnType<typeof vi.spyOn>) =>
    spy.mock.calls.map((call: unknown[]) => call.join(' ')).join('\n');
  const save = (value: unknown) => writeFileSync(file, JSON.stringify(value));
  const saved = () => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;

  /** Runs `loom config ...` on options reset to their defaults. */
  async function run(...args: string[]): Promise<void> {
    const profile = config.configCommand.commands.find((c) => c.name() === 'profile');
    for (const command of [...config.configCommand.commands, ...(profile?.commands ?? [])]) {
      for (const option of command.options) {
        command.setOptionValueWithSource(option.attributeName(), option.defaultValue, 'default');
      }
    }
    await config.configCommand.parseAsync(['node', 'config', ...args]);
  }
  const endpoints = (profile: typeof LOCAL) => [
    ...['--horizon-url', profile.horizonUrl, '--rpc-url', profile.rpcUrl],
    ...['--network-passphrase', profile.networkPassphrase],
  ];

  beforeEach(() => {
    rmSync(file, { force: true });
    horizon.servers = [];
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('adds a profile, keeps every other setting, and resolves it', async () => {
    save({ network: 'testnet', rpcUrl: 'https://saved.example.org', plugins: ['a'] });
    await run(
      ...['profile', 'add', 'local', ...endpoints(LOCAL), '--allow-http'],
      ...['--explorer-base', 'http://localhost:9000/', '--friendbot-url'],
      'http://localhost:8000/friendbot',
    );
    expect(process.exitCode).toBeUndefined();
    const stored = {
      ...LOCAL,
      explorerBase: 'http://localhost:9000',
      friendbotUrl: 'http://localhost:8000/friendbot',
    };
    expect(saved()).toEqual({
      network: 'testnet',
      rpcUrl: 'https://saved.example.org',
      plugins: ['a'],
      profiles: { local: stored },
    });
    expect(network.resolveNetwork('local')).toEqual({ name: 'local', ...stored, profile: true });
    expect(config.validateConfigFile()).toEqual({ valid: true, errors: [] });
  });

  it.each([
    ['plain http without --allow-http', 'x', LOCAL, [], 'Insecure http://'],
    [
      'a remote http URL',
      'x',
      { ...PRIVATE, rpcUrl: 'http://a.org' },
      ['--allow-http'],
      'Insecure',
    ],
    ['a malformed URL', 'x', { ...PRIVATE, horizonUrl: 'nope' }, [], 'Invalid endpoint URL'],
    ['a blank passphrase', 'x', { ...PRIVATE, networkPassphrase: '  ' }, [], 'cannot be empty'],
    ['an unusable name', 'My Net', PRIVATE, [], 'Invalid profile name "My Net"'],
    ['a built-in name', 'mainnet', PRIVATE, [], '"mainnet" is a built-in network'],
  ])('refuses %s and writes nothing', async (_label, name, profile, flags, message) => {
    await run('profile', 'add', name, ...endpoints(profile), ...flags);
    expect(process.exitCode).toBe(2);
    expect(printed(errorSpy)).toContain(message);
    expect(existsSync(file)).toBe(false);
  });

  it('replaces an existing profile only with --force', async () => {
    await run('profile', 'add', 'private', ...endpoints(PRIVATE));
    const changed = { ...PRIVATE, networkPassphrase: 'Changed' };
    await run('profile', 'add', 'private', ...endpoints(changed));
    expect(process.exitCode).toBe(2);
    expect(printed(errorSpy)).toContain('already exists');
    expect(saved().profiles).toEqual({ private: PRIVATE });
    await run('profile', 'add', 'private', ...endpoints(changed), '--force');
    expect(saved().profiles).toEqual({ private: changed });
  });

  it('overrides a built-in network with --force and restores it the same way', async () => {
    await run('profile', 'add', 'testnet', ...endpoints(PRIVATE), '--force');
    expect(network.resolveNetwork('testnet').rpcUrl).toBe(PRIVATE.rpcUrl);

    await run('profile', 'remove', 'testnet');
    expect(process.exitCode).toBe(2);
    expect(network.resolveNetwork('testnet').rpcUrl).toBe(PRIVATE.rpcUrl);

    await run('profile', 'use', 'testnet');
    await run('profile', 'remove', 'testnet', '--force');
    expect(network.resolveNetwork('testnet')).toBe(network.CLI_NETWORKS.testnet);
    expect(saved()).toEqual({ network: 'testnet' });

    await run('profile', 'remove', 'testnet', '--force');
    expect(printed(errorSpy)).toContain('cannot be removed');
  });

  it('removes a profile and stops using it as the default', async () => {
    save({ network: 'private', profiles: { private: PRIVATE, local: LOCAL } });
    await run('profile', 'remove', 'private');
    expect(saved()).toEqual({ profiles: { local: LOCAL } });
    expect(printed(logSpy)).toContain('commands use testnet again');
    await run('profile', 'remove', 'private');
    expect(process.exitCode).toBe(2);
    expect(printed(errorSpy)).toContain('Unknown profile "private"');
  });

  it('selects, lists and shows networks', async () => {
    await run('profile', 'list');
    expect(printed(logSpy)).toContain('* testnet  https://horizon-testnet.stellar.org  (built-in)');

    save({ profiles: { private: PRIVATE } });
    await run('profile', 'use', 'private');
    expect(saved().network).toBe('private');
    await run('profile', 'use', 'nope');
    expect(process.exitCode).toBe(2);
    expect(printed(errorSpy)).toContain('testnet, mainnet, futurenet, private');

    logSpy.mockClear();
    await run('profile', 'list');
    expect(printed(logSpy)).toContain('* private  https://horizon.example.org');
    logSpy.mockClear();
    await run('profile', 'list', '--json');
    const list = JSON.parse(printed(logSpy)) as Record<string, unknown>[];
    expect(list.map((n) => [n.name, n.builtIn, n.default])).toEqual([
      ['testnet', true, false],
      ['mainnet', true, false],
      ['futurenet', true, false],
      ['private', false, true],
    ]);

    logSpy.mockClear();
    await run('profile', 'show', 'private');
    expect(printed(logSpy)).toContain('networkPassphrase = Example Network');
    logSpy.mockClear();
    await run('profile', 'show', 'private', '--json');
    expect(JSON.parse(printed(logSpy))).toEqual({ name: 'private', ...PRIVATE, builtIn: false });
  });

  it('never rewrites a config file it cannot understand', async () => {
    for (const content of ['{broken', '[]', '{"profiles":"x"}']) {
      writeFileSync(file, content);
      await run('profile', 'add', 'private', ...endpoints(PRIVATE));
      expect(process.exitCode).toBe(1);
      expect(printed(errorSpy)).toContain('left unchanged');
      expect(readFileSync(file, 'utf8')).toBe(content);
    }
  });

  it('keeps profiles when config set and unset rewrite the file', async () => {
    save({ profiles: { private: PRIVATE } });
    await run('set', 'network', 'private');
    await run('set', 'theme', 'dark');
    await run('unset', 'theme');
    expect(saved()).toEqual({ network: 'private', profiles: { private: PRIVATE } });
    await run('set', 'profiles', 'x');
    expect(process.exitCode).toBe(2);
    expect(saved().profiles).toEqual({ private: PRIVATE });
  });

  it('leaves files without profiles working as before', () => {
    save({ network: 'futurenet', rpcUrl: 'https://saved.example.org' });
    expect(config.readConfig()).toEqual({
      network: 'futurenet',
      rpcUrl: 'https://saved.example.org',
    });
    const testnet = network.resolveNetwork('testnet');
    expect(network.savedEndpoint(config.readConfig(), testnet, 'rpcUrl')).toBe(
      'https://saved.example.org',
    );
    expect(network.savedEndpoint(config.readConfig(), testnet, 'horizonUrl')).toBeUndefined();
  });

  it('ignores incomplete entries, and never lets one shadow a built-in network', () => {
    save({
      profiles: { testnet: { rpcUrl: 'https://x.org' }, half: { network: 'testnet' }, n: null },
    });
    expect(network.networkNames()).toEqual(['testnet', 'mainnet', 'futurenet']);
    expect(network.resolveNetwork('testnet')).toBe(network.CLI_NETWORKS.testnet);
    save({ profiles: 'x' });
    expect(network.networkNames()).toHaveLength(3);
  });

  it('uses the endpoints of a profile over flat saved ones, but not over LOOM_* variables', () => {
    const flat = { rpcUrl: 'https://saved.example.org', horizonUrl: 'https://h.example.org' };
    save({ network: 'private', ...flat, profiles: { private: PRIVATE } });
    const profile = network.resolveNetwork('private');
    expect(network.savedEndpoint(flat, profile, 'rpcUrl')).toBeUndefined();
    const shown = loader.resolveConfig({ global: { network: 'private', ...flat }, env: {} });
    expect(shown.rpcUrl).toEqual({ value: PRIVATE.rpcUrl, source: 'profile' });
    expect(shown.horizonUrl).toEqual({ value: PRIVATE.horizonUrl, source: 'profile' });

    const env = { LOOM_RPC_URL: 'https://env.example.org' };
    expect(loader.resolveConfig({ global: { network: 'private' }, env }).rpcUrl.source).toBe('env');
    vi.stubEnv('LOOM_RPC_URL', env.LOOM_RPC_URL);
    vi.stubEnv('LOOM_HORIZON_URL', '');
    expect(network.savedEndpoint(flat, profile, 'rpcUrl')).toBe(env.LOOM_RPC_URL);
    expect(network.savedEndpoint(flat, profile, 'horizonUrl')).toBeUndefined();
    vi.stubEnv('LOOM_RPC_URL', '');
  });

  it('allows plain http only for the endpoints a profile was saved with', () => {
    save({ profiles: { local: LOCAL } });
    const local = network.resolveNetwork('local');
    expect(network.httpAllowed(LOCAL.rpcUrl, local, undefined)).toBe(true);
    expect(network.httpAllowed('http://localhost:1', local, undefined)).toBe(false);
    expect(network.httpAllowed('http://localhost:1', local, true)).toBe(true);
    const testnet = network.resolveNetwork('testnet');
    expect(network.httpAllowed(testnet.rpcUrl, testnet, undefined)).toBe(false);
  });

  it('rejects a hand-written profile with an unsafe endpoint', () => {
    save({ profiles: { bad: { ...PRIVATE, rpcUrl: 'http://remote.example.org' } } });
    expect(() => network.resolveNetwork('bad')).toThrow('Insecure http://');
  });

  it('accepts profile names as alias scopes', () => {
    save({ profiles: { private: PRIVATE } });
    expect(aliases.validateAliasNetwork('private')).toBe('private');
    expect(() => aliases.validateAliasNetwork('other')).toThrow('Invalid network "other"');
  });

  it('keeps contract-watch off mainnet when a profile carries its passphrase', () => {
    save({ profiles: { prod: { ...PRIVATE, networkPassphrase: Networks.PUBLIC } } });
    expect(() => watch.resolveWatchNetwork('prod')).toThrow('uses the mainnet network passphrase');
  });

  it('runs balance and account commands against a local profile with -n local', async () => {
    save({ horizonUrl: 'https://saved.example.org', profiles: { local: LOCAL } });
    const command = new Command().option('-n, --network <network>');
    command.setOptionValueWithSource('network', 'local', 'cli');
    await balance.runBalance(KEY, { network: 'local' }, command);
    await account.runAccountInspect(KEY, { network: 'local' }, command);
    expect(horizon.servers).toEqual([
      { url: LOCAL.horizonUrl, options: expect.objectContaining({ allowHttp: true }) },
      { url: LOCAL.horizonUrl, options: { allowHttp: true } },
    ]);
    expect(printed(errorSpy)).toContain('stop here');
  });
});
