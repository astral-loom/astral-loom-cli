import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Account,
  Asset,
  Horizon,
  Keypair,
  Memo,
  MuxedAccount,
  Networks,
  Transaction,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import * as config from '../config.js';
import {
  baseAccountId,
  chunk,
  duplicateRecipients,
  parseCsvManifest,
  parseJsonManifest,
  parseManifest,
  parseMemo,
  totalsByAsset,
  type BuildPaymentOptions,
} from '../../handlers/tx-payment.js';
import { createProgram } from '../../program.js';

const testKey = (seed: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, seed)).publicKey();
const SOURCE = testKey(1);
const DEST = testKey(2);
const ISSUER = testKey(3);
const USDC = `USDC:${ISSUER}`;
const MUXED_DEST = new MuxedAccount(new Account(DEST, '0'), '42').accountId();
const HASH_HEX = 'ab'.repeat(32);

const decodeTx = (xdr: string): Transaction => {
  const tx = TransactionBuilder.fromXDR(xdr, Networks.TESTNET);
  if (!(tx instanceof Transaction)) throw new Error('unexpected fee bump');
  return tx;
};

describe('tx payment commands', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let loadSpy: ReturnType<typeof vi.spyOn>;
  let tmp: string;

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
  const notFound = () => Object.assign(new Error('Not Found'), { response: { status: 404 } });
  /** loadAccount: source resolves at sequence 100; destination funded unless listed. */
  const mockAccounts = (unfunded: string[] = []) =>
    loadSpy.mockImplementation(async (id: string) => {
      if (unfunded.includes(id)) throw notFound();
      return new Account(id, '100');
    });
  const writeFile = (name: string, text: string) => {
    const path = join(tmp, name);
    writeFileSync(path, text, 'utf8');
    return path;
  };

  beforeEach(() => {
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(config, 'readConfig').mockReturnValue({});
    loadSpy = vi.spyOn(Horizon.Server.prototype, 'loadAccount');
    mockAccounts();
    tmp = mkdtempSync(join(tmpdir(), 'loom-pay-'));
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true });
  });

  // -------------------------------------------------------------------------
  // build-payment
  // -------------------------------------------------------------------------
  describe('build-payment', () => {
    const args = (extra: Record<string, string> = {}, flags: string[] = []) => [
      'build-payment',
      ...Object.entries({
        '--source': SOURCE,
        '--destination': DEST,
        '--amount': '12.5',
        ...extra,
      }).flat(),
      ...flags,
    ];

    it('builds a native XLM payment with the sequence fetched from Horizon', async () => {
      const result = await runJson(...args());
      expect(loadSpy).toHaveBeenCalledWith(SOURCE);
      expect(result).toMatchObject({
        network: 'testnet',
        operation: 'payment',
        asset: 'XLM',
        amount: '12.5',
        memo: 'none',
        fee: '100',
        sequence: '101',
        sequenceSource: 'horizon',
        timeoutSeconds: 180,
      });
      const tx = decodeTx(result.xdr);
      expect(tx.source).toBe(SOURCE);
      expect(Buffer.from(tx.hash()).toString('hex')).toBe(result.hash);
      expect(tx.operations[0]).toMatchObject({
        type: 'payment',
        destination: DEST,
        amount: '12.5000000',
        asset: Asset.native(),
      });
    });

    it('builds an issued-asset payment fully offline when --sequence is given', async () => {
      const result = await runJson(
        ...args({ '--asset': USDC, '--sequence': '41', '--fee': '250', '--timeout': '60' }),
      );
      expect(loadSpy).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        sequence: '42',
        sequenceSource: 'cli',
        fee: '250',
        timeoutSeconds: 60,
      });
      const tx = decodeTx(result.xdr);
      expect(tx.fee).toBe('250');
      expect(tx.operations[0]).toMatchObject({ type: 'payment', asset: new Asset('USDC', ISSUER) });
    });

    it('pays a muxed destination', async () => {
      const result = await runJson(...args({ '--destination': MUXED_DEST, '--sequence': '1' }));
      expect(decodeTx(result.xdr).operations[0]).toMatchObject({ destination: MUXED_DEST });
    });

    it.each([
      ['--memo-text', 'invoice 7', 'text "invoice 7"', 'text'],
      ['--memo-id', '18446744073709551615', 'id 18446744073709551615', 'id'],
      ['--memo-hash', HASH_HEX.toUpperCase(), `hash ${HASH_HEX}`, 'hash'],
      ['--memo-return', HASH_HEX, `return ${HASH_HEX}`, 'return'],
    ])('sets %s', async (flag, value, summary, type) => {
      const result = await runJson(...args({ [flag]: value, '--sequence': '1' }));
      expect(result.memo).toBe(summary);
      expect(decodeTx(result.xdr).memo.type).toBe(type);
    });

    it('switches to createAccount for an unfunded destination with --auto-create', async () => {
      mockAccounts([DEST]);
      const result = await runJson(...args({}, ['--auto-create']));
      expect(result.operation).toBe('createAccount');
      expect(decodeTx(result.xdr).operations[0]).toMatchObject({
        type: 'createAccount',
        destination: DEST,
        startingBalance: '12.5000000',
      });
    });

    it('keeps a payment when --auto-create finds the destination funded', async () => {
      const result = await runJson(...args({}, ['--auto-create']));
      expect(result.operation).toBe('payment');
      expect(loadSpy).toHaveBeenCalledWith(DEST);
    });

    it('checks the base account of a muxed destination for --auto-create', async () => {
      const result = await runJson(...args({ '--destination': MUXED_DEST }, ['--auto-create']));
      expect(loadSpy).toHaveBeenCalledWith(DEST);
      expect(result.operation).toBe('payment');
    });

    it('prints a human-readable summary', async () => {
      mockAccounts([DEST]);
      await run(...args({ '--memo-text': 'hi' }, ['--auto-create']));
      const text = output(logSpy);
      expect(text).toContain('Create account on testnet');
      expect(text).toContain('Destination is unfunded: building createAccount (--auto-create).');
      expect(text).toContain('Memo: text "hi"');
      expect(text).toContain('Sequence: 101 (from Horizon)');
      expect(text).toContain('Transaction XDR (unsigned, valid for 180 seconds):');
      expect(process.exitCode).toBeUndefined();
    });

    it('prints an offline summary', async () => {
      await run(...args({ '--sequence': '9' }));
      expect(output(logSpy)).toContain('Sequence: 10 (from --sequence, offline)');
    });

    it.each([
      ['Invalid --source', { '--source': 'nope' }],
      ['Invalid --destination', { '--destination': 'nope' }],
      ['must be greater than 0', { '--amount': '0' }],
      ['exceeds maximum of 7 decimal places', { '--amount': '1.12345678' }],
      ['Negative amount', { '--amount': '-1' }],
      ['Invalid asset', { '--asset': 'USDC' }],
      ['Invalid --sequence', { '--sequence': 'abc' }],
      ['Invalid --fee', { '--fee': '10' }],
      ['Invalid --timeout', { '--timeout': '0' }],
      ['28 bytes', { '--memo-text': 'x'.repeat(29) }],
      ['Invalid --memo-id', { '--memo-id': '18446744073709551616' }],
      ['Invalid --memo-hash', { '--memo-hash': 'zz' }],
      ['Only one memo', { '--memo-text': 'a', '--memo-id': '1' }],
      ['must differ from --source', { '--destination': SOURCE }],
    ])('rejects invalid input: %s', async (message, extra) => {
      await expectFailure(message, ...args(extra));
      expect(loadSpy).not.toHaveBeenCalled();
    });

    it('rejects --auto-create with --sequence', async () => {
      await expectFailure(
        'cannot be combined with --sequence',
        ...args({ '--sequence': '1' }, ['--auto-create']),
      );
    });

    it('refuses to create an account with a non-XLM asset', async () => {
      mockAccounts([DEST]);
      await expectFailure(
        'only XLM can create an account',
        ...args({ '--asset': USDC }, ['--auto-create']),
      );
    });

    it('refuses to create a muxed destination', async () => {
      mockAccounts([DEST]);
      await expectFailure(
        'Cannot create a muxed',
        ...args({ '--destination': MUXED_DEST }, ['--auto-create']),
      );
    });

    it('refuses a starting balance below the minimum', async () => {
      mockAccounts([DEST]);
      await expectFailure('at least 1 XLM', ...args({ '--amount': '0.5' }, ['--auto-create']));
    });

    it('sets exitCode 1 on a Horizon error loading the source', async () => {
      loadSpy.mockRejectedValue(new Error('Horizon is down'));
      await expectFailure('Horizon is down', ...args());
    });

    it('sets exitCode 1 when the destination check fails for another reason', async () => {
      loadSpy.mockRejectedValue(
        Object.assign(new Error('rate limited'), { response: { status: 429 } }),
      );
      await expectFailure('rate limited', ...args({}, ['--auto-create']));
    });

    it('parseMemo defaults to no memo', () => {
      expect(parseMemo({} as BuildPaymentOptions).memo.type).toBe(Memo.none().type);
    });

    it('baseAccountId unwraps muxed addresses only', () => {
      expect(baseAccountId(MUXED_DEST)).toBe(DEST);
      expect(baseAccountId(DEST)).toBe(DEST);
    });
  });

  // -------------------------------------------------------------------------
  // manifest parsing
  // -------------------------------------------------------------------------
  describe('manifest parsing', () => {
    it('parses CSV with a header, comments, quotes, blank lines and a default asset', () => {
      const { rows, errors } = parseCsvManifest(
        `\uFEFFdestination,amount,asset\n# payroll\n\n${DEST},1.5,XLM\r\n"${testKey(4)}","2",${USDC}\n${testKey(5)},0.0000001\n`,
      );
      expect(errors).toEqual([]);
      expect(rows.map((r) => [r.line, r.amount, r.asset.getCode()])).toEqual([
        [4, '1.5', 'XLM'],
        [5, '2', 'USDC'],
        [6, '0.0000001', 'XLM'],
      ]);
    });

    it('handles escaped quotes inside a quoted CSV field', () => {
      const { errors } = parseCsvManifest(`"${DEST}","1","bad""asset"`);
      expect(errors[0]).toContain('line 1');
    });

    it('reports every invalid CSV row with its line number', () => {
      const { rows, errors } = parseCsvManifest(
        [
          `${DEST},1`,
          'nope,1',
          `${DEST},abc`,
          `${DEST},0`,
          `${DEST},1,BAD`,
          `${DEST}`,
          `,1`,
          `${DEST},1.123456789`,
        ].join('\n'),
      );
      expect(rows).toHaveLength(1);
      expect(errors).toEqual([
        expect.stringContaining('line 2: invalid destination'),
        expect.stringContaining('line 3: Invalid amount'),
        'line 4: amount must be greater than 0',
        expect.stringContaining('line 5: Invalid asset'),
        'line 6: expected destination,amount[,asset] but got 1 column(s)',
        'line 7: missing destination',
        expect.stringContaining('line 8:'),
      ]);
    });

    it('parses JSON arrays and {payments} objects', () => {
      const list = [
        { destination: DEST, amount: '3', asset: USDC },
        { destination: testKey(6), amount: 4 },
      ];
      expect(parseJsonManifest(JSON.stringify(list)).rows).toHaveLength(2);
      const { rows, errors } = parseJsonManifest(JSON.stringify({ payments: list }));
      expect(errors).toEqual([]);
      expect(rows[1]).toMatchObject({ line: 2, amount: '4', amountStroops: 40_000_000n });
    });

    it('reports invalid JSON manifests and entries', () => {
      expect(parseJsonManifest('{').errors[0]).toContain('invalid JSON');
      expect(parseJsonManifest('{"x":1}').errors[0]).toContain('"payments" array');
      expect(parseJsonManifest(JSON.stringify([null, { destination: DEST }, 'x'])).errors).toEqual([
        'entry 1: expected an object with destination and amount',
        'entry 2: missing amount',
        'entry 3: expected an object with destination and amount',
      ]);
    });

    it('picks the parser by extension', () => {
      expect(parseManifest('a.CSV', `${DEST},1`).rows).toHaveLength(1);
      expect(parseManifest('a.json', '[]').rows).toEqual([]);
      expect(parseManifest('a.txt', '').errors[0]).toContain(
        'unsupported manifest extension ".txt"',
      );
      expect(parseManifest('a', '').errors[0]).toContain('(none)');
    });

    it('totals per asset in exact stroops without float drift', () => {
      const { rows } = parseCsvManifest(
        Array.from({ length: 10 }, () => `${DEST},0.1`)
          .concat([`${DEST},0.0000001,${USDC}`])
          .join('\n'),
      );
      const totals = totalsByAsset(rows);
      expect(totals.get('XLM')).toBe(10_000_000n); // 10 x 0.1 is exactly 1, unlike 0.1 * 10 in floats
      expect(totals.get(USDC)).toBe(1n);
    });

    it('finds duplicate recipients and chunks lists', () => {
      const { rows } = parseCsvManifest(
        [`${DEST},1`, `${testKey(7)},1`, `${DEST},2,${USDC}`].join('\n'),
      );
      expect(duplicateRecipients(rows)).toEqual([{ destination: DEST, lines: [1, 3] }]);
      expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    });
  });

  // -------------------------------------------------------------------------
  // batch-payment
  // -------------------------------------------------------------------------
  describe('batch-payment', () => {
    const recipients = (n: number) =>
      Array.from(
        { length: n },
        (_, i) =>
          `${Keypair.fromRawEd25519Seed(Buffer.alloc(32, (i % 250) + 1).fill(i >> 8, 0, 1)).publicKey()},0.1`,
      );
    const args = (file: string, extra: Record<string, string> = {}, flags: string[] = []) => [
      'batch-payment',
      ...Object.entries({ '--source': SOURCE, '--file': file, ...extra }).flat(),
      ...flags,
    ];

    it('chunks 250 recipients into 100 + 100 + 50 with consecutive sequence numbers', async () => {
      const file = writeFile('pay.csv', recipients(250).join('\n'));
      const result = await runJson(...args(file));
      expect(result.transactions.map((t: { operations: number }) => t.operations)).toEqual([
        100, 100, 50,
      ]);
      expect(result.transactions.map((t: { sequence: string }) => t.sequence)).toEqual([
        '101',
        '102',
        '103',
      ]);
      expect(result.totals).toEqual({ XLM: '25' });
      expect(result.sequenceSource).toBe('horizon');
      for (const t of result.transactions) {
        const tx = decodeTx(t.xdr);
        expect(tx.sequence).toBe(t.sequence);
        expect(tx.operations).toHaveLength(t.operations);
        expect(tx.fee).toBe(String(100 * t.operations));
        expect(Buffer.from(tx.hash()).toString('hex')).toBe(t.hash);
      }
    });

    it('honours --chunk-size and offline --sequence', async () => {
      const file = writeFile(
        'pay.json',
        JSON.stringify([
          { destination: DEST, amount: '1' },
          { destination: testKey(8), amount: '2', asset: USDC },
          { destination: testKey(9), amount: '3' },
        ]),
      );
      const result = await runJson(
        ...args(file, { '--chunk-size': '2', '--sequence': '500', '--fee': '200' }),
      );
      expect(loadSpy).not.toHaveBeenCalled();
      expect(result.transactions.map((t: { sequence: string }) => t.sequence)).toEqual([
        '501',
        '502',
      ]);
      expect(result.transactions[0].totals).toEqual({ XLM: '1', [USDC]: '2' });
      expect(result.totals).toEqual({ XLM: '4', [USDC]: '2' });
      expect(decodeTx(result.transactions[0].xdr).fee).toBe('400');
    });

    it('writes numbered envelopes and a manifest with --out-dir', async () => {
      const file = writeFile('pay.csv', recipients(3).join('\n'));
      const outDir = join(tmp, 'out');
      const result = await runJson(
        ...args(file, { '--chunk-size': '2', '--out-dir': outDir, '--sequence': '7' }),
      );
      expect(result.outDir).toBe(outDir);
      expect(readdirSync(outDir).sort()).toEqual(['manifest.json', 'tx-001.xdr', 'tx-002.xdr']);
      const manifest = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8'));
      expect(
        manifest.transactions.map((t: { file: string; sequence: string }) => [t.file, t.sequence]),
      ).toEqual([
        ['tx-001.xdr', '8'],
        ['tx-002.xdr', '9'],
      ]);
      expect(manifest.transactions[0].xdr).toBeUndefined();
      expect(readFileSync(join(outDir, 'tx-001.xdr'), 'utf8').trim()).toBe(
        result.transactions[0].xdr,
      );
    });

    it('prints a dry-run plan without building envelopes', async () => {
      const file = writeFile('pay.csv', recipients(5).join('\n'));
      const result = await runJson(...args(file, { '--chunk-size': '2' }, ['--dry-run']));
      expect(loadSpy).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        dryRun: true,
        recipients: 5,
        transactions: 3,
        totals: { XLM: '0.5' },
      });
      expect(
        result.plan.map((p: { sequence: string; operations: number }) => [
          p.sequence,
          p.operations,
        ]),
      ).toEqual([
        ['+1', 2],
        ['+2', 2],
        ['+3', 1],
      ]);

      await run(...args(file, { '--chunk-size': '2', '--sequence': '10' }, ['--dry-run']));
      const text = output(logSpy);
      expect(text).toContain('Batch payment dry run on testnet: 5 payments in 3 transaction(s)');
      expect(text).toMatch(/1\t2\t11\t200\t0\.2 XLM/);
      expect(text).toContain('Total XLM: 0.5');
    });

    it('warns about duplicate recipients but still builds', async () => {
      const file = writeFile('pay.csv', [`${DEST},1`, `${DEST},2`].join('\n'));
      const result = await runJson(...args(file, { '--sequence': '1' }));
      expect(result.warnings).toEqual([`duplicate recipient ${DEST} on rows 1, 2`]);

      await run(...args(file, { '--sequence': '1' }));
      expect(output(errorSpy)).toContain(`Warning: duplicate recipient ${DEST} on rows 1, 2`);
      expect(output(logSpy)).toContain('Transaction XDRs (unsigned, submit in order):');
    });

    it('prints a summary of written files in text mode', async () => {
      const file = writeFile('pay.csv', recipients(2).join('\n'));
      await run(...args(file, { '--out-dir': join(tmp, 'o'), '--sequence': '1' }));
      const text = output(logSpy);
      expect(text).toContain('Batch payment on testnet: 2 payments in 1 transaction(s)');
      expect(text).toContain('Wrote 1 XDR envelope(s) and manifest.json');
    });

    it('reports all invalid rows before building any envelope', async () => {
      const file = writeFile('pay.csv', [`${DEST},1`, 'bad,1', `${DEST},-1`].join('\n'));
      await expectFailure('Manifest has 2 invalid row(s); no envelopes were built', ...args(file));
      const message = JSON.parse(output(errorSpy)).error;
      expect(message).toContain('line 2: invalid destination');
      expect(message).toContain('line 3:');
      expect(loadSpy).not.toHaveBeenCalled();
    });

    it.each([
      ['Invalid --chunk-size', { '--chunk-size': '101' }],
      ['Invalid --chunk-size', { '--chunk-size': '0' }],
      ['Invalid --source', { '--source': 'x' }],
    ])('rejects %s', async (message, extra) => {
      const file = writeFile('pay.csv', `${DEST},1`);
      await expectFailure(message, ...args(file, extra));
    });

    it('rejects unreadable, empty and self-paying manifests', async () => {
      await expectFailure('Cannot read --file', ...args(join(tmp, 'missing.csv')));
      await expectFailure(
        'Manifest contains no payments',
        ...args(writeFile('empty.csv', '# nothing\n')),
      );
      await expectFailure(
        'pays the source account itself',
        ...args(writeFile('self.csv', `${SOURCE},1`)),
      );
    });
  });
});
