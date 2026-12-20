import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { anchorCommand, normalizeDomain, parseStellarToml, validateHttpsUrl } from '../anchor.js';

function mockResponse(
  body: unknown,
  init: { ok?: boolean; status?: number; statusText?: string } = {},
) {
  const ok = init.ok ?? true;
  const status = init.status ?? (ok ? 200 : 500);
  const statusText = init.statusText ?? (ok ? 'OK' : 'Internal Server Error');
  return {
    ok,
    status,
    statusText,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    json: async () => body,
  } as unknown as Response;
}

describe('anchor helpers', () => {
  it('normalizes valid domains and rejects invalid or HTTP domains', () => {
    expect(normalizeDomain('testanchor.stellar.org')).toBe('testanchor.stellar.org');
    expect(normalizeDomain('https://testanchor.stellar.org/')).toBe('testanchor.stellar.org');
    expect(() => normalizeDomain('   ')).toThrow('Domain must not be empty');
    expect(() => normalizeDomain('http://testanchor.stellar.org')).toThrow(
      'Insecure HTTP domain is not allowed',
    );
    expect(() => normalizeDomain('localhost')).toThrow('Invalid domain');
    expect(() => normalizeDomain('https://[::1')).toThrow('Invalid domain');
  });

  it('validates HTTPS endpoint URLs and strips trailing slashes', () => {
    expect(validateHttpsUrl('https://anchor.example.com/sep6/')).toBe(
      'https://anchor.example.com/sep6',
    );
    expect(() => validateHttpsUrl('http://anchor.example.com/sep6')).toThrow(
      'Endpoint URL must use HTTPS',
    );
    expect(() => validateHttpsUrl('not-a-url')).toThrow('Invalid endpoint URL');
  });

  it('parses top-level keys from stellar.toml and stops at table headers', () => {
    const toml = [
      '# Comment line',
      '',
      'TRANSFER_SERVER = "https://anchor.example.com/sep6"',
      "TRANSFER_SERVER_SEP0024 = 'https://anchor.example.com/sep24'",
      'DIRECT_PAYMENT_SERVER="https://anchor.example.com/sep31" # inline comment',
      'ANCHOR_QUOTE_SERVER = "https://anchor.example.com/sep38"',
      '[[CURRENCIES]]',
      'TRANSFER_SERVER = "https://ignored.example.com"',
    ].join('\n');

    expect(parseStellarToml(toml)).toEqual({
      TRANSFER_SERVER: 'https://anchor.example.com/sep6',
      TRANSFER_SERVER_SEP0024: 'https://anchor.example.com/sep24',
      DIRECT_PAYMENT_SERVER: 'https://anchor.example.com/sep31',
      ANCHOR_QUOTE_SERVER: 'https://anchor.example.com/sep38',
    });
  });
});

