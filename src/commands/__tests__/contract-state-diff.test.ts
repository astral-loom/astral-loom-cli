import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  Account,
  Address,
  Contract,
  Networks,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  rpcUrl: '',
  simulateMock: vi.fn(),
}));

vi.mock('../config.js', () => ({ readConfig: () => state.config }));

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      Api: {
        ...actual.rpc.Api,
        isSimulationError: (value: { kind?: string }) => value.kind === 'error',
        isSimulationRestore: (value: { kind?: string }) => value.kind === 'restore',
      },
      Server: class MockRpcServer {
        constructor(url: string) {
          state.rpcUrl = url;
        }
        simulateTransaction(tx: unknown) {
          return state.simulateMock(tx);
        }
      },
    },
  };
});

import {
  contractStateDiffCommand,
  decodeLedgerKey,
  decodeStateChanges,
  formatStateDiff,
} from '../contract-state-diff.js';

const contractId = StrKey.encodeContract(Buffer.alloc(32, 7));
const contractAddress = new Address(contractId).toScAddress();
const key = xdr.LedgerKey.contractData(
  new xdr.LedgerKeyContractData({
    contract: contractAddress,
    key: xdr.ScVal.scvSymbol('balance'),
    durability: xdr.ContractDataDurability.persistent,
  }),
);

function ledgerEntry(value: bigint): xdr.LedgerEntry {
  return {
    data: {
      type: 'contractData',
      contractData: { val: nativeToScVal(value, { type: 'i128' }) },
    },
    toXDR: (format?: string) =>
      format === 'base64' ? Buffer.from('entry').toString('base64') : Buffer.from('entry'),
  } as unknown as xdr.LedgerEntry;
}

function accountEntry(): xdr.LedgerEntry {
  return {
    data: { type: 'account' },
    toXDR: (format?: string) =>
      format === 'base64'
        ? Buffer.from('account-entry').toString('base64')
        : Buffer.from('account-entry'),
  } as unknown as xdr.LedgerEntry;
}

function change(before: xdr.LedgerEntry | null, after: xdr.LedgerEntry | null) {
  return { key, before, after } as unknown as rpc.Api.LedgerEntryChange;
}

function response(
  kind: 'success' | 'restore' | 'error',
  changes: rpc.Api.LedgerEntryChange[] | undefined = [],
  readOnly: xdr.LedgerKey[] = [key],
  readWrite: xdr.LedgerKey[] = [],
) {
  return {
    kind,
    id: 'simulation',
    latestLedger: 100,
    minResourceFee: '123',
    error: kind === 'error' ? 'HostError: failed' : undefined,
    restorePreamble: kind === 'restore' ? { minResourceFee: '456' } : undefined,
    stateChanges: changes,
    transactionData: {
      build: () => ({ resources: { footprint: { readOnly, readWrite } } }),
    },
  };
}

