import { describe, it, expect } from 'vitest';
import { validateConfig, migrateConfig, isLegacyConfig, SCHEMA_VERSION } from './schema.js';

describe('config schema', () => {
  it('rejects non-object root', () => {
    const r = validateConfig(null);
    expect(r.valid).toBe(false);
    expect(r.errors[0].message).toContain('JSON object');
    const r2 = validateConfig('str');
    expect(r2.valid).toBe(false);
    const r3 = validateConfig([]);
    expect(r3.valid).toBe(false);
    const r4 = validateConfig(42);
    expect(r4.valid).toBe(false);
  });

  it('validates empty object', () => {
    const r = validateConfig({});
    expect(r.valid).toBe(true);
    expect(r.errors).toEqual([]);
    expect(r.version).toBe(0);
  });

  it('validates schemaVersion', () => {
    expect(validateConfig({ schemaVersion: 1 }).valid).toBe(true);
    expect(validateConfig({ schemaVersion: 1 }).version).toBe(1);
    const bad = validateConfig({ schemaVersion: 'x' });
    expect(bad.valid).toBe(false);
    expect(bad.errors[0].path).toBe('schemaVersion');
    const bad2 = validateConfig({ schemaVersion: 1.5 });
    expect(bad2.valid).toBe(false);
    const unsupported = validateConfig({ schemaVersion: 99 });
    expect(unsupported.valid).toBe(false);
    expect(unsupported.errors[0].message).toContain('Unsupported');
    const zero = validateConfig({ schemaVersion: 0 });
    expect(zero.valid).toBe(true);
  });

  it('validates network', () => {
    expect(validateConfig({ network: 'mainnet' }).valid).toBe(true);
    expect(validateConfig({ network: 'testnet' }).valid).toBe(true);
    expect(validateConfig({ network: 'futurenet' }).valid).toBe(true);
    const bad = validateConfig({ network: 'bogus' });
    expect(bad.valid).toBe(false);
    expect(bad.errors[0].path).toBe('network');
    const bad2 = validateConfig({ network: 5 });
    expect(bad2.valid).toBe(false);
  });

  it('validates rpcUrl and horizonUrl', () => {
    expect(validateConfig({ rpcUrl: 'https://example.com' }).valid).toBe(true);
    expect(validateConfig({ horizonUrl: 'http://example.com' }).valid).toBe(true);
    expect(validateConfig({ rpcUrl: 'ftp://x' }).valid).toBe(false);
    expect(validateConfig({ horizonUrl: 'not-a-url' }).valid).toBe(false);
    expect(validateConfig({ rpcUrl: 123 }).valid).toBe(false);
  });

  it('validates profiles', () => {
    const ok = validateConfig({
      profiles: { a: { network: 'testnet', rpcUrl: 'https://x.com' } },
    });
    expect(ok.valid).toBe(true);
    const badProfile = validateConfig({ profiles: 'x' });
    expect(badProfile.valid).toBe(false);
    expect(badProfile.errors[0].path).toBe('profiles');
    const badProfile2 = validateConfig({ profiles: { a: 'x' } });
    expect(badProfile2.valid).toBe(false);
    expect(badProfile2.errors[0].path).toBe('profiles.a');
    const badNet = validateConfig({ profiles: { a: { network: 'nope' } } });
    expect(badNet.valid).toBe(false);
    expect(badNet.errors[0].path).toBe('profiles.a.network');
    const badUrl = validateConfig({ profiles: { a: { rpcUrl: 'bad' } } });
    expect(badUrl.valid).toBe(false);
    expect(badUrl.errors[0].path).toBe('profiles.a.rpcUrl');
    const badUrl2 = validateConfig({ profiles: { a: { horizonUrl: 'bad' } } });
    expect(badUrl2.valid).toBe(false);
    expect(badUrl2.errors[0].path).toBe('profiles.a.horizonUrl');
    const badUrlType = validateConfig({ profiles: { a: { rpcUrl: 5 } } });
    expect(badUrlType.valid).toBe(false);
  });

  it('validates aliases', () => {
    expect(validateConfig({ aliases: { a: 'b' } }).valid).toBe(true);
    const bad = validateConfig({ aliases: 'x' });
    expect(bad.valid).toBe(false);
    expect(bad.errors[0].path).toBe('aliases');
    const bad2 = validateConfig({ aliases: { a: 5 } });
    expect(bad2.valid).toBe(false);
    expect(bad2.errors[0].path).toBe('aliases.a');
  });

  it('validates plugins', () => {
    expect(validateConfig({ plugins: ['a', 'b'] }).valid).toBe(true);
    const bad = validateConfig({ plugins: 'x' });
    expect(bad.valid).toBe(false);
    expect(bad.errors[0].path).toBe('plugins');
    const bad2 = validateConfig({ plugins: [1, 2] });
    expect(bad2.valid).toBe(false);
    expect(bad2.errors[0].path).toBe('plugins');
  });

  it('isLegacyConfig', () => {
    expect(isLegacyConfig({})).toBe(true);
    expect(isLegacyConfig({ schemaVersion: 1 })).toBe(false);
    expect(isLegacyConfig(null)).toBe(false);
    expect(isLegacyConfig('x')).toBe(false);
    expect(isLegacyConfig([])).toBe(false);
  });

  it('migrateConfig handles non-object', () => {
    const m = migrateConfig(null);
    expect(m.schemaVersion).toBe(SCHEMA_VERSION);
    const m2 = migrateConfig('x');
    expect(m2.schemaVersion).toBe(SCHEMA_VERSION);
    const m3 = migrateConfig([]);
    expect(m3.schemaVersion).toBe(SCHEMA_VERSION);
  });

  it('migrateConfig copies scalars, aliases, plugins, profiles, and extra strings', () => {
    const raw = {
      network: 'testnet',
      rpcUrl: 'https://r.com',
      horizonUrl: 'https://h.com',
      aliases: { a: 'b' },
      plugins: ['p'],
      profiles: { dev: { network: 'mainnet' } },
      foo: 'bar',
      num: 5,
      schemaVersion: 0,
    };
    const m = migrateConfig(raw);
    expect(m.schemaVersion).toBe(SCHEMA_VERSION);
    expect(m.network).toBe('testnet');
    expect(m.rpcUrl).toBe('https://r.com');
    expect(m.horizonUrl).toBe('https://h.com');
    expect(m.aliases).toEqual({ a: 'b' });
    expect(m.plugins).toEqual(['p']);
    expect(m.profiles).toEqual({ dev: { network: 'mainnet' } });
    expect((m as Record<string, unknown>).foo).toBe('bar');
    expect((m as Record<string, unknown>).num).toBeUndefined();
  });

  it('migrateConfig skips invalid aliases/plugins', () => {
    const m = migrateConfig({ aliases: 'x', plugins: [1, 2] });
    expect(m.aliases).toBeUndefined();
    expect(m.plugins).toBeUndefined();
  });

  it('migrateConfig does not copy invalid network types', () => {
    const m = migrateConfig({ network: 5, rpcUrl: 5 });
    expect(m.network).toBeUndefined();
    expect(m.rpcUrl).toBeUndefined();
  });

  it('SCHEMA_VERSION is 1', () => {
    expect(SCHEMA_VERSION).toBe(1);
  });
});