describe('anchor info command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('inspects all four SEPs concurrently and renders table and JSON output', async () => {
    const toml = [
      'TRANSFER_SERVER = "https://anchor.example.com/sep6/"',
      'TRANSFER_SERVER_SEP0024 = "https://anchor.example.com/sep24"',
      'DIRECT_PAYMENT_SERVER = "https://anchor.example.com/sep31"',
      'ANCHOR_QUOTE_SERVER = "https://anchor.example.com/sep38"',
    ].join('\n');

    const sep6Info = {
      deposit: {
        USDC: { enabled: true, min_amount: 10, max_amount: 1000, fields: { email: {} } },
        DISABLED: { enabled: false },
        BAD: 'not-an-object',
      },
      withdraw: {
        USDC: { enabled: true, min_amount: 5, max_amount: 2000 },
        EURC: { enabled: true, min_amount: null, max_amount: null },
      },
    };
    const sep24Info = {
      deposit: {
        USDC: { enabled: true, min_amount: 1, max_amount: 5000 },
      },
      withdraw: {
        USDC: { enabled: true, min_amount: 2, max_amount: 4000 },
      },
    };
    const sep31Info = {
      receive: {
        USDC: {
          enabled: true,
          min_amount: 50,
          max_amount: 10000,
          sep12: { sender: { types: { 'sep31-sender': {} } } },
        },
        BRL: {
          enabled: true,
          fields: { transaction: {} },
        },
        OFF: { enabled: false },
        BAD: null,
      },
    };
    const sep38Info = {
      assets: [
        { asset: 'stellar:USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN' },
        { asset: 'iso4217:USD' },
        { asset: 'PLAIN' },
        { asset: '' },
        null,
      ],
    };

    fetchSpy.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === 'https://anchor.example.com/.well-known/stellar.toml') {
        return mockResponse(toml);
      }
      if (url === 'https://anchor.example.com/sep6/info') return mockResponse(sep6Info);
      if (url === 'https://anchor.example.com/sep24/info') return mockResponse(sep24Info);
      if (url === 'https://anchor.example.com/sep31/info') return mockResponse(sep31Info);
      if (url === 'https://anchor.example.com/sep38/info') return mockResponse(sep38Info);
      throw new Error(`Unexpected URL: ${url}`);
    });

    await anchorCommand.parseAsync(['node', 'anchor', 'info', 'anchor.example.com']);
    expect(process.exitCode).toBeUndefined();

    const tableOutput = logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
    expect(tableOutput).toContain('Anchor: anchor.example.com');
    expect(tableOutput).toContain('Capability Matrix:');
    expect(tableOutput).toContain('Supported Assets:');
    expect(tableOutput).toContain('SEP-6');
    expect(tableOutput).toContain('SEP-24');
    expect(tableOutput).toContain('SEP-31');
    expect(tableOutput).toContain('SEP-38');
    expect(tableOutput).toContain('USDC');
    expect(tableOutput).toContain('EURC');
    expect(tableOutput).toContain('USD');

    logSpy.mockClear();
    await anchorCommand.parseAsync(['node', 'anchor', 'info', 'anchor.example.com', '--json']);
    expect(process.exitCode).toBeUndefined();

    const parsed = JSON.parse(String(logSpy.mock.calls[0][0])) as {
      domain: string;
      seps: Array<{ sep: string; status: string; assetCount: number }>;
      assets: Array<{
        asset: string;
        sep: string;
        operations: string[];
        minAmount: number | null;
        maxAmount: number | null;
        kycRequired: boolean | null;
      }>;
    };
    expect(parsed.domain).toBe('anchor.example.com');
    expect(parsed.seps.every((s) => s.status === 'ok')).toBe(true);
    const sep6Usdc = parsed.assets.find((a) => a.sep === 'SEP-6' && a.asset === 'USDC');
    expect(sep6Usdc).toEqual({
      asset: 'USDC',
      sep: 'SEP-6',
      operations: ['deposit', 'withdraw'],
      minAmount: 5,
      maxAmount: 2000,
      kycRequired: true,
    });
  });

  it('gracefully skips unadvertised SEPs and surfaces individual endpoint errors', async () => {
    const toml = [
      'TRANSFER_SERVER = "http://insecure.example.com/sep6"',
      'TRANSFER_SERVER_SEP0024 = "https://anchor.example.com/sep24"',
      'DIRECT_PAYMENT_SERVER = "https://anchor.example.com/sep31"',
    ].join('\n');

    fetchSpy.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === 'https://anchor.example.com/.well-known/stellar.toml') {
        return mockResponse(toml);
      }
      if (url === 'https://anchor.example.com/sep24/info') {
        return mockResponse({}, { ok: false, status: 503, statusText: 'Service Unavailable' });
      }
      if (url === 'https://anchor.example.com/sep31/info') {
        throw new Error('ECONNREFUSED');
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await anchorCommand.parseAsync(['node', 'anchor', 'info', 'anchor.example.com']);
    expect(process.exitCode).toBeUndefined();

    const output = logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
    expect(output).toContain('Endpoint URL must use HTTPS');
    expect(output).toContain('HTTP 503 Service Unavailable');
    expect(output).toContain('ECONNREFUSED');
    expect(output).toContain('Not advertised');
    expect(output).toContain('No supported assets reported.');
    // Ensure insecure HTTP endpoint was never fetched
    expect(fetchSpy).not.toHaveBeenCalledWith('http://insecure.example.com/sep6/info');
  });

  it('handles non-object JSON responses from /info endpoints cleanly', async () => {
    const toml = [
      'TRANSFER_SERVER = "https://anchor.example.com/sep6"',
      'ANCHOR_QUOTE_SERVER = "https://anchor.example.com/sep38"',
    ].join('\n');

    fetchSpy.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === 'https://anchor.example.com/.well-known/stellar.toml') {
        return mockResponse(toml);
      }
      if (url === 'https://anchor.example.com/sep6/info') {
        return mockResponse(['unexpected', 'array']);
      }
      if (url === 'https://anchor.example.com/sep38/info') {
        return mockResponse({ assets: 'not-an-array' });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await anchorCommand.parseAsync(['node', 'anchor', 'info', 'anchor.example.com', '--json']);
    expect(process.exitCode).toBeUndefined();

    const parsed = JSON.parse(String(logSpy.mock.calls[0][0])) as {
      seps: Array<{ sep: string; status: string; error?: string; assetCount: number }>;
    };
    const sep6 = parsed.seps.find((s) => s.sep === 'SEP-6');
    const sep38 = parsed.seps.find((s) => s.sep === 'SEP-38');
    expect(sep6?.status).toBe('error');
    expect(sep6?.error).toContain('Invalid JSON response');
    expect(sep38?.status).toBe('ok');
    expect(sep38?.assetCount).toBe(0);
  });

  it('sets exitCode 1 when stellar.toml cannot be fetched or domain is invalid', async () => {
    fetchSpy.mockResolvedValueOnce(
      mockResponse('Not Found', { ok: false, status: 404, statusText: 'Not Found' }),
    );
    await anchorCommand.parseAsync(['node', 'anchor', 'info', 'missing.example.com']);
    expect(errorSpy).toHaveBeenCalledWith(
      'Error inspecting anchor:',
      expect.stringContaining('HTTP 404 Not Found'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await anchorCommand.parseAsync(['node', 'anchor', 'info', 'http://insecure.example.com']);
    expect(errorSpy).toHaveBeenCalledWith(
      'Error inspecting anchor:',
      expect.stringContaining('Insecure HTTP domain'),
    );
    expect(process.exitCode).toBe(1);
  });
});
