import { describe, it, expect } from 'vitest';
import { PassThrough } from 'node:stream';
import { Keypair, StrKey, xdr } from '@stellar/stellar-sdk';
import { parseCliScValArg } from '../../handlers/soroban-invoke.js';
import {
  answerToToken,
  formatEquivalentCommand,
  formatFunctionSignature,
  formatSpecType,
  inputHint,
  isInteractiveTerminal,
  jsonToNative,
  parseAnswer,
  promptInvocation,
  shellQuote,
} from '../interactive.js';
import { makeSpec, specEntries, types } from './spec-fixture.js';

const spec = makeSpec();
const from = Keypair.random().publicKey();
const to = Keypair.random().publicKey();
const contractId = StrKey.encodeContract(Buffer.alloc(32, 7));

function terminal(lines: string[], options: { end?: boolean } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  let written = '';
  output.on('data', (chunk) => {
    written += String(chunk);
  });
  input.write(lines.map((line) => `${line}\n`).join(''));
  if (options.end !== false) input.end();
  return { terminal: { input, output }, written: () => written };
}

function prompt(lines: string[], method?: string) {
  const io = terminal(lines);
  return {
    result: promptInvocation({ spec, method, terminal: io.terminal, parse: parseCliScValArg }),
    written: io.written,
  };
}

const xdrOf = (value: xdr.ScVal) => value.toXDR('base64');

describe('formatSpecType', () => {
  it('writes every spec type the way Rust contract code does', () => {
    expect(
      [
        types.bool,
        types.void,
        types.error,
        types.val,
        types.u32,
        types.i32,
        types.u64,
        types.i64,
        types.timepoint,
        types.duration,
        types.u128,
        types.i128,
        types.u256,
        types.i256,
        types.bytes,
        types.string,
        types.symbol,
        types.address,
        types.muxedAddress,
        types.optionU32,
        types.resultU32,
        types.vecSymbol,
        types.mapSymbolU32,
        types.tupleU32Symbol,
        types.bytes4,
        types.point,
      ].map((type) => formatSpecType(type)),
    ).toEqual([
      'bool',
      '()',
      'Error',
      'Val',
      'u32',
      'i32',
      'u64',
      'i64',
      'Timepoint',
      'Duration',
      'u128',
      'i128',
      'U256',
      'I256',
      'Bytes',
      'String',
      'Symbol',
      'Address',
      'MuxedAddress',
      'Option<u32>',
      'Result<u32, Error>',
      'Vec<Symbol>',
      'Map<Symbol, u32>',
      '(u32, Symbol)',
      'BytesN<4>',
      'Point',
    ]);
  });

  it('formats function signatures with their return type', () => {
    expect(formatFunctionSignature(spec.getFunc('transfer'))).toBe(
      'transfer(from: Address, to: Address, amount: i128) -> ()',
    );
    expect(formatFunctionSignature(spec.getFunc('ping'))).toBe('ping() -> u32');
  });

  it('describes what to type for each kind of value', () => {
    expect(inputHint(types.bool)).toBe('true or false');
    expect(inputHint(types.duration)).toBe('integer');
    expect(inputHint(types.address)).toBe('G... or C... address');
    expect(inputHint(types.muxedAddress)).toBe('G..., M... or C... address');
    expect(inputHint(types.symbol)).toBe('text');
    expect(inputHint(types.bytes4)).toBe('hex');
    expect(inputHint(types.optionU32)).toBe('integer, empty for None');
    expect(inputHint(types.point)).toBe('JSON');
  });
});

