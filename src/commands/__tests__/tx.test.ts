import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Account,
  Asset,
  FeeBumpTransaction,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
} from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  horizonUrl: '',
  rpcUrl: '',
  loadAccountMock: vi.fn(),
  submitMock: vi.fn(),
  transactionCallMock: vi.fn(),
  operationsForAccountMock: vi.fn(),
  transactionsForAccountMock: vi.fn(),
  simulateMock: vi.fn(),
}));

vi.mock('../config.js', () => ({
  readConfig: () => state.config,
}));

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  class MockHorizonServer {
    constructor(url: string) {
      state.horizonUrl = url;
    }
    loadAccount(accountId: string) {
      return state.loadAccountMock(accountId);
    }
    submitTransaction(tx: unknown) {
      return state.submitMock(tx);
    }
    transactions() {
      return {
        transaction: (hash: string) => ({
          call: () => state.transactionCallMock(hash),
        }),
        forAccount: (publicKey: string) => state.transactionsForAccountMock(publicKey),
      };
    }
    operations() {
      return {
        forAccount: (publicKey: string) => state.operationsForAccountMock(publicKey),
      };
    }
  }
  return {
    ...actual,
    Horizon: {
      ...actual.Horizon,
      Server: MockHorizonServer,
    },
    rpc: {
      ...actual.rpc,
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
  clawbackCommand,
  historyCommand,
  simulateBatchCommand,
  txCommand,
  watchSubmitCommand,
} from '../tx.js';

const PASS = Networks.TESTNET;

function errorText(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls
    .map((call: unknown[]) => call.map((arg) => String(arg)).join(' '))
    .join('\n');
}

function makeClassicTx(
  source: string,
  sequence: string,
  options?: { signer?: Keypair; maxTime?: number; destination?: string },
): string {
  // TransactionBuilder uses Account.sequence and increments it by one, so pass
  // sequence - 1 to make the resulting transaction carry the requested sequence.
  const accountSequence = (BigInt(sequence) - 1n).toString();
  const tx = new TransactionBuilder(new Account(source, accountSequence), {
    fee: '100',
    networkPassphrase: PASS,
  })
    .addOperation(
      Operation.payment({
        destination: options?.destination ?? Keypair.random().publicKey(),
        asset: Asset.native(),
        amount: '1',
      }),
    )
    .setTimeout(options?.maxTime ?? 180)
    .build();
  if (options?.signer) {
    tx.sign(options.signer);
  }
  return tx.toXDR();
}

function makeSorobanTx(source: string, sequence: string): string {
  const accountSequence = (BigInt(sequence) - 1n).toString();
  return new TransactionBuilder(new Account(source, accountSequence), {
    fee: '100',
    networkPassphrase: PASS,
  })
    .addOperation(Operation.extendFootprintTtl({ extendTo: 1000 }))
    .setTimeout(180)
    .build()
    .toXDR();
}

function makeFeeBumpTx(source: string, sequence: string): string {
  const innerKp = Keypair.random();
  const accountSequence = (BigInt(sequence) - 1n).toString();
  const inner = new TransactionBuilder(new Account(source, accountSequence), {
    fee: '100',
    networkPassphrase: PASS,
  })
    .addOperation(
      Operation.payment({
        destination: innerKp.publicKey(),
        asset: Asset.native(),
        amount: '1',
      }),
    )
    .setTimeout(180)
    .build();
  const feeSource = Keypair.random();
  return TransactionBuilder.buildFeeBumpTransaction(feeSource, '1000', inner, PASS).toXDR();
}

interface BuilderCalls {
  order: unknown[];
  cursor: unknown[];
  limit: unknown[];
}

function makeBuilder(records: unknown, calls: BuilderCalls = { order: [], cursor: [], limit: [] }) {
  const builder: Record<string, unknown> = {
    order(value: unknown) {
      calls.order.push(value);
      return builder;
    },
    cursor(value: unknown) {
      calls.cursor.push(value);
      return builder;
    },
    limit(value: unknown) {
      calls.limit.push(value);
      return builder;
    },
    call: vi.fn().mockResolvedValue({ records }),
  };
  return { builder, calls };
}

describe('tx command wiring', () => {
  it('registers all tx subcommands', () => {
    expect(txCommand.commands.map((c) => c.name())).toEqual([
      'simulate-batch',
      'watch-submit',
      'history',
      'clawback',
      'path-payment',
      'trustline',
      'claimable-create',
      'claimable-claim',
      'build-payment',
      'batch-payment',
      'preconditions',
      'preflight',
      'offer',
      'pool-deposit',
      'pool-withdraw',
      'multisig-collect',
    ]);
  });
});

describe('tx simulate-batch', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let tempDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    state.loadAccountMock.mockReset();
    state.submitMock.mockReset();
    state.transactionCallMock.mockReset();
    state.operationsForAccountMock.mockReset();
    state.transactionsForAccountMock.mockReset();
    state.simulateMock.mockReset();
    state.config = {};
    state.horizonUrl = '';
    state.rpcUrl = '';
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    tempDir = await mkdtemp(join(tmpdir(), 'loom-batch-'));
  });

  afterEach(async () => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('validates a directory of mixed classic and Soroban envelopes in order', async () => {
    const source = Keypair.random().publicKey();
    await writeFile(join(tempDir, '01-classic.xdr'), makeClassicTx(source, '11'));
    await writeFile(join(tempDir, '02-soroban.xdr'), makeSorobanTx(source, '12'));
    await writeFile(join(tempDir, 'notes.txt'), 'ignore me');

    state.loadAccountMock.mockResolvedValueOnce({ sequence: '10' });
    state.simulateMock.mockResolvedValueOnce({
      id: '1',
      latestLedger: 20,
      minResourceFee: '456',
      transactionData: {},
      result: { retval: null, auth: [] },
    });

    await simulateBatchCommand.parseAsync(['node', 'simulate-batch', tempDir, '--json']);

    expect(state.horizonUrl).toBe('https://horizon-testnet.stellar.org');
    expect(state.rpcUrl).toBe('https://soroban-testnet.stellar.org');
    expect(state.loadAccountMock).toHaveBeenCalledWith(source);
    const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(payload.valid).toBe(true);
    expect(payload.summary).toEqual({
      total: 2,
      valid: 2,
      invalid: 0,
      classic: 1,
      soroban: 1,
    });
    expect(payload.steps[0]).toMatchObject({
      label: '01-classic.xdr',
      type: 'classic',
      valid: true,
      sequence: '11',
      expectedSequence: '11',
    });
    expect(payload.steps[1]).toMatchObject({
      label: '02-soroban.xdr',
      type: 'soroban',
      minResourceFee: '456',
      restoreRequired: false,
      valid: true,
    });
    expect(process.exitCode).toBeUndefined();

    logSpy.mockClear();
    state.loadAccountMock.mockResolvedValueOnce({ sequence: '10' });
    state.simulateMock.mockResolvedValueOnce({
      id: '2',
      latestLedger: 20,
      minResourceFee: '456',
      transactionData: {},
      result: { retval: null, auth: [] },
    });
    await simulateBatchCommand.parseAsync(['node', 'simulate-batch', tempDir]);
    const human = logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(human).toContain('Batch validation report (testnet)');
    expect(human).toContain('Summary: 2/2 valid');
  });

  it('loads manifests from JSON arrays, object wrappers, labels, and raw XDR files', async () => {
    const signedSource = Keypair.random();
    const xdr1 = makeClassicTx(signedSource.publicKey(), '6', { signer: signedSource });
    const xdr2 = makeClassicTx(signedSource.publicKey(), '7');
    state.loadAccountMock.mockResolvedValue({ sequence: '5', flags: {}, balances: [] });

    const arrayManifest = join(tempDir, 'array.json');
    await writeFile(
      arrayManifest,
      JSON.stringify([
        { xdr: xdr1, label: 'first' },
        { envelope: xdr2, name: 'second' },
      ]),
    );
    await simulateBatchCommand.parseAsync([
      'node',
      'simulate-batch',
      arrayManifest,
      '--json',
      '--rpc-url',
      'https://custom.rpc',
    ]);
    let payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.steps[0].label).toBe('first');
    expect(payload.steps[0].sourceSigned).toBe(true);
    expect(payload.steps[1].label).toBe('second');
    expect(payload.steps[1].sourceSigned).toBe(false);
    expect(state.rpcUrl).toBe('https://custom.rpc');

    const transactionsManifest = join(tempDir, 'transactions.json');
    await writeFile(transactionsManifest, JSON.stringify({ transactions: [xdr1] }));
    await simulateBatchCommand.parseAsync([
      'node',
      'simulate-batch',
      transactionsManifest,
      '--json',
    ]);
    payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.steps).toHaveLength(1);

    const envelopesManifest = join(tempDir, 'envelopes.json');
    await writeFile(envelopesManifest, JSON.stringify({ envelopes: [xdr1, xdr2] }));
    await simulateBatchCommand.parseAsync(['node', 'simulate-batch', envelopesManifest, '--json']);
    payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.steps).toHaveLength(2);

    const rawXdrFile = join(tempDir, 'single.xdr');
    await writeFile(rawXdrFile, `  ${xdr1}\n`);
    await simulateBatchCommand.parseAsync(['node', 'simulate-batch', rawXdrFile, '--json']);
    payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.steps).toHaveLength(1);

    state.config = { network: 'mainnet', rpcUrl: 'https://saved.rpc' };
    await simulateBatchCommand.parseAsync(['node', 'simulate-batch', rawXdrFile, '--json']);
    expect(state.horizonUrl).toBe('https://horizon.stellar.org');
    expect(state.rpcUrl).toBe('https://saved.rpc');
  });

  it('reports duplicate, out-of-order, gap, load, timebound, parse, and fee-bump step failures', async () => {
    const source = Keypair.random().publicKey();
    const txs = [
      makeClassicTx(source, '11'),
      makeClassicTx(source, '11'),
      makeClassicTx(source, '13'),
      makeClassicTx(source, '10'),
      makeFeeBumpTx(source, '11'),
      'NOT_VALID_XDR',
    ];
    const manifest = join(tempDir, 'failures.json');
    await writeFile(manifest, JSON.stringify(txs));
    state.loadAccountMock.mockResolvedValueOnce({ sequence: '10' });

    await simulateBatchCommand.parseAsync(['node', 'simulate-batch', manifest, '--json']);

    const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(payload.valid).toBe(false);
    expect(payload.steps[0].valid).toBe(true);
    expect(payload.steps[1].error).toContain('Duplicate sequence 11');
    expect(payload.steps[2].error).toContain('gap before expected');
    expect(payload.steps[3].error).toContain('Out-of-order or duplicate sequence 10');
    expect(payload.steps[4].type).toBe('fee_bump');
    expect(payload.steps[5].error).toContain('Invalid XDR envelope');
    expect(process.exitCode).toBe(1);

    logSpy.mockClear();
    state.simulateMock.mockResolvedValue({ id: 'x', latestLedger: 1 });
    // Account load failure path
    state.loadAccountMock.mockRejectedValueOnce(new Error('account not found'));
    const loadFailManifest = join(tempDir, 'load-fail.json');
    await writeFile(loadFailManifest, JSON.stringify([makeClassicTx(source, '1')]));
    await simulateBatchCommand.parseAsync(['node', 'simulate-batch', loadFailManifest, '--json']);
    let report = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(report.steps[0].error).toContain('Unable to load sequence number');

    // Expired timebounds
    const expiredSource = Keypair.random().publicKey();
    state.loadAccountMock.mockResolvedValueOnce({ sequence: '0' });
    const expiredManifest = join(tempDir, 'expired.json');
    await writeFile(expiredManifest, JSON.stringify([makeClassicTx(expiredSource, '1')]));
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(9_999_999_999_999);
    await simulateBatchCommand.parseAsync(['node', 'simulate-batch', expiredManifest, '--json']);
    nowSpy.mockRestore();
    report = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(report.steps[0].error).toContain('timebounds have expired');

    // Account response without sequence
    state.loadAccountMock.mockResolvedValueOnce({});
    const missingSequence = join(tempDir, 'missing-sequence.json');
    await writeFile(missingSequence, JSON.stringify([makeClassicTx(expiredSource, '1')]));
    await simulateBatchCommand.parseAsync(['node', 'simulate-batch', missingSequence, '--json']);
    report = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(report.steps[0].valid).toBe(false);

    // Duplicate seen sequence after valid increment
    logSpy.mockClear();
    const dupSource = Keypair.random().publicKey();
    const dupManifest = join(tempDir, 'dup.json');
    await writeFile(dupManifest, JSON.stringify([makeClassicTx(dupSource, '1')]));
    state.loadAccountMock.mockResolvedValueOnce({ sequence: '0' });
    await simulateBatchCommand.parseAsync(['node', 'simulate-batch', dupManifest, '--json']);
    report = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(report.steps[0].valid).toBe(true);
  });

  it('reports Soroban restore, simulation error, incomplete, and thrown failures in human output', async () => {
    const source = Keypair.random().publicKey();
    const manifest = join(tempDir, 'soroban.json');
    await writeFile(manifest, JSON.stringify([makeSorobanTx(source, '1')]));

    state.loadAccountMock.mockResolvedValue({ sequence: '0' });
    state.simulateMock.mockResolvedValueOnce({
      id: 'r',
      latestLedger: 1,
      minResourceFee: '100',
      transactionData: {},
      restorePreamble: { minResourceFee: '777', transactionData: {} },
    });
    await simulateBatchCommand.parseAsync(['node', 'simulate-batch', manifest]);
    const output = logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(output).toContain('required (777)');
    expect(process.exitCode).toBeUndefined();

    state.simulateMock.mockResolvedValueOnce({ id: 'e', latestLedger: 1, error: 'HostError' });
    await simulateBatchCommand.parseAsync(['node', 'simulate-batch', manifest, '--json']);
    let report = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(report.steps[0].error).toContain('Simulation failed: HostError');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    state.simulateMock.mockResolvedValueOnce({ id: 'inc' });
    await simulateBatchCommand.parseAsync(['node', 'simulate-batch', manifest, '--json']);
    report = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(report.steps[0].error).toContain('incomplete response');

    process.exitCode = undefined;
    state.simulateMock.mockRejectedValueOnce(new Error('RPC down'));
    await simulateBatchCommand.parseAsync(['node', 'simulate-batch', manifest, '--json']);
    report = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(report.steps[0].error).toContain('Simulation error: RPC down');

    // Even if sequence is already invalid, simulation errors are still reported.
    process.exitCode = undefined;
    logSpy.mockClear();
    state.simulateMock.mockResolvedValueOnce({ id: 'e2', latestLedger: 1, error: 'Already bad' });
    state.loadAccountMock.mockResolvedValueOnce({ sequence: '99' });
    await simulateBatchCommand.parseAsync(['node', 'simulate-batch', manifest, '--json']);
    report = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(report.steps[0].valid).toBe(false);
    expect(report.steps[0].error).toContain('expected 100');
  });

  it('reports manifest and input errors', async () => {
    const emptyDir = join(tempDir, 'empty');
    await mkdir(emptyDir);
    await simulateBatchCommand.parseAsync(['node', 'simulate-batch', emptyDir, '--json']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('No .xdr files'));

    const emptyFile = join(tempDir, 'empty.json');
    await writeFile(emptyFile, '   ');
    errorSpy.mockClear();
    await simulateBatchCommand.parseAsync(['node', 'simulate-batch', emptyFile]);
    expect(errorText(errorSpy)).toContain('is empty');

    const badJson = join(tempDir, 'bad.json');
    await writeFile(badJson, '{bad');
    errorSpy.mockClear();
    await simulateBatchCommand.parseAsync(['node', 'simulate-batch', badJson, '--json']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid JSON'));

    const wrongShape = join(tempDir, 'shape.json');
    await writeFile(wrongShape, JSON.stringify({ foo: [] }));
    errorSpy.mockClear();
    await simulateBatchCommand.parseAsync(['node', 'simulate-batch', wrongShape]);
    expect(errorText(errorSpy)).toContain('expected a JSON array');

    const emptyArray = join(tempDir, 'empty-array.json');
    await writeFile(emptyArray, '[]');
    errorSpy.mockClear();
    await simulateBatchCommand.parseAsync(['node', 'simulate-batch', emptyArray]);
    expect(errorText(errorSpy)).toContain('no envelopes');

    const badEntry = join(tempDir, 'bad-entry.json');
    await writeFile(badEntry, JSON.stringify([42]));
    errorSpy.mockClear();
    await simulateBatchCommand.parseAsync(['node', 'simulate-batch', badEntry]);
    expect(errorText(errorSpy)).toContain('Invalid batch entry');

    errorSpy.mockClear();
    await simulateBatchCommand.parseAsync([
      'node',
      'simulate-batch',
      join(tempDir, 'does-not-exist.json'),
      '--json',
    ]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Unable to read'));

    const emptyXdrDir = join(tempDir, 'empty-xdr');
    await mkdir(emptyXdrDir);
    await writeFile(join(emptyXdrDir, 'a.xdr'), '');
    errorSpy.mockClear();
    await simulateBatchCommand.parseAsync(['node', 'simulate-batch', emptyXdrDir]);
    expect(errorText(errorSpy)).toContain('is empty');
  });
});