describe('contract state-diff command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    state.config = {};
    state.rpcUrl = '';
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('decodes contract data footprint keys and all mutation kinds with BigInt values', () => {
    expect(decodeLedgerKey(key)).toMatchObject({
      type: 'contractData',
      contractId,
      contractKey: 'balance',
      durability: 'persistent',
    });
    const accountId = xdr.PublicKey.publicKeyTypeEd25519(Buffer.alloc(32, 2));
    const accountKey = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId }));
    expect(decodeLedgerKey(accountKey)).toMatchObject({ type: 'account' });
    const changes = decodeStateChanges([
      change(null, ledgerEntry(12n)),
      change(ledgerEntry(12n), ledgerEntry(30n)),
      change(ledgerEntry(30n), null),
      change(accountEntry(), accountEntry()),
    ]);
    expect(changes.CREATED[0].after).toEqual({ type: 'contractData', value: 12n });
    expect(changes.UPDATED[0]).toMatchObject({
      before: { value: 12n },
      after: { value: 30n },
    });
    expect(changes.DELETED[0].before).toEqual({ type: 'contractData', value: 30n });
    expect(changes.UPDATED[1].before).toMatchObject({
      type: 'account',
      xdr: 'YWNjb3VudC1lbnRyeQ==',
    });
    expect(decodeStateChanges()).toEqual({ CREATED: [], UPDATED: [], DELETED: [] });
  });

  it('shows footprint and grouped mutations as JSON, with BigInts serialized safely', async () => {
    state.simulateMock.mockResolvedValueOnce(
      response('success', [change(ledgerEntry(8n), ledgerEntry(9n))], [key], [key]),
    );
    await contractStateDiffCommand.parseAsync([
      'node',
      'state-diff',
      contractId,
      'set_balance',
      'u64:9',
      '--json',
    ]);
    const report = JSON.parse(String(logSpy.mock.calls[0][0])) as {
      changes: { UPDATED: Array<{ before: { value: string }; after: { value: string } }> };
      readOnly: unknown[];
      readWrite: unknown[];
    };
    expect(report.changes.UPDATED[0].before.value).toBe('8');
    expect(report.changes.UPDATED[0].after.value).toBe('9');
    expect(report.readOnly).toHaveLength(1);
    expect(report.readWrite).toHaveLength(1);
    expect(state.rpcUrl).toBe('https://soroban-testnet.stellar.org');
  });

  it('identifies read-only simulations with no ledger mutations', async () => {
    state.simulateMock.mockResolvedValueOnce(response('success'));
    await contractStateDiffCommand.parseAsync([
      'node',
      'state-diff',
      contractId,
      'balance',
      '--rpc-url',
      'https://custom.example',
    ]);
    expect(String(logSpy.mock.calls[0][0])).toContain('No ledger entries were mutated');
    expect(state.rpcUrl).toBe('https://custom.example');
  });

  it('does not claim zero mutations when the RPC omits stateChanges', async () => {
    state.simulateMock.mockResolvedValueOnce({ ...response('success'), stateChanges: undefined });
    await contractStateDiffCommand.parseAsync([
      'node',
      'state-diff',
      contractId,
      'balance',
      '--json',
    ]);
    expect(JSON.parse(String(logSpy.mock.calls[0][0])).noMutations).toBeNull();
    expect(String(logSpy.mock.calls[0][0])).toContain('"changes"');
  });

  it('handles restoration and simulation errors with non-zero exit status', async () => {
    state.simulateMock.mockResolvedValueOnce(response('restore'));
    await contractStateDiffCommand.parseAsync(['node', 'state-diff', contractId, 'read', '--json']);
    expect(JSON.parse(String(logSpy.mock.calls[0][0])).status).toBe('restore');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    state.simulateMock.mockResolvedValueOnce(response('error'));
    await contractStateDiffCommand.parseAsync(['node', 'state-diff', contractId, 'read', '--json']);
    expect(JSON.parse(String(logSpy.mock.calls[1][0])).error).toContain('HostError');
    expect(process.exitCode).toBe(1);
  });

  it('simulates an XDR transaction using the selected network', async () => {
    const tx = new TransactionBuilder(
      new Account('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', '0'),
      { fee: '100', networkPassphrase: Networks.TESTNET },
    )
      .addOperation(new Contract(contractId).call('ping'))
      .setTimeout(30)
      .build();
    state.config = { network: 'mainnet' };
    state.simulateMock.mockResolvedValueOnce(response('success'));
    await contractStateDiffCommand.parseAsync([
      'node',
      'state-diff',
      '--xdr',
      tx.toXDR(),
      '--network',
      'testnet',
      '--json',
    ]);
    expect(state.simulateMock).toHaveBeenCalledOnce();
    expect(JSON.parse(String(logSpy.mock.calls[0][0])).source).toBe('xdr');
  });

  it.each([
    [[], 'Provide either'],
    [['INVALID', 'ping'], 'Invalid Soroban contract ID'],
  ])('rejects invalid call arguments', async (args) => {
    await contractStateDiffCommand.parseAsync(['node', 'state-diff', ...args]);
    expect(errorSpy).toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('rejects XDR combined with a positional invocation', async () => {
    await contractStateDiffCommand.parseAsync([
      'node',
      'state-diff',
      contractId,
      'ping',
      '--xdr',
      'bad',
    ]);
    expect(errorSpy).toHaveBeenCalledWith(
      'Contract state diff failed:',
      expect.stringContaining('either --xdr'),
    );
    expect(process.exitCode).toBe(1);
  });

  it('reports malformed XDR as a handled command error', async () => {
    await contractStateDiffCommand.parseAsync([
      'node',
      'state-diff',
      '--xdr',
      'not-an-xdr-envelope',
      '--json',
    ]);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0])).status).toBe('error');
    expect(process.exitCode).toBe(1);
  });

  it('renders an empty diff without trying to show an empty table', () => {
    const output = formatStateDiff({
      status: 'success',
      source: 'simulation',
      readOnly: [],
      readWrite: [],
      changes: { CREATED: [], UPDATED: [], DELETED: [] },
      noMutations: true,
    });
    expect(output).toContain('No ledger entries were mutated');
  });
});
