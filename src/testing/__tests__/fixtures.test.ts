import { describe, expect, it } from 'vitest';
import {
  Horizon,
  Networks,
  SorobanDataBuilder,
  TransactionBuilder,
  nativeToScVal,
  rpc,
} from '@stellar/stellar-sdk';
import {
  FIXTURE_ACCOUNT_ID,
  buildFeeStatsResponse,
  buildHorizonAccountResponse,
  buildOperationPage,
  buildSignedTransactionXdr,
  buildSorobanSimulationError,
  buildSorobanSimulationRestore,
  buildSorobanSimulationSuccess,
  createHorizonAccountResponse,
  createHorizonFeeStatsResponse,
  createHorizonOperationsPage,
  createHorizonPaymentOperation,
  createRawSorobanSimulationError,
  createRawSorobanSimulationRestore,
  createRawSorobanSimulationSuccess,
  createSignedTransactionEnvelope,
  createSignedTransactionEnvelopeXdr,
  createSorobanSimulationError,
  createSorobanSimulationRestore,
  createSorobanSimulationSuccess,
} from '../fixtures.js';

describe('fixture builders', () => {
  it('builds valid Horizon account responses with defaults and overrides', () => {
    const account = createHorizonAccountResponse();
    expect(account.id).toBe(FIXTURE_ACCOUNT_ID);
    expect(account.account_id).toBe(FIXTURE_ACCOUNT_ID);
    expect(account._links.self).toEqual({
      href: `https://horizon-testnet.stellar.org/accounts/${FIXTURE_ACCOUNT_ID}`,
    });
    expect(account.balances[0]).toMatchObject({ asset_type: 'native', balance: '100.0000000' });
    expect(account.flags.auth_required).toBe(false);

    const customId = 'G' + 'A'.repeat(55);
    const overridden = createHorizonAccountResponse({
      accountId: customId,
      sequence: '99',
      balances: [
        {
          asset_type: 'native',
          balance: '1.0000000',
          buying_liabilities: '0.0000000',
          selling_liabilities: '0.0000000',
        },
      ],
    });
    expect(overridden.id).toBe(customId);
    expect(overridden.account_id).toBe(customId);
    expect(overridden.sequence).toBe('99');
    expect(overridden.balances).toHaveLength(1);

    const explicitId = createHorizonAccountResponse({
      id: 'explicit-id',
      account_id: 'explicit',
    });
    expect(explicitId.id).toBe('explicit-id');
    expect(explicitId.account_id).toBe('explicit');
  });

  it('builds fee stats and operation page responses', () => {
    const feeStats = createHorizonFeeStatsResponse();
    expect(feeStats.last_ledger).toBe('100');
    expect(feeStats.max_fee.mode).toBe('200');
    expect(createHorizonFeeStatsResponse({ last_ledger: '999' }).last_ledger).toBe('999');

    const operation = createHorizonPaymentOperation();
    expect(operation.type).toBe(Horizon.HorizonApi.OperationResponseType.payment);
    expect(operation.amount).toBe('10.0000000');
    const customOperation = createHorizonPaymentOperation({
      id: 'op-2',
      source_account: FIXTURE_ACCOUNT_ID,
      to: FIXTURE_ACCOUNT_ID,
      transaction_hash: 'b'.repeat(64),
      amount: '2.0000000',
    });
    expect(customOperation.id).toBe('op-2');
    expect(customOperation._links.self.href).toContain('/operations/op-2');

    const page = createHorizonOperationsPage();
    expect(page._embedded.records).toHaveLength(1);
    expect(page._links.next.href).toContain('cursor=1');
    const emptyPage = createHorizonOperationsPage([]);
    expect(emptyPage._embedded.records).toEqual([]);
  });

  it('builds parsed Soroban simulation success, restore, and error responses', () => {
    const success = createSorobanSimulationSuccess();
    expect(rpc.Api.isSimulationSuccess(success)).toBe(true);
    expect(rpc.Api.isSimulationError(success)).toBe(false);
    expect(rpc.Api.isSimulationRestore(success)).toBe(false);
    expect(success._parsed).toBe(true);
    expect(success.minResourceFee).toBe('100');
    expect(success.transactionData).toBeInstanceOf(SorobanDataBuilder);

    const customSuccess = createSorobanSimulationSuccess({
      id: 'custom',
      latestLedger: 9,
      minResourceFee: '250',
      retval: nativeToScVal(7n, { type: 'i128' }),
      events: [],
    });
    expect(customSuccess.id).toBe('custom');
    expect(customSuccess.latestLedger).toBe(9);
    expect(customSuccess.minResourceFee).toBe('250');

    const restore = createSorobanSimulationRestore();
    expect(rpc.Api.isSimulationRestore(restore)).toBe(true);
    expect(restore.restorePreamble.minResourceFee).toBe('777');
    expect(restore.restorePreamble.transactionData).toBeInstanceOf(SorobanDataBuilder);

    const customRestore = createSorobanSimulationRestore({
      restoreMinResourceFee: '999',
      retval: nativeToScVal(5n, { type: 'i128' }),
    });
    expect(customRestore.restorePreamble.minResourceFee).toBe('999');

    const error = createSorobanSimulationError();
    expect(rpc.Api.isSimulationError(error)).toBe(true);
    expect(error.error).toContain('Error(Contract');
    const customError = createSorobanSimulationError({
      id: 'err',
      latestLedger: 5,
      error: 'custom error',
      events: [],
    });
    expect(customError.id).toBe('err');
    expect(customError.error).toBe('custom error');
  });

  it('builds raw JSON-RPC simulation payloads', () => {
    const success = createRawSorobanSimulationSuccess();
    expect(success.id).toBe('fixture-sim-1');
    expect(typeof success.transactionData).toBe('string');
    expect(Array.isArray(success.results)).toBe(true);

    const customSuccess = createRawSorobanSimulationSuccess({
      id: 'raw',
      latestLedger: 2,
      minResourceFee: '150',
      retval: nativeToScVal(1n, { type: 'i128' }),
    });
    expect(customSuccess.id).toBe('raw');
    expect(customSuccess.minResourceFee).toBe('150');

    const restore = createRawSorobanSimulationRestore();
    expect((restore.restorePreamble as { minResourceFee: string }).minResourceFee).toBe('777');
    expect(
      createRawSorobanSimulationRestore({ restoreMinResourceFee: '888' }).restorePreamble,
    ).toMatchObject({ minResourceFee: '888' });

    const error = createRawSorobanSimulationError();
    expect(error.error).toContain('Error(Contract');
    expect(createRawSorobanSimulationError({ error: 'oops', id: 'raw-err' })).toMatchObject({
      id: 'raw-err',
      error: 'oops',
    });
  });

  it('builds signed transaction envelopes and XDR strings', () => {
    const transaction = createSignedTransactionEnvelope();
    expect(transaction.signatures).toHaveLength(1);
    const xdrString = createSignedTransactionEnvelopeXdr();
    const parsed = TransactionBuilder.fromXDR(xdrString, Networks.TESTNET);
    expect(parsed.toXDR()).toBe(xdrString);

    const unsigned = createSignedTransactionEnvelope({
      sign: false,
      sequence: '5',
      fee: '200',
      amount: '3',
      networkPassphrase: Networks.PUBLIC,
      destination: FIXTURE_ACCOUNT_ID,
    });
    expect(unsigned.signatures).toHaveLength(0);
    expect(unsigned.sequence).toBe('6');
    expect(unsigned.fee).toBe('200');

    const publicXdr = createSignedTransactionEnvelopeXdr({
      networkPassphrase: Networks.PUBLIC,
    });
    expect(publicXdr.length).toBeGreaterThan(0);
  });

  it('exports convenience aliases that point at the builders', () => {
    expect(buildHorizonAccountResponse).toBe(createHorizonAccountResponse);
    expect(buildFeeStatsResponse).toBe(createHorizonFeeStatsResponse);
    expect(buildOperationPage).toBe(createHorizonOperationsPage);
    expect(buildSorobanSimulationSuccess).toBe(createSorobanSimulationSuccess);
    expect(buildSorobanSimulationRestore).toBe(createSorobanSimulationRestore);
    expect(buildSorobanSimulationError).toBe(createSorobanSimulationError);
    expect(buildSignedTransactionXdr).toBe(createSignedTransactionEnvelopeXdr);
  });
});