describe('tx watch-submit', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let source: Keypair;

  beforeEach(() => {
    vi.clearAllMocks();
    state.loadAccountMock.mockReset();
    state.submitMock.mockReset();
    state.transactionCallMock.mockReset();
    state.operationsForAccountMock.mockReset();
    state.transactionsForAccountMock.mockReset();
    state.simulateMock.mockReset();
    state.config = {};
    state.horizonUrl = '';
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    source = Keypair.random();
    delete process.env.LOOM_CONFIRM_MAINNET;
    delete process.env.TEST_FEE_SECRET;
  });

  afterEach(() => {
    process.exitCode = undefined;
    delete process.env.LOOM_CONFIRM_MAINNET;
    delete process.env.TEST_FEE_SECRET;
    vi.restoreAllMocks();
  });

  it('submits directly and prints human and JSON summaries', async () => {
    const txXdr = makeClassicTx(source.publicKey(), '1', { signer: source });
    state.submitMock.mockResolvedValueOnce({
      hash: 'hash-1',
      ledger: 42,
      fee_charged: '100',
    });

    await watchSubmitCommand.parseAsync(['node', 'watch-submit', txXdr, '--json']);
    const payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload).toMatchObject({
      status: 'confirmed',
      hash: 'hash-1',
      ledger: 42,
      feeCharged: '100',
      explorer: 'https://stellar.expert/explorer/testnet/tx/hash-1',
      via: 'direct',
      recoveredFromTimeout: false,
    });

    logSpy.mockClear();
    state.submitMock.mockResolvedValueOnce({ hash: 'hash-2', ledger: 43, feeCharged: '200' });
    await watchSubmitCommand.parseAsync(['node', 'watch-submit', txXdr]);
    const output = logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(output).toContain('Hash: hash-2');
    expect(output).toContain('Ledger: 43');
    expect(output).toContain('Fee Charged: 200 stroops');
    expect(output).toContain('Explorer: https://stellar.expert/explorer/testnet/tx/hash-2');

    logSpy.mockClear();
    state.submitMock.mockResolvedValueOnce({ hash: 'hash-3' });
    await watchSubmitCommand.parseAsync(['node', 'watch-submit', txXdr]);
    const missing = logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(missing).toContain('Ledger: unknown');
    expect(missing).toContain('Fee Charged: unknown');
  });

  it('polls by hash after 504 and 503 and detects failed on-chain records', async () => {
    const txXdr = makeClassicTx(source.publicKey(), '1', { signer: source });
    state.submitMock.mockRejectedValueOnce({ response: { status: 504 } });
    state.transactionCallMock.mockResolvedValueOnce({
      hash: 'recovered',
      ledger: 77,
      fee_charged: 150,
      successful: true,
    });

    await watchSubmitCommand.parseAsync([
      'node',
      'watch-submit',
      txXdr,
      '--json',
      '--poll-interval',
      '0',
    ]);
    const payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload).toMatchObject({
      hash: 'recovered',
      ledger: 77,
      feeCharged: '150',
      recoveredFromTimeout: true,
    });

    process.exitCode = undefined;
    logSpy.mockClear();
    state.submitMock.mockRejectedValueOnce({ status: 503 });
    state.transactionCallMock
      .mockRejectedValueOnce(new Error('404 not found'))
      .mockResolvedValueOnce({ ledger: 88, successful: true });
    await watchSubmitCommand.parseAsync([
      'node',
      'watch-submit',
      txXdr,
      '--max-attempts',
      '2',
      '--poll-interval',
      '0',
    ]);
    const human = logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(human).toContain('Recovered from timeout');
    expect(process.exitCode).toBeUndefined();

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.submitMock.mockRejectedValueOnce({ response: { status: 504 } });
    state.transactionCallMock.mockResolvedValueOnce({ successful: false, ledger: 9 });
    await watchSubmitCommand.parseAsync([
      'node',
      'watch-submit',
      txXdr,
      '--json',
      '--poll-interval',
      '0',
    ]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('failed'));
    expect(process.exitCode).toBe(1);
  });

  it('exits with code 1 on timeout, expired timebounds, direct rejection, and non-504 errors', async () => {
    const txXdr = makeClassicTx(source.publicKey(), '1', { signer: source });
    state.submitMock.mockRejectedValue({ response: { status: 504 } });
    state.transactionCallMock.mockRejectedValue(new Error('still missing'));

    await watchSubmitCommand.parseAsync([
      'node',
      'watch-submit',
      txXdr,
      '--max-attempts',
      '2',
      '--poll-interval',
      '0',
    ]);
    expect(errorText(errorSpy)).toContain('not confirmed after 2');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.submitMock.mockRejectedValueOnce({ response: { status: 504 } });
    state.transactionCallMock.mockResolvedValueOnce({
      ledger: 1,
      successful: true,
    });
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(9_999_999_999_999);
    await watchSubmitCommand.parseAsync(['node', 'watch-submit', txXdr, '--poll-interval', '0']);
    nowSpy.mockRestore();
    expect(errorText(errorSpy)).toContain('timebounds expired');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.submitMock.mockResolvedValueOnce({ successful: false, ledger: 3 });
    await watchSubmitCommand.parseAsync(['node', 'watch-submit', txXdr]);
    expect(errorText(errorSpy)).toContain('rejected by Horizon');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    const failure = {
      response: {
        status: 400,
        data: {
          detail: 'tx failed',
          extras: { result_codes: { transaction: 'tx_bad_seq' } },
        },
      },
    };
    state.submitMock.mockRejectedValueOnce(failure);
    await watchSubmitCommand.parseAsync(['node', 'watch-submit', txXdr, '--json']);
    const payload = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(payload.error).toContain('tx failed');
    expect(payload.resultCodes.transaction).toBe('tx_bad_seq');
    expect(process.exitCode).toBe(1);

    errorSpy.mockClear();
    process.exitCode = undefined;
    await watchSubmitCommand.parseAsync(['node', 'watch-submit', 'BAD_XDR']);
    expect(errorText(errorSpy)).toContain('Invalid transaction XDR');
    expect(process.exitCode).toBe(1);
  });

  it('auto fee-bumps on tx_insufficient_fee using the configured env secret', async () => {
    const txXdr = makeClassicTx(source.publicKey(), '1', { signer: source });
    const feeSecret = Keypair.random().secret();
    process.env.TEST_FEE_SECRET = feeSecret;
    state.submitMock
      .mockRejectedValueOnce({
        response: {
          status: 400,
          data: { extras: { result_codes: { transaction: 'tx_insufficient_fee' } } },
        },
      })
      .mockResolvedValueOnce({ hash: 'fee-bump-hash', ledger: 99, fee_charged: '500' });

    await watchSubmitCommand.parseAsync([
      'node',
      'watch-submit',
      txXdr,
      '--auto-fee-bump',
      '--max-fee',
      '1000',
      '--fee-source-env',
      'TEST_FEE_SECRET',
      '--json',
    ]);
    expect(state.submitMock).toHaveBeenCalledTimes(2);
    expect(state.submitMock.mock.calls[1][0]).toBeInstanceOf(FeeBumpTransaction);
    const payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.via).toBe('fee-bump');
    expect(payload.hash).toBe('fee-bump-hash');
    expect(payload.feeCharged).toBe('500');
    expect(payload.feeBump.feeSource).toBe(Keypair.fromSecret(feeSecret).publicKey());
    expect(payload.feeBump.maxFee).toBe('1000');

    logSpy.mockClear();
    state.submitMock
      .mockRejectedValueOnce({
        response: {
          status: 400,
          data: { extras: { result_codes: { transaction: 'tx_insufficient_fee' } } },
        },
      })
      .mockResolvedValueOnce({ hash: 'fee-bump-hash-2', ledger: 100, fee_charged: '600' });
    await watchSubmitCommand.parseAsync([
      'node',
      'watch-submit',
      txXdr,
      '--auto-fee-bump',
      '--max-fee',
      '1000',
      '--fee-source-env',
      'TEST_FEE_SECRET',
    ]);
    const human = logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(human).toContain('Fee Bump Hash: ');
    expect(human).toContain('Fee Bump Max Fee: 1000 stroops');
  });

  it('handles fee-bump validation, repeated insufficient fee, and getResultCodes errors', async () => {
    const txXdr = makeClassicTx(source.publicKey(), '1', { signer: source });
    const insufficient = {
      response: {
        status: 400,
        data: { extras: { result_codes: { transaction: 'tx_insufficient_fee' } } },
      },
    };

    // Missing max fee
    state.submitMock.mockRejectedValueOnce(insufficient);
    await watchSubmitCommand.parseAsync([
      'node',
      'watch-submit',
      txXdr,
      '--auto-fee-bump',
      '--json',
    ]);
    expect(errorText(errorSpy)).toContain('--max-fee is required');
    expect(process.exitCode).toBe(1);

    // Invalid max fee
    process.exitCode = undefined;
    errorSpy.mockClear();
    state.submitMock.mockRejectedValueOnce(insufficient);
    await watchSubmitCommand.parseAsync([
      'node',
      'watch-submit',
      txXdr,
      '--auto-fee-bump',
      '--max-fee',
      'abc',
    ]);
    expect(errorText(errorSpy)).toContain('positive integer in stroops');

    // Missing env
    process.exitCode = undefined;
    errorSpy.mockClear();
    state.submitMock.mockRejectedValueOnce(insufficient);
    await watchSubmitCommand.parseAsync([
      'node',
      'watch-submit',
      txXdr,
      '--auto-fee-bump',
      '--max-fee',
      '100',
      '--fee-source-env',
      'TEST_FEE_SECRET',
    ]);
    expect(errorText(errorSpy)).toContain('is not set');

    // Invalid env seed
    process.exitCode = undefined;
    errorSpy.mockClear();
    process.env.TEST_FEE_SECRET = 'not-a-seed';
    state.submitMock.mockRejectedValueOnce(insufficient);
    await watchSubmitCommand.parseAsync([
      'node',
      'watch-submit',
      txXdr,
      '--auto-fee-bump',
      '--max-fee',
      '100',
      '--fee-source-env',
      'TEST_FEE_SECRET',
    ]);
    expect(errorText(errorSpy)).toContain('does not contain a valid');

    // Repeated insufficient fee after fee bump
    process.exitCode = undefined;
    errorSpy.mockClear();
    process.env.TEST_FEE_SECRET = Keypair.random().secret();
    state.submitMock.mockRejectedValueOnce(insufficient).mockRejectedValueOnce(insufficient);
    await watchSubmitCommand.parseAsync([
      'node',
      'watch-submit',
      txXdr,
      '--auto-fee-bump',
      '--max-fee',
      '100',
      '--fee-source-env',
      'TEST_FEE_SECRET',
    ]);
    expect(errorText(errorSpy)).toContain('still rejected');

    // Fee-bumped transaction receives 504 and is recovered through the poll path
    process.exitCode = undefined;
    errorSpy.mockClear();
    state.submitMock
      .mockRejectedValueOnce(insufficient)
      .mockRejectedValueOnce({ response: { status: 504 } });
    state.transactionCallMock.mockResolvedValueOnce({
      ledger: 123,
      fee_charged: 777,
      successful: true,
    });
    await watchSubmitCommand.parseAsync([
      'node',
      'watch-submit',
      txXdr,
      '--auto-fee-bump',
      '--max-fee',
      '100',
      '--fee-source-env',
      'TEST_FEE_SECRET',
      '--poll-interval',
      '0',
      '--json',
    ]);
    const recovered = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(recovered.via).toBe('fee-bump');
    expect(recovered.recoveredFromTimeout).toBe(true);
    expect(recovered.feeBump.hash).toBeTruthy();

    // getResultCodes function throwing and insufficient fee by message text
    process.exitCode = undefined;
    errorSpy.mockClear();
    state.submitMock.mockReset();
    state.submitMock
      .mockRejectedValueOnce({
        getResultCodes: () => {
          throw new Error('no codes');
        },
        message: 'tx_insufficient_fee surfaced in message',
      })
      .mockResolvedValueOnce({ hash: 'recovered-via-message', ledger: 2 });
    await watchSubmitCommand.parseAsync([
      'node',
      'watch-submit',
      txXdr,
      '--auto-fee-bump',
      '--max-fee',
      '100',
      '--fee-source-env',
      'TEST_FEE_SECRET',
    ]);
    expect(state.submitMock).toHaveBeenCalledTimes(2);
    expect(process.exitCode).toBeUndefined();
  });

  it('rejects invalid options and enforces the mainnet guard', async () => {
    const txXdr = makeClassicTx(source.publicKey(), '1', { signer: source });
    await watchSubmitCommand.parseAsync(['node', 'watch-submit', txXdr, '--max-attempts', '0']);
    expect(errorText(errorSpy)).toContain('--max-attempts');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await watchSubmitCommand.parseAsync(['node', 'watch-submit', txXdr, '--poll-interval', '-1']);
    expect(errorText(errorSpy)).toContain('--poll-interval');

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.config = { network: 'mainnet' };
    state.submitMock.mockResolvedValueOnce({ hash: 'm', ledger: 1 });
    await watchSubmitCommand.parseAsync(['node', 'watch-submit', txXdr, '--json']);
    expect(state.submitMock).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Refusing to submit'));

    process.exitCode = undefined;
    errorSpy.mockClear();
    await watchSubmitCommand.parseAsync(['node', 'watch-submit', txXdr]);
    expect(errorSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n')).toContain(
      'Refusing to submit a transaction',
    );

    process.exitCode = undefined;
    errorSpy.mockClear();
    process.env.LOOM_CONFIRM_MAINNET = 'true';
    state.submitMock.mockResolvedValueOnce({ hash: 'mainnet-hash', ledger: 2 });
    await watchSubmitCommand.parseAsync(['node', 'watch-submit', txXdr]);
    expect(state.horizonUrl).toBe('https://horizon.stellar.org');
    expect(process.exitCode).toBeUndefined();
  });
});

