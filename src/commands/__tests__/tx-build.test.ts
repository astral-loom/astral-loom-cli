import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  Account,
  Asset,
  Horizon,
  Keypair,
  Networks,
  Transaction,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import * as config from '../config.js';
import { selectBestPath } from '../../handlers/tx-build.js';
import { createProgram } from '../../program.js';

const testKey = (seed: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, seed)).publicKey();
const SOURCE = testKey(1);
const DEST = testKey(2);
const ISSUER = testKey(3);
const USDC = `USDC:${ISSUER}`;
const MAX_LIMIT = '922337203685.4775807';
const BALANCE_ID = `00000000${'ab'.repeat(32)}`;

const EURC_HOP = { asset_type: 'credit_alphanum4', asset_code: 'EURC', asset_issuer: ISSUER };
const pathRecord = (source_amount: string, destination_amount: string, path: unknown[] = []) =>
  ({ source_amount, destination_amount, path }) as unknown as Horizon.ServerApi.PaymentPathRecord;

describe('tx build commands', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let loadSpy: ReturnType<typeof vi.spyOn>;

  const output = (spy: ReturnType<typeof vi.spyOn>) =>
    spy.mock.calls.map((call: unknown[]) => call.join(' ')).join('\n');

  const run = async (...args: string[]) => {
    logSpy.mockClear();
    errorSpy.mockClear();
    const tx = createProgram().commands.find((c) => c.name() === 'tx');
    await tx?.parseAsync(['node', 'tx', ...args]);
  };
  const runJson = async (...args: string[]) => {
    await run(...args, '--json');
    expect(output(errorSpy)).toBe('');
    return JSON.parse(output(logSpy));
  };
  const expectFailure = async (message: string, ...args: string[]) => {
    await run(...args, '--json');
    expect(JSON.parse(output(errorSpy)).error).toContain(message);
    expect(logSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  };
  const decode = (xdr: string, passphrase: string = Networks.TESTNET) => {
    const tx = TransactionBuilder.fromXDR(xdr, passphrase);
    if (!(tx instanceof Transaction)) throw new Error('unexpected fee bump');
    expect(tx.source).toBe(SOURCE);
    expect(tx.sequence).toBe('101');
    expect(tx.operations).toHaveLength(1);
    return tx.operations[0] as unknown as Record<string, unknown>;
  };
  const mockAccount = (balances: unknown[] = []) =>
    loadSpy.mockImplementation(async () => Object.assign(new Account(SOURCE, '100'), { balances }));
  const mockPaths = (method: 'strictSendPaths' | 'strictReceivePaths', records: unknown[]) =>
    vi
      .spyOn(Horizon.Server.prototype, method)
      .mockReturnValue({ call: async () => ({ records }) } as never);

  beforeEach(() => {
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(config, 'readConfig').mockReturnValue({});
    loadSpy = vi.spyOn(Horizon.Server.prototype, 'loadAccount');
    mockAccount();
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  describe('path-payment', () => {
    const args = (mode: string, extra: Record<string, string> = {}) =>
      Object.entries({
        '--mode': mode,
        '--source': SOURCE,
        '--destination': DEST,
        '--send-asset': 'XLM',
        '--dest-asset': USDC,
        '--amount': '100',
        ...extra,
      }).flat();

    it('builds a strict-send envelope from the route that delivers the most', async () => {
      const paths = mockPaths('strictSendPaths', [
        pathRecord('100', '11.0000000'),
        pathRecord('100', '12.3456789', [EURC_HOP, { asset_type: 'native' }]),
      ]);
      const result = await runJson('path-payment', ...args('strict-send'));
      expect(paths).toHaveBeenCalledWith(Asset.native(), '100', [new Asset('USDC', ISSUER)]);
      expect(result).toMatchObject({
        network: 'testnet',
        path: [`EURC:${ISSUER}`, 'XLM'],
        rate: '0.1234567',
        slippageBps: 50,
        destMin: '12.2839506',
      });
      expect(decode(result.xdr)).toMatchObject({
        type: 'pathPaymentStrictSend',
        destination: DEST,
        sendAmount: '100.0000000',
        destMin: '12.2839506',
        path: [new Asset('EURC', ISSUER), Asset.native()],
      });
    });

    it('builds a strict-receive envelope from the cheapest route', async () => {
      const paths = mockPaths('strictReceivePaths', [
        pathRecord('900', '100'),
        pathRecord('800', '100', [EURC_HOP]),
      ]);
      const result = await runJson(
        'path-payment',
        ...args('strict-receive', { '--slippage-bps': '100', '--network': 'mainnet' }),
      );
      expect(paths).toHaveBeenCalledWith([Asset.native()], new Asset('USDC', ISSUER), '100');
      expect(result).toMatchObject({ network: 'mainnet', sendAmount: '800', sendMax: '808' });
      expect(decode(result.xdr, Networks.PUBLIC)).toMatchObject({
        type: 'pathPaymentStrictReceive',
        sendMax: '808.0000000',
        destAmount: '100.0000000',
        path: [new Asset('EURC', ISSUER)],
      });
    });

    it('prints a readable summary', async () => {
      mockPaths('strictSendPaths', [pathRecord('100', '50')]);
      await run('path-payment', ...args('strict-send', { '--slippage-bps': '0' }));
      expect(output(logSpy)).toContain('Hops: none (direct)');
      expect(output(logSpy)).toContain('Rate: 1 XLM = 0.5 USDC');
      expect(output(logSpy)).toContain('Minimum received: 50 (slippage 0 bps)');

      mockPaths('strictReceivePaths', [pathRecord('200', '100', [EURC_HOP])]);
      await run('path-payment', ...args('strict-receive'));
      expect(output(logSpy)).toContain(`Hops: EURC:${ISSUER}`);
      expect(output(logSpy)).toContain('Maximum sent: 201');
    });

    it('caps the maximum sent at the int64 limit', async () => {
      mockPaths('strictReceivePaths', [pathRecord(MAX_LIMIT, '100')]);
      const result = await runJson('path-payment', ...args('strict-receive'));
      expect(result.sendMax).toBe(MAX_LIMIT);
    });

    it('exits 1 without an envelope when there is no route', async () => {
      mockPaths('strictSendPaths', []);
      await expectFailure('No route found', 'path-payment', ...args('strict-send'));
      expect(loadSpy).not.toHaveBeenCalled();
    });

    it.each([
      [{ '--mode': 'fast' }, 'Invalid --mode'],
      [{ '--source': 'nope' }, 'Invalid --source'],
      [{ '--destination': 'nope' }, 'Invalid --destination'],
      [{ '--send-asset': 'USDC' }, 'Invalid asset'],
      [{ '--amount': '0' }, 'must be greater than 0'],
      [{ '--slippage-bps': '5001' }, 'Invalid --slippage-bps'],
      [{ '--slippage-bps': '-1' }, 'Invalid --slippage-bps'],
      [{ '--slippage-bps': '0.5' }, 'Invalid --slippage-bps'],
      [{ '--network': 'moon' }, 'Unknown network'],
    ])('rejects %j', async (extra, message) => {
      await expectFailure(
        message,
        'path-payment',
        ...args('strict-send', extra as Record<string, string>),
      );
    });

    it('prefers fewer hops on a tie and ignores empty quotes', () => {
      const direct = pathRecord('5', '10');
      const long = pathRecord('5', '10', [EURC_HOP]);
      expect(selectBestPath([long, direct], true)).toBe(direct);
      expect(selectBestPath([long, direct], false)).toBe(direct);
      expect(selectBestPath([pathRecord('5', '0')], true)).toBeUndefined();
    });
  });

  describe('trustline', () => {
    const args = (action: string, ...extra: string[]) => [
      ...['trustline', '--action', action, '--source', SOURCE, '--asset', USDC],
      ...extra,
    ];
    const line = (balance: string, selling = '0.0000000', buying = '0.0000000') => ({
      asset_type: 'credit_alphanum4',
      asset_code: 'USDC',
      asset_issuer: ISSUER,
      balance,
      selling_liabilities: selling,
      buying_liabilities: buying,
    });

    it('adds a trustline with the maximum limit by default', async () => {
      mockAccount([{ asset_type: 'native', balance: '10' }]);
      const result = await runJson(...args('add'));
      expect(result).toMatchObject({ limit: MAX_LIMIT, preflight: 'passed' });
      expect(decode(result.xdr)).toMatchObject({ type: 'changeTrust', limit: MAX_LIMIT });
    });

    it('updates to a custom limit', async () => {
      mockAccount([line('5')]);
      const result = await runJson(...args('update', '--limit', '250.5'));
      expect(decode(result.xdr).limit).toBe('250.5000000');
    });

    it('removes an empty trustline', async () => {
      mockAccount([line('0.0000000')]);
      const result = await runJson(...args('remove'));
      expect(decode(result.xdr).limit).toBe('0.0000000');
    });

    it.each([
      ['balance', line('1.0000000')],
      ['selling liabilities', line('0', '2.0000000')],
      ['buying liabilities', line('0', '0', '3.0000000')],
    ])('refuses removal with non-zero %s', async (_label, balance) => {
      mockAccount([balance]);
      await expectFailure('Cannot remove', ...args('remove'));
    });

    it('refuses changes that the network would reject', async () => {
      await expectFailure('has no trustline', ...args('remove'));
      await expectFailure('has no trustline', ...args('update', '--limit', '5'));
      mockAccount([line('10', '0', '5')]);
      await expectFailure('is below the current balance', ...args('update', '--limit', '14'));
    });

    it('builds offline from --sequence without contacting Horizon', async () => {
      const result = await runJson(...args('remove', '--offline', '--sequence', '100'));
      expect(result.preflight).toBe('skipped');
      expect(decode(result.xdr).limit).toBe('0.0000000');
      expect(loadSpy).not.toHaveBeenCalled();
      await run(...args('add', '--offline', '--sequence', '100'));
      expect(output(logSpy)).toContain('Preflight checks: skipped (--offline)');
    });

    it.each([
      [args('toggle'), 'Invalid --action'],
      [args('update'), 'requires --limit'],
      [args('add', '--limit', '0'), 'Use --action remove'],
      [args('remove', '--limit', '5'), 'cannot be used with --action remove'],
      [args('add', '--offline'), 'requires --sequence'],
      [args('add', '--offline', '--sequence', 'x'), 'requires --sequence'],
      [args('add', '--sequence', '5'), 'only be used with --offline'],
      [args('add', '--asset', 'XLM'), 'Native XLM does not use trustlines'],
      [args('add', '--asset', `USDC:${SOURCE}`), 'issuer cannot hold'],
    ])('rejects %j', async (argv, message) => {
      await expectFailure(message, ...argv);
    });

    it('prints Horizon errors with hints and exits 1', async () => {
      loadSpy.mockRejectedValue(
        Object.assign(new Error('Not Found'), { response: { status: 404 } }),
      );
      await run(...args('add'));
      expect(output(errorSpy)).toContain('Error building trustline transaction: Not Found');
      expect(process.exitCode).toBe(1);
      await expectFailure('Not Found', ...args('add'));
      loadSpy.mockRejectedValue('plain failure');
      await expectFailure('plain failure', ...args('add'));
    });

    it('prints input errors without hints and uses the configured network', async () => {
      await run(...args('update'));
      expect(errorSpy).toHaveBeenCalledOnce();
      vi.mocked(config.readConfig).mockReturnValue({ network: 'futurenet' });
      expect((await runJson(...args('add'))).network).toBe('futurenet');
    });
  });

  describe('claimable balances', () => {
    const create = (asset: string, ...claimants: string[]) => [
      ...['claimable-create', '--source', SOURCE, '--asset', asset, '--amount', '25'],
      ...claimants.flatMap((c) => ['--claimant', c]),
    ];
    const claim = (id: string) => ['claimable-claim', '--source', SOURCE, '--balance-id', id];

    it('creates an issued-asset balance with several claimants', async () => {
      const nested = 'and(before-rel:60,not(before-abs:2027-01-15T08:00:00Z))';
      const result = await runJson(...create(USDC, `${DEST}:unconditional`, `${ISSUER}:${nested}`));
      expect(result.claimants).toEqual([
        { destination: DEST, predicate: 'unconditional' },
        { destination: ISSUER, predicate: 'and(before-rel:60,not(before-abs:1800000000))' },
      ]);
      const operation = decode(result.xdr);
      expect(operation).toMatchObject({
        type: 'createClaimableBalance',
        amount: '25.0000000',
        asset: new Asset('USDC', ISSUER),
      });
      expect(operation.claimants).toHaveLength(2);
    });

    it('creates a native balance and prints a summary', async () => {
      await run(...create('native', `${DEST}:before-rel:60`));
      expect(output(logSpy)).toContain('Amount: 25 XLM');
      expect(output(logSpy)).toContain(`${DEST}  before-rel:60`);
    });

    it.each([
      [create('XLM'), 'between 1 and 10'],
      [create('XLM', DEST), 'Expected <G...:predicate>'],
      [create('XLM', 'GABC:unconditional'), 'Invalid --claimant key'],
      [create('XLM', `${DEST}:never`), 'unknown predicate "never"'],
      [create('XLM', `${DEST}:unconditional`, `${DEST}:before-rel:1`), 'only once'],
    ])('rejects %j', async (argv, message) => {
      await expectFailure(message, ...argv);
    });

    it('claims a balance by ID', async () => {
      const result = await runJson(...claim(BALANCE_ID.toUpperCase()));
      expect(decode(result.xdr)).toMatchObject({
        type: 'claimClaimableBalance',
        balanceId: BALANCE_ID,
      });
    });

    it.each(['abc', BALANCE_ID.slice(2), BALANCE_ID.replace('ab', 'zz'), 'f'.repeat(72)])(
      'rejects balance ID %s',
      async (id) => {
        await expectFailure('Invalid --balance-id', ...claim(id));
      },
    );
  });
});
