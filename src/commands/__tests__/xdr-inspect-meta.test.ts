import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Keypair, StrKey, xdr } from '@stellar/stellar-sdk';
import { decodeTransactionMeta, decodeTransactionResult } from '../../handlers/xdr.js';
import { xdrCommand } from '../xdr.js';

const UINT64_MAX = 18446744073709551615n;
const CONTRACT_BYTES = Buffer.alloc(32, 7);
const CONTRACT_ID = StrKey.encodeContract(CONTRACT_BYTES);

function makeAccountEntry(sequence = 1n, balance = 1000n): xdr.LedgerEntry {
  const accountId = Keypair.random().xdrPublicKey();
  return new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 100,
    data: xdr.LedgerEntryData.account(
      new xdr.AccountEntry({
        accountId,
        balance,
        seqNum: sequence,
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

function makeAccountKey(): xdr.LedgerKey {
  return xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: Keypair.random().xdrPublicKey() }),
  );
}

function makeChanges(): xdr.LedgerEntryChange[] {
  const entry = makeAccountEntry();
  return [
    xdr.LedgerEntryChange.ledgerEntryCreated(entry),
    xdr.LedgerEntryChange.ledgerEntryUpdated(entry),
    xdr.LedgerEntryChange.ledgerEntryRemoved(makeAccountKey()),
    xdr.LedgerEntryChange.ledgerEntryState(entry),
    xdr.LedgerEntryChange.ledgerEntryRestored(entry),
  ];
}

function makeContractEvent(
  options: {
    withContract?: boolean;
    type?: 'system' | 'contract' | 'diagnostic';
    topics?: xdr.ScVal[];
    data?: xdr.ScVal;
  } = {},
): xdr.ContractEvent {
  const type =
    options.type === 'system'
      ? xdr.ContractEventType.system
      : options.type === 'diagnostic'
        ? xdr.ContractEventType.diagnostic
        : xdr.ContractEventType.contract;
  return new xdr.ContractEvent({
    ext: xdr.ExtensionPoint.v0(),
    contractId: options.withContract ? new xdr.ContractId(CONTRACT_BYTES) : null,
    type,
    body: xdr.ContractEventBody.v0(
      new xdr.ContractEventV0({
        topics: options.topics ?? [xdr.ScVal.scvSymbol('event')],
        data: options.data ?? xdr.ScVal.scvVoid(),
      }),
    ),
  });
}

function makeDiagnosticEvent(event: xdr.ContractEvent, successful = true): xdr.DiagnosticEvent {
  return new xdr.DiagnosticEvent({ inSuccessfulContractCall: successful, event });
}

function makeResultMeta(): xdr.TransactionMeta {
  const [created, updated, removed, state, restored] = makeChanges();
  return xdr.TransactionMeta.v2(
    new xdr.TransactionMetaV2({
      txChangesBefore: [state],
      operations: [new xdr.OperationMeta({ changes: [created, updated, restored] })],
      txChangesAfter: [removed],
    }),
  );
}

function makeSorobanMetaV3(): xdr.SorobanTransactionMeta {
  const event = makeContractEvent({
    withContract: true,
    topics: [
      xdr.ScVal.scvSymbol('transfer'),
      xdr.ScVal.scvU64(UINT64_MAX),
      xdr.ScVal.scvBytes(Buffer.from([0xab])),
    ],
    data: xdr.ScVal.scvU32(42),
  });
  return new xdr.SorobanTransactionMeta({
    ext: xdr.SorobanTransactionMetaExt.v0(),
    events: [event],
    returnValue: xdr.ScVal.scvU64(UINT64_MAX),
    diagnosticEvents: [makeDiagnosticEvent(makeContractEvent({ type: 'diagnostic' }))],
  });
}

function makeSorobanMetaV4(): xdr.TransactionMeta {
  const opEvent = makeContractEvent({
    type: 'system',
    topics: [xdr.ScVal.scvSymbol('op')],
    data: xdr.ScVal.scvVoid(),
  });
  const txEvent = makeContractEvent({
    withContract: true,
    topics: [xdr.ScVal.scvSymbol('tx'), xdr.ScVal.scvBytes(Buffer.from([0xcd]))],
    data: xdr.ScVal.scvI32(-5),
  });
  return xdr.TransactionMeta.v4(
    new xdr.TransactionMetaV4({
      ext: xdr.ExtensionPoint.v0(),
      txChangesBefore: [xdr.LedgerEntryChange.ledgerEntryCreated(makeAccountEntry())],
      operations: [
        new xdr.OperationMetaV2({
          ext: xdr.ExtensionPoint.v0(),
          changes: [xdr.LedgerEntryChange.ledgerEntryUpdated(makeAccountEntry())],
          events: [opEvent],
        }),
      ],
      txChangesAfter: [xdr.LedgerEntryChange.ledgerEntryRemoved(makeAccountKey())],
      sorobanMeta: new xdr.SorobanTransactionMetaV2({
        ext: xdr.SorobanTransactionMetaExt.v0(),
        returnValue: xdr.ScVal.scvU64(UINT64_MAX),
      }),
      events: [
        new xdr.TransactionEvent({
          stage: xdr.TransactionEventStage.transactionEventStageAfterTx,
          event: txEvent,
        }),
      ],
      diagnosticEvents: [
        makeDiagnosticEvent(makeContractEvent({ withContract: true, type: 'diagnostic' }), false),
      ],
    }),
  );
}

function makeTransactionResult(
  result: xdr.TransactionResultResult,
  feeCharged = 500n,
): xdr.TransactionResult {
  return new xdr.TransactionResult({
    feeCharged,
    result,
    ext: xdr.TransactionResultExt.v0(),
  });
}

function innerResult(
  result: xdr.InnerTransactionResultResult,
  feeCharged = 0n,
): xdr.InnerTransactionResult {
  return new xdr.InnerTransactionResult({
    feeCharged,
    result,
    ext: xdr.InnerTransactionResultExt.v0(),
  });
}

function feeBumpPair(
  result: xdr.InnerTransactionResultResult,
  hashByte = 0xaa,
): xdr.InnerTransactionResultPair {
  return new xdr.InnerTransactionResultPair({
    transactionHash: Buffer.alloc(32, hashByte),
    result: innerResult(result),
  });
}

describe('xdr inspect-meta decoders', () => {
  it('decodes classic TransactionMeta variants and ledger changes', () => {
    const removed = xdr.LedgerEntryChange.ledgerEntryRemoved(makeAccountKey());
    const operationsMeta = xdr.TransactionMeta.operations([
      new xdr.OperationMeta({ changes: [removed] }),
    ]);
    const operationsReport = decodeTransactionMeta(operationsMeta);
    expect(operationsReport).toMatchObject({
      metaVersion: 'operations',
      operationCount: 1,
      returnValue: null,
      returnValueXdr: null,
      events: [],
      diagnosticEvents: [],
    });
    expect(operationsReport.changes.summary).toEqual({
      total: 1,
      created: 0,
      updated: 0,
      removed: 1,
      state: 0,
      restored: 0,
    });
    expect(operationsReport.changes.removed[0]).toMatchObject({
      scope: 'operation 0',
      operationIndex: 0,
      type: 'removed',
      entryType: 'account',
      lastModifiedLedgerSeq: null,
    });
    expect(operationsReport.operations[0].changes).toHaveLength(1);
    expect(operationsReport.operations[0].events).toEqual([]);

    const [created, updated, , state] = makeChanges();
    const v1 = decodeTransactionMeta(
      xdr.TransactionMeta.v1(
        new xdr.TransactionMetaV1({
          txChanges: [state],
          operations: [new xdr.OperationMeta({ changes: [created, updated] })],
        }),
      ),
    );
    expect(v1.metaVersion).toBe('v1');
    expect(v1.changes.summary).toEqual({
      total: 3,
      created: 1,
      updated: 1,
      removed: 0,
      state: 1,
      restored: 0,
    });
    expect(v1.changes.state[0]).toMatchObject({
      scope: 'txChanges',
      operationIndex: null,
      type: 'state',
      lastModifiedLedgerSeq: 100,
    });
    expect(v1.changes.created[0]).toMatchObject({ scope: 'operation 0', operationIndex: 0 });
    expect(v1.operations[0].changes.map((change) => change.type)).toEqual(['created', 'updated']);

    const v2 = decodeTransactionMeta(makeResultMeta());
    expect(v2.metaVersion).toBe('v2');
    expect(v2.changes.summary).toEqual({
      total: 5,
      created: 1,
      updated: 1,
      removed: 1,
      state: 1,
      restored: 1,
    });
    expect(v2.changes.restored[0]).toMatchObject({
      scope: 'operation 0',
      entryType: 'account',
      lastModifiedLedgerSeq: 100,
    });
    expect(v2.changes.removed[0]).toMatchObject({ scope: 'txChangesAfter' });

    const v3WithoutSoroban = decodeTransactionMeta(
      xdr.TransactionMeta.v3(
        new xdr.TransactionMetaV3({
          ext: xdr.ExtensionPoint.v0(),
          txChangesBefore: [updated],
          operations: [],
          txChangesAfter: [],
          sorobanMeta: null,
        }),
      ),
    );
    expect(v3WithoutSoroban.metaVersion).toBe('v3');
    expect(v3WithoutSoroban.returnValue).toBeNull();
    expect(v3WithoutSoroban.returnValueXdr).toBeNull();
    expect(v3WithoutSoroban.events).toEqual([]);
    expect(v3WithoutSoroban.diagnosticEvents).toEqual([]);
  });

  it('decodes Soroban v3 metadata with return value, contract events, and diagnostics', () => {
    const report = decodeTransactionMeta(
      xdr.TransactionMeta.v3(
        new xdr.TransactionMetaV3({
          ext: xdr.ExtensionPoint.v0(),
          txChangesBefore: [],
          operations: [new xdr.OperationMeta({ changes: makeChanges().slice(0, 1) })],
          txChangesAfter: [],
          sorobanMeta: makeSorobanMetaV3(),
        }),
      ),
    );
    expect(report.returnValue).toBe(UINT64_MAX);
    expect(report.returnValueXdr).toBe(xdr.ScVal.scvU64(UINT64_MAX).toXDR('base64'));
    expect(report.operations[0].events).toEqual([]);
    expect(report.events).toEqual([
      {
        scope: 'sorobanMeta',
        stage: null,
        type: 'contract',
        contractId: CONTRACT_ID,
        topics: ['transfer', UINT64_MAX, Buffer.from([0xab])],
        data: 42,
      },
    ]);
    expect(report.diagnosticEvents).toEqual([
      {
        scope: 'diagnostic',
        stage: null,
        type: 'diagnostic',
        contractId: null,
        topics: ['event'],
        data: null,
        inSuccessfulContractCall: true,
      },
    ]);
  });

  it('decodes v4 metadata events and nullable return values', () => {
    const report = decodeTransactionMeta(makeSorobanMetaV4());
    expect(report.metaVersion).toBe('v4');
    expect(report.returnValue).toBe(UINT64_MAX);
    expect(report.operations[0].events).toEqual([
      {
        scope: 'operation 0',
        stage: null,
        type: 'system',
        contractId: null,
        topics: ['op'],
        data: null,
      },
    ]);
    expect(report.events).toHaveLength(2);
    expect(report.events[1]).toEqual({
      scope: 'transaction',
      stage: 'transactionEventStageAfterTx',
      type: 'contract',
      contractId: CONTRACT_ID,
      topics: ['tx', Buffer.from([0xcd])],
      data: -5,
    });
    expect(report.diagnosticEvents[0]).toMatchObject({
      scope: 'diagnostic',
      type: 'diagnostic',
      contractId: CONTRACT_ID,
      inSuccessfulContractCall: false,
    });
    expect(report.changes.summary).toEqual({
      total: 3,
      created: 1,
      updated: 1,
      removed: 1,
      state: 0,
      restored: 0,
    });

    const nullReturnValue = decodeTransactionMeta(
      xdr.TransactionMeta.v4(
        new xdr.TransactionMetaV4({
          ext: xdr.ExtensionPoint.v0(),
          txChangesBefore: [],
          operations: [],
          txChangesAfter: [],
          sorobanMeta: new xdr.SorobanTransactionMetaV2({
            ext: xdr.SorobanTransactionMetaExt.v0(),
            returnValue: null,
          }),
          events: [],
          diagnosticEvents: [],
        }),
      ),
    );
    expect(nullReturnValue.returnValue).toBeNull();
    expect(nullReturnValue.returnValueXdr).toBeNull();
    expect(nullReturnValue.events).toEqual([]);

    const noSoroban = decodeTransactionMeta(
      xdr.TransactionMeta.v4(
        new xdr.TransactionMetaV4({
          ext: xdr.ExtensionPoint.v0(),
          txChangesBefore: [],
          operations: [],
          txChangesAfter: [],
          sorobanMeta: null,
          events: [],
          diagnosticEvents: [],
        }),
      ),
    );
    expect(noSoroban.returnValue).toBeNull();
    expect(noSoroban.returnValueXdr).toBeNull();
  });

  it('decodes classic TransactionResult operation result codes', () => {
    const results = [
      xdr.OperationResult.opInner(
        xdr.OperationResultTr.payment(xdr.PaymentResult.paymentSuccess()),
      ),
      xdr.OperationResult.opInner(
        xdr.OperationResultTr.bumpSequence(xdr.BumpSequenceResult.bumpSequenceSuccess()),
      ),
      xdr.OperationResult.opInner(
        xdr.OperationResultTr.invokeHostFunction(
          xdr.InvokeHostFunctionResult.invokeHostFunctionSuccess(Buffer.alloc(32, 0x11)),
        ),
      ),
      xdr.OperationResult.opInner(
        xdr.OperationResultTr.payment(xdr.PaymentResult.paymentUnderfunded()),
      ),
      xdr.OperationResult.opBadAuth(),
    ];
    const report = decodeTransactionResult(
      makeTransactionResult(xdr.TransactionResultResult.txSuccess(results), 321n),
    );
    expect(report.feeChargedStroops).toBe('321');
    expect(report.transactionCode).toBe('txSuccess');
    expect(report.success).toBe(true);
    expect(report.inner).toBeNull();
    expect(report.operationResults).toHaveLength(5);
    expect(report.operationResults[0]).toMatchObject({
      index: 0,
      code: 'opInner',
      operationType: 'payment',
      resultCode: 'paymentSuccess',
      success: true,
      details: { payment: 'success' },
    });
    expect(report.operationResults[1]).toMatchObject({
      operationType: 'bumpSequence',
      resultCode: 'bumpSequenceSuccess',
      success: true,
    });
    expect(report.operationResults[2]).toMatchObject({
      operationType: 'invokeHostFunction',
      resultCode: 'invokeHostFunctionSuccess',
      success: true,
    });
    expect(report.operationResults[3]).toMatchObject({
      operationType: 'payment',
      resultCode: 'paymentUnderfunded',
      success: false,
    });
    expect(report.operationResults[4]).toEqual({
      index: 4,
      code: 'opBadAuth',
      operationType: null,
      resultCode: 'opBadAuth',
      success: false,
      details: null,
    });
  });

  it('decodes failed, void, and fee-bump TransactionResults', () => {
    const failedPayment = xdr.OperationResult.opInner(
      xdr.OperationResultTr.payment(xdr.PaymentResult.paymentUnderfunded()),
    );
    const failed = decodeTransactionResult(
      makeTransactionResult(xdr.TransactionResultResult.txFailed([failedPayment]), 250n),
    );
    expect(failed).toMatchObject({
      feeChargedStroops: '250',
      transactionCode: 'txFailed',
      success: false,
      inner: null,
    });
    expect(failed.operationResults[0]).toMatchObject({
      resultCode: 'paymentUnderfunded',
      success: false,
    });

    const badSeq = decodeTransactionResult(
      makeTransactionResult(xdr.TransactionResultResult.txBadSeq(), 0n),
    );
    expect(badSeq).toEqual({
      feeChargedStroops: '0',
      transactionCode: 'txBadSeq',
      success: false,
      operationResults: [],
      inner: null,
    });

    const feeBumpSuccess = decodeTransactionResult(
      makeTransactionResult(
        xdr.TransactionResultResult.txFeeBumpInnerSuccess(
          feeBumpPair(
            xdr.InnerTransactionResultResult.txSuccess([
              xdr.OperationResult.opInner(
                xdr.OperationResultTr.payment(xdr.PaymentResult.paymentSuccess()),
              ),
            ]),
          ),
        ),
        999n,
      ),
    );
    expect(feeBumpSuccess).toMatchObject({
      feeChargedStroops: '999',
      transactionCode: 'txFeeBumpInnerSuccess',
      success: true,
      operationResults: [],
    });
    expect(feeBumpSuccess.inner).toMatchObject({
      transactionHash: 'aa'.repeat(32),
      feeChargedStroops: '0',
      transactionCode: 'txSuccess',
    });
    expect(feeBumpSuccess.inner?.operationResults[0]).toMatchObject({
      resultCode: 'paymentSuccess',
      success: true,
    });

    const feeBumpFailed = decodeTransactionResult(
      makeTransactionResult(
        xdr.TransactionResultResult.txFeeBumpInnerFailed(
          feeBumpPair(xdr.InnerTransactionResultResult.txFailed([failedPayment]), 0xbb),
        ),
        1000n,
      ),
    );
    expect(feeBumpFailed).toMatchObject({
      feeChargedStroops: '1000',
      transactionCode: 'txFeeBumpInnerFailed',
      success: false,
      operationResults: [],
    });
    expect(feeBumpFailed.inner).toMatchObject({
      transactionHash: 'bb'.repeat(32),
      transactionCode: 'txFailed',
    });
    expect(feeBumpFailed.inner?.operationResults[0]).toMatchObject({
      resultCode: 'paymentUnderfunded',
      success: false,
    });
  });
});

describe('xdr inspect-meta command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  const stdout = (): string =>
    logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
  const lastJson = (): Record<string, unknown> =>
    JSON.parse(String(logSpy.mock.calls[logSpy.mock.calls.length - 1][0]));

  beforeEach(() => {
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('prints a TransactionMeta checklist table for classic metadata', async () => {
    const meta = makeResultMeta();
    await xdrCommand.parseAsync(['node', 'xdr', 'inspect-meta', meta.toXDR('base64')]);
    expect(process.exitCode).toBeUndefined();
    const text = stdout();
    expect(text).toContain('TransactionMeta (v2)');
    expect(text).toContain('Operations: 1');
    expect(text).toContain(
      'Ledger changes: 5 total (created 1, updated 1, removed 1, state 1, restored 1)',
    );
    expect(text).toContain('txChangesBefore');
    expect(text).toContain('operation 0');
    expect(text).toContain('txChangesAfter');
    expect(text).toContain('account');
    expect(text).toContain('Contract events: 0');
    expect(text).toContain('Diagnostic events: 0');
  });

  it('prints Soroban v4 metadata events, return value, and diagnostics in table and JSON modes', async () => {
    const meta = makeSorobanMetaV4();
    await xdrCommand.parseAsync(['node', 'xdr', 'inspect-meta', meta.toXDR('base64')]);
    expect(process.exitCode).toBeUndefined();
    const text = stdout();
    expect(text).toContain('TransactionMeta (v4)');
    expect(text).toContain('Return value: 18446744073709551615');
    expect(text).toContain('Return value XDR:');
    expect(text).toContain('Contract events: 2');
    expect(text).toContain('transactionEven');
    expect(text).toContain('tStageAfterTx');
    expect(text).toContain('CADQOBYHA4DQOBY');
    expect(text).toContain('Diagnostic events: 1');
    expect(text).toContain('0xcd');
    expect(text).toContain('no');

    logSpy.mockClear();
    await xdrCommand.parseAsync(['node', 'xdr', 'inspect-meta', meta.toXDR('base64'), '--json']);
    expect(process.exitCode).toBeUndefined();
    const json = lastJson();
    expect(json.result).toBeNull();
    expect(json.meta).toMatchObject({
      metaVersion: 'v4',
      operationCount: 1,
      returnValue: UINT64_MAX.toString(),
      returnValueXdr: xdr.ScVal.scvU64(UINT64_MAX).toXDR('base64'),
      changes: {
        summary: { total: 3, created: 1, updated: 1, removed: 1, state: 0, restored: 0 },
      },
    });
    const metaJson = json.meta as {
      operations: Array<{ events: Array<{ stage: string | null }> }>;
      events: Array<{ stage: string; contractId: string; topics: unknown[]; data: unknown }>;
      diagnosticEvents: Array<{ inSuccessfulContractCall: boolean }>;
    };
    expect(metaJson.operations[0].events).toHaveLength(1);
    expect(metaJson.events[1]).toEqual({
      scope: 'transaction',
      stage: 'transactionEventStageAfterTx',
      type: 'contract',
      contractId: CONTRACT_ID,
      topics: ['tx', 'cd'],
      data: -5,
    });
    expect(metaJson.diagnosticEvents[0].inSuccessfulContractCall).toBe(false);
  });

  it('decodes TransactionResult XDR with --result in table and JSON modes', async () => {
    const paymentResult = xdr.OperationResult.opInner(
      xdr.OperationResultTr.payment(xdr.PaymentResult.paymentSuccess()),
    );
    const result = makeTransactionResult(
      xdr.TransactionResultResult.txSuccess([paymentResult, xdr.OperationResult.opBadAuth()]),
      500n,
    );
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'inspect-meta',
      '--result',
      result.toXDR('base64'),
    ]);
    expect(process.exitCode).toBeUndefined();
    const text = stdout();
    expect(text).toContain('TransactionResult');
    expect(text).toContain('Transaction code: txSuccess (success)');
    expect(text).toContain('Fee charged: 500 stroops');
    expect(text).toContain('Operation results: 2');
    expect(text).toContain('payment');
    expect(text).toContain('paymentSuccess');
    expect(text).toContain('opBadAuth');

    logSpy.mockClear();
    const feeBump = makeTransactionResult(
      xdr.TransactionResultResult.txFeeBumpInnerFailed(
        feeBumpPair(
          xdr.InnerTransactionResultResult.txFailed([
            xdr.OperationResult.opInner(
              xdr.OperationResultTr.payment(xdr.PaymentResult.paymentUnderfunded()),
            ),
          ]),
        ),
      ),
      750n,
    );
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'inspect-meta',
      '--result',
      feeBump.toXDR('base64'),
    ]);
    expect(process.exitCode).toBeUndefined();
    const feeBumpText = stdout();
    expect(feeBumpText).toContain('Transaction code: txFeeBumpInnerFailed (failed)');
    expect(feeBumpText).toContain('Inner transaction result:');
    expect(feeBumpText).toContain(`  Transaction hash: ${'aa'.repeat(32)}`);
    expect(feeBumpText).toContain('  Transaction code: txFailed');
    expect(feeBumpText).toContain('  Fee charged: 0 stroops');
    expect(feeBumpText).toContain('paymentUnderfunded');

    logSpy.mockClear();
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'inspect-meta',
      '--result',
      result.toXDR('base64'),
      '--json',
    ]);
    expect(process.exitCode).toBeUndefined();
    const json = lastJson();
    expect(json.meta).toBeNull();
    expect(json.result).toEqual({
      feeChargedStroops: '500',
      transactionCode: 'txSuccess',
      success: true,
      operationResults: [
        {
          index: 0,
          code: 'opInner',
          operationType: 'payment',
          resultCode: 'paymentSuccess',
          success: true,
          details: { payment: 'success' },
        },
        {
          index: 1,
          code: 'opBadAuth',
          operationType: null,
          resultCode: 'opBadAuth',
          success: false,
          details: null,
        },
      ],
      inner: null,
    });
  });

  it('decodes meta and result together as JSON', async () => {
    const meta = xdr.TransactionMeta.v1(
      new xdr.TransactionMetaV1({
        txChanges: [],
        operations: [new xdr.OperationMeta({ changes: [makeChanges()[0]] })],
      }),
    );
    const result = makeTransactionResult(
      xdr.TransactionResultResult.txSuccess([
        xdr.OperationResult.opInner(
          xdr.OperationResultTr.payment(xdr.PaymentResult.paymentSuccess()),
        ),
      ]),
      100n,
    );
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'inspect-meta',
      meta.toXDR('base64'),
      '--result',
      result.toXDR('base64'),
      '--json',
    ]);
    expect(process.exitCode).toBeUndefined();
    const json = lastJson();
    expect(json.meta).toMatchObject({
      metaVersion: 'v1',
      operationCount: 1,
      changes: { summary: { total: 1, created: 1 } },
    });
    expect(json.result).toMatchObject({
      feeChargedStroops: '100',
      transactionCode: 'txSuccess',
      success: true,
    });
  });

  it('fails cleanly on missing or invalid XDR inputs', async () => {
    await xdrCommand.parseAsync(['node', 'xdr', 'inspect-meta']);
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ XDR inspect-meta error:',
      expect.stringContaining('Provide a TransactionMeta XDR string or --result'),
    );
    expect(logSpy).not.toHaveBeenCalled();

    process.exitCode = undefined;
    errorSpy.mockClear();
    await xdrCommand.parseAsync(['node', 'xdr', 'inspect-meta', 'not-valid-xdr!!!']);
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith('❌ XDR inspect-meta error:', expect.any(String));
    expect(logSpy).not.toHaveBeenCalled();

    process.exitCode = undefined;
    errorSpy.mockClear();
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'inspect-meta',
      '--result',
      'not-valid-xdr!!!',
      '--json',
    ]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0]))).toEqual({
      error: expect.any(String),
    });
    expect(logSpy).not.toHaveBeenCalled();
  });
});