describe('tx history', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let publicKey: string;
  let other: string;

  beforeEach(() => {
    vi.clearAllMocks();
    state.loadAccountMock.mockReset();
    state.submitMock.mockReset();
    state.transactionCallMock.mockReset();
    state.operationsForAccountMock.mockReset();
    state.transactionsForAccountMock.mockReset();
    state.simulateMock.mockReset();
    state.config = {};
    state.horizonUrl = '';
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    publicKey = Keypair.random().publicKey();
    other = Keypair.random().publicKey();
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('renders operation history tables with pagination cursor and filters', async () => {
    const records = [
      {
        id: '1',
        paging_token: '1',
        created_at: '2026-12-01T00:00:00Z',
        type: 'payment',
        asset_type: 'native',
        amount: '10.0',
        from: other,
        to: publicKey,
        transaction_hash: 'tx-1',
      },
      {
        id: '2',
        paging_token: '2',
        created_at: '2026-12-02T00:00:00Z',
        type: 'payment',
        asset_type: 'credit_alphanum4',
        asset_code: 'USDC',
        asset_issuer: 'GISSUER',
        amount: '5.0',
        from: publicKey,
        to: other,
        transaction_hash: 'tx-2',
      },
      {
        id: '3',
        paging_token: '3',
        created_at: '2026-12-03T00:00:00Z',
        type: 'invoke_host_function',
        source_account: publicKey,
        transaction_hash: 'tx-3',
      },
    ];
    const { builder, calls } = makeBuilder(records);
    state.operationsForAccountMock.mockReturnValueOnce(builder);

    await historyCommand.parseAsync([
      'node',
      'history',
      publicKey,
      '--limit',
      '3',
      '--cursor',
      'start',
      '--order',
      'asc',
    ]);

    expect(state.horizonUrl).toBe('https://horizon-testnet.stellar.org');
    expect(calls.order).toEqual(['asc']);
    expect(calls.cursor).toEqual(['start']);
    expect(calls.limit).toEqual([3]);
    const output = logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(output).toContain('2026-12-01T00:00:00Z');
    expect(output).toContain('payment');
    expect(output).toContain('XLM');
    expect(output).toContain('USDC');
    expect(output).toContain(other);
    expect(output).toContain('tx-3');
    expect(output).toContain('Next cursor: 3');
  });

  it('filters by type, asset, and since, and fetches extra pages as needed', async () => {
    const page1 = makeBuilder([
      {
        id: 'p1',
        paging_token: 'p1',
        created_at: '2026-11-01T00:00:00Z',
        type: 'payment',
        asset_type: 'native',
        amount: '1',
        from: publicKey,
        to: other,
        transaction_hash: 'old',
      },
      {
        id: 'p1b',
        paging_token: 'p1b',
        created_at: '2026-12-01T00:00:00Z',
        type: 'create_account',
        from: publicKey,
        to: other,
        transaction_hash: 'wrong-type',
      },
    ]);
    const page2 = makeBuilder([
      {
        id: 'p2',
        paging_token: 'p2',
        created_at: '2026-12-10T00:00:00Z',
        type: 'payment',
        asset_type: 'credit_alphanum4',
        asset_code: 'USDC',
        asset_issuer: 'GISSUER',
        amount: '2',
        from: publicKey,
        to: other,
        transaction_hash: 'match-1',
      },
      {
        id: 'p3',
        paging_token: 'p3',
        created_at: '2026-12-11T00:00:00Z',
        type: 'payment',
        asset_type: 'credit_alphanum4',
        asset_code: 'USDC',
        asset_issuer: 'GISSUER',
        amount: '3',
        from: other,
        to: publicKey,
        transaction_hash: 'match-2',
      },
    ]);
    state.operationsForAccountMock
      .mockReturnValueOnce(page1.builder)
      .mockReturnValueOnce(page2.builder);

    await historyCommand.parseAsync([
      'node',
      'history',
      publicKey,
      '--limit',
      '2',
      '--type',
      'payment',
      '--asset',
      'usdc:GISSuer',
      '--since',
      '2026-12-01T00:00:00Z',
      '--json',
    ]);

    const payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.records).toHaveLength(2);
    expect(payload.records[0].txHash).toBe('match-1');
    expect(payload.records[1].counterparty).toBe(other);
    expect(payload.nextCursor).toBe('p3');
    expect(page2.calls.cursor).toEqual(['p1b']);

    // Native XLM and source-asset matching also work.
    logSpy.mockClear();
    state.operationsForAccountMock.mockReturnValueOnce(
      makeBuilder([
        {
          id: 'n1',
          paging_token: 'n1',
          created_at: '2026-12-10T00:00:00Z',
          type: 'path_payment_strict_send',
          asset_type: 'native',
          amount: '7',
          from: publicKey,
          to: other,
          transaction_hash: 'native-tx',
        },
        {
          id: 'n2',
          paging_token: 'n2',
          created_at: '2026-12-10T00:00:00Z',
          type: 'payment',
          source_asset_code: 'SRC',
          source_asset_issuer: 'GSRC',
          amount: '9',
          from: other,
          to: publicKey,
          transaction_hash: 'src-tx',
        },
      ]).builder,
    );
    await historyCommand.parseAsync(['node', 'history', publicKey, '--asset', 'XLM', '--json']);
    let filtered = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(filtered.records).toHaveLength(1);
    expect(filtered.records[0].txHash).toBe('native-tx');

    filtered = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(filtered.records[0].asset).toBe('XLM');
  });

  it('exports RFC-4180 CSV and valid JSON including escaping, and handles empty histories', async () => {
    const records = [
      {
        id: '1',
        paging_token: '1',
        created_at: '2026-12-01T00:00:00Z',
        type: 'payment',
        asset_type: 'credit_alphanum4',
        asset_code: 'USDC',
        amount: '2',
        from: publicKey,
        to: 'dest, "quoted"',
        transaction_hash: 'hash-1',
      },
    ];
    state.operationsForAccountMock.mockReturnValue(makeBuilder(records).builder);
    await historyCommand.parseAsync(['node', 'history', publicKey, '--csv']);
    const csv = String(logSpy.mock.calls.at(-1)?.[0]);
    expect(csv.split('\n')[0]).toBe('date,type,asset,amount,counterparty,tx_hash');
    expect(csv).toContain('"dest, ""quoted"""');

    logSpy.mockClear();
    state.operationsForAccountMock.mockReturnValue(makeBuilder([]).builder);
    await historyCommand.parseAsync(['node', 'history', publicKey]);
    expect(String(logSpy.mock.calls.at(-1)?.[0])).toContain('No operations found');

    state.transactionsForAccountMock.mockReturnValue(makeBuilder([]).builder);
    await historyCommand.parseAsync(['node', 'history', publicKey, '--mode', 'tx']);
    expect(String(logSpy.mock.calls.at(-1)?.[0])).toContain('No transactions found');

    logSpy.mockClear();
    state.operationsForAccountMock.mockReturnValue(makeBuilder(records).builder);
    await historyCommand.parseAsync(['node', 'history', publicKey, '--json', '--csv']);
    const jsonPayload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(jsonPayload.records).toHaveLength(1);
  });

  it('supports transaction mode and records with minimal fields', async () => {
    const records = [
      {
        id: 'tx-id',
        paging_token: 'cursor-1',
        created_at: '2026-12-05T00:00:00Z',
        hash: 'abc123',
      },
    ];
    const { builder } = makeBuilder(records);
    state.transactionsForAccountMock.mockReturnValueOnce(builder);
    await historyCommand.parseAsync([
      'node',
      'history',
      publicKey,
      '--mode',
      'tx',
      '--type',
      'transaction',
      '--json',
    ]);
    const payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.mode).toBe('tx');
    expect(payload.records[0]).toMatchObject({
      type: 'transaction',
      txHash: 'abc123',
      asset: '',
      amount: '',
      counterparty: '',
    });

    // Record without created_at/type/basic fields falls back safely.
    state.transactionsForAccountMock.mockReturnValueOnce(
      makeBuilder([{ paging_token: 'c2' }]).builder,
    );
    await historyCommand.parseAsync(['node', 'history', publicKey, '--mode', 'tx', '--json']);
    const minimal = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(minimal.records[0]).toEqual({
      date: '',
      type: 'transaction',
      asset: '',
      amount: '',
      counterparty: '',
      txHash: '',
    });
  });

  it('handles --all, max-items, repeated cursors, and missing builder methods', async () => {
    const page1 = makeBuilder([
      {
        id: '1',
        paging_token: 'same',
        created_at: '2026-12-01T00:00:00Z',
        type: 'payment',
        from: publicKey,
        to: other,
        transaction_hash: 'a',
      },
    ]);
    state.operationsForAccountMock
      .mockReturnValueOnce(
        makeBuilder([
          {
            id: '1',
            paging_token: 'dup',
            created_at: '2026-12-01T00:00:00Z',
            type: 'payment',
            from: publicKey,
            to: other,
            transaction_hash: 'a',
          },
        ]).builder,
      )
      .mockReturnValueOnce(
        makeBuilder([
          {
            id: '2',
            paging_token: 'dup',
            created_at: '2026-12-01T00:00:00Z',
            type: 'payment',
            from: publicKey,
            to: other,
            transaction_hash: 'b',
          },
        ]).builder,
      );
    await historyCommand.parseAsync([
      'node',
      'history',
      publicKey,
      '--all',
      '--limit',
      '1',
      '--max-items',
      '5',
      '--json',
    ]);
    let payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.pagination.stopReason).toBe('repeated-cursor');
    expect(page1.calls.limit).toEqual([]);

    // max-items stop
    logSpy.mockClear();
    state.operationsForAccountMock
      .mockReturnValueOnce(
        makeBuilder([
          {
            id: '1',
            paging_token: 'c1',
            created_at: '2026-12-01T00:00:00Z',
            type: 'payment',
            from: publicKey,
            to: other,
            transaction_hash: 'a',
          },
        ]).builder,
      )
      .mockReturnValueOnce(
        makeBuilder([
          {
            id: '2',
            paging_token: 'c2',
            created_at: '2026-12-01T00:00:00Z',
            type: 'payment',
            from: publicKey,
            to: other,
            transaction_hash: 'b',
          },
        ]).builder,
      );
    await historyCommand.parseAsync([
      'node',
      'history',
      publicKey,
      '--all',
      '--limit',
      '1',
      '--max-items',
      '2',
      '--json',
    ]);
    payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.records).toHaveLength(2);
    expect(payload.pagination.stopReason).toBe('max-items');

    // Non-record page and builder without helper methods
    logSpy.mockClear();
    state.operationsForAccountMock.mockReturnValueOnce({
      call: vi.fn().mockResolvedValue({
        records: [
          {
            id: 'plain',
            paging_token: 'plain',
            created_at: '2026-12-01T00:00:00Z',
            type: 'payment',
            from: publicKey,
            to: other,
            transaction_hash: 'plain',
          },
        ],
      }),
    });
    await historyCommand.parseAsync(['node', 'history', publicKey, '--json']);
    payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.records).toHaveLength(1);

    // Raw array response
    state.operationsForAccountMock.mockReturnValueOnce({
      call: vi.fn().mockResolvedValue([
        {
          id: 'arr',
          created_at: '2026-12-01T00:00:00Z',
          type: 'payment',
          from: publicKey,
          to: other,
          transaction_hash: 'arr',
        },
      ]),
    });
    await historyCommand.parseAsync(['node', 'history', publicKey, '--json']);
    payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.records[0].txHash).toBe('arr');
  });

  it('reports validation and query errors', async () => {
    await historyCommand.parseAsync(['node', 'history', 'BAD_KEY']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid Stellar public key'));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await historyCommand.parseAsync(['node', 'history', publicKey, '--limit', '0']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('--limit'));

    process.exitCode = undefined;
    errorSpy.mockClear();
    await historyCommand.parseAsync(['node', 'history', publicKey, '--limit', '500']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('cannot exceed 200'));

    process.exitCode = undefined;
    errorSpy.mockClear();
    await historyCommand.parseAsync(['node', 'history', publicKey, '--order', 'sideways']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('--order must be'));

    process.exitCode = undefined;
    errorSpy.mockClear();
    await historyCommand.parseAsync(['node', 'history', publicKey, '--mode', 'bad']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('--mode must be'));

    process.exitCode = undefined;
    errorSpy.mockClear();
    await historyCommand.parseAsync(['node', 'history', publicKey, '--since', 'not-a-date']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid --since'));

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.operationsForAccountMock.mockReturnValueOnce({});
    await historyCommand.parseAsync(['node', 'history', publicKey]);
    expect(errorText(errorSpy)).toContain('does not expose call');

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.operationsForAccountMock.mockReturnValueOnce({
      call: vi.fn().mockRejectedValue(new Error('Horizon down')),
    });
    await historyCommand.parseAsync(['node', 'history', publicKey, '--json']);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0])).error).toContain('Horizon down');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.config = { network: 'futurenet' };
    state.operationsForAccountMock.mockReturnValueOnce(makeBuilder([]).builder);
    await historyCommand.parseAsync(['node', 'history', publicKey, '-n', 'testnet']);
    expect(state.horizonUrl).toBe('https://horizon-testnet.stellar.org');
  });
});

