import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Horizon, Keypair, Networks } from '@stellar/stellar-sdk';
import {
  parseToml,
  isLocalFileTarget,
  normalizeDomain,
  lintStellarToml,
  verifyIssuersOnChain,
  buildValidationResult,
  stellarTomlCommand,
  SEP0001_MAX_SIZE_BYTES,
} from '../stellar-toml.js';

const VALID_KEY_1 = Keypair.random().publicKey();
const VALID_KEY_2 = Keypair.random().publicKey();

const VALID_TOML = `
# SEP-0001 stellar.toml
VERSION = "2.0.0"
NETWORK_PASSPHRASE = "${Networks.PUBLIC}"
SIGNING_KEY = "${VALID_KEY_1}"
FEDERATION_SERVER = "https://example.com/federation"
AUTH_SERVER = "https://example.com/auth"
HORIZON_URL = "https://horizon.stellar.org"

ACCOUNTS = [
  "${VALID_KEY_1}",
  "${VALID_KEY_2}",
]

[DOCUMENTATION]
ORG_NAME = 'Example Anchor'
ORG_OFFICIAL_EMAIL = "ops@example.com"

[[CURRENCIES]]
code = "USDC"
issuer = "${VALID_KEY_1}"
display_decimals = 2
is_asset_anchored = true
`;

describe('parseToml', () => {
  it('parses strings, numbers, booleans, arrays, tables, and array-of-tables', () => {
    const parsed = parseToml(VALID_TOML);
    expect(parsed.VERSION).toBe('2.0.0');
    expect(parsed.NETWORK_PASSPHRASE).toBe(Networks.PUBLIC);
    expect(parsed.SIGNING_KEY).toBe(VALID_KEY_1);
    expect(parsed.ACCOUNTS).toEqual([VALID_KEY_1, VALID_KEY_2]);
    expect(parsed.DOCUMENTATION).toEqual({
      ORG_NAME: 'Example Anchor',
      ORG_OFFICIAL_EMAIL: 'ops@example.com',
    });
    expect(parsed.CURRENCIES).toEqual([
      {
        code: 'USDC',
        issuer: VALID_KEY_1,
        display_decimals: 2,
        is_asset_anchored: true,
      },
    ]);
  });

  it('handles inline comments, escaped quotes, empty arrays, false, and nested arrays', () => {
    const raw = `
A = "hello \\"world\\" # not a comment" # trailing comment
B = 'single # not a comment' # trailing
C = []
D = false
E = [[1, 2], ["a,b", 'c,d']]
`;
    const parsed = parseToml(raw);
    expect(parsed.A).toBe('hello "world" # not a comment');
    expect(parsed.B).toBe('single # not a comment');
    expect(parsed.C).toEqual([]);
    expect(parsed.D).toBe(false);
    expect(parsed.E).toEqual([
      [1, 2],
      ['a,b', 'c,d'],
    ]);
  });

  it('throws on invalid TOML syntax', () => {
    expect(() => parseToml('NO_EQUALS_SIGN')).toThrow(/Expected key = value/);
    expect(() => parseToml('= "value"')).toThrow(/Missing key/);
    expect(() => parseToml('A = "unterminated')).toThrow(/Unterminated double-quoted/);
    expect(() => parseToml("A = 'unterminated")).toThrow(/Unterminated single-quoted/);
    expect(() => parseToml('A = [1, 2')).toThrow(/Unterminated array/);
    expect(() => parseToml('A = invalid_bare_token')).toThrow(/Invalid TOML value/);
    expect(() => parseToml('[ ]')).toThrow(/Empty table header/);
    expect(() => parseToml('[[ ]]')).toThrow(/Empty array-of-tables header/);
    expect(() => parseToml('CURRENCIES = "not-array"\n[[CURRENCIES]]\ncode = "USD"')).toThrow(
      /Cannot redefine key/,
    );
  });
});

describe('target helpers', () => {
  it('normalizes domains from bare domains and URLs', () => {
    expect(normalizeDomain('example.com')).toBe('example.com');
    expect(normalizeDomain('https://example.com/')).toBe('example.com');
    expect(normalizeDomain('http://example.com/.well-known/stellar.toml')).toBe('example.com');
  });

  it('detects local file targets vs domains', () => {
    expect(isLocalFileTarget('stellar.toml')).toBe(true);
    expect(isLocalFileTarget('./stellar.toml')).toBe(true);
    expect(isLocalFileTarget('../config/stellar.toml')).toBe(true);
    expect(isLocalFileTarget('/tmp/stellar.toml')).toBe(true);
    expect(isLocalFileTarget('C:\\tmp\\stellar.toml')).toBe(true);
    expect(isLocalFileTarget('example.com')).toBe(false);
  });
});

