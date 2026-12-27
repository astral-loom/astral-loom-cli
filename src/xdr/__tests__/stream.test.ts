import { Readable, Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import * as codec from '../codec.js';
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { streamDecodeXdr } from '../stream.js';

function makeEnvelopeXdr(): string {
  const source = Keypair.random();
  return new TransactionBuilder(new Account(source.publicKey(), '1'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.payment({
        destination: Keypair.random().publicKey(),
        asset: Asset.native(),
        amount: '1',
      }),
    )
    .setTimeout(60)
    .build()
    .toXDR();
}

function captureOutput(highWaterMark?: number): {
  stream: Writable;
  read: () => string;
} {
  const chunks: string[] = [];
  const stream = new Writable({
    ...(highWaterMark === undefined ? {} : { highWaterMark }),
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk as Uint8Array).toString('utf8'));
      callback();
    },
  });
  return { stream, read: () => chunks.join('') };
}

describe('streamDecodeXdr', () => {
  it('decodes multiple TransactionEnvelope lines as compact NDJSON', async () => {
    const first = makeEnvelopeXdr();
    const second = makeEnvelopeXdr();
    const output = captureOutput();
    const errorOutput = captureOutput();

    const result = await streamDecodeXdr({
      input: Readable.from([first + '\n', second + '\n']),
      output: output.stream,
      errorOutput: errorOutput.stream,
    });

    expect(result).toEqual({ linesRead: 2, decodedLines: 2, failedLines: 0, aborted: false });
    const records = output.read().trimEnd().split('\n');
    expect(records).toHaveLength(2);
    for (const record of records) expect(() => JSON.parse(record)).not.toThrow();
    expect(records.every((record) => !record.includes('\n'))).toBe(true);
    expect(errorOutput.read()).toBe('');
  });

  it('keeps 64-bit integers as exact decimal strings in compact JSON', async () => {
    const largeValue = xdr.ScVal.scvU64(9007199254740993n).toXdr('base64');
    const output = captureOutput();

    const result = await streamDecodeXdr({
      input: Readable.from([largeValue + '\n']),
      output: output.stream,
      errorOutput: captureOutput().stream,
      type: 'ScVal',
    });

    expect(result.decodedLines).toBe(1);
    expect(JSON.parse(output.read())).toEqual({ u64: '9007199254740993' });
  });

  it('decodes TransactionResult and TransactionMeta streams', async () => {
    const txResult = new xdr.TransactionResult({
      feeCharged: 100n,
      result: xdr.TransactionResultResult.txSuccess([]),
      ext: xdr.TransactionResultExt.v0(),
    }).toXdr('base64');
    const resultOutput = captureOutput();

    const resultStats = await streamDecodeXdr({
      input: Readable.from([txResult + '\n']),
      output: resultOutput.stream,
      errorOutput: captureOutput().stream,
      type: 'TransactionResult',
      select: 'fee_charged',
    });

    expect(resultStats).toEqual({ linesRead: 1, decodedLines: 1, failedLines: 0, aborted: false });
    expect(JSON.parse(resultOutput.read())).toBe('100');

    const txMeta = xdr.TransactionMeta.operations([]).toXdr('base64');
    const metaOutput = captureOutput();

    const metaStats = await streamDecodeXdr({
      input: Readable.from([txMeta + '\n']),
      output: metaOutput.stream,
      errorOutput: captureOutput().stream,
      type: 'TransactionMeta',
    });

    expect(metaStats).toEqual({ linesRead: 1, decodedLines: 1, failedLines: 0, aborted: false });
    expect(JSON.parse(metaOutput.read())).toEqual({ v0: [] });
  });

  it('projects a selected field, including array length', async () => {
    const vector = xdr.ScVal.scvVec([xdr.ScVal.scvU32(1), xdr.ScVal.scvU32(2)]).toXdr('base64');
    const output = captureOutput();

    await streamDecodeXdr({
      input: Readable.from([vector + '\n']),
      output: output.stream,
      errorOutput: captureOutput().stream,
      type: 'ScVal',
      select: 'vec.length',
    });

    expect(output.read()).toBe('2\n');
  });

  it('projects string lengths and rejects traversal through primitive values', async () => {
    const stringOutput = captureOutput();
    const stringValue = xdr.ScVal.scvString('hello').toXdr('base64');
    await streamDecodeXdr({
      input: Readable.from([stringValue + '\n']),
      output: stringOutput.stream,
      errorOutput: captureOutput().stream,
      type: 'ScVal',
      select: 'string.length',
    });
    expect(stringOutput.read()).toBe('5\n');

    const primitiveOutput = captureOutput();
    const numberValue = xdr.ScVal.scvU32(7).toXdr('base64');
    await streamDecodeXdr({
      input: Readable.from([numberValue + '\n']),
      output: primitiveOutput.stream,
      errorOutput: captureOutput().stream,
      type: 'ScVal',
      select: 'u32.next',
      continueOnError: true,
    });
    expect(JSON.parse(primitiveOutput.read())).toEqual({
      line: 1,
      error: expect.stringContaining('cannot be resolved'),
    });
  });

  it('serializes BigInt values and handles non-Error decoder failures safely', async () => {
    const decoder = vi.spyOn(codec, 'decodeXdr');
    decoder.mockImplementationOnce(() => ({
      type: 'ScVal',
      value: { u64: 9007199254740993n } as unknown as xdr.JsonValue,
    }));
    const bigintOutput = captureOutput();
    await streamDecodeXdr({
      input: Readable.from(['placeholder\n']),
      output: bigintOutput.stream,
      errorOutput: captureOutput().stream,
      type: 'ScVal',
    });
    expect(bigintOutput.read()).toBe('{"u64":"9007199254740993"}\n');

    decoder.mockImplementationOnce(() => {
      throw 'decoder failure';
    });
    const errorOutput = captureOutput();
    await streamDecodeXdr({
      input: Readable.from(['placeholder\n']),
      output: errorOutput.stream,
      errorOutput: captureOutput().stream,
      type: 'ScVal',
      continueOnError: true,
    });
    expect(JSON.parse(errorOutput.read())).toEqual({ line: 1, error: 'decoder failure' });
    decoder.mockRestore();
  });

  it('emits structured errors and continues processing later lines', async () => {
    const valid = makeEnvelopeXdr();
    const output = captureOutput();
    const errorOutput = captureOutput();

    const result = await streamDecodeXdr({
      input: Readable.from([valid + '\nnot-valid-xdr\n' + valid + '\n']),
      output: output.stream,
      errorOutput: errorOutput.stream,
      continueOnError: true,
    });

    const records = output
      .read()
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(result).toEqual({ linesRead: 3, decodedLines: 2, failedLines: 1, aborted: false });
    expect(records).toHaveLength(3);
    expect(records[1]).toEqual({ line: 2, error: expect.any(String) });
    expect(errorOutput.read()).toBe('');
  });

  it('counts physical lines when ignoring blanks and reports the correct error line', async () => {
    const output = captureOutput();
    const result = await streamDecodeXdr({
      input: Readable.from(['\n', 'not-valid-xdr\n']),
      output: output.stream,
      errorOutput: captureOutput().stream,
      continueOnError: true,
    });

    expect(result.linesRead).toBe(2);
    expect(result.failedLines).toBe(1);
    expect(JSON.parse(output.read())).toEqual({ line: 2, error: expect.any(String) });
  });

  it('stops at the first malformed line in fail-fast mode', async () => {
    const valid = makeEnvelopeXdr();
    const output = captureOutput();
    const errorOutput = captureOutput();

    const result = await streamDecodeXdr({
      input: Readable.from([valid + '\nnot-valid-xdr\n' + valid + '\n']),
      output: output.stream,
      errorOutput: errorOutput.stream,
    });

    expect(result).toEqual({ linesRead: 2, decodedLines: 1, failedLines: 1, aborted: true });
    expect(output.read().trimEnd().split('\n')).toHaveLength(1);
    expect(errorOutput.read()).toMatch(/^Line 2:/);
  });

  it('reports a missing selected field as a structured line error', async () => {
    const output = captureOutput();
    const result = await streamDecodeXdr({
      input: Readable.from([xdr.ScVal.scvVoid().toXdr('base64') + '\n']),
      output: output.stream,
      errorOutput: captureOutput().stream,
      type: 'ScVal',
      select: 'missing.value',
      continueOnError: true,
    });

    expect(result.failedLines).toBe(1);
    expect(JSON.parse(output.read())).toEqual({
      line: 1,
      error: expect.stringContaining('does not exist'),
    });
  });

  it('rejects a field path that continues through a null value', async () => {
    const output = captureOutput();
    const nullMap = xdr.ScVal.scvMap(null).toXdr('base64');
    const result = await streamDecodeXdr({
      input: Readable.from([nullMap + '\n']),
      output: output.stream,
      errorOutput: captureOutput().stream,
      type: 'ScVal',
      select: 'map.length',
      continueOnError: true,
    });

    expect(result.failedLines).toBe(1);
    expect(JSON.parse(output.read())).toEqual({
      line: 1,
      error: expect.stringContaining('cannot be resolved'),
    });
  });

  it('rejects invalid or unsafe field paths before consuming input', async () => {
    const invalidPaths = ['', 'tx..fee', '__proto__.polluted', 'constructor.name', '../fee'];
    for (const select of invalidPaths) {
      await expect(
        streamDecodeXdr({
          input: Readable.from(['ignored']),
          output: captureOutput().stream,
          errorOutput: captureOutput().stream,
          select,
        }),
      ).rejects.toThrow(/Invalid --select field path/);
    }
  });

  it('respects output backpressure while continuing to read one record at a time', async () => {
    const value = xdr.ScVal.scvU32(7).toXdr('base64');
    const chunks: string[] = [];
    const slowOutput = new Writable({
      highWaterMark: 1,
      write(chunk, _encoding, callback) {
        chunks.push(Buffer.from(chunk as Uint8Array).toString('utf8'));
        setImmediate(callback);
      },
    });

    const result = await streamDecodeXdr({
      input: Readable.from([value + '\n' + value + '\n']),
      output: slowOutput,
      errorOutput: captureOutput().stream,
      type: 'ScVal',
    });

    expect(result.decodedLines).toBe(2);
    expect(chunks).toHaveLength(2);
  });

  it('handles an empty stream without emitting output', async () => {
    const output = captureOutput();
    const result = await streamDecodeXdr({
      input: Readable.from([]),
      output: output.stream,
      errorOutput: captureOutput().stream,
    });

    expect(result).toEqual({ linesRead: 0, decodedLines: 0, failedLines: 0, aborted: false });
    expect(output.read()).toBe('');
  });
});
