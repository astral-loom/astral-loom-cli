import {
  Account,
  Asset,
  Horizon,
  Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';

const DEFAULT_SEED = 7;
const DEFAULT_DESTINATION_SEED = 8;

function deterministicKeypair(seedByte: number): Keypair {
  return Keypair.fromRawEd25519Seed(Buffer.alloc(32, seedByte));
}

/** Deterministic Ed25519 public key used by fixture builders by default. */
export const FIXTURE_ACCOUNT_ID = deterministicKeypair(DEFAULT_SEED).publicKey();

function horizonLinks(base: string): Horizon.HorizonApi.AccountResponse['_links'] {
  return {
    self: { href: base },
    transactions: { href: `${base}/transactions{?cursor,limit,order}` },
    operations: { href: `${base}/operations{?cursor,limit,order}` },
    payments: { href: `${base}/payments{?cursor,limit,order}` },
    effects: { href: `${base}/effects{?cursor,limit,order}` },
    offers: { href: `${base}/offers{?cursor,limit,order}` },
    trades: { href: `${base}/trades{?cursor,limit,order}` },
    data: { href: `${base}/data/{key}` },
  };
}

export interface HorizonAccountFixtureOptions extends Partial<
  Omit<Horizon.HorizonApi.AccountResponse, 'balances'>
> {
  /** Convenience alias for setting both `id` and `account_id`. */
  accountId?: string;
  balances?: Horizon.HorizonApi.BalanceLine[];
}

/**
 * Builds a structurally valid Horizon account response, including all links
 * and required fields from `@stellar/stellar-sdk` v17.
 */
export function createHorizonAccountResponse(
  options: HorizonAccountFixtureOptions = {},
): Horizon.HorizonApi.AccountResponse {
  const {
    accountId,
    balances,
    id: overrideId,
    account_id: overrideAccountId,
    ...overrides
  } = options;
  const id = overrideId ?? accountId ?? FIXTURE_ACCOUNT_ID;
  const account_id = overrideAccountId ?? accountId ?? id;
  const baseUrl = `https://horizon-testnet.stellar.org/accounts/${id}`;
  return {
    _links: horizonLinks(baseUrl),
    id,
    paging_token: '1',
    account_id,
    sequence: '1',
    sequence_ledger: 100,
    sequence_time: '2026-01-01T00:00:00Z',
    subentry_count: 0,
    thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
    last_modified_ledger: 100,
    last_modified_time: '2026-01-01T00:00:00Z',
    flags: {
      auth_immutable: false,
      auth_required: false,
      auth_revocable: false,
      auth_clawback_enabled: false,
    },
    balances: balances ?? [
      {
        asset_type: 'native',
        balance: '100.0000000',
        buying_liabilities: '0.0000000',
        selling_liabilities: '0.0000000',
      },
    ],
    signers: [{ key: id, weight: 1, type: 'ed25519_public_key' }],
    data: {},
    num_sponsoring: 0,
    num_sponsored: 0,
    ...overrides,
  };
}

function feeDistribution(mode = '100'): Horizon.HorizonApi.FeeDistribution {
  return {
    max: '1000',
    min: '100',
    mode,
    p10: '100',
    p20: '100',
    p30: '100',
    p40: '100',
    p50: '100',
    p60: '100',
    p70: '100',
    p80: '100',
    p90: '100',
    p95: '100',
    p99: '100',
  };
}

/** Builds a structurally valid Horizon fee stats response. */
export function createHorizonFeeStatsResponse(
  overrides: Partial<Horizon.HorizonApi.FeeStatsResponse> = {},
): Horizon.HorizonApi.FeeStatsResponse {
  return {
    last_ledger: '100',
    last_ledger_base_fee: '100',
    ledger_capacity_usage: '0.1',
    fee_charged: feeDistribution(),
    max_fee: feeDistribution('200'),
    ...overrides,
  };
}

/** Builds a valid Horizon payment operation record. */
export function createHorizonPaymentOperation(
  overrides: Partial<Horizon.HorizonApi.PaymentOperationResponse> = {},
): Horizon.HorizonApi.PaymentOperationResponse {
  const source = overrides.source_account ?? FIXTURE_ACCOUNT_ID;
  const destination = overrides.to ?? deterministicKeypair(DEFAULT_DESTINATION_SEED).publicKey();
  const txHash = overrides.transaction_hash ?? 'a'.repeat(64);
  const base = `https://horizon-testnet.stellar.org/operations/${overrides.id ?? '1'}`;
  return {
    _links: {
      self: { href: base },
      succeeds: { href: `${base}/succeeds` },
      precedes: { href: `${base}/precedes` },
      effects: { href: `${base}/effects` },
      transaction: { href: `https://horizon-testnet.stellar.org/transactions/${txHash}` },
    },
    id: '1',
    paging_token: '1',
    source_account: source,
    type: Horizon.HorizonApi.OperationResponseType.payment,
    type_i: Horizon.HorizonApi.OperationResponseTypeI.payment,
    created_at: '2026-01-01T00:00:00Z',
    transaction_hash: txHash,
    transaction_successful: true,
    from: source,
    to: destination,
    asset_type: 'native',
    amount: '10.0000000',
    ...overrides,
  };
}

/** Builds a valid Horizon operations collection page. */
export function createHorizonOperationsPage(
  records: Horizon.HorizonApi.BaseOperationResponse[] = [createHorizonPaymentOperation()],
  overrides: Partial<
    Horizon.HorizonApi.ResponseCollection<Horizon.HorizonApi.BaseOperationResponse>
  > = {},
): Horizon.HorizonApi.ResponseCollection<Horizon.HorizonApi.BaseOperationResponse> {
  return {
    _links: {
      self: { href: 'https://horizon-testnet.stellar.org/operations?cursor=&limit=10&order=asc' },
      next: { href: 'https://horizon-testnet.stellar.org/operations?cursor=1&limit=10&order=asc' },
      prev: { href: 'https://horizon-testnet.stellar.org/operations?cursor=1&limit=10&order=desc' },
    },
    _embedded: { records },
    ...overrides,
  };
}

export interface SorobanSimulationSuccessFixtureOptions {
  id?: string;
  latestLedger?: number;
  minResourceFee?: string;
  retval?: xdr.ScVal;
  events?: rpc.Api.SimulateTransactionSuccessResponse['events'];
}

/**
 * Builds a parsed Soroban RPC simulation success response as returned by
 * `rpc.Server.simulateTransaction`.
 */
export function createSorobanSimulationSuccess(
  options: SorobanSimulationSuccessFixtureOptions = {},
): rpc.Api.SimulateTransactionSuccessResponse {
  const minResourceFee = options.minResourceFee ?? '100';
  return {
    _parsed: true,
    id: options.id ?? 'fixture-sim-1',
    latestLedger: options.latestLedger ?? 100,
    events: options.events ?? [],
    minResourceFee,
    transactionData: new SorobanDataBuilder()
      .setResourceFee(minResourceFee)
      .setResources(1000, 100, 100),
    result: {
      retval: options.retval ?? nativeToScVal(42n, { type: 'i128' }),
      auth: [],
    },
  };
}

/** Builds a parsed Soroban RPC simulation restore-required response. */
export function createSorobanSimulationRestore(
  options: SorobanSimulationSuccessFixtureOptions & {
    restoreMinResourceFee?: string;
  } = {},
): rpc.Api.SimulateTransactionRestoreResponse {
  const restoreMinResourceFee = options.restoreMinResourceFee ?? '777';
  const success = createSorobanSimulationSuccess(options);
  return {
    ...success,
    result: {
      retval: options.retval ?? nativeToScVal(42n, { type: 'i128' }),
      auth: [],
    },
    restorePreamble: {
      minResourceFee: restoreMinResourceFee,
      transactionData: new SorobanDataBuilder().setResourceFee(restoreMinResourceFee),
    },
  };
}

/** Builds a parsed Soroban RPC simulation error response. */
export function createSorobanSimulationError(
  options: {
    id?: string;
    latestLedger?: number;
    error?: string;
    events?: rpc.Api.SimulateTransactionErrorResponse['events'];
  } = {},
): rpc.Api.SimulateTransactionErrorResponse {
  return {
    _parsed: true,
    id: options.id ?? 'fixture-sim-error',
    latestLedger: options.latestLedger ?? 100,
    events: options.events ?? [],
    error: options.error ?? 'HostError: Error(Contract, #1)',
  };
}

/**
 * Builds a raw JSON-RPC `simulateTransaction` result, suitable for an HTTP mock
 * server that answers before the SDK parses the response.
 */
export function createRawSorobanSimulationSuccess(
  options: SorobanSimulationSuccessFixtureOptions = {},
): Record<string, unknown> {
  const minResourceFee = options.minResourceFee ?? '100';
  const retval = options.retval ?? nativeToScVal(42n, { type: 'i128' });
  return {
    id: options.id ?? 'fixture-sim-1',
    latestLedger: options.latestLedger ?? 100,
    minResourceFee,
    transactionData: new SorobanDataBuilder()
      .setResourceFee(minResourceFee)
      .setResources(1000, 100, 100)
      .build()
      .toXDR('base64'),
    events: [],
    results: [{ auth: [], xdr: retval.toXDR('base64') }],
  };
}

/** Builds a raw JSON-RPC restore-required simulation result. */
export function createRawSorobanSimulationRestore(
  options: SorobanSimulationSuccessFixtureOptions & {
    restoreMinResourceFee?: string;
  } = {},
): Record<string, unknown> {
  const restoreMinResourceFee = options.restoreMinResourceFee ?? '777';
  return {
    ...createRawSorobanSimulationSuccess(options),
    restorePreamble: {
      minResourceFee: restoreMinResourceFee,
      transactionData: new SorobanDataBuilder()
        .setResourceFee(restoreMinResourceFee)
        .build()
        .toXDR('base64'),
    },
  };
}

/** Builds a raw JSON-RPC simulation error result. */
export function createRawSorobanSimulationError(
  options: { id?: string; latestLedger?: number; error?: string } = {},
): Record<string, unknown> {
  return {
    id: options.id ?? 'fixture-sim-error',
    latestLedger: options.latestLedger ?? 100,
    events: [],
    error: options.error ?? 'HostError: Error(Contract, #1)',
  };
}

export interface SignedTransactionFixtureOptions {
  networkPassphrase?: string;
  sequence?: string;
  fee?: string;
  account?: Keypair;
  destination?: string;
  amount?: string;
  sign?: boolean;
}

/** Builds a signed Stellar transaction envelope for fixture use. */
export function createSignedTransactionEnvelope(
  options: SignedTransactionFixtureOptions = {},
): Transaction {
  const signer = options.account ?? deterministicKeypair(DEFAULT_SEED);
  const destination =
    options.destination ?? deterministicKeypair(DEFAULT_DESTINATION_SEED).publicKey();
  const transaction = new TransactionBuilder(
    new Account(signer.publicKey(), options.sequence ?? '1'),
    {
      fee: options.fee ?? '100',
      networkPassphrase: options.networkPassphrase ?? Networks.TESTNET,
    },
  )
    .addOperation(
      Operation.payment({
        destination,
        asset: Asset.native(),
        amount: options.amount ?? '1',
      }),
    )
    .setTimeout(180)
    .build();
  if (options.sign !== false) {
    transaction.sign(signer);
  }
  return transaction;
}

/** Builds a signed TransactionEnvelope XDR string. */
export function createSignedTransactionEnvelopeXdr(
  options: SignedTransactionFixtureOptions = {},
): string {
  return createSignedTransactionEnvelope(options).toXDR();
}

// Convenience aliases for contributors who prefer `build*` naming.
export const buildHorizonAccountResponse = createHorizonAccountResponse;
export const buildFeeStatsResponse = createHorizonFeeStatsResponse;
export const buildOperationPage = createHorizonOperationsPage;
export const buildSorobanSimulationSuccess = createSorobanSimulationSuccess;
export const buildSorobanSimulationRestore = createSorobanSimulationRestore;
export const buildSorobanSimulationError = createSorobanSimulationError;
export const buildSignedTransactionXdr = createSignedTransactionEnvelopeXdr;
