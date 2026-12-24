import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FIXTURE_ACCOUNT_ID } from '../fixtures.js';
import { startMockServers, type MockServers } from '../mock-servers.js';

async function rpcPost(
  rpcUrl: string,
  body: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

describe('mock Horizon and Soroban RPC servers', () => {
  let servers: MockServers;

  beforeEach(async () => {
    servers = await startMockServers();
  });

  afterEach(async () => {
    await servers.close();
  });

  it('serves Horizon root, fee stats, accounts, operations, transactions, and 404s', async () => {
    const root = await fetch(`${servers.horizonUrl}/`);
    expect(root.status).toBe(200);
    expect(((await root.json()) as { horizon_version: string }).horizon_version).toBe('2.0.0');

    const feeStats = await fetch(`${servers.horizonUrl}/fee_stats`);
    expect(feeStats.status).toBe(200);
    expect(((await feeStats.json()) as { last_ledger: string }).last_ledger).toBe('100');

    const account = await fetch(`${servers.horizonUrl}/accounts/${FIXTURE_ACCOUNT_ID}`);
    expect(account.status).toBe(200);
    expect(((await account.json()) as { account_id: string }).account_id).toBe(FIXTURE_ACCOUNT_ID);

    const operations = await fetch(
      `${servers.horizonUrl}/accounts/${FIXTURE_ACCOUNT_ID}/operations`,
    );
    expect(operations.status).toBe(200);
    expect(
      ((await operations.json()) as { _embedded: { records: unknown[] } })._embedded.records,
    ).toHaveLength(1);

    const submit = await fetch(`${servers.horizonUrl}/transactions`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'tx=abc',
    });
    const submitted = (await submit.json()) as { hash: string; successful: boolean };
    expect(submit.status).toBe(200);
    expect(submitted.successful).toBe(true);
    expect(submitted.hash).toHaveLength(64);

    const missing = await fetch(`${servers.horizonUrl}/missing`);
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { status: number }).status).toBe(404);
  });

  it('serves Soroban RPC methods, simulation modes, and JSON-RPC errors', async () => {
    const methodNotAllowed = await fetch(servers.rpcUrl);
    expect(methodNotAllowed.status).toBe(405);

    const parseError = await rpcPost(servers.rpcUrl, 'not-json');
    expect(parseError.status).toBe(400);
    expect((parseError.json.error as { code: number }).code).toBe(-32700);

    const health = await rpcPost(servers.rpcUrl, {
      jsonrpc: '2.0',
      id: 1,
      method: 'getHealth',
    });
    expect((health.json.result as { status: string }).status).toBe('healthy');

    const network = await rpcPost(servers.rpcUrl, {
      jsonrpc: '2.0',
      id: 2,
      method: 'getNetwork',
    });
    expect((network.json.result as { protocolVersion: number }).protocolVersion).toBe(22);

    const latest = await rpcPost(servers.rpcUrl, {
      jsonrpc: '2.0',
      id: 3,
      method: 'getLatestLedger',
    });
    expect((latest.json.result as { sequence: number }).sequence).toBe(100);

    const unknown = await rpcPost(servers.rpcUrl, {
      jsonrpc: '2.0',
      id: 4,
      method: 'unknownMethod',
    });
    expect((unknown.json.error as { code: number }).code).toBe(-32601);

    const missingId = await rpcPost(servers.rpcUrl, { jsonrpc: '2.0' });
    expect(missingId.json.id).toBe(1);

    const success = await rpcPost(servers.rpcUrl, {
      jsonrpc: '2.0',
      id: 5,
      method: 'simulateTransaction',
      params: [],
    });
    expect(success.json.result).toMatchObject({ id: 'fixture-sim-1', minResourceFee: '100' });

    servers.setRpcSimulationMode('restore');
    const restore = await rpcPost(servers.rpcUrl, {
      jsonrpc: '2.0',
      id: 6,
      method: 'simulateTransaction',
    });
    expect(restore.json.result).toMatchObject({
      restorePreamble: { minResourceFee: '777' },
    });

    servers.setRpcSimulationMode('error');
    const error = await rpcPost(servers.rpcUrl, {
      jsonrpc: '2.0',
      id: 7,
      method: 'simulateTransaction',
    });
    expect((error.json.result as { error: string }).error).toContain('Error(Contract');

    expect(servers.requests.length).toBeGreaterThan(0);
    expect(servers.requests.some((request) => request.path === '/accounts/123')).toBe(false);
  });
});
