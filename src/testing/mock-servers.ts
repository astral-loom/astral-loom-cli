import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Networks } from '@stellar/stellar-sdk';
import {
  createHorizonAccountResponse,
  createHorizonFeeStatsResponse,
  createHorizonOperationsPage,
  createRawSorobanSimulationError,
  createRawSorobanSimulationRestore,
  createRawSorobanSimulationSuccess,
} from './fixtures.js';

export type RpcSimulationMode = 'success' | 'restore' | 'error';

export interface MockServerRequest {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: string;
}

export interface MockServers {
  horizonUrl: string;
  rpcUrl: string;
  requests: MockServerRequest[];
  setRpcSimulationMode(mode: RpcSimulationMode): void;
  close(): Promise<void>;
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  response.end(payload);
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      resolve(address.port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function createHorizonServer(requests: MockServerRequest[]): Server {
  return createServer(async (request, response) => {
    const method = request.method ?? 'GET';
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const body = method === 'POST' ? await readBody(request) : '';
    requests.push({ method, path: url.pathname, headers: request.headers, body });

    if (method === 'GET' && url.pathname === '/') {
      sendJson(response, 200, {
        horizon_version: '2.0.0',
        core_version: '22.0.0',
        ingest_latest_ledger: 100,
        history_latest_ledger: 100,
        history_latest_ledger_closed_at: '2026-01-01T00:00:00Z',
        history_elder_ledger: 1,
        core_latest_ledger: 100,
        network_passphrase: Networks.TESTNET,
        current_protocol_version: 22,
        supported_protocol_version: 22,
      });
      return;
    }

    if (method === 'GET' && url.pathname === '/fee_stats') {
      sendJson(response, 200, createHorizonFeeStatsResponse());
      return;
    }

    const operationsMatch = /^\/accounts\/([^/]+)\/operations$/.exec(url.pathname);
    if (method === 'GET' && operationsMatch) {
      sendJson(response, 200, createHorizonOperationsPage());
      return;
    }

    const accountMatch = /^\/accounts\/([^/]+)$/.exec(url.pathname);
    if (method === 'GET' && accountMatch) {
      sendJson(response, 200, createHorizonAccountResponse({ accountId: accountMatch[1] }));
      return;
    }

    if (method === 'POST' && url.pathname === '/transactions') {
      const hash = createHash('sha256').update(body).digest('hex');
      sendJson(response, 200, {
        hash,
        ledger: 12345,
        successful: true,
        envelope_xdr: '',
        result_xdr: '',
        result_meta_xdr: '',
        paging_token: '12345',
      });
      return;
    }

    sendJson(response, 404, {
      status: 404,
      title: 'Resource Missing',
      type: 'https://stellar.org/horizon-errors/not_found',
      detail: 'The resource at the requested path does not exist.',
      instance: url.pathname,
    });
  });
}

function createRpcServer(requests: MockServerRequest[], getMode: () => RpcSimulationMode): Server {
  return createServer(async (request, response) => {
    const method = request.method ?? 'GET';
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const body = method === 'POST' ? await readBody(request) : '';
    requests.push({ method, path: url.pathname, headers: request.headers, body });

    if (method !== 'POST') {
      sendJson(response, 405, { error: 'Method not allowed' });
      return;
    }

    let rpcRequest: { id?: unknown; method?: string; params?: unknown[] };
    try {
      rpcRequest = JSON.parse(body) as { id?: unknown; method?: string; params?: unknown[] };
    } catch {
      sendJson(response, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    const id = rpcRequest.id ?? 1;
    const rpcMethod = rpcRequest.method ?? '';

    if (rpcMethod === 'simulateTransaction') {
      const mode = getMode();
      const result =
        mode === 'error'
          ? createRawSorobanSimulationError()
          : mode === 'restore'
            ? createRawSorobanSimulationRestore()
            : createRawSorobanSimulationSuccess();
      sendJson(response, 200, { jsonrpc: '2.0', id, result });
      return;
    }

    if (rpcMethod === 'getHealth') {
      sendJson(response, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          status: 'healthy',
          latestLedger: 100,
          latestLedgerCloseTime: 1700000000,
          oldestLedger: 1,
          oldestLedgerCloseTime: 1699999000,
          ledgerRetentionWindow: 1000,
        },
      });
      return;
    }

    if (rpcMethod === 'getNetwork') {
      sendJson(response, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          passphrase: Networks.TESTNET,
          protocolVersion: 22,
          friendbotUrl: 'http://127.0.0.1/friendbot',
        },
      });
      return;
    }

    if (rpcMethod === 'getLatestLedger') {
      sendJson(response, 200, {
        jsonrpc: '2.0',
        id,
        result: { id: 'ledger-100', sequence: 100, protocolVersion: 22 },
      });
      return;
    }

    sendJson(response, 200, {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${rpcMethod}` },
    });
  });
}

/**
 * Starts offline Horizon and Soroban RPC mock servers on random loopback ports.
 * The servers implement the endpoints used by the CLI and record every request
 * so tests can assert what happened over real HTTP.
 */
export async function startMockServers(): Promise<MockServers> {
  const requests: MockServerRequest[] = [];
  let simulationMode: RpcSimulationMode = 'success';

  const horizonServer = createHorizonServer(requests);
  const rpcServer = createRpcServer(requests, () => simulationMode);
  const horizonPort = await listen(horizonServer);
  let rpcPort: number;
  try {
    rpcPort = await listen(rpcServer);
  } catch (error) {
    await closeServer(horizonServer);
    throw error;
  }

  return {
    horizonUrl: `http://127.0.0.1:${horizonPort}`,
    rpcUrl: `http://127.0.0.1:${rpcPort}`,
    requests,
    setRpcSimulationMode(mode: RpcSimulationMode): void {
      simulationMode = mode;
    },
    async close(): Promise<void> {
      await Promise.all([closeServer(horizonServer), closeServer(rpcServer)]);
    },
  };
}