describe('parseAnswer', () => {
  it('converts primitive answers through the contract spec', () => {
    expect(parseAnswer(' TRUE ', types.bool, spec).type).toBe('scvBool');
    expect(parseAnswer('7', types.u32, spec).type).toBe('scvU32');
    expect(parseAnswer('-7', types.i32, spec).type).toBe('scvI32');
    expect(parseAnswer('18446744073709551615', types.u64, spec).type).toBe('scvU64');
    expect(parseAnswer('-5', types.i128, spec).type).toBe('scvI128');
    expect(parseAnswer('123', types.u256, spec).type).toBe('scvU256');
    expect(parseAnswer('1700000000', types.timepoint, spec).type).toBe('scvTimepoint');
    expect(parseAnswer(` ${from} `, types.address, spec).type).toBe('scvAddress');
    expect(parseAnswer(from, types.muxedAddress, spec).type).toBe('scvAddress');
    expect(parseAnswer('two words', types.string, spec).type).toBe('scvString');
    expect(parseAnswer('label', types.symbol, spec).type).toBe('scvSymbol');
    expect(parseAnswer('0xdeadbeef', types.bytes4, spec).type).toBe('scvBytes');
    expect(parseAnswer('', types.void, spec).type).toBe('scvVoid');
    expect(parseAnswer('', types.optionU32, spec).type).toBe('scvVoid');
    expect(parseAnswer('3', types.optionU32, spec).type).toBe('scvU32');
  });

  it('converts JSON answers for composite and user-defined types', () => {
    expect(parseAnswer('["a","b"]', types.vecSymbol, spec).type).toBe('scvVec');
    expect(parseAnswer('{"a":1,"b":2}', types.mapSymbolU32, spec).type).toBe('scvMap');
    expect(parseAnswer('[["a",1]]', types.mapSymbolU32, spec).type).toBe('scvMap');
    expect(parseAnswer('[1,"x"]', types.tupleU32Symbol, spec).type).toBe('scvVec');
    expect(parseAnswer('{"x":"12","blob":"0a0b"}', types.point, spec).type).toBe('scvMap');
    expect(parseAnswer('1', types.color, spec).type).toBe('scvU32');
  });

  it('rejects answers that do not fit the type, with a readable reason', () => {
    expect(() => parseAnswer('yes', types.bool, spec)).toThrow('expected true or false');
    expect(() => parseAnswer('1.5', types.u32, spec)).toThrow('expected an integer');
    expect(() => parseAnswer('ten', types.i128, spec)).toThrow('expected an integer');
    expect(() => parseAnswer('-1', types.u32, spec)).toThrow('out of range');
    expect(() => parseAnswer('nope', types.address, spec)).toThrow();
    expect(() => parseAnswer('abc', types.bytes, spec)).toThrow('expected hex bytes');
    expect(() => parseAnswer('0a0b', types.bytes4, spec)).toThrow('expected 4 bytes');
    expect(() => parseAnswer('{oops', types.point, spec)).toThrow('expected JSON for Point');
    expect(() => parseAnswer('[["a"]]', types.mapSymbolU32, spec)).toThrow('[key, value] pairs');
    expect(() => parseAnswer('{"x":"12"}', types.point, spec)).toThrow();
  });
});

describe('jsonToNative', () => {
  it('converts nested values by their spec type and leaves the rest alone', () => {
    const option = jsonToNative(null, types.optionU32, spec);
    expect(option).toBeNull();
    expect(jsonToNative('0a', types.bytes, spec)).toEqual(new Uint8Array([10]));
    expect(jsonToNative(5, types.bytes, spec)).toBe(5);
    expect(jsonToNative('x', types.vecSymbol, spec)).toBe('x');
    expect(jsonToNative('x', types.tupleU32Symbol, spec)).toBe('x');
    expect(jsonToNative([1, 'a', 'extra'], types.tupleU32Symbol, spec)).toEqual([1, 'a', 'extra']);
    expect(jsonToNative(7, types.mapSymbolU32, spec)).toBe(7);
    expect(jsonToNative('not an object', types.point, spec)).toBe('not an object');
    expect(jsonToNative({ x: 1 }, types.color, spec)).toEqual({ x: 1 });
    expect(jsonToNative({ x: 1, extra: true }, types.point, spec)).toEqual({ x: 1, extra: true });
    expect(jsonToNative({ any: 1 }, types.val, spec)).toEqual({ any: 1 });
    const unknownUdt = xdr.ScSpecTypeDef.scSpecTypeUdt(new xdr.ScSpecTypeUdt({ name: 'Missing' }));
    expect(jsonToNative({ a: 1 }, unknownUdt, spec)).toEqual({ a: 1 });
  });
});

describe('answerToToken', () => {
  it('uses typed prefixes that parseCliScValArg reproduces exactly', () => {
    const cases: [string, xdr.ScSpecTypeDef, string][] = [
      ['True', types.bool, 'bool:true'],
      ['7', types.u32, 'u32:7'],
      [' -5 ', types.i128, 'i128:-5'],
      ['18446744073709551615', types.u64, 'u64:18446744073709551615'],
      [from, types.address, `address:${from}`],
      ['two words', types.string, 'string:two words'],
      ['label', types.symbol, 'symbol:label'],
      ['', types.void, 'void:'],
      ['', types.optionU32, 'void:'],
      ['3', types.optionU32, 'u32:3'],
    ];
    for (const [raw, type, token] of cases) {
      expect(answerToToken(raw, type, spec)).toBe(token);
      expect(xdrOf(parseCliScValArg(token))).toBe(xdrOf(parseAnswer(raw, type, spec)));
    }
  });

  it('falls back to JSON where the CLI has no typed form', () => {
    expect(answerToToken('123', types.u256, spec)).toBe('"123"');
    expect(answerToToken('0a0b', types.bytes, spec)).toBe('"0a0b"');
    expect(answerToToken('{"a":1}', types.mapSymbolU32, spec)).toBe('{"a":1}');
    expect(answerToToken('{"x":"12","blob":"0a0b"}', types.point, spec)).toBe(
      '{"x":"12","blob":"0a0b"}',
    );
  });
});

