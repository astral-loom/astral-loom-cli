import { describe, it, expect } from 'vitest';
import { StrKey, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';
import {
  MAX_SCVAL_DEPTH,
  compareScVal,
  integerRange,
  parseBytes,
  parseCliScValArg,
} from '../scval-parser.js';
import { parseCliScValArg as reExported } from '../../handlers/soroban-invoke.js';

const account = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 7));
const contractId = StrKey.encodeContract(Buffer.alloc(32, 9));

const U256_MAX = (1n << 256n) - 1n;
const I256_MIN = -(1n << 255n);
const I256_MAX = (1n << 255n) - 1n;

function native(arg: string): unknown {
  return scValToNative(parseCliScValArg(arg));
}

describe('parseCliScValArg', () => {
  it('is re-exported from soroban-invoke for backward compatibility', () => {
    expect(reExported).toBe(parseCliScValArg);
  });

  describe('scalar prefixes (unchanged behaviour)', () => {
    it('parses every pre-existing prefix', () => {
      expect(parseCliScValArg(`address:${account}`).type).toBe('scvAddress');
      expect(parseCliScValArg('symbol:transfer').type).toBe('scvSymbol');
      expect(parseCliScValArg('string:hello world').type).toBe('scvString');
      expect(parseCliScValArg('bool:true').type).toBe('scvBool');
      expect(native('bool:false')).toBe(false);
      expect(native('bool:anything')).toBe(false);
      expect(parseCliScValArg('void:').type).toBe('scvVoid');
      expect(parseCliScValArg('u32:42').type).toBe('scvU32');
      expect(parseCliScValArg('i32:-7').type).toBe('scvI32');
      expect(parseCliScValArg('u64:1').type).toBe('scvU64');
      expect(parseCliScValArg('i64:-1').type).toBe('scvI64');
      expect(parseCliScValArg('u128:1').type).toBe('scvU128');
      expect(parseCliScValArg('i128:1000').type).toBe('scvI128');
    });

    it('keeps address detection and the JSON / raw string fallbacks', () => {
      expect(parseCliScValArg(account).type).toBe('scvAddress');
      expect(parseCliScValArg(contractId).type).toBe('scvAddress');
      expect(parseCliScValArg(JSON.stringify(contractId)).type).toBe('scvAddress');
      expect(parseCliScValArg('42').type).toBe('scvU64');
      expect(parseCliScValArg('["a","b"]').type).toBe('scvVec');
      expect(parseCliScValArg('plain-text').type).toBe('scvString');
    });
  });

  describe('u256 / i256', () => {
    it('round-trips boundary values', () => {
      expect(native('u256:0')).toBe(0n);
      expect(native(`u256:${U256_MAX}`)).toBe(U256_MAX);
      expect(native(`i256:${I256_MIN}`)).toBe(I256_MIN);
      expect(native(`i256:${I256_MAX}`)).toBe(I256_MAX);
      expect(parseCliScValArg('u256:1').type).toBe('scvU256');
      expect(parseCliScValArg('i256:-1').type).toBe('scvI256');
    });

    it('rejects values outside the range', () => {
      expect(() => parseCliScValArg(`u256:${U256_MAX + 1n}`)).toThrow(/above the u256 maximum/);
      expect(() => parseCliScValArg('u256:-1')).toThrow(/u256 cannot be negative/);
      expect(() => parseCliScValArg(`i256:${I256_MIN - 1n}`)).toThrow(/below the i256 minimum/);
      expect(() => parseCliScValArg(`i256:${I256_MAX + 1n}`)).toThrow(/above the i256 maximum/);
    });
  });

  describe('integer range validation', () => {
    it.each([
      ['u32', -1n, /u32 cannot be negative/],
      ['u32', 4294967296n, /above the u32 maximum 4294967295/],
      ['i32', -2147483649n, /below the i32 minimum -2147483648/],
      ['i32', 2147483648n, /above the i32 maximum/],
      ['u64', -1n, /u64 cannot be negative/],
      ['u64', 1n << 64n, /above the u64 maximum/],
      ['i64', -(1n << 63n) - 1n, /below the i64 minimum/],
      ['u128', -5n, /u128 cannot be negative/],
      ['u128', 1n << 128n, /above the u128 maximum/],
      ['i128', 1n << 127n, /above the i128 maximum/],
    ])('rejects %s:%s', (type, value, message) => {
      expect(() => parseCliScValArg(`${type}:${value}`)).toThrow(message);
    });

    it('accepts the exact limits', () => {
      expect(native('u32:4294967295')).toBe(4294967295);
      expect(native('i32:-2147483648')).toBe(-2147483648);
      expect(native(`u64:${(1n << 64n) - 1n}`)).toBe((1n << 64n) - 1n);
      expect(native(`i128:${-(1n << 127n)}`)).toBe(-(1n << 127n));
      expect(native('u32:+7')).toBe(7);
    });

    it('rejects non-integer input', () => {
      expect(() => parseCliScValArg('u32:1.5')).toThrow(/expected a whole number/);
      expect(() => parseCliScValArg('i128:abc')).toThrow(/Invalid i128 value "abc"/);
      expect(() => parseCliScValArg('u64:')).toThrow(/expected a whole number/);
    });

    it('reports the range of each type', () => {
      expect(integerRange('u32')).toEqual({ min: 0n, max: 4294967295n });
      expect(integerRange('i64')).toEqual({ min: -(1n << 63n), max: (1n << 63n) - 1n });
    });
  });

  describe('bytes', () => {
    const expected = Buffer.from([0xde, 0xad, 0xbe, 0xef]);

    it('parses 0x hex, bare hex, base64: and bare base64', () => {
      expect(native('bytes:0xdeadbeef')).toEqual(expected);
      expect(native('bytes:DEADBEEF')).toEqual(expected);
      expect(native(`bytes:base64:${expected.toString('base64')}`)).toEqual(expected);
      expect(native('bytes:3q2+7w==')).toEqual(expected);
      expect(parseCliScValArg('bytes:0x').type).toBe('scvBytes');
      expect(native('bytes:')).toEqual(Buffer.alloc(0));
    });

    it('reads a 32-byte hash as BytesN<32>-compatible bytes', () => {
      const hash = 'ab'.repeat(32);
      expect((native(`bytes:${hash}`) as Buffer).length).toBe(32);
    });

    it('rejects malformed input', () => {
      expect(() => parseCliScValArg('bytes:0xabc')).toThrow(/even number of hex digits/);
      expect(() => parseCliScValArg('bytes:0xzz')).toThrow(/even number of hex digits/);
      expect(() => parseCliScValArg('bytes:not base64!')).toThrow(
        /expected hex \(0x...\) or base64/,
      );
      expect(() => parseBytes('base64:abc')).toThrow(/expected hex/);
    });
  });

  describe('vec', () => {
    it('parses typed elements recursively', () => {
      const value = parseCliScValArg(`vec:["address:${account}","i128:500"]`);
      expect(value.type).toBe('scvVec');
      const items = value.value as xdr.ScVal[];
      expect(items.map((item) => item.type)).toEqual(['scvAddress', 'scvI128']);
      expect(scValToNative(value)).toEqual([account, 500n]);
    });

    it('maps plain JSON values and nested vecs', () => {
      expect(
        native(`vec:["hello",${JSON.stringify(contractId)},7,-3,true,null,[1,["u32:2"]]]`),
      ).toEqual(['hello', contractId, 7n, -3n, true, null, [1n, [2]]]);
      expect(native('vec:[]')).toEqual([]);
    });

    it('rejects non-arrays, bad JSON and unsafe numbers', () => {
      expect(() => parseCliScValArg('vec:{"a":1}')).toThrow(/expected a JSON array/);
      expect(() => parseCliScValArg('vec:[1,')).toThrow(/Invalid vec value: expected a JSON array/);
      expect(() => parseCliScValArg('vec:[1.5]')).toThrow(/Unsupported number 1.5/);
      expect(() => parseCliScValArg('vec:["u32:-1"]')).toThrow(/u32 cannot be negative/);
    });

    it('limits nesting depth', () => {
      const deep = `vec:${'['.repeat(MAX_SCVAL_DEPTH + 2)}${']'.repeat(MAX_SCVAL_DEPTH + 2)}`;
      expect(() => parseCliScValArg(deep)).toThrow(/nests deeper than/);
    });
  });

  describe('map', () => {
    it('parses typed keys and values, sorted as the host requires', () => {
      const value = parseCliScValArg('map:{"symbol:b":"i128:2","symbol:a":"u32:1"}');
      expect(value.type).toBe('scvMap');
      const entries = value.value as xdr.ScMapEntry[];
      expect(entries.map((entry) => scValToNative(entry.key))).toEqual(['a', 'b']);
      expect(scValToNative(value)).toEqual({ a: 1, b: 2n });
    });

    it('sorts numeric keys numerically and plain keys as strings', () => {
      const numeric = parseCliScValArg('map:{"u32:10":"x","u32:9":"y"}').value as xdr.ScMapEntry[];
      expect(numeric.map((entry) => scValToNative(entry.key))).toEqual([9, 10]);
      expect(native('map:{"zeta":1,"alpha":{"inner":"bool:true"}}')).toEqual({
        alpha: { inner: true },
        zeta: 1n,
      });
    });

    it('nests vecs inside maps', () => {
      expect(native(`map:{"signers":["address:${account}"],"threshold":"u32:2"}`)).toEqual({
        signers: [account],
        threshold: 2,
      });
    });

    it('rejects non-objects and duplicate keys', () => {
      expect(() => parseCliScValArg('map:[1,2]')).toThrow(/expected a JSON object/);
      expect(() => parseCliScValArg('map:null')).toThrow(/expected a JSON object/);
      expect(() => parseCliScValArg('map:{')).toThrow(/Invalid map value: expected a JSON object/);
      expect(() => parseCliScValArg('map:{"u32:1":1,"u32:01":2}')).toThrow(/Duplicate map key 1/);
      expect(() => parseCliScValArg('map:{"i128:5":1,"i128:05":2}')).toThrow(
        /Duplicate map key "5"/,
      );
    });
  });

  describe('struct', () => {
    it('uses symbol keys sorted by field name', () => {
      const value = parseCliScValArg(
        'struct:{"owner":"address:' + account + '","amount":"i128:5"}',
      );
      const entries = value.value as xdr.ScMapEntry[];
      expect(entries.map((entry) => entry.key.type)).toEqual(['scvSymbol', 'scvSymbol']);
      expect(entries.map((entry) => scValToNative(entry.key))).toEqual(['amount', 'owner']);
      expect(scValToNative(value)).toEqual({ amount: 5n, owner: account });
    });

    it('rejects non-objects', () => {
      expect(() => parseCliScValArg('struct:"x"')).toThrow(/Invalid struct value/);
    });
  });

  describe('option', () => {
    it('encodes none as void and some(x) as x', () => {
      expect(parseCliScValArg('option:none').type).toBe('scvVoid');
      expect(native('option:none')).toBeNull();
      expect(native('option:u32:5')).toBe(5);
      expect(native('option:option:i128:-1')).toBe(-1n);
      expect(native(`option:vec:["address:${account}"]`)).toEqual([account]);
      expect(native('vec:["option:none","option:u64:3"]')).toEqual([null, 3n]);
    });

    it('rejects untyped or invalid inner values', () => {
      expect(() => parseCliScValArg('option:5')).toThrow(/expected "none" or a typed value/);
      expect(() => parseCliScValArg('option:u32:-1')).toThrow(/u32 cannot be negative/);
      expect(() => parseCliScValArg(`${'option:'.repeat(MAX_SCVAL_DEPTH + 2)}none`)).toThrow(
        /nests deeper than/,
      );
    });
  });
});

describe('compareScVal', () => {
  it('orders by type first, then by value', () => {
    const u32 = nativeToScVal(1, { type: 'u32' });
    const sym = nativeToScVal('a', { type: 'symbol' });
    expect(compareScVal(u32, sym)).toBeLessThan(0);
    expect(compareScVal(nativeToScVal(false), nativeToScVal(true))).toBeLessThan(0);
    expect(
      compareScVal(xdr.ScVal.scvBytes(Buffer.from([2])), xdr.ScVal.scvBytes(Buffer.from([1]))),
    ).toBeGreaterThan(0);
    expect(compareScVal(parseCliScValArg(account), parseCliScValArg(account))).toBe(0);
    expect(compareScVal(xdr.ScVal.scvVoid(), xdr.ScVal.scvVoid())).toBe(0);
  });
});
