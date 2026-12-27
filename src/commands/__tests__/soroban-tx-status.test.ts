import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  Account,
  Address,
  Contract,
  Keypair,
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
  getTransactionMock: vi.fn(),
}));

vi.mock('../config.js', () => ({
  readConfig: () => state.config,
}));

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      Server: class MockRpcServer {
        constructor(url: string) {
          state.rpcUrl = url;
        }
        getTransaction(hash: string) {
          return state.getTransactionMock(hash);
        }
      },
    },
  };
});

import {
  DEFAULT_TX_POLL_INTERVAL_MS,
  DEFAULT_TX_MAX_ATTEMPTS,
  formatTxStatusSummary,
  isValidTxHash,
  normalizeTxStatus,
  pollTxStatus,
  sorobanTxStatusCommand,
} from '../soroban-tx-status.js';

const txHash = 'a'.repeat(64);
const contractId = StrKey.encodeContract(Buffer.alloc(32, 1));
const contractBytes = Buffer.from(StrKey.decodeContract(contractId));
const accountId = xdr.PublicKey.publicKeyTypeEd25519(Buffer.alloc(32, 3));

function makeContractEvent(
  type: xdr.ContractEventType,
  topics: xdr.ScVal[],
  data: xdr.ScVal,
): xdr.ContractEvent {
  return new xdr.ContractEvent({
    ext: xdr.ExtensionPoint.v0(),
    contractId: new xdr.ContractId(contractBytes),
    type,
    body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics, data })),
  });
}

function makeDiagnosticEvent(): xdr.DiagnosticEvent {
  return new xdr.DiagnosticEvent({
    inSuccessfulContractCall: true,
    event: makeContractEvent(
      xdr.ContractEventType.diagnostic,
      [xdr.ScVal.scvSymbol('fn_return'), xdr.ScVal.scvSymbol('balance')],
      nativeToScVal(777n, { type: 'i128' }),
    ),
  });
}

function makeLedgerEntry(): xdr.LedgerEntry {
  return new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 100,
    data: xdr.LedgerEntryData.account(
      new xdr.AccountEntry({
        accountId,
        balance: 1000n,
        seqNum: 1n,
        numSubEntries: 0,
        inflationDest: null,
        flags: 0,
        homeDomain: '',
        thresholds: Buffer.alloc(4),
        signers: [],
        ext: xdr.AccountEntryExt.v0(),
      }),
    ),
    ext: xdr.LedgerEntryExt.v0(),
  });
}

function makeMeta(): xdr.TransactionMeta {
  const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId }));
  return xdr.TransactionMeta.v3(
    new xdr.TransactionMetaV3({
      ext: xdr.ExtensionPoint.v0(),
      txChangesBefore: [xdr.LedgerEntryChange.ledgerEntryState(makeLedgerEntry())],
      operations: [
        new xdr.OperationMeta({
          changes: [
            xdr.LedgerEntryChange.ledgerEntryUpdated(makeLedgerEntry()),
            xdr.LedgerEntryChange.ledgerEntryCreated(makeLedgerEntry()),
          ],
        }),
      ],
      txChangesAfter: [xdr.LedgerEntryChange.ledgerEntryRemoved(key)],
      sorobanMeta: new xdr.SorobanTransactionMeta({
        ext: xdr.SorobanTransactionMetaExt.v0(),
        events: [],
        returnValue: xdr.ScVal.scvVoid(),
        diagnosticEvents: [makeDiagnosticEvent()],
      }),
    }),
  );
}

