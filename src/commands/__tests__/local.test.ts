import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  writeConfig: vi.fn(),
}));

vi.mock('../config.js', () => ({
  readConfig: () => state.config,
  writeConfig: (config: Record<string, string>) => {
    state.writeConfig(config);
    state.config = config;
  },
}));

import {
  LOCAL_FRIENDBOT_URL,
  LOCAL_HORIZON_URL,
  LOCAL_RPC_URLS,
  LOCAL_SETUP_HINT,
  detectLocalQuickstart,
  localCommand,
  readLocalProfile,
  saveLocalProfile,
  validateEndpointUrl,
} from '../local.js';
import { REDACTED_SECRET } from '../../security/redact.js';

const STANDALONE_PASSPHRASE = 'Standalone Network ; February 2017';
const publicKey = Keypair.random().publicKey();

function mockResponse(
  body: unknown,
  options: { ok?: boolean; status?: number; statusText?: string } = {},
): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: options.ok ?? true,
    status: options.status ?? 200,
    statusText: options.statusText ?? 'OK',
    json: async () => body,
    text: async () => text,
  } as unknown as Response;
}

function horizonAndRpcFetch(horizonBody: unknown = { network_passphrase: STANDALONE_PASSPHRASE }) {
  return vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url === LOCAL_HORIZON_URL) return mockResponse(horizonBody);
    if (url.includes('/soroban/rpc') || url.includes('/rpc')) {
      return mockResponse({ jsonrpc: '2.0', id: 1, result: { status: 'healthy' } });
    }
    if (url.startsWith(LOCAL_FRIENDBOT_URL)) return mockResponse({ hash: 'abc' });
    throw new Error(`unexpected url ${url}`);
  });
}

describe('local endpoint validation', () => {
  it('allows HTTPS remote hosts and plain HTTP loopback hosts', () => {
    expect(validateEndpointUrl('https://horizon.stellar.org').protocol).toBe('https:');
    expect(validateEndpointUrl('http://localhost:8000').hostname).toBe('localhost');
    expect(validateEndpointUrl('http://127.0.0.1:8000').hostname).toBe('127.0.0.1');
    expect(validateEndpointUrl('http://[::1]:8000').hostname).toBe('[::1]');
  });

  it('rejects insecure remote endpoints and malformed URLs', () => {
    expect(() => validateEndpointUrl('http://horizon.example.com')).toThrow(
      'Insecure endpoint "http://horizon.example.com"',
    );
    expect(() => validateEndpointUrl('ftp://localhost/file')).toThrow('Insecure endpoint');
    expect(() => validateEndpointUrl('not a url')).toThrow('Invalid URL');
  });
});

describe('detectLocalQuickstart', () => {
  it('detects Horizon, live passphrase, and Soroban RPC', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === LOCAL_HORIZON_URL) {
        return mockResponse({
          network_passphrase: STANDALONE_PASSPHRASE,
          horizon_version: '2.30.0',
        });
      }
      return mockResponse({ jsonrpc: '2.0', id: 1, result: { status: 'healthy' } });
    });
    const status = await detectLocalQuickstart({ fetchImpl });
    expect(status).toMatchObject({
      running: true,
      horizonRunning: true,
      rpcRunning: true,
      horizonUrl: LOCAL_HORIZON_URL,
      rpcUrl: LOCAL_RPC_URLS[0],
      networkPassphrase: STANDALONE_PASSPHRASE,
      horizonVersion: '2.30.0',
    });
  });

  it('falls back to /rpc and ignores insecure, failing, and erroring RPC candidates', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === LOCAL_HORIZON_URL)
        return mockResponse({ network_passphrase: STANDALONE_PASSPHRASE });
      if (url === 'http://remote.example/rpc') return mockResponse({});
      if (url === 'http://localhost:9001/rpc') throw new Error('connect refused');
      if (url === 'http://localhost:9002/rpc') return mockResponse({}, { ok: false, status: 500 });
      if (url === 'http://localhost:9003/rpc') {
        return mockResponse({ jsonrpc: '2.0', id: 1, error: { code: -1 } });
      }
      return mockResponse({ jsonrpc: '2.0', id: 1, result: { status: 'healthy' } });
    });
    const status = await detectLocalQuickstart({
      fetchImpl,
      rpcUrls: [
        'http://remote.example/rpc',
        'http://localhost:9001/rpc',
        'http://localhost:9002/rpc',
        'http://localhost:9003/rpc',
        'http://localhost:9004/rpc',
      ],
    });
    expect(status.running).toBe(true);
    expect(status.rpcUrl).toBe('http://localhost:9004/rpc');
    expect(status.horizonVersion).toBeUndefined();
  });

  it('reports a stopped node with a setup hint when Horizon is unreachable', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const status = await detectLocalQuickstart({ fetchImpl });
    expect(status).toMatchObject({
      running: false,
      horizonRunning: false,
      rpcRunning: false,
      hint: LOCAL_SETUP_HINT,
    });
  });

  it('reports HTTP, invalid JSON, and missing passphrase failures', async () => {
    const nonOk = await detectLocalQuickstart({
      fetchImpl: vi.fn(async () => mockResponse({}, { ok: false, status: 503 })),
    });
    expect(nonOk.running).toBe(false);
    expect(nonOk.hint).toContain('Horizon returned HTTP 503');

    const invalidJson = await detectLocalQuickstart({
      fetchImpl: vi.fn(
        async () =>
          ({
            ok: true,
            status: 200,
            json: async () => {
              throw new SyntaxError('bad json');
            },
          }) as unknown as Response,
      ),
    });
    expect(invalidJson.hint).toContain('invalid JSON');

    const missingPassphrase = await detectLocalQuickstart({
      fetchImpl: vi.fn(async () => mockResponse({ horizon_version: 2 })),
    });
    expect(missingPassphrase.hint).toContain('did not report network_passphrase');

    const nullBody = await detectLocalQuickstart({
      fetchImpl: vi.fn(async () => mockResponse(null)),
    });
    expect(nullBody.running).toBe(false);
  });

  it('reports Horizon running but Soroban RPC missing', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === LOCAL_HORIZON_URL) {
        return mockResponse({ network_passphrase: STANDALONE_PASSPHRASE, horizon_version: '1' });
      }
      return mockResponse({}, { ok: false, status: 404 });
    });
    const status = await detectLocalQuickstart({ fetchImpl });
    expect(status).toMatchObject({
      running: false,
      horizonRunning: true,
      rpcRunning: false,
      networkPassphrase: STANDALONE_PASSPHRASE,
    });
    expect(status.hint).toContain('Soroban RPC was not detected');
  });
});

