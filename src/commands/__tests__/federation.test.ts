import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';

import {
  federationCommand,
  fetchFederationServer,
  parseFederationInput,
  resolveFederationLookup,
  validateFederationServerUrl,
} from '../federation.js';

const validKey = Keypair.random().publicKey();
const validSpender = Keypair.random().publicKey();

function mockResponse(
  body: unknown,
  options: { status?: number; statusText?: string } = {},
): Response {
  const status = options.status ?? 200;
  const statusText = options.statusText ?? (status === 200 ? 'OK' : '');
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    headers: new Headers(),
  } as unknown as Response;
}

function mockInvalidJsonResponse(): Response {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => {
      throw new Error('bad json');
    },
    text: async () => '',
    headers: new Headers(),
  } as unknown as Response;
}

describe('federation helpers', () => {
  it('parses forward addresses and reverse account IDs', () => {
    expect(parseFederationInput('alice*example.com')).toEqual({
      type: 'name',
      query: 'alice*example.com',
      domain: 'example.com',
    });
    expect(parseFederationInput('Alice*Example.COM')).toEqual({
      type: 'name',
      query: 'Alice*example.com',
      domain: 'example.com',
    });
    expect(parseFederationInput('alice*https://Example.com/')).toEqual({
      type: 'name',
      query: 'alice*example.com',
      domain: 'example.com',
    });
    expect(parseFederationInput(validKey, 'example.com')).toEqual({
      type: 'id',
      query: validKey,
      domain: 'example.com',
    });
    expect(parseFederationInput(validKey, 'https://Example.com/')).toEqual({
      type: 'id',
      query: validKey,
      domain: 'example.com',
    });
  });

  it('rejects invalid federation inputs and missing reverse domains', () => {
    expect(() => parseFederationInput(validKey)).toThrow(/requires --domain/);
    expect(() => parseFederationInput('alice')).toThrow(/Invalid federation address/);
    expect(() => parseFederationInput('alice*example.com*extra')).toThrow(
      /Invalid federation address/,
    );
    expect(() => parseFederationInput('*example.com')).toThrow(/Invalid federation address/);
    expect(() => parseFederationInput('alice*')).toThrow(/Invalid federation domain/);
    expect(() => parseFederationInput('alice*example.com/path')).toThrow(
      /Invalid federation domain/,
    );
    expect(() => parseFederationInput(validKey, 'bad domain')).toThrow(/Invalid federation domain/);
    expect(() => parseFederationInput(validKey, '   ')).toThrow(/requires --domain/);
  });

  it('validates and normalizes HTTPS federation server URLs', () => {
    expect(validateFederationServerUrl('https://fed.example.com/federation')).toBe(
      'https://fed.example.com/federation',
    );
    expect(validateFederationServerUrl(' https://fed.example.com ')).toBe(
      'https://fed.example.com/',
    );
    expect(() => validateFederationServerUrl('not-a-url')).toThrow(
      /Malformed FEDERATION_SERVER URL/,
    );
    expect(() => validateFederationServerUrl('http://fed.example.com/federation')).toThrow(
      /Expected an https:\/\/ URL/,
    );
    expect(() =>
      validateFederationServerUrl('https://user:pass@fed.example.com/federation'),
    ).toThrow(/Malformed FEDERATION_SERVER URL/);
    expect(() => validateFederationServerUrl('')).toThrow(/Missing FEDERATION_SERVER/);
    expect(() => validateFederationServerUrl(undefined)).toThrow(/Missing FEDERATION_SERVER/);
  });
});