describe('tx clawback', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let issuer: Keypair;
  let holder: Keypair;
  let assetSpec: string;

  beforeEach(() => {
    vi.clearAllMocks();
    state.loadAccountMock.mockReset();
    state.submitMock.mockReset();
    state.transactionCallMock.mockReset();
    state.operationsForAccountMock.mockReset();
    state.transactionsForAccountMock.mockReset();
    state.simulateMock.mockReset();
    state.config = {};
    state.horizonUrl = '';
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    issuer = Keypair.random();
    holder = Keypair.random();
    assetSpec = `USDC:${issuer.publicKey()}`;
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('builds an offline unsigned clawback envelope and prints table and JSON audit summaries', async () => {
    await clawbackCommand.parseAsync([
      'node',
      'clawback',
      '--from',
      holder.publicKey(),
      '--asset',
      assetSpec,
      '--amount',
      '12.5',
      '--offline',
    ]);
    const tableOutput = logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(tableOutput).toContain('clawback');
    expect(tableOutput).toContain('skipped (--offline)');
    const printedXdr = tableOutput.match(/[A-Za-z0-9+/=]{60,}/)?.[0] ?? '';
    const parsedEnvelope = TransactionBuilder.fromXDR(printedXdr, PASS);
    expect(parsedEnvelope.operations[0].type).toBe('clawback');

    logSpy.mockClear();
    await clawbackCommand.parseAsync([
      'node',
      'clawback',
      '--from',
      holder.publicKey(),
      '--asset',
      assetSpec,
      '--amount',
      '12.5',
      '--offline',
      '--json',
      '--sequence',
      '9',
    ]);
    const payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload).toMatchObject({
      network: 'testnet',
      type: 'clawback',
      source: issuer.publicKey(),
      sequence: '10',
      asset: assetSpec,
      from: holder.publicKey(),
      amount: '12.5',
      preflight: { mode: 'offline' },
    });
    const parsed = TransactionBuilder.fromXDR(payload.xdr, PASS);
    expect('sequence' in parsed ? parsed.sequence : parsed.innerTransaction.sequence).toBe('10');
  });

  it('builds an offline claimable-balance clawback envelope', async () => {
    const balanceId = `00000000${'a'.repeat(64)}`;
    await clawbackCommand.parseAsync([
      'node',
      'clawback',
      '--balance-id',
      balanceId,
      '--source',
      issuer.publicKey(),
      '--offline',
      '--json',
    ]);
    const payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.type).toBe('clawbackClaimableBalance');
    expect(payload.balanceId).toBe(balanceId);
    expect(payload.sequence).toBe('1');
    const parsed = TransactionBuilder.fromXDR(payload.xdr, PASS);
    expect(parsed.operations[0].type).toBe('clawbackClaimableBalance');
  });

  it('preflights asset clawback online and supports custom sources and explicit sequences', async () => {
    const customSource = Keypair.random();
    state.loadAccountMock.mockImplementation(async (accountId: string) => {
      if (accountId === issuer.publicKey()) {
        return { sequence: '5', flags: { auth_clawback_enabled: true } };
      }
      if (accountId === holder.publicKey()) {
        return {
          flags: {},
          balances: [
            {
              asset_code: 'USDC',
              asset_issuer: issuer.publicKey(),
              is_clawback_enabled: true,
            },
          ],
        };
      }
      return { sequence: '20', flags: {} };
    });

    await clawbackCommand.parseAsync([
      'node',
      'clawback',
      '--from',
      holder.publicKey(),
      '--asset',
      assetSpec,
      '--amount',
      '1',
      '--json',
    ]);
    let payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.source).toBe(issuer.publicKey());
    expect(payload.sequence).toBe('6');
    expect(payload.preflight).toEqual({
      mode: 'online',
      issuerClawbackEnabled: true,
      trustlineClawbackEnabled: true,
    });

    logSpy.mockClear();
    state.loadAccountMock.mockClear();
    await clawbackCommand.parseAsync([
      'node',
      'clawback',
      '--from',
      holder.publicKey(),
      '--asset',
      assetSpec,
      '--amount',
      '1',
      '--source',
      customSource.publicKey(),
      '--json',
    ]);
    payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.source).toBe(customSource.publicKey());
    expect(payload.sequence).toBe('21');

    logSpy.mockClear();
    state.loadAccountMock.mockClear();
    await clawbackCommand.parseAsync([
      'node',
      'clawback',
      '--from',
      holder.publicKey(),
      '--asset',
      assetSpec,
      '--amount',
      '1',
      '--sequence',
      '99',
      '--json',
    ]);
    payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.sequence).toBe('100');
    expect(state.loadAccountMock).toHaveBeenCalledWith(issuer.publicKey());
    expect(state.loadAccountMock).toHaveBeenCalledWith(holder.publicKey());
  });

  it('preflights claimable-balance clawback online', async () => {
    const balanceId = `00000000${'b'.repeat(64)}`;
    state.loadAccountMock.mockResolvedValueOnce({
      sequence: '7',
      flags: { auth_clawback_enabled: true },
    });
    await clawbackCommand.parseAsync([
      'node',
      'clawback',
      '--balance-id',
      balanceId,
      '--source',
      issuer.publicKey(),
      '--json',
    ]);
    const payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.sequence).toBe('8');
    expect(payload.preflight).toEqual({ mode: 'online', issuerClawbackEnabled: true });
  });

  it('aborts online preflight when issuer, trustline, or sequence checks fail', async () => {
    const balanceId = `00000000${'c'.repeat(64)}`;
    state.loadAccountMock.mockResolvedValueOnce({
      sequence: '1',
      flags: { auth_clawback_enabled: false },
    });
    await clawbackCommand.parseAsync([
      'node',
      'clawback',
      '--from',
      holder.publicKey(),
      '--asset',
      assetSpec,
      '--amount',
      '1',
      '--json',
    ]);
    expect(JSON.parse(String(errorSpy.mock.calls.at(-1)?.[0])).error).toContain(
      'does not have auth_clawback_enabled',
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.loadAccountMock
      .mockResolvedValueOnce({ sequence: '1', flags: { auth_clawback_enabled: true } })
      .mockResolvedValueOnce({ flags: {}, balances: [] });
    await clawbackCommand.parseAsync([
      'node',
      'clawback',
      '--from',
      holder.publicKey(),
      '--asset',
      assetSpec,
      '--amount',
      '1',
    ]);
    expect(errorText(errorSpy)).toContain('was not found');

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.loadAccountMock
      .mockResolvedValueOnce({ sequence: '1', flags: { auth_clawback_enabled: true } })
      .mockResolvedValueOnce({
        flags: {},
        balances: [
          {
            asset_code: 'USDC',
            asset_issuer: issuer.publicKey(),
            is_clawback_enabled: false,
          },
        ],
      });
    await clawbackCommand.parseAsync([
      'node',
      'clawback',
      '--from',
      holder.publicKey(),
      '--asset',
      assetSpec,
      '--amount',
      '1',
    ]);
    expect(errorText(errorSpy)).toContain('is_clawback_enabled');

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.loadAccountMock.mockResolvedValueOnce({
      sequence: '1',
      flags: { auth_clawback_enabled: false },
    });
    await clawbackCommand.parseAsync([
      'node',
      'clawback',
      '--balance-id',
      balanceId,
      '--source',
      issuer.publicKey(),
    ]);
    expect(errorText(errorSpy)).toContain('auth_clawback_enabled');

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.loadAccountMock.mockResolvedValueOnce({ flags: { auth_clawback_enabled: true } });
    await clawbackCommand.parseAsync([
      'node',
      'clawback',
      '--balance-id',
      balanceId,
      '--source',
      issuer.publicKey(),
    ]);
    expect(errorText(errorSpy)).toContain('Unable to determine sequence');

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.loadAccountMock
      .mockResolvedValueOnce({ sequence: '1', flags: { auth_clawback_enabled: true } })
      .mockResolvedValueOnce({
        flags: {},
        balances: [
          {
            asset_code: 'USDC',
            asset_issuer: issuer.publicKey(),
            is_clawback_enabled: true,
          },
        ],
      });
    await clawbackCommand.parseAsync([
      'node',
      'clawback',
      '--from',
      holder.publicKey(),
      '--asset',
      assetSpec,
      '--amount',
      '1',
      '--json',
    ]);
    expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0])).sequence).toBe('2');

    process.exitCode = undefined;
    errorSpy.mockClear();
    state.loadAccountMock.mockRejectedValueOnce(new Error('Horizon exploded'));
    await clawbackCommand.parseAsync([
      'node',
      'clawback',
      '--balance-id',
      balanceId,
      '--source',
      issuer.publicKey(),
    ]);
    expect(errorSpy).toHaveBeenCalledWith('❌ Error:', 'Horizon exploded');
    expect(process.exitCode).toBe(1);
  });

  it('rejects invalid argument combinations, native XLM, invalid amounts, keys, and IDs', async () => {
    const cases: string[][] = [
      ['--balance-id', `00000000${'a'.repeat(64)}`, '--from', holder.publicKey()],
      [],
      ['--balance-id', 'deadbeef', '--source', issuer.publicKey()],
      ['--from', holder.publicKey(), '--asset', assetSpec],
      ['--from', 'BAD_FROM', '--asset', assetSpec, '--amount', '1'],
      ['--from', holder.publicKey(), '--asset', 'BAD_ASSET', '--amount', '1'],
      ['--from', holder.publicKey(), '--asset', 'XLM', '--amount', '1'],
      ['--from', holder.publicKey(), '--asset', assetSpec, '--amount', '-1'],
      ['--from', holder.publicKey(), '--asset', assetSpec, '--amount', '0'],
      [
        '--from',
        holder.publicKey(),
        '--asset',
        assetSpec,
        '--amount',
        '1',
        '--source',
        'BAD_SOURCE',
      ],
      [
        '--from',
        holder.publicKey(),
        '--asset',
        assetSpec,
        '--amount',
        '1',
        '--source',
        issuer.publicKey(),
        '--sequence',
        'abc',
      ],
      ['--balance-id', `00000000${'a'.repeat(64)}`],
    ];
    for (const args of cases) {
      process.exitCode = undefined;
      errorSpy.mockClear();
      await clawbackCommand.parseAsync(['node', 'clawback', ...args]);
      expect(errorSpy).toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    }

    // JSON-form error reporting
    process.exitCode = undefined;
    errorSpy.mockClear();
    await clawbackCommand.parseAsync(['node', 'clawback', '--json']);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0])).error).toContain('Provide either');
  });
});
