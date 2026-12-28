import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_RPC_TIMEOUT_MS,
  buildJsonRpcRequest,
  createRpcCommand,
  executeRpcCall,
  extractRpcResult,
  parseRpcParams,
  rpcCallCommand,
  rpcCommand,
} from '../rpc-call.js';

function json(body: unknown, status = 200, statusText = 'OK'): Response {
  return new Response(JSON.stringify(body), { status, statusText });
}

describe('rpc call helpers', () => {
  it('parses JSON params and rejects invalid values', () => {
    expect(parseRpcParams('[1,2]')).toEqual([1, 2]);
    expect(parseRpcParams('{"a":1}')).toEqual({ a: 1 });
    expect(() => parseRpcParams('{bad')).toThrow(/Invalid JSON params/);
    expect(() => parseRpcParams('null')).toThrow(/expected a JSON array or object/);
    expect(() => parseRpcParams('5')).toThrow(/expected a JSON array or object/);
    expect(() => parseRpcParams('"text"')).toThrow(/expected a JSON array or object/);
    const original = new Error('bad');
    try {
      parseRpcParams('{bad');
    } catch (error: unknown) {
      expect((error as Error).cause).toBeInstanceOf(SyntaxError);
      expect(original).toBeInstanceOf(Error);
    }
  });

  it('builds JSON-RPC 2.0 request envelopes and validates method names', () => {
    expect(buildJsonRpcRequest('getHealth')).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'getHealth',
      params: [],
    });
    expect(buildJsonRpcRequest(' getLedger ', [1], 7)).toEqual({
      jsonrpc: '2.0',
      id: 7,
      method: 'getLedger',
      params: [1],
    });
    expect(() => buildJsonRpcRequest('')).toThrow(/must not be empty/);
    expect(() => buildJsonRpcRequest('   ')).toThrow(/must not be empty/);
    expect(() => buildJsonRpcRequest('get Health')).toThrow(/must not contain spaces/);
  });

  it('extracts results and reports JSON-RPC errors and malformed responses', () => {
    expect(extractRpcResult({ jsonrpc: '2.0', id: 1, result: { ok: true } })).toEqual({
      ok: true,
    });
    expect(extractRpcResult({ result: null })).toBeNull();
    expect(() => extractRpcResult(null)).toThrow(/invalid JSON-RPC response/);
    expect(() => extractRpcResult([])).toThrow(/invalid JSON-RPC response/);
    expect(() => extractRpcResult('text')).toThrow(/invalid JSON-RPC response/);
    expect(() =>
      extractRpcResult({ error: { code: -32601, message: 'Method not found', data: { x: 1 } } }),
    ).toThrow('JSON-RPC error (code -32601): Method not found data={"x":1}');
    expect(() => extractRpcResult({ error: { message: 'No code' } })).toThrow(
      /JSON-RPC error: No code/,
    );
    expect(() => extractRpcResult({ error: { code: -1 } })).toThrow(
      /JSON-RPC error \(code -1\): \{"code":-1\}/,
    );
    expect(() => extractRpcResult({ error: 'bad request' })).toThrow(/JSON-RPC error: bad request/);
    expect(() => extractRpcResult({ jsonrpc: '2.0', id: 1 })).toThrow(/did not contain a result/);
    expect(() => extractRpcResult({ result: undefined })).toThrow(/did not contain a result/);
  });

  it('executes a call, returns request/response/result and sends the envelope', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(json({ jsonrpc: '2.0', id: 1, result: { sequence: 1 } }));
    const outcome = await executeRpcCall({
      rpcUrl: 'https://rpc.example',
      method: 'getLedger',
      params: { id: 1 },
      timeoutMs: 500,
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect(outcome.result).toEqual({ sequence: 1 });
    expect(outcome.response).toEqual({ jsonrpc: '2.0', id: 1, result: { sequence: 1 } });
    expect(outcome.request).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'getLedger',
      params: { id: 1 },
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://rpc.example');
    expect(init).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    });
    expect(JSON.parse(String(init.body))).toEqual(outcome.request);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('uses the default fetch and timeout when not provided', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn().mockResolvedValue(json({ jsonrpc: '2.0', id: 1, result: 'ok' }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    try {
      const outcome = await executeRpcCall({
        rpcUrl: 'https://rpc.example',
        method: 'getHealth',
        params: [],
      });
      expect(outcome.result).toBe('ok');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(DEFAULT_RPC_TIMEOUT_MS).toBe(10_000);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('reports HTTP errors from JSON-RPC error objects, details, messages and plain text', async () => {
    const runWith = (response: Response) =>
      executeRpcCall({
        rpcUrl: 'https://rpc.example',
        method: 'getHealth',
        params: [],
        fetch: vi.fn().mockResolvedValue(response) as unknown as typeof fetch,
      });

    await expect(
      runWith(json({ error: { message: 'bad method' } }, 400, 'Bad Request')),
    ).rejects.toThrow(/HTTP 400: bad method/);
    await expect(runWith(json({ detail: 'detail text' }, 400))).rejects.toThrow(
      /HTTP 400: detail text/,
    );
    await expect(runWith(json({ message: 'message text' }, 500))).rejects.toThrow(
      /HTTP 500: message text/,
    );
    await expect(runWith(json({ other: true }, 502))).rejects.toThrow(/HTTP 502: \{"other":true\}/);
    await expect(runWith(new Response('plain failure', { status: 503 }))).rejects.toThrow(
      /HTTP 503: plain failure/,
    );
    await expect(runWith(new Response('', { status: 503, statusText: 'Down' }))).rejects.toThrow(
      /HTTP 503: Down/,
    );
    await expect(runWith(new Response('', { status: 500 }))).rejects.toThrow(
      /HTTP 500: Unknown error/,
    );
    await expect(runWith(new Response('not json', { status: 500 }))).rejects.toThrow(
      /HTTP 500: not json/,
    );
  });

  it('rejects invalid JSON and empty successful responses', async () => {
    const runWith = (response: Response) =>
      executeRpcCall({
        rpcUrl: 'https://rpc.example',
        method: 'getHealth',
        params: [],
        fetch: vi.fn().mockResolvedValue(response) as unknown as typeof fetch,
      });
    await expect(runWith(new Response('not json', { status: 200 }))).rejects.toThrow(
      /invalid JSON/,
    );
    await expect(runWith(new Response('', { status: 200 }))).rejects.toThrow(/empty response/);
  });

  it('falls back to response.json when reading response text fails', async () => {
    const fakeResponse = {
      ok: true,
      status: 200,
      statusText: 'OK',
      text: vi.fn().mockRejectedValue(new Error('text unavailable')),
      json: vi.fn().mockResolvedValue({ result: 'from-json' }),
    } as unknown as Response;
    const outcome = await executeRpcCall({
      rpcUrl: 'https://rpc.example',
      method: 'getHealth',
      params: [],
      fetch: vi.fn().mockResolvedValue(fakeResponse) as unknown as typeof fetch,
    });
    expect(outcome.result).toBe('from-json');

    const brokenResponse = {
      ok: true,
      status: 200,
      statusText: 'OK',
      text: vi.fn().mockRejectedValue(new Error('text unavailable')),
      json: vi.fn().mockRejectedValue(new Error('json unavailable')),
    } as unknown as Response;
    await expect(
      executeRpcCall({
        rpcUrl: 'https://rpc.example',
        method: 'getHealth',
        params: [],
        fetch: vi.fn().mockResolvedValue(brokenResponse) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/empty response/);
  });

  it('handles timeouts, AbortError/TimeoutError names and non-Error fetch failures', async () => {
    const timeoutFetch = vi.fn().mockReturnValue(new Promise<Response>(() => {}));
    await expect(
      executeRpcCall({
        rpcUrl: 'https://rpc.example',
        method: 'getHealth',
        params: [],
        timeoutMs: 10,
        fetch: timeoutFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/timed out after 10 ms/);

    for (const err of [
      Object.assign(new Error('aborted'), { name: 'AbortError' }),
      Object.assign(new Error('timed out'), { name: 'TimeoutError' }),
    ]) {
      await expect(
        executeRpcCall({
          rpcUrl: 'https://rpc.example',
          method: 'getHealth',
          params: [],
          fetch: vi.fn().mockRejectedValue(err) as unknown as typeof fetch,
        }),
      ).rejects.toThrow(/timed out after 10000 ms/);
    }

    await expect(
      executeRpcCall({
        rpcUrl: 'https://rpc.example',
        method: 'getHealth',
        params: [],
        fetch: vi
          .fn()
          .mockRejectedValue(new Error('connect ECONNREFUSED')) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/request failed: connect ECONNREFUSED/);

    await expect(
      executeRpcCall({
        rpcUrl: 'https://rpc.example',
        method: 'getHealth',
        params: [],
        fetch: vi.fn().mockRejectedValue('socket hang up') as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/request failed: socket hang up/);
  });
});

describe('rpc call command', () => {
  let tempDir: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.exitCode = undefined;
    tempDir = mkdtempSync(join(tmpdir(), 'loom-rpc-'));
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('calls a method with inline JSON params and pretty-prints result', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(json({ jsonrpc: '2.0', id: 1, result: { latestLedger: 42 } }));
    const command = createRpcCommand({
      fetch: fetchMock as unknown as typeof fetch,
      readConfig: () => ({ network: 'mainnet', rpcUrl: 'https://rpc.example' }),
    });
    await command.parseAsync(['node', 'call', 'getLatestLedger', '{"foo":"bar"}']);
    const output = String(logSpy.mock.calls[0][0]);
    expect(output).toContain('\n  "latestLedger": 42');
    expect(JSON.parse(output)).toEqual({ latestLedger: 42 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://rpc.example');
    expect(JSON.parse(String(init.body)).params).toEqual({ foo: 'bar' });
    expect(process.exitCode).toBeUndefined();
  });

  it('reads params from a BOM-prefixed file and prints the raw response with --raw', async () => {
    const paramsFile = join(tempDir, 'params.json');
    writeFileSync(paramsFile, '\uFEFF[1, 2]');
    const envelope = { jsonrpc: '2.0', id: 1, result: { ok: true } };
    const fetchMock = vi.fn().mockResolvedValue(json(envelope));
    const command = createRpcCommand({
      fetch: fetchMock as unknown as typeof fetch,
      readConfig: () => ({}),
    });
    await command.parseAsync([
      'node',
      'call',
      'getLedger',
      '--params-file',
      paramsFile,
      '--raw',
      '--timeout',
      '500',
    ]);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual(envelope);
    const body = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect(body.params).toEqual([1, 2]);

    const emptyFile = join(tempDir, 'empty-params.json');
    writeFileSync(emptyFile, '{}');
    await createRpcCommand({
      fetch: fetchMock as unknown as typeof fetch,
      readConfig: () => ({}),
    }).parseAsync(['node', 'call', 'getLedger', '--params-file', emptyFile]);
  });

  it('uses CLI network/URL overrides and defaults when no params are supplied', async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({ jsonrpc: '2.0', id: 1, result: 1 }));
    const command = createRpcCommand({
      fetch: fetchMock as unknown as typeof fetch,
      readConfig: () => ({ network: 'mainnet', rpcUrl: 'https://saved.example' }),
    });
    await command.parseAsync([
      'node',
      'call',
      'getHealth',
      '-n',
      'futurenet',
      '--rpc-url',
      'http://localhost:8000',
      '--allow-http',
    ]);
    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:8000');
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body)).params).toEqual([]);

    const defaultCommand = createRpcCommand({
      fetch: fetchMock as unknown as typeof fetch,
      readConfig: () => ({}),
    });
    await defaultCommand.parseAsync(['node', 'call', 'getHealth', '-n', 'mainnet']);
    expect(fetchMock.mock.calls[1][0]).toBe('https://mainnet.sorobanrpc.com');

    await defaultCommand.parseAsync(['node', 'call', 'getHealth']);
    expect(fetchMock.mock.calls[2][0]).toBe('https://soroban-testnet.stellar.org');
  });

  it('reports validation, file, URL and RPC failures with exit code 1', async () => {
    const readConfig = () => ({ network: 'testnet' });
    const fetchMock = vi.fn().mockResolvedValue(json({ result: 1 }));

    const invalidCases: Array<{ args: string[]; pattern: RegExp }> = [
      { args: ['get Health'], pattern: /must not contain spaces/ },
      { args: ['getHealth', '{bad'], pattern: /Invalid JSON params/ },
      { args: ['getHealth', '[]', '--params-file', 'x.json'], pattern: /not both/ },
      {
        args: ['getHealth', '--params-file', join(tempDir, 'missing.json')],
        pattern: /Could not read --params-file/,
      },
      { args: ['getHealth', '--timeout', '0'], pattern: /--timeout must be a positive/ },
      { args: ['getHealth', '--timeout', 'abc'], pattern: /--timeout must be a positive/ },
      {
        args: ['getHealth', '--timeout', '2147483648'],
        pattern: /--timeout must be a positive/,
      },
      {
        args: ['getHealth', '--rpc-url', 'http://remote.example'],
        pattern: /Insecure http:\/\//,
      },
    ];
    for (const testCase of invalidCases) {
      process.exitCode = undefined;
      errorSpy.mockClear();
      const command = createRpcCommand({
        readConfig,
        fetch: fetchMock as unknown as typeof fetch,
      });
      await command.parseAsync(['node', 'call', ...testCase.args]);
      expect(String(errorSpy.mock.calls.join('\n'))).toContain('RPC call failed:');
      expect(String(errorSpy.mock.calls.join('\n'))).toMatch(testCase.pattern);
      expect(process.exitCode).toBe(1);
    }

    process.exitCode = undefined;
    errorSpy.mockClear();
    const failing = createRpcCommand({
      readConfig,
      fetch: vi
        .fn()
        .mockResolvedValue(
          json({ error: { code: -32601, message: 'Nope' } }),
        ) as unknown as typeof fetch,
    });
    await failing.parseAsync(['node', 'call', 'getHealth']);
    expect(String(errorSpy.mock.calls.join('\n'))).toContain('JSON-RPC error (code -32601): Nope');
    expect(process.exitCode).toBe(1);
  });

  it('exports the rpc group and singleton call command', () => {
    expect(rpcCommand.name()).toBe('rpc');
    expect(rpcCommand.commands.map((command) => command.name())).toEqual(['call']);
    expect(rpcCallCommand.name()).toBe('call');
  });
});