describe('formatEquivalentCommand and shellQuote', () => {
  it('quotes only words that need it, including single quotes', () => {
    expect(shellQuote('i128:100')).toBe('i128:100');
    expect(shellQuote('string:two words')).toBe("'string:two words'");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    expect(shellQuote('{"a":1}')).toBe(`'{"a":1}'`);
  });

  it('prints the command with the network and any explicit options', () => {
    expect(
      formatEquivalentCommand({
        contractId,
        method: 'transfer',
        tokens: [`address:${from}`, 'string:a b'],
        network: 'testnet',
      }),
    ).toBe(`loom soroban-invoke ${contractId} transfer address:${from} 'string:a b' -n testnet`);
    expect(
      formatEquivalentCommand({
        contractId,
        method: 'ping',
        tokens: [],
        network: 'mainnet',
        rpcUrl: 'https://rpc.example',
        source: from,
        json: true,
        printXdr: true,
      }),
    ).toBe(
      `loom soroban-invoke ${contractId} ping -n mainnet --rpc-url https://rpc.example ` +
        `--source ${from} --json --print-xdr`,
    );
  });
});

describe('isInteractiveTerminal', () => {
  it('needs both streams to be a TTY', () => {
    expect(isInteractiveTerminal({ isTTY: true }, { isTTY: true })).toBe(true);
    expect(isInteractiveTerminal({ isTTY: true }, {})).toBe(false);
    expect(isInteractiveTerminal({}, { isTTY: true })).toBe(false);
  });
});

describe('promptInvocation', () => {
  it('lists the methods, takes one by number and prompts for each typed argument', async () => {
    const { result, written } = prompt(['1', from, to, '1000']);
    const invocation = await result;
    expect(invocation.method).toBe('transfer');
    expect(invocation.args.map((arg) => arg.type)).toEqual(['scvAddress', 'scvAddress', 'scvI128']);
    expect(invocation.tokens).toEqual([`address:${from}`, `address:${to}`, 'i128:1000']);
    expect(invocation.inexact).toEqual([]);
    const text = written();
    expect(text).toContain('Methods:');
    expect(text).toContain('  1) transfer(from: Address, to: Address, amount: i128) -> ()');
    expect(text).toContain('  2) ping() -> u32');
    expect(text).toContain('Moves tokens between two accounts');
    expect(text).toContain('  from: The account paying');
    expect(text).toContain('  amount (i128; integer): ');
  });

  it('accepts a method name and re-asks after an unknown choice', async () => {
    const { result, written } = prompt(['9', 'nope', 'ping']);
    const invocation = await result;
    expect(invocation).toEqual({ method: 'ping', args: [], tokens: [], inexact: [] });
    expect(written()).toContain('No method "9". Enter 1-4 or a name from the list.');
    expect(written()).toContain('No method "nope".');
  });

  it('skips the method list when the method is given', async () => {
    const { result, written } = prompt([], 'ping');
    await expect(result).resolves.toMatchObject({ method: 'ping' });
    expect(written()).not.toContain('Methods:');
  });

  it('re-asks after an answer that does not fit, then accepts a valid one', async () => {
    const { result, written } = prompt(
      ['maybe', 'true', 'tag', 'a note', '', 'zz', '0a', '5'],
      'configure',
    );
    const invocation = await result;
    expect(invocation.args.map((arg) => arg.type)).toEqual([
      'scvBool',
      'scvSymbol',
      'scvString',
      'scvVoid',
      'scvBytes',
      'scvU64',
      'scvVoid',
    ]);
    expect(invocation.tokens).toEqual([
      'bool:true',
      'symbol:tag',
      'string:a note',
      'void:',
      '"0a"',
      'u64:5',
      'void:',
    ]);
    expect(invocation.inexact).toEqual([{ name: 'data', type: 'Bytes' }]);
    expect(written()).toContain('✗ expected true or false, got "maybe"');
    expect(written()).toContain('✗ expected hex bytes, got "zz"');
    expect(written()).not.toContain('nothing (');
  });

  it('marks JSON arguments the CLI syntax cannot reproduce exactly', async () => {
    const { result } = prompt(['{"x":"5","blob":"ff"}', '["a","b"]', '{"w":3}', '99'], 'place');
    const invocation = await result;
    expect(invocation.inexact.map((entry) => entry.name)).toEqual([
      'point',
      'tags',
      'weights',
      'big',
    ]);
  });

  it('treats a token the CLI parser throws on as inexact', async () => {
    const io = terminal(['1', from, to, '5']);
    const invocation = await promptInvocation({
      spec,
      terminal: io.terminal,
      parse: () => {
        throw new Error('unsupported');
      },
    });
    expect(invocation.inexact).toHaveLength(3);
  });

  it('fails, instead of hanging, when the input ends early', async () => {
    const { result } = prompt(['1', from]);
    await expect(result).rejects.toThrow('Input ended before every value was entered');
  });

  it('rejects an unknown method and a contract without functions', async () => {
    await expect(prompt([], 'missing').result).rejects.toThrow(
      'The contract has no method "missing". Its methods: transfer, ping, configure, place',
    );
    const empty = makeSpec(specEntries.slice(0, 2));
    await expect(
      promptInvocation({ spec: empty, terminal: terminal([]).terminal, parse: parseCliScValArg }),
    ).rejects.toThrow('The contract spec declares no functions');
  });
});
