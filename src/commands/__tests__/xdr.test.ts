import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  Account,
  Address,
  Asset,
  Keypair,
  Memo,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from '@stellar/stellar-sdk';
import { xdrCommand } from '../xdr.js';

const TEST_CONTRACT_ID = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4';

function makeValidXdr(): string {
  const source = Keypair.random();
  return new TransactionBuilder(new Account(source.publicKey(), '42'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.payment({
        destination: Keypair.random().publicKey(),
        asset: Asset.native(),
        amount: '10',
      }),
    )
    .setTimeout(180)
    .build()
    .toXDR();
}

describe('xdr decode command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('pretty-prints a valid TransactionEnvelope XDR by default', async () => {
    const validXdr = makeValidXdr();
    await xdrCommand.parseAsync(['node', 'xdr', 'decode', validXdr]);

    expect(logSpy).toHaveBeenCalledTimes(1);
    const out = String(logSpy.mock.calls[0][0]);
    expect(out).toContain('\n');
    expect(() => JSON.parse(out)).not.toThrow();
    expect(process.exitCode).toBeUndefined();
  });

  it('outputs compact single-line JSON when --json is passed', async () => {
    const validXdr = makeValidXdr();
    await xdrCommand.parseAsync(['node', 'xdr', 'decode', validXdr, '--json']);

    const out = String(logSpy.mock.calls[0][0]);
    expect(out).not.toContain('\n');
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it('decodes ScVal, LedgerKey, Memo, and Asset via --type', async () => {
    const kp = Keypair.random();
    const samples: Array<{ type: string; xdrStr: string; expected: unknown }> = [
      {
        type: 'ScVal',
        xdrStr: nativeToScVal(18446744073709551615n, { type: 'u64' }).toXdr('base64'),
        expected: { u64: '18446744073709551615' },
      },
      {
        type: 'LedgerKey',
        xdrStr: xdr.LedgerKey.account(
          new xdr.LedgerKeyAccount({ accountId: kp.xdrPublicKey() }),
        ).toXdr('base64'),
        expected: { account: { account_id: kp.publicKey() } },
      },
      {
        type: 'Memo',
        xdrStr: Memo.text('hello').toXDRObject().toXdr('base64'),
        expected: { text: 'hello' },
      },
      {
        type: 'Asset',
        xdrStr: new Asset('USDC', kp.publicKey()).toXDRObject().toXdr('base64'),
        expected: { credit_alphanum4: { asset_code: 'USDC', issuer: kp.publicKey() } },
      },
    ];

    for (const { type, xdrStr, expected } of samples) {
      logSpy.mockClear();
      await xdrCommand.parseAsync(['node', 'xdr', 'decode', '--type', type, xdrStr, '--json']);
      expect(process.exitCode).toBeUndefined();
      expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual(expected);
    }
  });

  it('logs an error and sets exitCode 1 for unknown --type on decode', async () => {
    await xdrCommand.parseAsync(['node', 'xdr', 'decode', '--type', 'NotAType', 'AAAAAA==']);

    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Invalid XDR type:',
      expect.stringContaining('Unknown XDR type "NotAType"'),
    );
    expect(process.exitCode).toBe(1);
  });

  it('logs an error and sets exitCode 1 for invalid XDR input', async () => {
    await xdrCommand.parseAsync(['node', 'xdr', 'decode', 'not-valid-base64-xdr!!!']);

    expect(errorSpy).toHaveBeenCalledWith(
      'Failed to decode XDR as TransactionEnvelope:',
      expect.any(String),
    );
    expect(process.exitCode).toBe(1);
  });

  it('reads XDR from files and stdin while preserving positional support', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'loom-xdr-'));
    try {
      const validXdr = makeValidXdr();
      const path = join(directory, 'tx.xdr');
      await writeFile(path, `  ${validXdr}\n`);

      await xdrCommand.parseAsync(['node', 'xdr', 'decode', '--file', path]);
      expect(() => JSON.parse(String(logSpy.mock.calls[0][0]))).not.toThrow();

      logSpy.mockClear();
      await xdrCommand.parseAsync(['node', 'xdr', 'decode', '--xdr-file', path]);
      expect(() => JSON.parse(String(logSpy.mock.calls[0][0]))).not.toThrow();

      logSpy.mockClear();
      vi.spyOn(process, 'stdin', 'get').mockReturnValue(
        Readable.from([validXdr]) as unknown as typeof process.stdin,
      );
      await xdrCommand.parseAsync(['node', 'xdr', 'decode', '-']);
      expect(() => JSON.parse(String(logSpy.mock.calls[0][0]))).not.toThrow();

      logSpy.mockClear();
      vi.spyOn(process, 'stdin', 'get').mockReturnValue(
        Readable.from([validXdr]) as unknown as typeof process.stdin,
      );
      await xdrCommand.parseAsync(['node', 'xdr', 'decode', '--stdin']);
      expect(() => JSON.parse(String(logSpy.mock.calls[0][0]))).not.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('reports missing, conflicting, empty, and unreadable input with exitCode 1', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'loom-xdr-'));
    try {
      const path = join(directory, 'tx.xdr');
      await writeFile(path, makeValidXdr());

      await xdrCommand.parseAsync(['node', 'xdr', 'decode']);
      expect(errorSpy).toHaveBeenCalledWith(
        '❌ Input error:',
        expect.stringContaining('No input provided'),
      );
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      errorSpy.mockClear();
      await xdrCommand.parseAsync(['node', 'xdr', 'decode', '--file', path, '--xdr-file', path]);
      expect(errorSpy).toHaveBeenCalledWith(
        '❌ Input error:',
        'Provide only one of --file or --xdr-file.',
      );
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      errorSpy.mockClear();
      await xdrCommand.parseAsync([
        'node',
        'xdr',
        'decode',
        '--file',
        join(directory, 'missing.xdr'),
      ]);
      expect(errorSpy).toHaveBeenCalledWith(
        '❌ Input error:',
        expect.stringContaining('Unable to read input file'),
      );
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      errorSpy.mockClear();
      vi.spyOn(process, 'stdin', 'get').mockReturnValue(
        Readable.from([]) as unknown as typeof process.stdin,
      );
      await xdrCommand.parseAsync(['node', 'xdr', 'decode', '-']);
      expect(errorSpy).toHaveBeenCalledWith(
        '❌ Input error:',
        expect.stringContaining('Input is empty'),
      );
      expect(process.exitCode).toBe(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('xdr encode command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('encodes ScVal, LedgerKey, Memo, Asset, and TransactionEnvelope to canonical base64 XDR', async () => {
    const kp = Keypair.random();
    const txXdr = makeValidXdr();
    const txJson = JSON.stringify(xdr.TransactionEnvelope.fromXdr(txXdr, 'base64').toJson());

    const samples: Array<{ type: string; json: string; expectedXdr: string }> = [
      {
        type: 'ScVal',
        json: '{"i128":"-170141183460469231731687303715884105728"}',
        expectedXdr: nativeToScVal(-170141183460469231731687303715884105728n, {
          type: 'i128',
        }).toXdr('base64'),
      },
      {
        type: 'LedgerKey',
        json: JSON.stringify({
          contract_data: {
            contract: TEST_CONTRACT_ID,
            key: { symbol: 'admin' },
            durability: 'persistent',
          },
        }),
        expectedXdr: xdr.LedgerKey.contractData(
          new xdr.LedgerKeyContractData({
            contract: new Address(TEST_CONTRACT_ID).toScAddress(),
            key: xdr.ScVal.scvSymbol('admin'),
            durability: xdr.ContractDataDurability.persistent,
          }),
        ).toXdr('base64'),
      },
      {
        type: 'Memo',
        json: '{"id":"18446744073709551615"}',
        expectedXdr: Memo.id('18446744073709551615').toXDRObject().toXdr('base64'),
      },
      {
        type: 'Asset',
        json: JSON.stringify({
          credit_alphanum4: { asset_code: 'USDC', issuer: kp.publicKey() },
        }),
        expectedXdr: new Asset('USDC', kp.publicKey()).toXDRObject().toXdr('base64'),
      },
      {
        type: 'TransactionEnvelope',
        json: txJson,
        expectedXdr: txXdr,
      },
    ];

    for (const { type, json, expectedXdr } of samples) {
      logSpy.mockClear();
      await xdrCommand.parseAsync(['node', 'xdr', 'encode', '--type', type, json]);
      expect(process.exitCode).toBeUndefined();
      expect(String(logSpy.mock.calls[0][0])).toBe(expectedXdr);
    }
  });

  it('outputs { type, xdr, byteLength } when --json is passed', async () => {
    const expectedXdr = Memo.text('hello').toXDRObject().toXdr('base64');
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'encode',
      '--type',
      'Memo',
      '{"text":"hello"}',
      '--json',
    ]);

    expect(process.exitCode).toBeUndefined();
    const parsed = JSON.parse(String(logSpy.mock.calls[0][0])) as {
      type: string;
      xdr: string;
      byteLength: number;
    };
    expect(parsed).toEqual({
      type: 'Memo',
      xdr: expectedXdr,
      byteLength: Buffer.from(expectedXdr, 'base64').length,
    });
  });

  it('supports --file, stdin (-), and --stdin inputs and round-trips with decode', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'loom-xdr-encode-'));
    try {
      const originalXdr = makeValidXdr();

      // Decode via CLI -> modify fee -> re-encode from file and stdin
      await xdrCommand.parseAsync(['node', 'xdr', 'decode', originalXdr, '--json']);
      const decodedJson = String(logSpy.mock.calls[0][0]);

      const filePath = join(directory, 'envelope.json');
      await writeFile(filePath, decodedJson);

      logSpy.mockClear();
      await xdrCommand.parseAsync(['node', 'xdr', 'encode', '--file', filePath]);
      expect(String(logSpy.mock.calls[0][0])).toBe(originalXdr);

      logSpy.mockClear();
      vi.spyOn(process, 'stdin', 'get').mockReturnValue(
        Readable.from([decodedJson]) as unknown as typeof process.stdin,
      );
      await xdrCommand.parseAsync(['node', 'xdr', 'encode', '-']);
      expect(String(logSpy.mock.calls[0][0])).toBe(originalXdr);

      logSpy.mockClear();
      vi.spyOn(process, 'stdin', 'get').mockReturnValue(
        Readable.from(['{"u64":"18446744073709551615"}']) as unknown as typeof process.stdin,
      );
      await xdrCommand.parseAsync(['node', 'xdr', 'encode', '--type', 'ScVal', '--stdin']);
      const scValXdr = String(logSpy.mock.calls[0][0]);

      logSpy.mockClear();
      await xdrCommand.parseAsync(['node', 'xdr', 'decode', '--type', 'ScVal', scValXdr, '--json']);
      expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual({
        u64: '18446744073709551615',
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects unknown XDR types, invalid JSON, missing fields, and input errors with exitCode 1', async () => {
    await xdrCommand.parseAsync(['node', 'xdr', 'encode', '--type', 'Unknown', '{}']);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Invalid XDR type:',
      expect.stringContaining('Unknown XDR type "Unknown"'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await xdrCommand.parseAsync(['node', 'xdr', 'encode', '--type', 'Memo', '{bad-json']);
    expect(errorSpy).toHaveBeenCalledWith(
      'Failed to encode XDR as Memo:',
      expect.stringContaining('Invalid JSON input'),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'encode',
      '--type',
      'Asset',
      '{"credit_alphanum4":{"asset_code":"USDC"}}',
    ]);
    expect(errorSpy).toHaveBeenCalledWith(
      'Failed to encode XDR as Asset:',
      'Missing required field "Asset.credit_alphanum4.issuer".',
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await xdrCommand.parseAsync(['node', 'xdr', 'encode', '--type', 'Memo']);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Input error:',
      expect.stringContaining('No input provided'),
    );
    expect(process.exitCode).toBe(1);

    // Non-Error throw redaction safety check via secret seed in bad Asset issuer
    process.exitCode = undefined;
    errorSpy.mockClear();
    const secret = Keypair.random().secret();
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'encode',
      '--type',
      'ScVal',
      JSON.stringify({ address: secret }),
    ]);
    expect(process.exitCode).toBe(1);
    const errOut = errorSpy.mock.calls.map((args: unknown[]) => args.join(' ')).join(' ');
    expect(errOut).not.toContain(secret);
  });
});