describe('lintStellarToml', () => {
  it('returns no findings for a valid SEP-0001 stellar.toml', () => {
    const parsed = parseToml(VALID_TOML);
    const findings = lintStellarToml(parsed, { expectedPassphrase: Networks.PUBLIC });
    expect(findings).toEqual([]);
  });

  it('warns on missing VERSION and NETWORK_PASSPHRASE', () => {
    const findings = lintStellarToml({});
    const ids = findings.map((f) => f.ruleId);
    expect(ids).toContain('SEP0001_VERSION_MISSING');
    expect(ids).toContain('SEP0001_NETWORK_PASSPHRASE_MISSING');
  });

  it('catches invalid VERSION format and unknown/mismatched/non-string NETWORK_PASSPHRASE', () => {
    const f1 = lintStellarToml({ VERSION: 'v2', NETWORK_PASSPHRASE: 'Custom Net' });
    expect(f1.map((f) => f.ruleId)).toEqual([
      'SEP0001_VERSION_FORMAT',
      'SEP0001_NETWORK_PASSPHRASE_UNKNOWN',
    ]);

    const f2 = lintStellarToml(
      { VERSION: '2.0.0', NETWORK_PASSPHRASE: Networks.TESTNET },
      { expectedPassphrase: Networks.PUBLIC },
    );
    expect(f2.map((f) => f.ruleId)).toEqual(['SEP0001_NETWORK_PASSPHRASE_MISMATCH']);

    const f3 = lintStellarToml({ VERSION: '2.0.0', NETWORK_PASSPHRASE: 123 });
    expect(f3.map((f) => f.ruleId)).toEqual(['SEP0001_NETWORK_PASSPHRASE_INVALID']);
  });

  it('catches invalid SIGNING_KEY, invalid ACCOUNTS, and non-HTTPS URLs', () => {
    const findings = lintStellarToml({
      VERSION: '2.0.0',
      NETWORK_PASSPHRASE: Networks.PUBLIC,
      SIGNING_KEY: 'GBADKEY',
      ACCOUNTS: [VALID_KEY_1, 'NOT_A_KEY'],
      FEDERATION_SERVER: 'http://example.com/fed',
      AUTH_SERVER: 'not-a-url',
    });

    const ids = findings.map((f) => f.ruleId);
    expect(ids).toContain('SEP0001_SIGNING_KEY_INVALID');
    expect(ids).toContain('SEP0001_ACCOUNT_INVALID');
    expect(ids.filter((id) => id === 'SEP0001_URL_NOT_HTTPS')).toHaveLength(2);
  });

  it('catches non-array ACCOUNTS and CURRENCIES', () => {
    const findings = lintStellarToml({
      VERSION: '2.0.0',
      NETWORK_PASSPHRASE: Networks.PUBLIC,
      ACCOUNTS: 'not-an-array',
      CURRENCIES: 'not-an-array',
    });

    expect(findings.map((f) => f.ruleId)).toEqual([
      'SEP0001_ACCOUNTS_TYPE',
      'SEP0001_CURRENCIES_TYPE',
    ]);
  });

  it('catches malformed [[CURRENCIES]] entries', () => {
    const findings = lintStellarToml({
      VERSION: '2.0.0',
      NETWORK_PASSPHRASE: Networks.PUBLIC,
      CURRENCIES: [
        'not-a-table',
        {},
        { code: 'TOOLONGASSETCODE123', issuer: 'INVALID_ISSUER', display_decimals: 8 },
        { code_template: 'USD*', issuer: VALID_KEY_1, display_decimals: -1 },
      ],
    });

    const ids = findings.map((f) => f.ruleId);
    expect(ids).toContain('SEP0001_CURRENCY_ENTRY_INVALID');
    expect(ids).toContain('SEP0001_CURRENCY_CODE_MISSING');
    expect(ids).toContain('SEP0001_CURRENCY_ISSUER_MISSING');
    expect(ids).toContain('SEP0001_CURRENCY_CODE_INVALID');
    expect(ids).toContain('SEP0001_CURRENCY_ISSUER_INVALID');
    expect(ids.filter((id) => id === 'SEP0001_CURRENCY_DISPLAY_DECIMALS_INVALID')).toHaveLength(2);
  });
});

