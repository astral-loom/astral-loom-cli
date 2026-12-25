import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  Account,
  Asset,
  FeeBumpTransaction,
  Keypair,
  Memo,
  Networks,
  Operation,
  Transaction,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';

const configMock = vi.hoisted(() => ({ value: {} as Record<string, string> }));
vi.mock('../config.js', () => ({ readConfig: () => configMock.value }));

import {
  MAX_TRANSACTION_OPERATIONS,
  describeFee,
  describeMemo,
  describeTimeBounds,
  matchSignatureHints,
  validateEnvelope,
} from '../../handlers/xdr.js';
import { xdrCommand } from '../xdr.js';

function payment(source?: Keypair): xdr.Operation {
  return Operation.payment({
    destination: Keypair.random().publicKey(),
    asset: Asset.native(),
    amount: '10',
    ...(source ? { source: source.publicKey() } : {}),
  });
}

function buildTransaction(
  options: {
    passphrase?: string;
    fee?: string;
    timeout?: number;
    signers?: Keypair[];
    source?: Keypair;
    operations?: number;
    memo?: Memo;
    operationSource?: Keypair;
    timeBounds?: { minTime: number; maxTime: number };
  } = {},
): Transaction {
  const source = options.source ?? Keypair.random();
  const builder = new TransactionBuilder(new Account(source.publicKey(), '42'), {
    fee: options.fee ?? '100',
    networkPassphrase: options.passphrase ?? Networks.TESTNET,
  });
  for (let i = 0; i < (options.operations ?? 1); i += 1) {
    builder.addOperation(payment(options.operationSource));
  }
  if (options.memo) {
    builder.addMemo(options.memo);
  }
  const transaction = options.timeBounds
    ? builder.setTimebounds(options.timeBounds.minTime, options.timeBounds.maxTime).build()
    : builder.setTimeout(options.timeout ?? 180).build();
  for (const signer of options.signers ?? []) {
    transaction.sign(signer);
  }
  return transaction;
}

function validNow(transaction: Transaction): number {
  const max = Number(transaction.timeBounds?.maxTime ?? '0');
  return max > 0 ? max - 100 : Math.floor(Date.now() / 1000);
}

function buildFeeBump(options: { innerSigned?: boolean; memo?: Memo } = {}): FeeBumpTransaction {
  const source = Keypair.random();
  const feeSource = Keypair.random();
  const inner = buildTransaction({
    source,
    signers: options.innerSigned === false ? [] : [source],
    memo: options.memo,
  });
  const feeBump = TransactionBuilder.buildFeeBumpTransaction(
    feeSource,
    '200',
    inner,
    Networks.TESTNET,
  );
  feeBump.sign(feeSource);
  return feeBump;
}

