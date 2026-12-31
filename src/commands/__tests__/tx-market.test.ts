import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  type Transaction,
} from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  horizonUrl: '',
  accountCallMock: vi.fn(),
  offersCallMock: vi.fn(),
  poolCallMock: vi.fn(),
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
    accounts() {
      return {
        accountId: (id: string) => ({ call: () => state.accountCallMock(id) }),
      };
    }
    offers() {
      return {
        forAccount: (id: string) => ({ call: () => state.offersCallMock(id) }),
      };
    }
    liquidityPools() {
      return {
        liquidityPoolId: (id: string) => ({ call: () => state.poolCallMock(id) }),
      };
    }
  }
  return {
    ...actual,
    Horizon: { ...actual.Horizon, Server: MockHorizonServer },
  };
});

import {
  multisigCollectCommand,
  offerCommand,
  poolDepositCommand,
  poolWithdrawCommand,
  preflightCommand,
} from '../tx-market.js';

const PASS = Networks.TESTNET;
const ISSUER = Keypair.random().publicKey();
const USDC = `USDC:${ISSUER}`;

function makeTx(
  source: string,
  sequence: string,
  options?: {
    destination?: string;
    asset?: Asset;
    amount?: string;
    minTime?: number;
    maxTime?: number;
  },
): string {
  const accountSequence = (BigInt(sequence) - 1n).toString();
  let builder = new TransactionBuilder(new Account(source, accountSequence), {
    fee: '100',
    networkPassphrase: PASS,
  }).addOperation(
    Operation.payment({
      destination: options?.destination ?? Keypair.random().publicKey(),
      asset: options?.asset ?? Asset.native(),
      amount: options?.amount ?? '1',
    }),
  );
  builder =
    options?.minTime !== undefined || options?.maxTime !== undefined
      ? builder.setTimebounds(options.minTime ?? 0, options.maxTime ?? 0)
      : builder.setTimeout(180);
  return builder.build().toXDR();
}

function signedEnvelopes(xdr: string, signers: Keypair[]): string[] {
  return signers.map((signer) => {
    const tx = TransactionBuilder.fromXDR(xdr, PASS);
    tx.sign(signer);
    return tx.toXDR();
  });
}

function subcommand(parent: typeof offerCommand, name: string) {
  const command = parent.commands.find((c) => c.name() === name);
  if (!command) throw new Error(`Missing subcommand ${name}`);
  return command;
}