describe('local profile storage', () => {
  beforeEach(() => {
    state.config = {};
    state.writeConfig.mockClear();
  });

  it('saves and reads the local profile in ~/.loomrc.json', () => {
    saveLocalProfile({
      horizonUrl: LOCAL_HORIZON_URL,
      rpcUrl: LOCAL_RPC_URLS[0],
      networkPassphrase: STANDALONE_PASSPHRASE,
    });
    expect(state.writeConfig).toHaveBeenCalledWith({
      'local.horizonUrl': LOCAL_HORIZON_URL,
      'local.rpcUrl': LOCAL_RPC_URLS[0],
      'local.networkPassphrase': STANDALONE_PASSPHRASE,
    });
    expect(readLocalProfile()).toEqual({
      horizonUrl: LOCAL_HORIZON_URL,
      rpcUrl: LOCAL_RPC_URLS[0],
      networkPassphrase: STANDALONE_PASSPHRASE,
    });
  });

  it('returns undefined when the profile is incomplete', () => {
    state.config = { network: 'testnet' };
    expect(readLocalProfile()).toBeUndefined();
  });
});

describe('local command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    state.config = {};
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('prints running and stopped status in text and JSON modes', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === LOCAL_HORIZON_URL) {
          return mockResponse({
            network_passphrase: STANDALONE_PASSPHRASE,
            horizon_version: '2.30.0',
          });
        }
        return mockResponse({ jsonrpc: '2.0', id: 1, result: { status: 'healthy' } });
      }),
    );
    await localCommand.parseAsync(['node', 'local', 'status']);
    expect(logSpy).toHaveBeenCalledWith('✅ Local Stellar Quickstart is running.');
    expect(logSpy).toHaveBeenCalledWith('Horizon version: 2.30.0');
    const printedStatus = logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(printedStatus).not.toContain(STANDALONE_PASSPHRASE);
    expect(process.exitCode).toBeUndefined();

    logSpy.mockClear();
    await localCommand.parseAsync(['node', 'local', 'status', '--json']);
    const statusJson = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(statusJson).toMatchObject({ running: true });
    expect(statusJson).not.toHaveProperty('networkPassphrase');

    logSpy.mockClear();
    errorSpy.mockClear();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')));
    process.exitCode = undefined;
    await localCommand.parseAsync(['node', 'local', 'status']);
    expect(errorSpy).toHaveBeenCalledWith('❌ Local Stellar Quickstart node is not ready.');
    expect(errorSpy).toHaveBeenCalledWith('Horizon: http://localhost:8000 (unreachable)');
    expect(errorSpy).toHaveBeenCalledWith('Soroban RPC: not detected');
    expect(errorSpy).toHaveBeenCalledWith(`Hint: ${LOCAL_SETUP_HINT}`);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    logSpy.mockClear();
    await localCommand.parseAsync(['node', 'local', 'status', '--json']);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({ running: false });
    expect(process.exitCode).toBe(1);
  });

  it('shows partial status when Horizon is up but Soroban RPC is missing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        if (String(input) === LOCAL_HORIZON_URL) {
          return mockResponse({ network_passphrase: STANDALONE_PASSPHRASE });
        }
        return mockResponse({}, { ok: false, status: 404 });
      }),
    );
    await localCommand.parseAsync(['node', 'local', 'status']);
    expect(errorSpy).toHaveBeenCalledWith('Horizon: http://localhost:8000 (running)');
    expect(errorSpy).toHaveBeenCalledWith('Soroban RPC: not detected');
    expect(process.exitCode).toBe(1);
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('saves the local profile in text and JSON modes', async () => {
    vi.stubGlobal('fetch', horizonAndRpcFetch());
    state.config = { network: 'testnet' };
    await localCommand.parseAsync(['node', 'local', 'config']);
    expect(state.writeConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        network: 'testnet',
        'local.horizonUrl': LOCAL_HORIZON_URL,
        'local.rpcUrl': LOCAL_RPC_URLS[0],
        'local.networkPassphrase': STANDALONE_PASSPHRASE,
      }),
    );
    expect(logSpy).toHaveBeenCalledWith('✅ Saved local profile to ~/.loomrc.json');
    expect(process.exitCode).toBeUndefined();

    logSpy.mockClear();
    state.writeConfig.mockClear();
    await localCommand.parseAsync(['node', 'local', 'config', '--json']);
    const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(payload).toEqual({
      saved: true,
      profile: {
        name: 'local',
        horizonUrl: LOCAL_HORIZON_URL,
        rpcUrl: LOCAL_RPC_URLS[0],
      },
    });
  });

  it('fails to save the profile when the node is stopped', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')));
    await localCommand.parseAsync(['node', 'local', 'config']);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Cannot save local profile: local Quickstart node is not ready.',
    );
    expect(errorSpy).toHaveBeenCalledWith(`Hint: ${LOCAL_SETUP_HINT}`);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await localCommand.parseAsync(['node', 'local', 'config', '--json']);
    const payload = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(payload).toMatchObject({ saved: false, hint: LOCAL_SETUP_HINT });
    expect(process.exitCode).toBe(1);
  });

  it('funds accounts via local Friendbot in text and JSON modes', async () => {
    const fetchImpl = horizonAndRpcFetch();
    vi.stubGlobal('fetch', fetchImpl);
    await localCommand.parseAsync(['node', 'local', 'fund', publicKey]);
    expect(fetchImpl).toHaveBeenCalledWith(
      `${LOCAL_FRIENDBOT_URL}?addr=${encodeURIComponent(publicKey)}`,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining(`✅ Funded ${publicKey} via local Friendbot`),
    );
    expect(process.exitCode).toBeUndefined();

    logSpy.mockClear();
    await localCommand.parseAsync(['node', 'local', 'fund', publicKey, '--json']);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual({
      publicKey,
      funded: true,
      friendbotUrl: LOCAL_FRIENDBOT_URL,
    });
  });

  it('reports invalid keys, Friendbot errors, and network failures', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          mockResponse(
            { detail: 'already exists' },
            { ok: false, status: 400, statusText: 'Bad Request' },
          ),
        ),
    );
    await localCommand.parseAsync(['node', 'local', 'fund', publicKey]);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Failed to fund account via local Friendbot:',
      'Friendbot returned HTTP 400: already exists',
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await localCommand.parseAsync(['node', 'local', 'fund', 'not-a-key', '--json']);
    const invalid = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(invalid.funded).toBe(false);
    expect(invalid.error).toContain('Invalid Stellar public key');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    const secret = Keypair.random().secret();
    await localCommand.parseAsync(['node', 'local', 'fund', secret]);
    const printed = errorSpy.mock.calls
      .map((call: unknown[]) => String(call[0]) + String(call[1] ?? ''))
      .join('\n');
    expect(printed).not.toContain(secret);
    expect(printed).toContain(REDACTED_SECRET);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          mockResponse('', { ok: false, status: 500, statusText: 'Server Error' }),
        ),
    );
    await localCommand.parseAsync(['node', 'local', 'fund', publicKey]);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Failed to fund account via local Friendbot:',
      'Friendbot returned HTTP 500: Server Error',
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connection refused')));
    await localCommand.parseAsync(['node', 'local', 'fund', publicKey, '--json']);
    const failed = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(failed).toMatchObject({ funded: false, error: 'connection refused' });
    expect(process.exitCode).toBe(1);
  });
});