describe('xdr validate helpers', () => {
  it('describes valid and invalid memos', () => {
    expect(describeMemo({ type: 'none', value: null })).toEqual({
      type: 'none',
      value: null,
      valid: true,
      reason: '',
    });
    expect(describeMemo({ type: 'text', value: 'hello' })).toEqual({
      type: 'text',
      value: 'hello',
      valid: true,
      reason: '',
    });
    expect(describeMemo({ type: 'text', value: Buffer.from('hi', 'utf8') })).toEqual({
      type: 'text',
      value: 'hi',
      valid: true,
      reason: '',
    });
    expect(describeMemo({ type: 'text', value: null })).toEqual({
      type: 'text',
      value: null,
      valid: false,
      reason: 'text memo has no value',
    });
    expect(describeMemo({ type: 'text', value: new Uint8Array([0xff]) })).toEqual({
      type: 'text',
      value: null,
      valid: false,
      reason: 'text memo is not valid UTF-8',
    });
    expect(describeMemo({ type: 'text', value: 'a'.repeat(29) })).toEqual({
      type: 'text',
      value: 'a'.repeat(29),
      valid: false,
      reason: 'text memo is 29 bytes, above the 28-byte limit',
    });
    expect(describeMemo({ type: 'id', value: '18446744073709551615' })).toEqual({
      type: 'id',
      value: '18446744073709551615',
      valid: true,
      reason: '',
    });
    expect(describeMemo({ type: 'id', value: 'abc' })).toEqual({
      type: 'id',
      value: 'abc',
      valid: false,
      reason: 'id memo must be a non-negative integer',
    });
    expect(describeMemo({ type: 'id', value: new Uint8Array([1]) })).toEqual({
      type: 'id',
      value: '',
      valid: false,
      reason: 'id memo must be a non-negative integer',
    });
    expect(describeMemo({ type: 'id', value: '18446744073709551616' })).toEqual({
      type: 'id',
      value: '18446744073709551616',
      valid: false,
      reason: 'id memo exceeds the uint64 maximum',
    });
    const hash = new Uint8Array(32).fill(0xab);
    expect(describeMemo({ type: 'hash', value: hash })).toEqual({
      type: 'hash',
      value: 'ab'.repeat(32),
      valid: true,
      reason: '',
    });
    expect(describeMemo({ type: 'return', value: hash })).toEqual({
      type: 'return',
      value: 'ab'.repeat(32),
      valid: true,
      reason: '',
    });
    expect(describeMemo({ type: 'hash', value: new Uint8Array(1) })).toEqual({
      type: 'hash',
      value: null,
      valid: false,
      reason: 'Hash memo must be 32 bytes, got 1',
    });
    expect(describeMemo({ type: 'return', value: null })).toEqual({
      type: 'return',
      value: null,
      valid: false,
      reason: 'Return memo must be 32 bytes, got 0',
    });
    expect(describeMemo({ type: 'mystery', value: null })).toEqual({
      type: 'mystery',
      value: null,
      valid: false,
      reason: 'unknown memo type "mystery"',
    });
  });

  it('describes timebounds relative to the current UTC time', () => {
    const now = 1_800_000_000;
    expect(describeTimeBounds(undefined, now)).toEqual({
      minTime: null,
      maxTime: null,
      validFrom: null,
      expiresAt: null,
      infinite: true,
      expired: false,
      notYetValid: false,
      remainingSeconds: null,
    });
    expect(describeTimeBounds({ minTime: '0', maxTime: '0' }, now)).toEqual({
      minTime: '0',
      maxTime: '0',
      validFrom: null,
      expiresAt: null,
      infinite: true,
      expired: false,
      notYetValid: false,
      remainingSeconds: null,
    });
    expect(describeTimeBounds({ minTime: '0', maxTime: String(now + 180) }, now)).toEqual({
      minTime: '0',
      maxTime: String(now + 180),
      validFrom: null,
      expiresAt: new Date((now + 180) * 1000).toISOString(),
      infinite: false,
      expired: false,
      notYetValid: false,
      remainingSeconds: 180,
    });
    expect(describeTimeBounds({ minTime: '0', maxTime: String(now - 10) }, now)).toMatchObject({
      infinite: false,
      expired: true,
      notYetValid: false,
      remainingSeconds: null,
    });
    expect(
      describeTimeBounds({ minTime: String(now + 60), maxTime: String(now + 120) }, now),
    ).toMatchObject({
      validFrom: new Date((now + 60) * 1000).toISOString(),
      infinite: false,
      expired: false,
      notYetValid: true,
      remainingSeconds: 120,
    });
  });

  it('computes fee totals and per-operation fees', () => {
    expect(describeFee('101', 2)).toEqual({
      totalStroops: '101',
      perOperationStroops: '51',
      operationCount: 2,
    });
    expect(describeFee('100', 0)).toEqual({
      totalStroops: '100',
      perOperationStroops: '100',
      operationCount: 0,
    });
  });

  it('matches signature hints and verifies signatures against the hash', () => {
    const signer = Keypair.random();
    const stranger = Keypair.random();
    const transaction = buildTransaction({ signers: [signer] });
    const signatures = transaction.signatures;
    const hash = transaction.hash();

    const matched = matchSignatureHints(signatures, [signer.publicKey()], hash);
    expect(matched).toEqual([
      {
        index: 0,
        hint: Buffer.from(signatures[0].hint.toBytes()).toString('hex'),
        matchedAccounts: [signer.publicKey()],
        matched: true,
        valid: true,
      },
    ]);

    const wrongHash = matchSignatureHints(signatures, [signer.publicKey()], Buffer.alloc(32));
    expect(wrongHash[0]).toMatchObject({ matched: true, valid: false });

    const unmatched = matchSignatureHints(signatures, [stranger.publicKey()], hash);
    expect(unmatched[0]).toMatchObject({ matched: false, valid: false, matchedAccounts: [] });
  });

  it('validates a signed transaction with all checks passing', () => {
    const source = Keypair.random();
    const operationSource = Keypair.random();
    const transaction = buildTransaction({
      source,
      signers: [source],
      operationSource,
      memo: Memo.text('invoice-42'),
    });

    const report = validateEnvelope(transaction, validNow(transaction));
    expect(report.envelopeType).toBe('tx');
    expect(report.source).toBe(source.publicKey());
    expect(report.operationCount).toBe(1);
    expect(report.operationTypes).toEqual(['payment']);
    expect(report.fee).toEqual({
      totalStroops: '100',
      perOperationStroops: '100',
      operationCount: 1,
    });
    expect(report.memo).toMatchObject({ type: 'text', value: 'invoice-42', valid: true });
    expect(report.signatures[0]).toMatchObject({ matched: true, valid: true });
    expect(report.feeBump).toBeNull();
    expect(report.summary).toEqual({ pass: 6, warn: 0, fail: 0 });
    expect(report.valid).toBe(true);
    expect(report.checks.map((check) => check.status)).toEqual([
      'pass',
      'pass',
      'pass',
      'pass',
      'pass',
      'pass',
    ]);
  });

  it('warns on unsigned, infinite-timeout, and low-fee transactions', () => {
    const unsigned = buildTransaction({ timeout: 0 });
    const report = validateEnvelope(unsigned, validNow(unsigned));
    expect(report.valid).toBe(true);
    expect(report.summary).toEqual({ pass: 4, warn: 2, fail: 0 });
    expect(report.checks.find((check) => check.id === 'timebounds')).toMatchObject({
      status: 'warn',
      message: 'Infinite timeout: no maximum time bound is set.',
    });
    expect(report.checks.find((check) => check.id === 'signatures')).toMatchObject({
      status: 'warn',
      message: 'No decorated signatures; the envelope is unsigned.',
    });

    const lowFee = buildTransaction({ fee: '50', signers: [Keypair.random()] });
    const lowFeeReport = validateEnvelope(lowFee, validNow(lowFee));
    expect(lowFeeReport.checks.find((check) => check.id === 'fee')).toMatchObject({
      status: 'warn',
      message: expect.stringContaining('below the 100-stroop network minimum'),
    });
  });

  it('fails expired, not-yet-valid, over-limit, invalid-memo, and tampered envelopes', () => {
    const now = Math.floor(Date.now() / 1000);
    const source = Keypair.random();
    const expired = buildTransaction({ source, signers: [source], timeout: 60 });
    const expiredReport = validateEnvelope(expired, validNow(expired) + 110);
    expect(expiredReport.valid).toBe(false);
    expect(expiredReport.checks.find((check) => check.id === 'timebounds')).toMatchObject({
      status: 'fail',
      message: expect.stringContaining('Expired at'),
    });

    const future = buildTransaction({
      source,
      signers: [source],
      timeBounds: { minTime: now + 60, maxTime: now + 120 },
    });
    const futureReport = validateEnvelope(future, now);
    expect(futureReport.checks.find((check) => check.id === 'timebounds')).toMatchObject({
      status: 'warn',
      message: expect.stringContaining('Not valid until'),
    });

    const fake = {
      source: 'not-a-public-key',
      fee: '50',
      operations: Array.from({ length: MAX_TRANSACTION_OPERATIONS + 1 }, () => ({
        type: 'payment',
        source: 'not-a-public-key',
      })),
      timeBounds: undefined,
      memo: { type: 'none', value: null },
      signatures: [],
      hash: () => Buffer.alloc(32),
    } as unknown as Transaction;
    const fakeReport = validateEnvelope(fake, now);
    expect(fakeReport.valid).toBe(false);
    expect(fakeReport.checks.find((check) => check.id === 'operations')).toMatchObject({
      status: 'fail',
      message: expect.stringContaining('exceeding the maximum of 100'),
    });
    expect(fakeReport.checks.find((check) => check.id === 'fee')?.status).toBe('warn');
    expect(fakeReport.checks.find((check) => check.id === 'timebounds')?.status).toBe('warn');
    expect(fakeReport.checks.find((check) => check.id === 'memo')?.status).toBe('pass');

    const empty = {
      source: source.publicKey(),
      fee: '100',
      operations: [],
      timeBounds: { minTime: '0', maxTime: String(now + 100) },
      memo: { type: 'text', value: 'a'.repeat(29) },
      signatures: [],
      hash: () => Buffer.alloc(32),
    } as unknown as Transaction;
    const emptyReport = validateEnvelope(empty, now);
    expect(emptyReport.valid).toBe(false);
    expect(emptyReport.checks.find((check) => check.id === 'operations')).toMatchObject({
      status: 'warn',
      message: 'Transaction has no operations.',
    });
    expect(emptyReport.checks.find((check) => check.id === 'memo')).toMatchObject({
      status: 'fail',
      message: expect.stringContaining('Invalid memo:'),
    });

    const tampered = TransactionBuilder.fromXDR(expired.toXDR(), Networks.PUBLIC);
    const tamperedReport = validateEnvelope(tampered, now);
    expect(tamperedReport.valid).toBe(false);
    expect(tamperedReport.checks.find((check) => check.id === 'signatures')).toMatchObject({
      status: 'fail',
      message: expect.stringContaining('fail verification'),
    });

    const stranger = Keypair.random();
    const withStranger = buildTransaction({ source, signers: [source, stranger] });
    const strangerReport = validateEnvelope(withStranger, now);
    expect(strangerReport.valid).toBe(true);
    expect(strangerReport.checks.find((check) => check.id === 'signatures')).toMatchObject({
      status: 'warn',
      message: expect.stringContaining('do not match any transaction account'),
    });
  });

  it('reports fee-bump inner transaction details and inner signature warnings', () => {
    const feeBump = buildFeeBump({ memo: Memo.text('inner memo') });
    const report = validateEnvelope(feeBump, validNow(feeBump.innerTransaction));
    expect(report.envelopeType).toBe('feeBump');
    expect(report.feeBump).not.toBeNull();
    expect(report.feeBump?.feeSource).toBe(feeBump.feeSource);
    expect(report.feeBump?.inner).toMatchObject({
      source: feeBump.innerTransaction.source,
      sequence: feeBump.innerTransaction.sequence,
      operationCount: 1,
      operationTypes: ['payment'],
      fee: { totalStroops: '100', perOperationStroops: '100', operationCount: 1 },
      memo: { type: 'text', value: 'inner memo', valid: true },
    });
    expect(report.feeBump?.inner.signatures[0]).toMatchObject({ matched: true, valid: true });
    expect(report.fee.totalStroops).toBe('400');
    expect(report.fee.perOperationStroops).toBe('200');
    expect(report.summary).toEqual({ pass: 7, warn: 0, fail: 0 });
    expect(report.valid).toBe(true);

    const unsignedInner = buildFeeBump({ innerSigned: false });
    const unsignedReport = validateEnvelope(
      unsignedInner,
      validNow(unsignedInner.innerTransaction),
    );
    expect(unsignedReport.valid).toBe(true);
    expect(unsignedReport.checks.find((check) => check.id === 'inner_signatures')).toMatchObject({
      status: 'warn',
      message: 'Inner transaction has no decorated signatures.',
    });
  });
});