describe('verifyIssuersOnChain', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns empty array when no valid issuers exist', async () => {
    expect(await verifyIssuersOnChain({}, 'example.com', 'https://horizon.stellar.org')).toEqual(
      [],
    );
    expect(
      await verifyIssuersOnChain(
        { CURRENCIES: [{ code: 'USDC', issuer: 'INVALID' }] },
        'example.com',
        'https://horizon.stellar.org',
      ),
    ).toEqual([]);
  });

  it('passes when on-chain home_domain matches and reports mismatch/error otherwise', async () => {
    const callMock = vi
      .fn()
      .mockResolvedValueOnce({ home_domain: 'example.com' })
      .mockResolvedValueOnce({ home_domain: 'other.com' })
      .mockRejectedValueOnce(new Error('Account not found'));

    vi.spyOn(Horizon.Server.prototype, 'accounts').mockReturnValue({
      accountId: vi.fn().mockReturnValue({ call: callMock }),
    } as never);

    const key3 = Keypair.random().publicKey();
    const parsed = {
      CURRENCIES: [
        { code: 'A', issuer: VALID_KEY_1 },
        { code: 'B', issuer: VALID_KEY_2 },
        { code: 'C', issuer: key3 },
      ],
    };

    const findings = await verifyIssuersOnChain(
      parsed,
      'example.com',
      'https://horizon.stellar.org',
    );
    expect(findings).toHaveLength(2);
    expect(findings[0].ruleId).toBe('SEP0001_ONCHAIN_HOME_DOMAIN_MISMATCH');
    expect(findings[1].ruleId).toBe('SEP0001_ONCHAIN_ACCOUNT_ERROR');
  });
});

describe('buildValidationResult', () => {
  it('computes summary counts and valid flag', () => {
    const res = buildValidationResult('example.com', 'domain', [
      {
        ruleId: 'W1',
        severity: 'warning',
        field: 'VERSION',
        message: 'warn',
        recommendation: 'fix',
      },
    ]);
    expect(res.valid).toBe(true);
    expect(res.summary).toEqual({ errors: 0, warnings: 1 });
  });
});