describe('tx preflight', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    state.accountCallMock.mockReset();
    state.config = {};
    state.horizonUrl = '';
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('reports a passing classic transaction as JSON', async () => {
    const source = Keypair.random().publicKey();
    const destination = Keypair.random().publicKey();
    const xdr = makeTx(source, '11', { destination, asset: new Asset('USDC', ISSUER) });
    state.accountCallMock.mockImplementation((id: string) =>
      Promise.resolve(
        id === source
          ? { sequence: '10', balances: [{ asset_type: 'native', balance: '100' }] }
          : {
              balances: [
                { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: ISSUER },
              ],
            },
      ),
    );

    await preflightCommand.parseAsync(['node', 'preflight', xdr, '--json']);

    const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(payload.passed).toBe(true);
    expect(payload.checks.map((c: { check: string }) => c.check)).toEqual([
      'source account exists',
      'sequence number',
      'timebounds',
      'destination exists',
      'destination trustline',
      'XLM balance sufficient',
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it('renders a human-readable passing report for a fee-bump transaction', async () => {
    const source = Keypair.random().publicKey();
    const destination = Keypair.random().publicKey();
    const inner = TransactionBuilder.fromXDR(
      makeTx(source, '11', { destination }),
      PASS,
    ) as import('@stellar/stellar-sdk').Transaction;
    const feeBump = TransactionBuilder.buildFeeBumpTransaction(
      Keypair.random(),
      '1000',
      inner,
      PASS,
    );
    state.accountCallMock.mockImplementation((id: string) =>
      Promise.resolve(
        id === source
          ? { sequence: '10', balances: [{ asset_type: 'native', balance: '100' }] }
          : { balances: [] },
      ),
    );

    await preflightCommand.parseAsync(['node', 'preflight', feeBump.toXDR()]);

    const output = logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
    expect(output).toContain('PASS');
    expect(output).toContain('All preflight checks passed.');
  });

  it('reports every failed check when accounts are missing and timebounds expired', async () => {
    const source = Keypair.random().publicKey();
    const destination = Keypair.random().publicKey();
    const xdr = makeTx(source, '11', {
      destination,
      asset: new Asset('USDC', ISSUER),
      minTime: 1,
      maxTime: 2,
    });
    state.accountCallMock.mockRejectedValue(new Error('not found'));

    await preflightCommand.parseAsync(['node', 'preflight', xdr, '--json']);

    const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(payload.passed).toBe(false);
    const failed = payload.checks
      .filter((c: { passed: boolean }) => !c.passed)
      .map((c: { check: string }) => c.check);
    expect(failed).toEqual([
      'source account exists',
      'sequence number',
      'timebounds',
      'destination exists',
      'XLM balance sufficient',
    ]);
    expect(process.exitCode).toBe(1);
  });

  it('reports not-yet-valid timebounds, missing trustlines, and low balances', async () => {
    const source = Keypair.random().publicKey();
    const destination = Keypair.random().publicKey();
    const now = Math.floor(Date.now() / 1000);
    const xdr = makeTx(source, '11', {
      destination,
      asset: new Asset('USDC', ISSUER),
      amount: '50',
      minTime: now + 10000,
      maxTime: now + 20000,
    });
    state.accountCallMock.mockImplementation((id: string) =>
      Promise.resolve(
        id === source
          ? { sequence: '11', balances: [{ asset_type: 'native', balance: '1' }] }
          : { balances: [] },
      ),
    );

    await preflightCommand.parseAsync(['node', 'preflight', xdr, '--json']);

    const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(payload.passed).toBe(false);
    expect(
      payload.checks.find((c: { check: string }) => c.check === 'sequence number').detail,
    ).toContain('tx_bad_seq');
    expect(
      payload.checks.find((c: { check: string }) => c.check === 'timebounds').detail,
    ).toContain('not yet valid');
    expect(
      payload.checks.find((c: { check: string }) => c.check === 'destination trustline').detail,
    ).toContain('Missing trustline');
    expect(
      payload.checks.find((c: { check: string }) => c.check === 'XLM balance sufficient').passed,
    ).toBe(false);
  });

  it('accepts explicit valid timebounds', async () => {
    const source = Keypair.random().publicKey();
    const destination = Keypair.random().publicKey();
    const now = Math.floor(Date.now() / 1000);
    const xdr = makeTx(source, '11', { destination, minTime: 1, maxTime: now + 1000 });
    state.accountCallMock.mockImplementation((id: string) =>
      Promise.resolve(
        id === source
          ? { sequence: '10', balances: [{ asset_type: 'native', balance: '100' }] }
          : { balances: [] },
      ),
    );

    await preflightCommand.parseAsync(['node', 'preflight', xdr, '--json']);

    const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(payload.passed).toBe(true);
    expect(
      payload.checks.find((c: { check: string }) => c.check === 'timebounds').detail,
    ).toContain('valid (min 1, max');
  });

  it('reports invalid transaction XDR', async () => {
    await preflightCommand.parseAsync(['node', 'preflight', 'not-xdr', '--json']);

    const payload = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(payload.error).toBeTruthy();
    expect(process.exitCode).toBe(1);
  });
});

describe('tx offer', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let tempDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    state.accountCallMock.mockReset();
    state.offersCallMock.mockReset();
    state.poolCallMock.mockReset();
    state.config = {};
    process.exitCode = undefined;
    state.accountCallMock.mockResolvedValue({ sequence: '41' });
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    tempDir = await mkdtemp(join(tmpdir(), 'loom-offer-'));
  });

  afterEach(async () => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('lists offers in JSON, array, and empty-record shapes', async () => {
    const source = Keypair.random().publicKey();
    const offer = {
      id: '7',
      selling: { asset_type: 'native' },
      buying: { asset_type: 'credit_alphanum4', asset_code: 'USDC' },
      amount: '10',
      price: '2',
    };
    state.offersCallMock.mockResolvedValueOnce({ records: [offer] });

    const list = subcommand(offerCommand, 'list');
    await list.parseAsync(['node', 'list', source, '--json']);
    const json = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(json).toEqual([
      {
        id: '7',
        selling: { asset_type: 'native' },
        buying: { asset_type: 'credit_alphanum4', asset_code: 'USDC' },
        amount: '10',
        price: '2',
      },
    ]);

    logSpy.mockClear();
    state.offersCallMock.mockResolvedValueOnce([offer]);
    await list.parseAsync(['node', 'list', source]);
    expect(logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')).toContain('XLM');

    logSpy.mockClear();
    state.offersCallMock.mockResolvedValueOnce({ records: [] });
    await list.parseAsync(['node', 'list', source]);
    expect(logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')).toContain(
      'No open offers.',
    );
  });

  it('rejects invalid public keys in list mode and reports fetch errors', async () => {
    const list = subcommand(offerCommand, 'list');
    await list.parseAsync(['node', 'list', 'bad-key']);
    expect(errorSpy.mock.calls[0][0]).toContain('Invalid Stellar public key');

    errorSpy.mockClear();
    process.exitCode = undefined;
    await list.parseAsync(['node', 'list', 'bad-key', '--json']);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0])).error).toContain('Invalid Stellar');

    errorSpy.mockClear();
    process.exitCode = undefined;
    const source = Keypair.random().publicKey();
    state.offersCallMock.mockRejectedValue(new Error('horizon down'));
    await list.parseAsync(['node', 'list', source, '--json']);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0])).error).toContain('horizon down');

    errorSpy.mockClear();
    process.exitCode = undefined;
    state.offersCallMock.mockRejectedValue(new Error('horizon down'));
    await list.parseAsync(['node', 'list', source]);
    expect(errorSpy.mock.calls.flat().join(' ')).toContain('horizon down');
    expect(process.exitCode).toBe(1);
  });

  it('builds a manage sell offer with aliases, memo, and JSON output', async () => {
    const source = Keypair.random().publicKey();
    const sell = subcommand(offerCommand, 'sell');

    await sell.parseAsync([
      'node',
      'sell',
      source,
      '--sell',
      'XLM',
      '--buy',
      USDC,
      '--sell-amount',
      '10',
      '--price',
      '2',
      '--offer-id',
      '5',
      '--fee',
      '200',
      '--timeout',
      '60',
      '--memo',
      'hello',
      '--json',
    ]);

    const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(payload.source).toBe(source);
    expect(payload.offerId).toBe(5);
    expect(payload.network).toBe('testnet');
    const tx = TransactionBuilder.fromXDR(payload.xdr, PASS) as Transaction;
    expect(tx.sequence).toBe('42');
    expect(tx.fee).toBe('200');
    expect(Buffer.from(tx.memo?.value ?? []).toString('utf8')).toBe('hello');
    const op = tx.operations[0] as { type: string; offerId: string };
    expect(op.type).toBe('manageSellOffer');
    expect(op.offerId).toBe('5');
  });

  it('builds a manage sell offer using --source and plain output, and validates inputs', async () => {
    const source = Keypair.random().publicKey();
    const sell = subcommand(offerCommand, 'sell');
    await sell.parseAsync(['node', 'sell', 'bad-key']);
    expect(errorSpy.mock.calls.flat().join(' ')).toContain('valid source public key');
    errorSpy.mockClear();
    process.exitCode = undefined;
    await sell.parseAsync([
      'node',
      'sell',
      '--source',
      source,
      '--selling',
      'XLM',
      '--buying',
      USDC,
      '--amount',
      '3',
      '--price',
      '1.5',
    ]);
    const xdr = String(logSpy.mock.calls[0][0]);
    expect(TransactionBuilder.fromXDR(xdr, PASS).operations[0].type).toBe('manageSellOffer');

    for (const args of [
      ['node', 'sell', '--source', 'bad-key', '--json'],
      ['node', 'sell', '--source', source, '--json'],
      ['node', 'sell', '--source', source, '--selling', 'XLM', '--buying', 'XLM', '--json'],
      ['node', 'sell', '--source', source, '--selling', 'XLM', '--buying', USDC, '--json'],
      [
        'node',
        'sell',
        '--source',
        source,
        '--selling',
        'XLM',
        '--buying',
        USDC,
        '--amount',
        '1',
        '--price',
        '0',
        '--json',
      ],
      [
        'node',
        'sell',
        '--source',
        source,
        '--selling',
        'XLM',
        '--buying',
        USDC,
        '--amount',
        '1',
        '--price',
        '1',
        '--offerId',
        '-1',
        '--json',
      ],
    ]) {
      errorSpy.mockClear();
      process.exitCode = undefined;
      await sell.parseAsync(args);
      expect(errorSpy).toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    }
  });

  it('builds a manage buy offer and validates amount', async () => {
    const source = Keypair.random().publicKey();
    const buy = subcommand(offerCommand, 'buy');

    await buy.parseAsync([
      'node',
      'buy',
      source,
      '--selling',
      USDC,
      '--buying',
      'XLM',
      '--buy-amount',
      '4',
      '--price',
      '3',
      '--offerId',
      '9',
      '--json',
    ]);
    const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(payload.offerId).toBe(9);
    const tx = TransactionBuilder.fromXDR(payload.xdr, PASS);
    expect(tx.operations[0].type).toBe('manageBuyOffer');

    errorSpy.mockClear();
    process.exitCode = undefined;
    await buy.parseAsync(['node', 'buy', 'bad-key', '--json']);
    expect(errorSpy.mock.calls.flat().join(' ')).toContain('valid source public key');

    const validBase = [
      'node',
      'buy',
      source,
      '--selling',
      'XLM',
      '--buying',
      USDC,
      '--price',
      '1',
      '--json',
    ];
    errorSpy.mockClear();
    process.exitCode = undefined;
    await buy.parseAsync(validBase);
    expect(errorSpy).toHaveBeenCalled();

    errorSpy.mockClear();
    process.exitCode = undefined;
    await buy.parseAsync([...validBase, '--amount', '-1']);
    expect(errorSpy.mock.calls.flat().join(' ')).toContain('non-negative');
  });

  it('cancels offers from explicit assets or by looking up the offer', async () => {
    const source = Keypair.random().publicKey();
    const cancel = subcommand(offerCommand, 'cancel');

    await cancel.parseAsync([
      'node',
      'cancel',
      '12',
      source,
      '--selling',
      'XLM',
      '--buying',
      USDC,
      '--json',
    ]);
    const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(payload.offerId).toBe('12');
    expect(TransactionBuilder.fromXDR(payload.xdr, PASS).operations[0].type).toBe(
      'manageSellOffer',
    );

    logSpy.mockClear();
    state.offersCallMock.mockResolvedValueOnce({
      records: [
        {
          id: '12',
          selling: { asset_type: 'native' },
          buying: {
            asset_type: 'credit_alphanum4',
            asset_code: 'USDC',
            asset_issuer: ISSUER,
          },
        },
      ],
    });
    await cancel.parseAsync(['node', 'cancel', '12', '--source', source]);
    expect(
      TransactionBuilder.fromXDR(String(logSpy.mock.calls[0][0]), PASS).operations[0].type,
    ).toBe('manageSellOffer');

    logSpy.mockClear();
    state.offersCallMock.mockResolvedValueOnce({
      records: [
        {
          id: '99',
          selling: { asset_type: 'native' },
          buying: {
            asset_type: 'credit_alphanum4',
            asset_code: 'USDC',
            asset_issuer: ISSUER,
          },
        },
      ],
    });
    await cancel.parseAsync(['node', 'cancel', '99', source, '--json']);
    expect(JSON.parse(String(logSpy.mock.calls[0][0])).offerId).toBe('99');

    for (const args of [
      ['node', 'cancel', '12', 'bad-key', '--json'],
      ['node', 'cancel', '12', source, '--selling', 'XLM', '--json'],
    ]) {
      errorSpy.mockClear();
      process.exitCode = undefined;
      state.offersCallMock.mockResolvedValueOnce({ records: [] });
      await cancel.parseAsync(args);
      expect(errorSpy).toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    }
  });
});