function makeEnvelope(): xdr.TransactionEnvelope {
  const readKey = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key: xdr.ScVal.scvSymbol('balance'),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
  const writeKey = xdr.LedgerKey.contractCode(
    new xdr.LedgerKeyContractCode({ hash: Buffer.alloc(32, 9) }),
  );
  const data = new xdr.SorobanTransactionData({
    ext: xdr.SorobanTransactionDataExt.v0(),
    resources: new xdr.SorobanResources({
      footprint: new xdr.LedgerFootprint({ readOnly: [readKey], readWrite: [writeKey] }),
      instructions: 12345,
      diskReadBytes: 2000,
      writeBytes: 3000,
    }),
    resourceFee: 999n,
  });
  const source = Keypair.random();
  const tx = new TransactionBuilder(new Account(source.publicKey(), '0'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(new Contract(contractId).call('ping'))
    .setTimeout(30)
    .build();
  const assembled = rpc
    .assembleTransaction(tx, {
      transactionData: data.toXDR('base64'),
      minResourceFee: '999',
      results: [{ auth: [], xdr: xdr.ScVal.scvVoid().toXDR('base64') }],
      latestLedger: 100,
      events: [],
    } as never)
    .build();
  return assembled.toEnvelope();
}

function successResponse() {
  return {
    status: rpc.Api.GetTransactionStatus.SUCCESS,
    txHash,
    latestLedger: 500,
    latestLedgerCloseTime: 1767225600,
    oldestLedger: 1,
    oldestLedgerCloseTime: 1767220000,
    ledger: 499,
    createdAt: 1767225590,
    applicationOrder: 2,
    feeBump: false,
    envelopeXdr: makeEnvelope(),
    resultMetaXdr: makeMeta(),
    returnValue: nativeToScVal(
      { amount: 12345678901234567890n, raw: Uint8Array.from([0xde, 0xad]) },
      { type: { amount: ['symbol', 'i128'], raw: ['symbol', 'bytes'] } },
    ),
    events: {
      transactionEventsXdr: [],
      contractEventsXdr: [
        [
          makeContractEvent(
            xdr.ContractEventType.contract,
            [xdr.ScVal.scvSymbol('transfer')],
            nativeToScVal(1000n, { type: 'i128' }),
          ),
        ],
      ],
    },
  };
}

describe('soroban-tx-status command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    state.getTransactionMock.mockReset();
    state.config = {};
    state.rpcUrl = '';
    process.exitCode = undefined;
    for (const name of ['watch', 'pollInterval', 'maxAttempts', 'rpcUrl', 'json']) {
      sorobanTxStatusCommand.setOptionValue(name, undefined);
    }
    sorobanTxStatusCommand.setOptionValue('network', 'testnet');
    sorobanTxStatusCommand.setOptionValueWithSource('network', 'testnet', 'default');
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('validates the tx hash shape', () => {
    expect(DEFAULT_TX_POLL_INTERVAL_MS).toBe(1000);
    expect(DEFAULT_TX_MAX_ATTEMPTS).toBe(30);
    expect(isValidTxHash(txHash)).toBe(true);
    expect(isValidTxHash('A'.repeat(64))).toBe(true);
    expect(isValidTxHash('a'.repeat(63))).toBe(false);
    expect(isValidTxHash('g'.repeat(64))).toBe(false);
    expect(isValidTxHash('')).toBe(false);
  });

  it('normalizes a successful receipt with decoded values, events and footprint', () => {
    const result = normalizeTxStatus(successResponse() as never, 'testnet', 1, false);
    expect(result.status).toBe('SUCCESS');
    expect(result.ledger).toBe(499);
    expect(result.returnValue).toEqual({
      amount: 12345678901234567890n,
      raw: Uint8Array.from([0xde, 0xad]),
    });
    expect(result.diagnosticEvents).toHaveLength(1);
    expect(result.diagnosticEvents[0].topics).toEqual(['fn_return', 'balance']);
    expect(result.diagnosticEvents[0].data).toBe(777n);
    expect(result.diagnosticEvents[0].contractId).toBe(contractId);
    expect(result.diagnosticEvents[0].inSuccessfulContractCall).toBe(true);
    expect(result.contractEvents).toHaveLength(1);
    expect(result.contractEvents[0].data).toBe(1000n);
    expect(result.footprint).toEqual({
      readOnly: 1,
      readWrite: 1,
      readOnlyByType: { 'ContractData(Persistent)': 1 },
      readWriteByType: { ContractCode: 1 },
    });
    expect(result.ledgerChanges).toEqual({
      total: 4,
      created: 1,
      updated: 1,
      removed: 1,
      state: 1,
      restored: 0,
    });

    const summary = formatTxStatusSummary(result);
    expect(summary).toContain('SUCCESS');
    expect(summary).toContain('12345678901234567890');
    expect(summary).toContain('"raw":"dead"');
    expect(summary).toContain('fn_return');
    expect(summary).toContain('transfer');
    expect(summary).toContain('read-only 1');
    expect(summary).toContain('4 ledger change(s)');
  });

  it('normalizes missing and failed receipts without optional fields', () => {
    const missing = normalizeTxStatus(
      {
        status: rpc.Api.GetTransactionStatus.NOT_FOUND,
        txHash,
        latestLedger: 10,
        latestLedgerCloseTime: 1,
        oldestLedger: 1,
        oldestLedgerCloseTime: 1,
      } as never,
      'testnet',
      3,
      true,
    );
    expect(missing.status).toBe('NOT_FOUND');
    expect(missing.timedOut).toBe(true);
    expect(missing.returnValue).toBeNull();
    expect(missing.diagnosticEvents).toEqual([]);
    expect(missing.footprint).toBeNull();
    expect(formatTxStatusSummary(missing)).toContain('timed out after 3 attempt(s)');

    const failed = normalizeTxStatus(
      {
        ...successResponse(),
        status: rpc.Api.GetTransactionStatus.FAILED,
        returnValue: undefined,
        envelopeXdr: xdr.TransactionEnvelope.envelopeTypeTxV0(
          new xdr.TransactionV0Envelope({
            tx: new xdr.TransactionV0({
              sourceAccountEd25519: Buffer.alloc(32, 2),
              fee: 100,
              seqNum: 1n,
              timeBounds: null,
              memo: xdr.Memo.memoNone(),
              operations: [],
              ext: xdr.TransactionV0Ext.v0(),
            }),
            signatures: [],
          }),
        ),
        resultMetaXdr: xdr.TransactionMeta.operations([]),
        events: { transactionEventsXdr: [], contractEventsXdr: [] },
      } as never,
      'mainnet',
      1,
      false,
    );
    expect(failed.status).toBe('FAILED');
    expect(failed.returnValue).toBeNull();
    expect(failed.footprint).toBeNull();
    expect(failed.ledgerChanges.total).toBe(0);
    expect(formatTxStatusSummary(failed)).toContain('FAILED');
  });

  it('polls with timers until a terminal status', async () => {
    vi.useFakeTimers();
    const getTransaction = vi
      .fn()
      .mockResolvedValueOnce({ status: rpc.Api.GetTransactionStatus.NOT_FOUND })
      .mockResolvedValueOnce({ status: rpc.Api.GetTransactionStatus.NOT_FOUND })
      .mockResolvedValueOnce({ status: rpc.Api.GetTransactionStatus.SUCCESS });
    const pending = pollTxStatus({ getTransaction }, txHash, {
      watch: true,
      pollIntervalMs: 500,
      maxAttempts: 5,
    });
    await vi.advanceTimersByTimeAsync(1000);
    const outcome = await pending;
    expect(getTransaction).toHaveBeenCalledTimes(3);
    expect(outcome.attempts).toBe(3);
    expect(outcome.timedOut).toBe(false);
    expect(outcome.response.status).toBe(rpc.Api.GetTransactionStatus.SUCCESS);
  });

  it('stops polling at max attempts and does one lookup without watch', async () => {
    vi.useFakeTimers();
    const getTransaction = vi
      .fn()
      .mockResolvedValue({ status: rpc.Api.GetTransactionStatus.NOT_FOUND });
    const pending = pollTxStatus({ getTransaction }, txHash, {
      watch: true,
      pollIntervalMs: 250,
      maxAttempts: 3,
    });
    await vi.advanceTimersByTimeAsync(500);
    const outcome = await pending;
    expect(getTransaction).toHaveBeenCalledTimes(3);
    expect(outcome.timedOut).toBe(true);

    const single = await pollTxStatus({ getTransaction }, txHash, {
      watch: false,
      pollIntervalMs: 250,
      maxAttempts: 3,
    });
    expect(single.attempts).toBe(1);
    expect(single.timedOut).toBe(false);
  });

  it('prints a human summary for a successful one-shot lookup', async () => {
    state.getTransactionMock.mockResolvedValueOnce(successResponse());
    await sorobanTxStatusCommand.parseAsync(['node', 'soroban-tx-status', txHash]);
    expect(state.rpcUrl).toBe('https://soroban-testnet.stellar.org');
    expect(state.getTransactionMock).toHaveBeenCalledWith(txHash);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('SUCCESS'));
    expect(process.exitCode).toBeUndefined();
  });

  it('prints BigInt-safe JSON with saved config and custom rpc url', async () => {
    state.config = { network: 'mainnet', rpcUrl: 'https://saved.rpc.example' };
    state.getTransactionMock.mockResolvedValueOnce(successResponse());
    await sorobanTxStatusCommand.parseAsync([
      'node',
      'soroban-tx-status',
      txHash.toUpperCase(),
      '--json',
      '--rpc-url',
      'https://custom.rpc.example',
      '-n',
      'futurenet',
    ]);
    expect(state.rpcUrl).toBe('https://custom.rpc.example');
    const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(payload.network).toBe('futurenet');
    expect(payload.status).toBe('SUCCESS');
    expect(payload.returnValue.amount).toBe('12345678901234567890');
    expect(payload.returnValue.raw).toBe('dead');
    expect(payload.diagnosticEvents[0].data).toBe('777');
    expect(payload.contractEvents[0].data).toBe('1000');
    expect(process.exitCode).toBeUndefined();
  });

  it('watches until success using mocked timers', async () => {
    vi.useFakeTimers();
    state.getTransactionMock
      .mockResolvedValueOnce({
        status: rpc.Api.GetTransactionStatus.NOT_FOUND,
        txHash,
        latestLedger: 10,
        latestLedgerCloseTime: 1,
        oldestLedger: 1,
        oldestLedgerCloseTime: 1,
      })
      .mockResolvedValueOnce(successResponse());
    const pending = sorobanTxStatusCommand.parseAsync([
      'node',
      'soroban-tx-status',
      txHash,
      '--watch',
      '--poll-interval',
      '500',
      '--max-attempts',
      '3',
    ]);
    await vi.advanceTimersByTimeAsync(500);
    await pending;
    expect(state.getTransactionMock).toHaveBeenCalledTimes(2);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('SUCCESS'));
    expect(process.exitCode).toBeUndefined();
  });

  it('exits 1 for failed, not found, and watch timeout', async () => {
    state.getTransactionMock.mockResolvedValueOnce({
      ...successResponse(),
      status: rpc.Api.GetTransactionStatus.FAILED,
      returnValue: undefined,
    });
    await sorobanTxStatusCommand.parseAsync(['node', 'soroban-tx-status', txHash]);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('FAILED'));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    logSpy.mockClear();
    state.getTransactionMock.mockResolvedValueOnce({
      status: rpc.Api.GetTransactionStatus.NOT_FOUND,
      txHash,
      latestLedger: 10,
      latestLedgerCloseTime: 1,
      oldestLedger: 1,
      oldestLedgerCloseTime: 1,
    });
    await sorobanTxStatusCommand.parseAsync(['node', 'soroban-tx-status', txHash, '--json']);
    const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(payload.status).toBe('NOT_FOUND');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    vi.useFakeTimers();
    state.getTransactionMock.mockResolvedValue({
      status: rpc.Api.GetTransactionStatus.NOT_FOUND,
      txHash,
      latestLedger: 10,
      latestLedgerCloseTime: 1,
      oldestLedger: 1,
      oldestLedgerCloseTime: 1,
    });
    const pending = sorobanTxStatusCommand.parseAsync([
      'node',
      'soroban-tx-status',
      txHash,
      '--watch',
      '--poll-interval',
      '100',
      '--max-attempts',
      '2',
    ]);
    await vi.advanceTimersByTimeAsync(100);
    await pending;
    expect(process.exitCode).toBe(1);
  });

  it('rejects a bad hash before any RPC request, in human and JSON modes', async () => {
    await sorobanTxStatusCommand.parseAsync(['node', 'soroban-tx-status', 'not-a-hash']);
    expect(state.getTransactionMock).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('64-character hex'));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await sorobanTxStatusCommand.parseAsync(['node', 'soroban-tx-status', 'xyz', '--json']);
    const payload = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(payload.error).toContain('64-character hex');
    expect(state.getTransactionMock).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('exits 1 on invalid options, unknown network and RPC errors', async () => {
    await sorobanTxStatusCommand.parseAsync([
      'node',
      'soroban-tx-status',
      txHash,
      '--poll-interval',
      '0',
    ]);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('--poll-interval must be a positive integer'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await sorobanTxStatusCommand.parseAsync([
      'node',
      'soroban-tx-status',
      txHash,
      '--max-attempts',
      'abc',
      '--json',
    ]);
    const badAttempts = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(badAttempts.error).toContain('--max-attempts must be a positive integer');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    sorobanTxStatusCommand.setOptionValue('maxAttempts', undefined);
    sorobanTxStatusCommand.setOptionValue('json', undefined);
    await sorobanTxStatusCommand.parseAsync(['node', 'soroban-tx-status', txHash, '-n', 'marsnet']);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Error:',
      expect.stringContaining('Unknown network "marsnet"'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    sorobanTxStatusCommand.setOptionValue('network', 'testnet');
    sorobanTxStatusCommand.setOptionValueWithSource('network', 'testnet', 'default');
    state.getTransactionMock.mockRejectedValueOnce(new Error('RPC down'));
    await sorobanTxStatusCommand.parseAsync(['node', 'soroban-tx-status', txHash, '--json']);
    const rpcError = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(rpcError.error).toContain('RPC down');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    sorobanTxStatusCommand.setOptionValue('json', undefined);
    state.getTransactionMock.mockRejectedValueOnce('plain failure');
    await sorobanTxStatusCommand.parseAsync(['node', 'soroban-tx-status', txHash]);
    expect(errorSpy).toHaveBeenCalledWith('❌ Error:', 'plain failure');
    expect(process.exitCode).toBe(1);
  });

  it('handles a keypair-shaped account in events data without crashing', () => {
    const account = Keypair.random().publicKey();
    const result = normalizeTxStatus(
      {
        ...successResponse(),
        returnValue: nativeToScVal(account, { type: 'address' }),
      } as never,
      'testnet',
      1,
      false,
    );
    expect(result.returnValue).toBe(account);
  });

  it('reads ledger changes from meta v1, v2 and v4, and restored entries', () => {
    const restored = xdr.LedgerEntryChange.ledgerEntryRestored(makeLedgerEntry());
    const opMeta = new xdr.OperationMeta({ changes: [restored] });
    const v1 = normalizeTxStatus(
      {
        ...successResponse(),
        resultMetaXdr: xdr.TransactionMeta.v1(
          new xdr.TransactionMetaV1({ operations: [opMeta], txChanges: [] }),
        ),
      } as never,
      'testnet',
      1,
      false,
    );
    expect(v1.ledgerChanges).toEqual({
      total: 1,
      created: 0,
      updated: 0,
      removed: 0,
      state: 0,
      restored: 1,
    });
    expect(v1.diagnosticEvents).toEqual([]);

    const v2 = normalizeTxStatus(
      {
        ...successResponse(),
        resultMetaXdr: xdr.TransactionMeta.v2(
          new xdr.TransactionMetaV2({
            operations: [],
            txChangesBefore: [restored],
            txChangesAfter: [],
          }),
        ),
      } as never,
      'testnet',
      1,
      false,
    );
    expect(v2.ledgerChanges.restored).toBe(1);

    const v4 = normalizeTxStatus(
      {
        ...successResponse(),
        resultMetaXdr: xdr.TransactionMeta.v4(
          new xdr.TransactionMetaV4({
            ext: xdr.ExtensionPoint.v0(),
            txChangesBefore: [],
            operations: [
              new xdr.OperationMetaV2({
                ext: xdr.ExtensionPoint.v0(),
                changes: [restored],
                events: [],
              }),
            ],
            txChangesAfter: [],
            sorobanMeta: null,
            events: [],
            diagnosticEvents: [makeDiagnosticEvent()],
          }),
        ),
      } as never,
      'testnet',
      1,
      false,
    );
    expect(v4.ledgerChanges.restored).toBe(1);
    expect(v4.diagnosticEvents).toHaveLength(1);
  });

  it('reads the footprint from a fee-bump envelope and skips plain envelopes', () => {
    const inner = successResponse();
    const feeSource = Keypair.random();
    const source = Keypair.random();
    const plainTx = new TransactionBuilder(new Account(source.publicKey(), '0'), {
      fee: '100',
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(new Contract(contractId).call('ping'))
      .setTimeout(30)
      .build();
    const plain = normalizeTxStatus(
      { ...inner, envelopeXdr: plainTx.toEnvelope() } as never,
      'testnet',
      1,
      false,
    );
    expect(plain.footprint).toBeNull();

    const assembledTx = rpc
      .assembleTransaction(plainTx, {
        transactionData: new xdr.SorobanTransactionData({
          ext: xdr.SorobanTransactionDataExt.v0(),
          resources: new xdr.SorobanResources({
            footprint: new xdr.LedgerFootprint({
              readOnly: [],
              readWrite: [
                xdr.LedgerKey.contractCode(
                  new xdr.LedgerKeyContractCode({ hash: Buffer.alloc(32, 9) }),
                ),
              ],
            }),
            instructions: 1,
            diskReadBytes: 1,
            writeBytes: 1,
          }),
          resourceFee: 999n,
        }).toXDR('base64'),
        minResourceFee: '999',
        results: [{ auth: [], xdr: xdr.ScVal.scvVoid().toXDR('base64') }],
        latestLedger: 100,
        events: [],
      } as never)
      .build();
    const feeBump = TransactionBuilder.buildFeeBumpTransaction(
      feeSource,
      '200',
      assembledTx,
      Networks.TESTNET,
    );
    const wrapped = normalizeTxStatus(
      { ...inner, envelopeXdr: feeBump.toEnvelope(), feeBump: true } as never,
      'testnet',
      1,
      false,
    );
    expect(wrapped.footprint).toEqual({
      readOnly: 0,
      readWrite: 1,
      readOnlyByType: {},
      readWriteByType: { ContractCode: 1 },
    });
    expect(formatTxStatusSummary(wrapped)).toContain('fee bump yes');
  });

  it('handles events without a contract id and a raw bytes return value', () => {
    const anonymous = new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: null,
      type: xdr.ContractEventType.system,
      body: xdr.ContractEventBody.v0(
        new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol('system')],
          data: xdr.ScVal.scvBytes(Uint8Array.from([0xde, 0xad])),
        }),
      ),
    });
    const result = normalizeTxStatus(
      {
        ...successResponse(),
        returnValue: xdr.ScVal.scvBytes(Uint8Array.from([0xde, 0xad])),
        events: { transactionEventsXdr: [], contractEventsXdr: [[anonymous]] },
      } as never,
      'testnet',
      1,
      false,
    );
    expect(result.contractEvents[0].contractId).toBeNull();
    const summary = formatTxStatusSummary(result);
    expect(summary).toContain('Return value: 0xdead');
    expect(summary).toContain('[system] (system) => 0xdead');
  });
});
