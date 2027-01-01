import { Command } from 'commander';
import { readFileSync } from 'node:fs';
import { readConfig } from './config.js';
import { resolveNetwork, savedEndpoint } from '../network.js';
import { validateEndpointUrl } from '../security/url-guard.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe, logSafe } from '../utils/logger.js';

export const DEFAULT_RPC_TIMEOUT_MS = 10_000;

export interface RpcCallOptions {
  paramsFile?: string;
  raw?: boolean;
  timeout?: string;
  network?: string;
  rpcUrl?: string;
  allowHttp?: boolean;
}

export interface RpcCallDeps {
  fetch?: typeof globalThis.fetch;
  readConfig?: () => Record<string, string>;
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params: unknown;
}

export interface ExecuteRpcCallInput {
  rpcUrl: string;
  method: string;
  params: unknown;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

/** Validates and parses a JSON params argument for a JSON-RPC request. */
export function parseRpcParams(raw: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON params: ${detail}`, { cause: error });
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error('Invalid JSON params: expected a JSON array or object.');
  }
  return parsed;
}

/** Builds a spec-compliant JSON-RPC 2.0 request envelope. */
export function buildJsonRpcRequest(method: string, params: unknown = [], id = 1): JsonRpcRequest {
  const trimmed = method.trim();
  if (!trimmed) {
    throw new Error('JSON-RPC method must not be empty.');
  }
  if (/\s/.test(trimmed)) {
    throw new Error(`Invalid JSON-RPC method "${method}": method names must not contain spaces.`);
  }
  return { jsonrpc: '2.0', id, method: trimmed, params };
}

function parsePositiveInt(raw: string, label: string): number {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(
      `${label} must be a positive whole number of milliseconds (received "${raw}").`,
    );
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new Error(
      `${label} must be a positive whole number of milliseconds above 0 (received "${raw}").`,
    );
  }
  return value;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${timeoutMs} ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === 'TimeoutError' ||
    error.name === 'AbortError' ||
    /timed?\s*out|timeout|abort/i.test(error.message)
  );
}

/** Extracts `result` from a JSON-RPC envelope, throwing a readable error for `error`. */
export function extractRpcResult(payload: unknown): unknown {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error('Soroban RPC returned an invalid JSON-RPC response.');
  }
  const record = payload as Record<string, unknown>;
  if (record.error !== undefined && record.error !== null) {
    if (typeof record.error === 'object' && !Array.isArray(record.error)) {
      const error = record.error as Record<string, unknown>;
      const code = typeof error.code === 'number' ? ` (code ${error.code})` : '';
      const message =
        typeof error.message === 'string' ? error.message : JSON.stringify(record.error);
      const data = error.data === undefined ? '' : ` data=${JSON.stringify(error.data)}`;
      throw new Error(`JSON-RPC error${code}: ${message}${data}`);
    }
    throw new Error(`JSON-RPC error: ${String(record.error)}`);
  }
  if (!('result' in record) || record.result === undefined) {
    throw new Error('Soroban RPC response did not contain a result or error.');
  }
  return record.result;
}

async function readBodyText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    try {
      return JSON.stringify(await response.json());
    } catch {
      return '';
    }
  }
}

async function postJsonRpc(
  input: ExecuteRpcCallInput,
  request: JsonRpcRequest,
  timeoutMs: number,
): Promise<unknown> {
  const fetchImpl = input.fetch ?? globalThis.fetch;
  let response: Response;
  try {
    response = await withTimeout(
      fetchImpl(input.rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(timeoutMs),
      }),
      timeoutMs,
      'Soroban RPC request',
    );
  } catch (error: unknown) {
    if (isTimeoutError(error)) {
      throw new Error(`Soroban RPC request timed out after ${timeoutMs} ms`, { cause: error });
    }
    throw new Error(`Soroban RPC request failed: ${errorMessage(error)}`, { cause: error });
  }

  const raw = await readBodyText(response);
  const trimmed = raw.trim();
  let parsed: unknown;
  if (trimmed !== '') {
    try {
      parsed = JSON.parse(trimmed);
    } catch (error: unknown) {
      if (response.ok === false || response.status >= 400) {
        throw new Error(
          `Soroban RPC returned HTTP ${response.status}: ${trimmed.slice(0, 500) || response.statusText || 'Unknown error'}`,
          { cause: error },
        );
      }
      throw new Error('Soroban RPC returned invalid JSON.', { cause: error });
    }
  }

  if (response.ok === false || response.status >= 400) {
    let detail = trimmed || response.statusText || 'Unknown error';
    if (typeof parsed === 'object' && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      const rpcError =
        typeof record.error === 'object' && record.error !== null
          ? (record.error as Record<string, unknown>)
          : undefined;
      if (typeof rpcError?.message === 'string') detail = rpcError.message;
      else if (typeof record.detail === 'string') detail = record.detail;
      else if (typeof record.message === 'string') detail = record.message;
    }
    throw new Error(`Soroban RPC returned HTTP ${response.status}: ${detail}`);
  }

  if (trimmed === '') {
    throw new Error('Soroban RPC returned an empty response.');
  }
  return parsed;
}

/** Executes one raw JSON-RPC 2.0 call against the Soroban RPC endpoint. */
export async function executeRpcCall(
  input: ExecuteRpcCallInput,
): Promise<{ request: JsonRpcRequest; response: unknown; result: unknown }> {
  const request = buildJsonRpcRequest(input.method, input.params);
  const timeoutMs = input.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  const response = await postJsonRpc(input, request, timeoutMs);
  const result = extractRpcResult(response);
  return { request, response, result };
}

function resolveRpcTarget(
  options: RpcCallOptions,
  fromCli: boolean,
  readConfigImpl: () => Record<string, string>,
): { networkName: string; rpcUrl: string } {
  const savedConfig = readConfigImpl();
  const targetNetwork = fromCli
    ? (options.network ?? 'testnet')
    : savedConfig.network || options.network || 'testnet';
  const netConfig = resolveNetwork(targetNetwork);
  return {
    networkName: netConfig.name,
    rpcUrl: options.rpcUrl || savedEndpoint(savedConfig, netConfig, 'rpcUrl') || netConfig.rpcUrl,
  };
}

function loadParams(
  method: string,
  paramsJson: string | undefined,
  options: RpcCallOptions,
): unknown {
  if (paramsJson !== undefined && options.paramsFile !== undefined) {
    throw new Error('Provide either [paramsJson] or --params-file, not both.');
  }
  if (options.paramsFile !== undefined) {
    let content: string;
    try {
      content = readFileSync(options.paramsFile, 'utf-8').replace(/^\uFEFF/, '');
    } catch (error: unknown) {
      throw new Error(
        `Could not read --params-file "${options.paramsFile}": ${errorMessage(error)}`,
        { cause: error },
      );
    }
    return parseRpcParams(content);
  }
  if (paramsJson !== undefined) return parseRpcParams(paramsJson);
  return buildJsonRpcRequest(method).params;
}

export function createRpcCommand(deps: RpcCallDeps = {}): Command {
  const readConfigImpl = deps.readConfig ?? readConfig;
  const callCommand = new Command('call')
    .description('Invoke a raw JSON-RPC 2.0 method on the configured Soroban RPC endpoint')
    .argument('<method>', 'JSON-RPC method name, for example getLatestLedger or getHealth')
    .argument('[paramsJson]', 'JSON array or object of method parameters')
    .option('--params-file <path>', 'Read JSON method parameters from a file')
    .option('--raw', 'Print the full JSON-RPC response envelope instead of just result')
    .option('--timeout <ms>', 'Request timeout in milliseconds', String(DEFAULT_RPC_TIMEOUT_MS))
    .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
    .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
    .option('--allow-http', 'Allow http://localhost endpoints for local development');

  callCommand.action(
    async (
      method: string,
      paramsJson: string | undefined,
      options: RpcCallOptions,
      actionCommand: Command,
    ) => {
      try {
        const fromCli = actionCommand.getOptionValueSource('network') === 'cli';
        const { rpcUrl } = resolveRpcTarget(options, fromCli, readConfigImpl);
        validateEndpointUrl(rpcUrl, { allowHttpLocalhost: options.allowHttp === true });
        const timeoutMs = parsePositiveInt(
          options.timeout ?? String(DEFAULT_RPC_TIMEOUT_MS),
          '--timeout',
        );
        const params = loadParams(method, paramsJson, options);
        const { response, result } = await executeRpcCall({
          rpcUrl,
          method,
          params,
          timeoutMs,
          fetch: deps.fetch,
        });
        const output = options.raw === true ? response : result;
        logSafe(JSON.stringify(output, null, 2));
      } catch (error: unknown) {
        errorSafe(`RPC call failed: ${redactSecrets(errorMessage(error))}`);
        process.exitCode = 1;
      }
    },
  );

  return callCommand;
}

export const rpcCallCommand = createRpcCommand();

export const rpcCommand = new Command('rpc')
  .description('Invoke raw Soroban JSON-RPC 2.0 methods')
  .addCommand(rpcCallCommand);