describe('tx liquidity pools', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    state.accountCallMock.mockReset();
    state.offersCallMock.mockReset();
    state.poolCallMock.mockReset();
    state.config = {};
    process.exitCode = undefined;
    state.accountCallMock.mockResolvedValue({ sequence: '7' });
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('builds a deposit with explicit price bounds', async () => {
    const source = Keypair.random().publicKey();
    await poolDepositCommand.parseAsync([
      'node',
      'pool-deposit',
      source,
      '--asset-a',
      'XLM',
      '--asset-b',
      USDC,
      '--max-a',
      '10',
      '--max-b',
      '20',
      '--min-price',
      '0.5',
      '--max-price',
      '2',
      '--json',
    ]);
    const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(payload.poolId).toHaveLength(64);
    expect(payload.assetA).toBe('XLM');
    const tx = TransactionBuilder.fromXDR(payload.xdr, PASS) as Transaction;
    expect(tx.sequence).toBe('8');
    expect(tx.operations[0].type).toBe('liquidityPoolDeposit');
  });

  it('derives deposit bounds from pool reserves and falls back without reserves', async () => {
    const source = Keypair.random().publicKey();
    state.poolCallMock.mockResolvedValueOnce({
      reserves: [
        { asset: 'native', amount: '100' },
        { asset: USDC, amount: '200' },
      ],
    });
    await poolDepositCommand.parseAsync([
      'node',
      'pool-deposit',
      '--source',
      source,
      '--asset-a',
      'XLM',
      '--asset-b',
      USDC,
      '--max-a',
      '10',
      '--max-b',
      '20',
    ]);
    expect(
      TransactionBuilder.fromXDR(String(logSpy.mock.calls[0][0]), PASS).operations[0].type,
    ).toBe('liquidityPoolDeposit');

    logSpy.mockClear();
    state.poolCallMock.mockRejectedValueOnce(new Error('missing pool'));
    await poolDepositCommand.parseAsync([
      'node',
      'pool-deposit',
      '--source',
      source,
      '--asset-a',
      'XLM',
      '--asset-b',
      USDC,
      '--max-a',
      '10',
      '--max-b',
      '20',
      '--price-tolerance-bps',
      '50',
    ]);
    expect(logSpy).toHaveBeenCalled();
  });

  it('validates pool deposit and withdraw inputs', async () => {
    const source = Keypair.random().publicKey();
    const cases: Array<[typeof poolDepositCommand, string[]]> = [
      [poolDepositCommand, ['node', 'pool-deposit', 'bad-key', '--json']],
      [poolDepositCommand, ['node', 'pool-deposit', source, '--json']],
      [
        poolDepositCommand,
        ['node', 'pool-deposit', source, '--asset-a', 'XLM', '--asset-b', 'XLM', '--json'],
      ],
      [
        poolDepositCommand,
        ['node', 'pool-deposit', source, '--asset-a', 'XLM', '--asset-b', USDC, '--json'],
      ],
      [poolWithdrawCommand, ['node', 'pool-withdraw', source, '--json']],
      [
        poolWithdrawCommand,
        [
          'node',
          'pool-withdraw',
          source,
          '--asset-a',
          'XLM',
          '--asset-b',
          USDC,
          '--shares',
          '5',
          '--json',
        ],
      ],
    ];
    for (const [command, args] of cases) {
      errorSpy.mockClear();
      process.exitCode = undefined;
      await command.parseAsync(args);
      expect(errorSpy).toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    }
  });

  it('builds a withdraw transaction with min amounts', async () => {
    const source = Keypair.random().publicKey();
    await poolWithdrawCommand.parseAsync([
      'node',
      'pool-withdraw',
      source,
      '--asset-a',
      'XLM',
      '--asset-b',
      USDC,
      '--shares',
      '5',
      '--min-a',
      '1',
      '--min-b',
      '2',
      '--json',
    ]);
    const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(payload.poolId).toHaveLength(64);
    expect(TransactionBuilder.fromXDR(payload.xdr, PASS).operations[0].type).toBe(
      'liquidityPoolWithdraw',
    );
  });
});