describe('stellar-toml validate CLI command', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-toml-test-'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    process.exitCode = undefined;
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it('validates a valid local .toml file in table mode', async () => {
    const filePath = path.join(tmpDir, 'stellar.toml');
    fs.writeFileSync(filePath, VALID_TOML, 'utf8');

    await stellarTomlCommand.parseAsync(['node', 'stellar-toml', 'validate', filePath]);

    expect(process.exitCode).toBeUndefined();
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('No issues found'));
  });

  it('reports local file read errors and exits 1 in --json mode', async () => {
    const missingPath = path.join(tmpDir, 'missing.toml');

    await stellarTomlCommand.parseAsync([
      'node',
      'stellar-toml',
      'validate',
      missingPath,
      '--json',
    ]);

    expect(process.exitCode).toBe(1);
    const payload = JSON.parse(vi.mocked(console.log).mock.calls[0][0] as string) as {
      valid: boolean;
      findings: Array<{ ruleId: string }>;
    };
    expect(payload.valid).toBe(false);
    expect(payload.findings[0].ruleId).toBe('TOML_FILE_READ_ERROR');
  });

  it('catches >100KB size limit and TOML parse errors', async () => {
    const bigFile = path.join(tmpDir, 'big.toml');
    const oversized = `VERSION = "2.0.0"\n# ${'x'.repeat(SEP0001_MAX_SIZE_BYTES + 10)}\nINVALID LINE`;
    fs.writeFileSync(bigFile, oversized, 'utf8');

    await stellarTomlCommand.parseAsync(['node', 'stellar-toml', 'validate', bigFile, '--json']);

    expect(process.exitCode).toBe(1);
    const payload = JSON.parse(vi.mocked(console.log).mock.calls[0][0] as string) as {
      findings: Array<{ ruleId: string }>;
    };
    const ids = payload.findings.map((f) => f.ruleId);
    expect(ids).toContain('TOML_SIZE_LIMIT');
    expect(ids).toContain('TOML_PARSE_ERROR');
  });

  it('validates a live domain with CORS check and renders table on errors', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(VALID_TOML, {
        status: 200,
        headers: { 'access-control-allow-origin': 'https://only-one.com' },
      }),
    );

    await stellarTomlCommand.parseAsync(['node', 'stellar-toml', 'validate', 'example.com']);

    expect(process.exitCode).toBe(1);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('TOML_CORS_HEADER'));
  });

  it('catches missing CORS header, HTTP errors, and network fetch failures', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(VALID_TOML, { status: 200 }))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404, statusText: 'Not Found' }))
      .mockRejectedValueOnce(new Error('ECONNREFUSED'));

    await stellarTomlCommand.parseAsync([
      'node',
      'stellar-toml',
      'validate',
      'nocors.example.com',
      '--json',
    ]);
    let payload = JSON.parse(vi.mocked(console.log).mock.calls[0][0] as string) as {
      findings: Array<{ ruleId: string }>;
    };
    expect(payload.findings.map((f) => f.ruleId)).toContain('TOML_CORS_HEADER');

    vi.mocked(console.log).mockClear();
    await stellarTomlCommand.parseAsync([
      'node',
      'stellar-toml',
      'validate',
      'notfound.example.com',
      '--json',
    ]);
    payload = JSON.parse(vi.mocked(console.log).mock.calls[0][0] as string) as {
      findings: Array<{ ruleId: string }>;
    };
    expect(payload.findings.map((f) => f.ruleId)).toContain('TOML_HTTP_STATUS');

    vi.mocked(console.log).mockClear();
    await stellarTomlCommand.parseAsync([
      'node',
      'stellar-toml',
      'validate',
      'down.example.com',
      '--json',
    ]);
    payload = JSON.parse(vi.mocked(console.log).mock.calls[0][0] as string) as {
      findings: Array<{ ruleId: string }>;
    };
    expect(payload.findings.map((f) => f.ruleId)).toContain('TOML_FETCH_ERROR');
  });

  it('supports --verify-onchain for local files with and without --domain', async () => {
    const filePath = path.join(tmpDir, 'stellar.toml');
    fs.writeFileSync(filePath, VALID_TOML, 'utf8');

    // Without --domain
    await stellarTomlCommand.parseAsync([
      'node',
      'stellar-toml',
      'validate',
      filePath,
      '--verify-onchain',
      '--json',
    ]);
    expect(process.exitCode).toBe(1);
    let payload = JSON.parse(vi.mocked(console.log).mock.calls[0][0] as string) as {
      valid: boolean;
      findings: Array<{ ruleId: string }>;
    };
    expect(payload.findings.map((f) => f.ruleId)).toContain('SEP0001_ONCHAIN_DOMAIN_REQUIRED');

    // With --domain and mocked Horizon
    vi.mocked(console.log).mockClear();
    process.exitCode = undefined;
    vi.spyOn(Horizon.Server.prototype, 'accounts').mockReturnValue({
      accountId: vi.fn().mockReturnValue({
        call: vi.fn().mockResolvedValue({ home_domain: 'example.com' }),
      }),
    } as never);

    await stellarTomlCommand.parseAsync([
      'node',
      'stellar-toml',
      'validate',
      filePath,
      '--verify-onchain',
      '--domain',
      'https://example.com',
      '-n',
      'mainnet',
      '--json',
    ]);
    expect(process.exitCode).toBeUndefined();
    payload = JSON.parse(vi.mocked(console.log).mock.calls[0][0] as string) as {
      valid: boolean;
      findings: Array<{ ruleId: string }>;
    };
    expect(payload.valid).toBe(true);
    expect(payload.findings).toEqual([]);
  });

  it('handles unknown --network option gracefully', async () => {
    const filePath = path.join(tmpDir, 'stellar.toml');
    fs.writeFileSync(filePath, VALID_TOML, 'utf8');

    await stellarTomlCommand.parseAsync([
      'node',
      'stellar-toml',
      'validate',
      filePath,
      '-n',
      'invalidnet',
    ]);
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      'Error validating stellar.toml:',
      expect.stringContaining('Unknown network'),
    );

    vi.mocked(console.error).mockClear();
    process.exitCode = undefined;
    await stellarTomlCommand.parseAsync([
      'node',
      'stellar-toml',
      'validate',
      filePath,
      '-n',
      'invalidnet',
      '--json',
    ]);
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Unknown network'));
  });
});