describe('xdr validate command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  const stdout = (): string =>
    logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
  const lastJson = (): Record<string, unknown> =>
    JSON.parse(String(logSpy.mock.calls[logSpy.mock.calls.length - 1][0]));

  beforeEach(() => {
    configMock.value = {};
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('prints a pass checklist table for a valid transaction', async () => {
    const source = Keypair.random();
    const transaction = buildTransaction({ source, signers: [source] });
    await xdrCommand.parseAsync(['node', 'xdr', 'validate', transaction.toXDR()]);

    expect(process.exitCode).toBeUndefined();
    const text = stdout();
    expect(text).toContain('Network: testnet');
    expect(text).toContain('Envelope type: tx');
    expect(text).toContain(`Source: ${source.publicKey()}`);
    expect(text).toContain('PASS');
    expect(text).toContain('Validation passed (6 checks).');
    expect(text).not.toContain('Inner transaction:');
  });

  it('validates against testnet, mainnet, and futurenet passphrases', async () => {
    const networks: Array<[string, string]> = [
      ['testnet', Networks.TESTNET],
      ['mainnet', Networks.PUBLIC],
      ['futurenet', Networks.FUTURENET],
    ];
    for (const [name, passphrase] of networks) {
      const source = Keypair.random();
      const transaction = buildTransaction({ passphrase, source, signers: [source] });
      await xdrCommand.parseAsync([
        'node',
        'xdr',
        'validate',
        transaction.toXDR(),
        '-n',
        name,
        '--json',
      ]);
      expect(process.exitCode).toBeUndefined();
      const json = lastJson();
      expect(json.network).toBe(name);
      expect(json.networkPassphrase).toBe(passphrase);
      expect(json.valid).toBe(true);
      expect(json.passed).toBe(true);
    }
  });

  it('uses the ~/.loomrc.json network when -n is not given', async () => {
    configMock.value = { network: 'mainnet' };
    const source = Keypair.random();
    const transaction = buildTransaction({
      passphrase: Networks.PUBLIC,
      source,
      signers: [source],
    });
    await xdrCommand.parseAsync(['node', 'xdr', 'validate', transaction.toXDR(), '--json']);
    expect(process.exitCode).toBeUndefined();
    expect(lastJson().network).toBe('mainnet');
  });

  it('warns without failing by default and exits 1 on warnings with --strict', async () => {
    const transaction = buildTransaction({ timeout: 0 });
    await xdrCommand.parseAsync(['node', 'xdr', 'validate', transaction.toXDR(), '--json']);
    expect(process.exitCode).toBeUndefined();
    const json = lastJson();
    expect(json.valid).toBe(true);
    expect(json.passed).toBe(true);
    expect(json.strict).toBe(false);
    expect(json.summary).toEqual({ pass: 4, warn: 2, fail: 0 });

    logSpy.mockClear();
    await xdrCommand.parseAsync(['node', 'xdr', 'validate', transaction.toXDR()]);
    expect(process.exitCode).toBeUndefined();
    expect(stdout()).toContain('Validation passed with 2 warning(s).');

    logSpy.mockClear();
    await xdrCommand.parseAsync(['node', 'xdr', 'validate', transaction.toXDR(), '--strict']);
    expect(process.exitCode).toBe(1);
    expect(stdout()).toContain('WARN');
    expect(stdout()).toContain('Validation failed in strict mode: 2 warning(s).');

    process.exitCode = undefined;
    logSpy.mockClear();
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'validate',
      transaction.toXDR(),
      '--strict',
      '--json',
    ]);
    expect(process.exitCode).toBe(1);
    expect(lastJson()).toMatchObject({ strict: true, valid: true, passed: false });
  });

  it('fails on expired timebounds and prints the failure checklist', async () => {
    const source = Keypair.random();
    const transaction = buildTransaction({ source, signers: [source], timeout: 60 });
    const nowSeconds = Math.floor(Date.now() / 1000);
    vi.spyOn(Date, 'now').mockReturnValue((nowSeconds + 120) * 1000);

    await xdrCommand.parseAsync(['node', 'xdr', 'validate', transaction.toXDR()]);
    expect(process.exitCode).toBe(1);
    const text = stdout();
    expect(text).toContain('FAIL');
    expect(text).toContain('Expired at');
    expect(text).toContain('Validation failed: 1 failed, 0 warning(s).');

    process.exitCode = undefined;
    logSpy.mockClear();
    await xdrCommand.parseAsync(['node', 'xdr', 'validate', transaction.toXDR(), '--json']);
    expect(process.exitCode).toBe(1);
    const json = lastJson();
    expect(json.valid).toBe(false);
    expect(json.passed).toBe(false);
    expect(json.timeBounds).toMatchObject({ expired: true });
  });

  it('fails signature verification when the network passphrase does not match', async () => {
    const source = Keypair.random();
    const transaction = buildTransaction({ source, signers: [source] });
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'validate',
      transaction.toXDR(),
      '-n',
      'mainnet',
      '--json',
    ]);
    expect(process.exitCode).toBe(1);
    const json = lastJson();
    expect(json.valid).toBe(false);
    expect(json.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'signatures',
          status: 'fail',
          message: expect.stringContaining('fail verification'),
        }),
      ]),
    );
  });

  it('prints fee-bump inner transaction details in table and JSON modes', async () => {
    const feeBump = buildFeeBump({ memo: Memo.text('inner memo') });
    await xdrCommand.parseAsync(['node', 'xdr', 'validate', feeBump.toXDR()]);
    expect(process.exitCode).toBeUndefined();
    const text = stdout();
    expect(text).toContain('Envelope type: feeBump');
    expect(text).toContain(`Fee source: ${feeBump.feeSource}`);
    expect(text).toContain('Inner transaction:');
    expect(text).toContain(`  Source: ${feeBump.innerTransaction.source}`);
    expect(text).toContain('  Fee: 100 stroops total, 100 stroops per operation');
    expect(text).toContain('  Operations: 1 (payment)');
    expect(text).toContain('  Memo: text (inner memo)');
    expect(text).toContain('  Signatures: 1');

    logSpy.mockClear();
    await xdrCommand.parseAsync(['node', 'xdr', 'validate', feeBump.toXDR(), '--json']);
    expect(process.exitCode).toBeUndefined();
    const json = lastJson();
    expect(json.envelopeType).toBe('feeBump');
    expect(json.feeBump).toMatchObject({
      feeSource: feeBump.feeSource,
      inner: {
        source: feeBump.innerTransaction.source,
        operationCount: 1,
        operationTypes: ['payment'],
        memo: { type: 'text', value: 'inner memo', valid: true },
      },
    });

    logSpy.mockClear();
    const unsignedInner = buildFeeBump({ innerSigned: false });
    await xdrCommand.parseAsync(['node', 'xdr', 'validate', unsignedInner.toXDR()]);
    expect(process.exitCode).toBeUndefined();
    expect(stdout()).toContain('  Memo: none');
    expect(stdout()).toContain('Inner transaction has no decorated signatures.');
  });

  it('reports malformed XDR as a fail checklist in table and JSON modes', async () => {
    await xdrCommand.parseAsync(['node', 'xdr', 'validate', 'not-valid-xdr!!!']);
    expect(process.exitCode).toBe(1);
    const text = stdout();
    expect(text).toContain('Envelope type: unknown');
    expect(text).toContain('Source: -');
    expect(text).toContain('XDR parsing');
    expect(text).toContain('FAIL');
    expect(text).toContain('Malformed XDR:');
    expect(text).toContain('Validation failed: 1 failed, 0 warning(s).');

    process.exitCode = undefined;
    logSpy.mockClear();
    await xdrCommand.parseAsync(['node', 'xdr', 'validate', 'not-valid-xdr!!!', '--json']);
    expect(process.exitCode).toBe(1);
    expect(lastJson()).toMatchObject({
      network: 'testnet',
      strict: false,
      valid: false,
      passed: false,
      envelopeType: null,
      source: null,
      operationCount: null,
      operationTypes: [],
      fee: null,
      timeBounds: null,
      memo: null,
      signatures: [],
      feeBump: null,
      summary: { pass: 0, warn: 0, fail: 1 },
      checks: [
        {
          id: 'xdr_parse',
          label: 'XDR parsing',
          status: 'fail',
          message: expect.stringContaining('Malformed XDR:'),
        },
      ],
    });
  });

  it('reports non-Error parse throws as strings', async () => {
    vi.spyOn(TransactionBuilder, 'fromXDR').mockImplementation(() => {
      throw 'bad xdr';
    });
    await xdrCommand.parseAsync(['node', 'xdr', 'validate', 'anything', '--json']);
    expect(process.exitCode).toBe(1);
    expect(lastJson()).toMatchObject({
      checks: [{ message: 'Malformed XDR: bad xdr' }],
    });
  });

  it('reports unknown networks in text and JSON modes', async () => {
    const transaction = buildTransaction({ signers: [Keypair.random()] });
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'validate',
      transaction.toXDR(),
      '-n',
      'unknownnet',
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ XDR validation error:',
      expect.stringContaining('Unknown network "unknownnet"'),
    );

    process.exitCode = undefined;
    errorSpy.mockClear();
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'validate',
      transaction.toXDR(),
      '-n',
      'unknownnet',
      '--json',
    ]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0]))).toEqual({
      error: expect.stringContaining('Unknown network "unknownnet"'),
    });
  });
});