describe('tx multisig-collect', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let tempDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    state.accountCallMock.mockReset();
    state.config = {};
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    tempDir = await mkdtemp(join(tmpdir(), 'loom-multisig-'));
  });

  afterEach(async () => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('merges unique signatures from XDR strings, duplicate XDR, and files', async () => {
    const source = Keypair.random().publicKey();
    const kp1 = Keypair.random();
    const kp2 = Keypair.random();
    const unsigned = makeTx(source, '5');
    const [xdr1, xdr2] = signedEnvelopes(unsigned, [kp1, kp2]);
    const file = join(tempDir, 'part.xdr');
    await writeFile(file, xdr1);

    await multisigCollectCommand.parseAsync(['node', 'multisig-collect', file, xdr1, xdr2]);
    const output = logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
    expect(output).toContain('Collected 2 unique signature(s)');
    const merged = TransactionBuilder.fromXDR(
      output.split('\n')[0],
      PASS,
    ) as import('@stellar/stellar-sdk').Transaction;
    expect((merged as unknown as { signatures: unknown[] }).signatures).toHaveLength(2);
  });

  it('writes merged output to a file and emits JSON summary', async () => {
    const source = Keypair.random().publicKey();
    const kp1 = Keypair.random();
    const unsigned = makeTx(source, '5');
    const [xdr1, xdr2] = signedEnvelopes(unsigned, [kp1, Keypair.random()]);
    const out = join(tempDir, 'merged.xdr');

    await multisigCollectCommand.parseAsync([
      'node',
      'multisig-collect',
      xdr1,
      xdr2,
      '--out',
      out,
      '--json',
    ]);

    const payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.signatures).toBe(2);
    expect(payload.uniqueSignatures).toBe(2);
    expect((await readFile(out, 'utf8')).trim()).toBe(payload.xdr);
  });

  it('merges fee-bump envelopes and reports mismatched hashes', async () => {
    const source = Keypair.random().publicKey();
    const inner = TransactionBuilder.fromXDR(
      makeTx(source, '5'),
      PASS,
    ) as import('@stellar/stellar-sdk').Transaction;
    const feeBump = TransactionBuilder.buildFeeBumpTransaction(
      Keypair.random(),
      '1000',
      inner,
      PASS,
    ).toXDR();

    await multisigCollectCommand.parseAsync(['node', 'multisig-collect', feeBump, '--json']);
    const payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.signatures).toBe(0);

    errorSpy.mockClear();
    process.exitCode = undefined;
    const other = makeTx(Keypair.random().publicKey(), '6');
    await multisigCollectCommand.parseAsync(['node', 'multisig-collect', feeBump, other, '--json']);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0])).error).toContain('Mismatched');
    expect(process.exitCode).toBe(1);
  });

  it('verifies thresholds with signers, master key fallback, and fetch failure', async () => {
    const sourceKp = Keypair.random();
    const kp1 = Keypair.random();
    const kp2 = Keypair.random();
    const unsigned = makeTx(sourceKp.publicKey(), '5');
    const [xdr1, xdr2] = signedEnvelopes(unsigned, [kp1, kp2]);

    state.accountCallMock.mockResolvedValueOnce({
      thresholds: { med_threshold: 2, master_weight: 1 },
      signers: [
        { key: 'invalid-key', weight: 1 },
        { key: kp1.publicKey(), weight: 1 },
        { key: kp2.publicKey(), weight: 1 },
      ],
    });
    await multisigCollectCommand.parseAsync([
      'node',
      'multisig-collect',
      xdr1,
      xdr2,
      '--verify-thresholds',
      '--json',
    ]);
    let payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.collectedWeight).toBe(2);
    expect(payload.ready).toBe(true);
    expect(payload.remainingWeightNeeded).toBe(0);

    logSpy.mockClear();
    const [sourceSigned] = signedEnvelopes(unsigned, [sourceKp]);
    state.accountCallMock.mockResolvedValueOnce({
      thresholds: { med_threshold: 1, master_weight: 1 },
      signers: [],
    });
    await multisigCollectCommand.parseAsync([
      'node',
      'multisig-collect',
      sourceSigned,
      '--verify-thresholds',
      '--json',
    ]);
    payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.ready).toBe(true);
    expect(payload.collectedWeight).toBe(1);

    logSpy.mockClear();
    state.accountCallMock.mockRejectedValueOnce(new Error('network error'));
    await multisigCollectCommand.parseAsync([
      'node',
      'multisig-collect',
      xdr1,
      '--verify-thresholds',
      '--json',
    ]);
    payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload.ready).toBe(false);
    expect(payload.requiredWeight).toBe(0);
  });

  it('writes concise output when --out is used without JSON', async () => {
    const source = Keypair.random().publicKey();
    const kp1 = Keypair.random();
    const [xdr1] = signedEnvelopes(makeTx(source, '5'), [kp1]);
    const out = join(tempDir, 'only-out.xdr');
    await multisigCollectCommand.parseAsync(['node', 'multisig-collect', xdr1, '--out', out]);
    expect(logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')).toContain(
      `Merged XDR written to ${out}`,
    );
  });
});