describe('federation resolve command', () => {
  let fetchMock: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  const toml = 'FEDERATION_SERVER = "https://fed.example.com/federation"\n';

  beforeEach(() => {
    process.exitCode = undefined;
    fetchMock = vi.spyOn(globalThis, 'fetch');
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('fetches FEDERATION_SERVER from stellar.toml', async () => {
    fetchMock.mockResolvedValueOnce(mockResponse(toml));
    await expect(fetchFederationServer('Example.COM')).resolves.toBe(
      'https://fed.example.com/federation',
    );
    expect(fetchMock).toHaveBeenCalledWith('https://example.com/.well-known/stellar.toml');
  });

  it('handles stellar.toml HTTP errors, parse errors, and missing FEDERATION_SERVER', async () => {
    fetchMock.mockResolvedValueOnce(
      mockResponse('server error', { status: 500, statusText: 'Internal Server Error' }),
    );
    await expect(fetchFederationServer('example.com')).rejects.toThrow(
      /Failed to fetch stellar.toml.*HTTP 500 Internal Server Error/,
    );

    fetchMock.mockResolvedValueOnce(
      mockResponse('FEDERATION_SERVER = "', { status: 404, statusText: 'Not Found' }),
    );
    await expect(fetchFederationServer('example.com')).rejects.toThrow(/HTTP 404 Not Found/);

    fetchMock.mockResolvedValueOnce(mockResponse('FEDERATION_SERVER = "'));
    await expect(fetchFederationServer('example.com')).rejects.toThrow(
      /Failed to parse stellar.toml/,
    );

    fetchMock.mockResolvedValueOnce(mockResponse('NETWORK_PASSPHRASE = "Test SDF Network"'));
    await expect(fetchFederationServer('example.com')).rejects.toThrow(
      /No FEDERATION_SERVER found/,
    );

    fetchMock.mockResolvedValueOnce(mockResponse('FEDERATION_SERVER = ""'));
    await expect(fetchFederationServer('example.com')).rejects.toThrow(
      /No FEDERATION_SERVER found/,
    );

    fetchMock.mockResolvedValueOnce(mockResponse('FEDERATION_SERVER = "http://fed.example.com"'));
    await expect(fetchFederationServer('example.com')).rejects.toThrow(
      /Malformed FEDERATION_SERVER URL/,
    );
  });

  it('resolves a forward name lookup and returns memo fields', async () => {
    fetchMock.mockResolvedValueOnce(mockResponse(toml)).mockResolvedValueOnce(
      mockResponse({
        stellar_address: 'alice*example.com',
        account_id: validKey,
        memo_type: 'text',
        memo: '12345',
      }),
    );

    const result = await resolveFederationLookup('alice*example.com');

    expect(result).toEqual({
      type: 'name',
      query: 'alice*example.com',
      domain: 'example.com',
      federationServer: 'https://fed.example.com/federation',
      accountId: validKey,
      stellarAddress: 'alice*example.com',
      memoType: 'text',
      memo: '12345',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe('https://example.com/.well-known/stellar.toml');
    const lookupUrl = new URL(fetchMock.mock.calls[1][0] as string);
    expect(lookupUrl.origin + lookupUrl.pathname).toBe('https://fed.example.com/federation');
    expect(lookupUrl.searchParams.get('type')).toBe('name');
    expect(lookupUrl.searchParams.get('q')).toBe('alice*example.com');
  });

  it('defaults a missing stellar_address to the forward query and preserves stringified memos', async () => {
    fetchMock.mockResolvedValueOnce(mockResponse(toml)).mockResolvedValueOnce(
      mockResponse({
        account_id: validKey,
        memo_type: '',
        memo: 42,
      }),
    );

    const result = await resolveFederationLookup('alice*example.com');
    expect(result.stellarAddress).toBe('alice*example.com');
    expect(result.memo).toBe('42');
    expect(result.memoType).toBeUndefined();
  });

  it('resolves a reverse ID lookup with --domain', async () => {
    fetchMock.mockResolvedValueOnce(mockResponse(toml)).mockResolvedValueOnce(
      mockResponse({
        account_id: validKey,
        stellar_address: 'bob*example.com',
      }),
    );

    const result = await resolveFederationLookup(validKey, { domain: 'example.com' });
    expect(result).toEqual({
      type: 'id',
      query: validKey,
      domain: 'example.com',
      federationServer: 'https://fed.example.com/federation',
      accountId: validKey,
      stellarAddress: 'bob*example.com',
    });
    const lookupUrl = new URL(fetchMock.mock.calls[1][0] as string);
    expect(lookupUrl.searchParams.get('type')).toBe('id');
    expect(lookupUrl.searchParams.get('q')).toBe(validKey);
  });

  it('returns a null stellarAddress when a reverse response omits it', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse(toml))
      .mockResolvedValueOnce(mockResponse({ account_id: validKey }));

    const result = await resolveFederationLookup(validKey, { domain: 'example.com' });
    expect(result.stellarAddress).toBeNull();
  });

  it('rejects federation lookup HTTP failures, network failures, and invalid JSON', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse(toml))
      .mockResolvedValueOnce(mockResponse('not found', { status: 404, statusText: 'Not Found' }));
    await expect(resolveFederationLookup('alice*example.com')).rejects.toThrow(/HTTP 404/);

    fetchMock
      .mockResolvedValueOnce(mockResponse(toml))
      .mockResolvedValueOnce(
        mockResponse('server error', { status: 500, statusText: 'Internal Server Error' }),
      );
    await expect(resolveFederationLookup('alice*example.com')).rejects.toThrow(
      /Federation lookup failed: HTTP 500 Internal Server Error/,
    );

    fetchMock
      .mockResolvedValueOnce(mockResponse(toml))
      .mockRejectedValueOnce(new Error('network down'));
    await expect(resolveFederationLookup('alice*example.com')).rejects.toThrow(
      /Failed to query federation server.*network down/,
    );

    fetchMock
      .mockResolvedValueOnce(mockResponse(toml))
      .mockResolvedValueOnce(mockInvalidJsonResponse());
    await expect(resolveFederationLookup('alice*example.com')).rejects.toThrow(/invalid JSON/);
  });

  it('rejects malformed federation responses and invalid account IDs', async () => {
    for (const badBody of [null, [], 'not-an-object']) {
      fetchMock
        .mockResolvedValueOnce(mockResponse(toml))
        .mockResolvedValueOnce(mockResponse(badBody));
      await expect(resolveFederationLookup('alice*example.com')).rejects.toThrow(
        /invalid response/,
      );
    }

    for (const accountId of [undefined, 'BAD_KEY', 123]) {
      fetchMock.mockResolvedValueOnce(mockResponse(toml)).mockResolvedValueOnce(
        mockResponse({
          account_id: accountId,
          stellar_address: 'alice*example.com',
        }),
      );
      await expect(resolveFederationLookup('alice*example.com')).rejects.toThrow(
        /invalid account_id/,
      );
    }
  });

  it('prints forward resolution output with memo fields', async () => {
    fetchMock.mockResolvedValueOnce(mockResponse(toml)).mockResolvedValueOnce(
      mockResponse({
        stellar_address: 'alice*example.com',
        account_id: validKey,
        memo_type: 'text',
        memo: 'hello',
      }),
    );

    await federationCommand.parseAsync(['node', 'federation', 'resolve', 'alice*example.com']);

    expect(process.exitCode).toBeUndefined();
    const output = logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(output).toContain('Federation resolution successful');
    expect(output).toContain('Lookup Type: name');
    expect(output).toContain(`Account ID: ${validKey}`);
    expect(output).toContain('Stellar Address: alice*example.com');
    expect(output).toContain('Memo Type: text');
    expect(output).toContain('Memo: hello');
  });

  it('prints reverse resolution output as JSON', async () => {
    fetchMock.mockResolvedValueOnce(mockResponse(toml)).mockResolvedValueOnce(
      mockResponse({
        account_id: validKey,
        stellar_address: 'bob*example.com',
        memo_type: 'id',
        memo: '99',
      }),
    );

    await federationCommand.parseAsync([
      'node',
      'federation',
      'resolve',
      validKey,
      '--domain',
      'example.com',
      '--json',
    ]);

    expect(process.exitCode).toBeUndefined();
    const payload = JSON.parse(logSpy.mock.calls[0][0] as string);
    expect(payload).toEqual({
      type: 'id',
      query: validKey,
      domain: 'example.com',
      federationServer: 'https://fed.example.com/federation',
      accountId: validKey,
      stellarAddress: 'bob*example.com',
      memoType: 'id',
      memo: '99',
    });
  });

  it('sets exitCode 1 and prints errors for 404, missing server, malformed server, and bad input', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse(toml))
      .mockResolvedValueOnce(mockResponse('not found', { status: 404, statusText: 'Not Found' }));
    await federationCommand.parseAsync(['node', 'federation', 'resolve', 'alice*example.com']);
    expect(errorSpy).toHaveBeenCalledWith('❌ Error:', expect.stringContaining('HTTP 404'));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(
      mockResponse('not found', { status: 404, statusText: 'Not Found' }),
    );
    await federationCommand.parseAsync(['node', 'federation', 'resolve', 'alice*example.com']);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('Failed to fetch stellar.toml'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(mockResponse('NETWORK_PASSPHRASE = "Test"'));
    await federationCommand.parseAsync([
      'node',
      'federation',
      'resolve',
      'alice*example.com',
      '--json',
    ]);
    const missingPayload = JSON.parse(errorSpy.mock.calls.at(-1)?.[0] as string);
    expect(missingPayload.error).toContain('No FEDERATION_SERVER found');
    expect(Array.isArray(missingPayload.hint)).toBe(true);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(mockResponse('FEDERATION_SERVER = "not-a-url"'));
    await federationCommand.parseAsync(['node', 'federation', 'resolve', 'alice*example.com']);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('Malformed FEDERATION_SERVER URL'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    fetchMock.mockReset();
    await federationCommand.parseAsync(['node', 'federation', 'resolve', validKey]);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('requires --domain'),
    );
    expect(process.exitCode).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();

    process.exitCode = undefined;
    errorSpy.mockClear();
    await federationCommand.parseAsync(['node', 'federation', 'resolve', 'not-valid']);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('Invalid federation address'),
    );
    expect(process.exitCode).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sets exitCode 1 for invalid returned account_id in JSON mode', async () => {
    fetchMock.mockResolvedValueOnce(mockResponse(toml)).mockResolvedValueOnce(
      mockResponse({
        account_id: validSpender.slice(0, 10),
        stellar_address: 'alice*example.com',
      }),
    );

    await federationCommand.parseAsync([
      'node',
      'federation',
      'resolve',
      'alice*example.com',
      '--json',
    ]);

    const payload = JSON.parse(errorSpy.mock.calls.at(-1)?.[0] as string);
    expect(payload.error).toContain('invalid account_id');
    expect(Array.isArray(payload.hint)).toBe(true);
    expect(process.exitCode).toBe(1);
  });
});
