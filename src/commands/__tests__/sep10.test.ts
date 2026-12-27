import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair, Networks, WebAuth } from '@stellar/stellar-sdk';
import { addKey } from '../../keystore/store.js';
import {
  buildSep10TomlUrl,
  createSep10Command,
  decodeJwtClaims,
  discoverSep10Config,
  normalizeSep10Domain,
  parseChallengeResponse,
  parseTokenResponse,
  sep10Command,
} from '../sep10.js';

function jwt(claims: Record<string, unknown>): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode(claims)}.`;
}

describe('SEP-10 helpers', () => {
  it('normalizes domains and builds TOML URLs', () => {
    expect(normalizeSep10Domain('example.com')).toBe('example.com');
    expect(normalizeSep10Domain('https://example.com/path')).toBe('example.com');
    expect(buildSep10TomlUrl('example.com')).toBe('https://example.com/.well-known/stellar.toml');
    expect(buildSep10TomlUrl('localhost:8000')).toBe(
      'http://localhost:8000/.well-known/stellar.toml',
    );
    expect(() => normalizeSep10Domain('')).toThrow(/cannot be empty/);
    expect(() => normalizeSep10Domain('://bad')).toThrow(/Invalid SEP-10 domain/);
  });

  it('discovers TOML configuration and rejects missing or invalid values', () => {
    expect(
      discoverSep10Config({
        WEB_AUTH_ENDPOINT: 'https://example.com/auth',
        SIGNING_KEY: Keypair.random().publicKey(),
      }),
    ).toEqual(
      expect.objectContaining({
        webAuthEndpoint: 'https://example.com/auth',
        signingKey: expect.any(String),
      }),
    );
    expect(() => discoverSep10Config({})).toThrow(/WEB_AUTH_ENDPOINT/);
    expect(() =>
      discoverSep10Config({
        WEB_AUTH_ENDPOINT: 'https://example.com/auth',
        SIGNING_KEY: 'BAD',
      }),
    ).toThrow(/SIGNING_KEY/);
    expect(() =>
      discoverSep10Config({
        WEB_AUTH_ENDPOINT: 'mailto:test@example.com',
        SIGNING_KEY: Keypair.random().publicKey(),
      }),
    ).toThrow(/Invalid WEB_AUTH_ENDPOINT/);
  });

  it('parses challenge and token responses', () => {
    expect(
      parseChallengeResponse(JSON.stringify({ transaction: 'challenge-xdr' }), 'application/json'),
    ).toBe('challenge-xdr');
    expect(
      parseChallengeResponse(
        JSON.stringify({ challenge_transaction: 'challenge-xdr' }),
        'application/json',
      ),
    ).toBe('challenge-xdr');
    expect(parseChallengeResponse(' plain-xdr ', 'text/plain')).toBe('plain-xdr');
    expect(() => parseChallengeResponse('', 'text/plain')).toThrow(/empty/);
    expect(() => parseChallengeResponse('{}', 'application/json')).toThrow(/does not contain/);
    expect(() => parseChallengeResponse('[]', 'application/json')).toThrow(/JSON object/);

    expect(parseTokenResponse(JSON.stringify({ token: 'jwt.token.value' }))).toBe(
      'jwt.token.value',
    );
    expect(() => parseTokenResponse('{}')).toThrow(/does not contain/);
    expect(() => parseTokenResponse('[]')).toThrow(/JSON object/);
  });

  it('decodes and validates JWT claims', () => {
    const token = jwt({
      sub: 'GTEST',
      iss: 'example.com',
      iat: 100,
      exp: 200,
      custom: true,
    });
    expect(decodeJwtClaims(token)).toEqual(
      expect.objectContaining({
        sub: 'GTEST',
        iss: 'example.com',
        iat: 100,
        exp: 200,
      }),
    );
    expect(() => decodeJwtClaims('one.two')).toThrow(/three base64url/);
    expect(() => decodeJwtClaims(`header.${Buffer.from('[]').toString('base64url')}.sig`)).toThrow(
      /payload/,
    );
    expect(() => decodeJwtClaims(`header.${Buffer.from('{}').toString('base64url')}.sig`)).toThrow(
      /missing string claim "sub"/,
    );
    expect(() =>
      decodeJwtClaims(
        `header.${Buffer.from(JSON.stringify({ sub: 'a', iss: 'b', iat: 1 })).toString(
          'base64url',
        )}.sig`,
      ),
    ).toThrow(/missing numeric claim "exp"/);
  });
});

describe('SEP-10 auth command', () => {
  let dir: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'loom-sep10-'));
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  function toml(signingKey: string, endpoint = 'https://example.com/auth') {
    return `WEB_AUTH_ENDPOINT = "${endpoint}"\nSIGNING_KEY = "${signingKey}"\n`;
  }

  it('runs a full challenge-response flow and prints JSON', async () => {
    const server = Keypair.random();
    const client = Keypair.random();
    const challenge = WebAuth.buildChallengeTx(
      server,
      client.publicKey(),
      'example.com',
      300,
      Networks.TESTNET,
      'example.com',
    );
    const token = jwt({
      sub: client.publicKey(),
      iss: 'example.com',
      iat: 100,
      exp: 200,
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(toml(server.publicKey()), {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ transaction: challenge }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ token }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );

    const command = createSep10Command({
      env: { SEP10_SECRET: client.secret() },
      fetch: fetchMock as typeof globalThis.fetch,
    });
    await command.parseAsync([
      'node',
      'sep10',
      'auth',
      'example.com',
      '--account',
      client.publicKey(),
      '--secret-env',
      'SEP10_SECRET',
      '--json',
      '-n',
      'testnet',
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(process.exitCode).toBeUndefined();
    const payload = JSON.parse(String(logSpy.mock.calls[0][0])) as {
      token: string;
      claims: { sub: string };
      signing_key: string;
    };
    expect(payload.token).toBe(token);
    expect(payload.claims.sub).toBe(client.publicKey());
    expect(payload.signing_key).toBe(server.publicKey());
  });

  it('supports token-only and table output', async () => {
    const server = Keypair.random();
    const client = Keypair.random();
    const challenge = WebAuth.buildChallengeTx(
      server,
      client.publicKey(),
      'example.com',
      300,
      Networks.TESTNET,
      'example.com',
    );
    const token = jwt({ sub: client.publicKey(), iss: 'example.com', iat: 1, exp: 2 });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(toml(server.publicKey()), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ transaction: challenge }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ token }), { status: 200 }));
    const command = createSep10Command({
      env: { SEP10_SECRET: client.secret() },
      fetch: fetchMock as typeof globalThis.fetch,
    });

    await command.parseAsync([
      'node',
      'sep10',
      'auth',
      'example.com',
      '--account',
      client.publicKey(),
      '--secret-env',
      'SEP10_SECRET',
      '--token-only',
    ]);
    expect(String(logSpy.mock.calls[0][0])).toBe(token);

    logSpy.mockClear();
    vi.mocked(fetchMock).mockReset();
    vi.mocked(fetchMock)
      .mockResolvedValueOnce(new Response(toml(server.publicKey()), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ transaction: challenge }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ token }), { status: 200 }));
    await command.parseAsync([
      'node',
      'sep10',
      'auth',
      'example.com',
      '--account',
      client.publicKey(),
      '--secret-env',
      'SEP10_SECRET',
    ]);
    expect(String(logSpy.mock.calls[0][0])).toContain('sub');
  });

  it('supports keystore aliases and custom overrides', async () => {
    const server = Keypair.random();
    const client = Keypair.random();
    addKey('anchor', client.secret(), 'test-passphrase', dir);
    const challenge = WebAuth.buildChallengeTx(
      server,
      client.publicKey(),
      'example.com',
      300,
      Networks.TESTNET,
      'example.com',
    );
    const token = jwt({ sub: client.publicKey(), iss: 'example.com', iat: 1, exp: 2 });
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('TOML unavailable'))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ transaction: challenge }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ token }), { status: 200 }));

    const command = createSep10Command({
      env: { LOOM_PASSWORD: 'test-passphrase' },
      keystoreDir: dir,
      fetch: fetchMock as typeof globalThis.fetch,
    });
    await command.parseAsync([
      'node',
      'sep10',
      'auth',
      'example.com',
      '--account',
      client.publicKey(),
      '--key-alias',
      'anchor',
      '--password-env',
      'LOOM_PASSWORD',
      '--web-auth-endpoint',
      'https://localhost/auth',
      '--signing-key',
      server.publicKey(),
      '--json',
    ]);
    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(String(logSpy.mock.calls[0][0])).token).toBe(token);
  });

  it('prompts for keystore passphrase', async () => {
    const server = Keypair.random();
    const client = Keypair.random();
    addKey('anchor', client.secret(), 'prompt-pass', dir);
    const challenge = WebAuth.buildChallengeTx(
      server,
      client.publicKey(),
      'example.com',
      300,
      Networks.TESTNET,
      'example.com',
    );
    const token = jwt({ sub: client.publicKey(), iss: 'example.com', iat: 1, exp: 2 });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(toml(server.publicKey()), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ transaction: challenge }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ token }), { status: 200 }));
    const command = createSep10Command({
      env: {},
      keystoreDir: dir,
      prompt: vi.fn().mockResolvedValue('prompt-pass'),
      fetch: fetchMock as typeof globalThis.fetch,
    });
    await command.parseAsync([
      'node',
      'sep10',
      'auth',
      'example.com',
      '--account',
      client.publicKey(),
      '--key',
      'anchor',
      '--json',
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it('rejects invalid account, signing source, secret, and network', async () => {
    const client = Keypair.random();
    await sep10Command.parseAsync([
      'node',
      'sep10',
      'auth',
      'example.com',
      '--account',
      'BAD',
      '--secret-env',
      'SEP10_SECRET',
    ]);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await sep10Command.parseAsync([
      'node',
      'sep10',
      'auth',
      'example.com',
      '--account',
      client.publicKey(),
      '--web-auth-endpoint',
      'https://example.com/auth',
      '--signing-key',
      Keypair.random().publicKey(),
    ]);
    expect(errorSpy.mock.calls.at(-1)?.[0]).toContain('--key-alias');

    process.exitCode = undefined;
    const command = createSep10Command({
      env: { BAD_SECRET: 'not-a-secret' },
      fetch: vi.fn().mockRejectedValue(new Error('down')) as typeof globalThis.fetch,
    });
    await command.parseAsync([
      'node',
      'sep10',
      'auth',
      'example.com',
      '--account',
      client.publicKey(),
      '--secret-env',
      'BAD_SECRET',
      '--web-auth-endpoint',
      'https://example.com/auth',
      '--signing-key',
      Keypair.random().publicKey(),
    ]);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await sep10Command.parseAsync([
      'node',
      'sep10',
      'auth',
      'example.com',
      '--account',
      client.publicKey(),
      '--secret-env',
      'SEP10_SECRET',
      '-n',
      'bogus',
    ]);
    expect(process.exitCode).toBe(1);
  });

  it('handles TOML, HTTP, challenge, tampering, and JWT failures gracefully', async () => {
    const server = Keypair.random();
    const client = Keypair.random();

    const command404 = createSep10Command({
      env: { SEP10_SECRET: client.secret() },
      fetch: vi
        .fn()
        .mockResolvedValue(new Response('missing', { status: 404 })) as typeof globalThis.fetch,
    });
    await command404.parseAsync([
      'node',
      'sep10',
      'auth',
      'example.com',
      '--account',
      client.publicKey(),
      '--secret-env',
      'SEP10_SECRET',
    ]);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    const badChallenge = createSep10Command({
      env: { SEP10_SECRET: client.secret() },
      fetch: vi
        .fn()
        .mockResolvedValueOnce(new Response(toml(server.publicKey()), { status: 200 }))
        .mockResolvedValueOnce(
          new Response('invalid-xdr', { status: 200 }),
        ) as typeof globalThis.fetch,
    });
    await badChallenge.parseAsync([
      'node',
      'sep10',
      'auth',
      'example.com',
      '--account',
      client.publicKey(),
      '--secret-env',
      'SEP10_SECRET',
      '--json',
    ]);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    const challenge = WebAuth.buildChallengeTx(
      server,
      client.publicKey(),
      'example.com',
      300,
      Networks.TESTNET,
      'example.com',
    );
    const badToken = createSep10Command({
      env: { SEP10_SECRET: client.secret() },
      fetch: vi
        .fn()
        .mockResolvedValueOnce(new Response(toml(server.publicKey()), { status: 200 }))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ transaction: challenge }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ token: 'bad.jwt' }), { status: 200 }),
        ) as typeof globalThis.fetch,
    });
    await badToken.parseAsync([
      'node',
      'sep10',
      'auth',
      'example.com',
      '--account',
      client.publicKey(),
      '--secret-env',
      'SEP10_SECRET',
      '--json',
    ]);
    expect(process.exitCode).toBe(1);
  });

  it('refuses insecure web auth endpoints and missing TOML values', async () => {
    const client = Keypair.random();
    const command = createSep10Command({
      env: { SEP10_SECRET: client.secret() },
      fetch: vi.fn().mockRejectedValue(new Error('down')) as typeof globalThis.fetch,
    });
    await command.parseAsync([
      'node',
      'sep10',
      'auth',
      'example.com',
      '--account',
      client.publicKey(),
      '--secret-env',
      'SEP10_SECRET',
      '--web-auth-endpoint',
      'http://evil.example/auth',
      '--signing-key',
      Keypair.random().publicKey(),
      '--json',
    ]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(errorSpy.mock.calls.at(-1)?.[0])).error).toContain('insecure');
  });
});
