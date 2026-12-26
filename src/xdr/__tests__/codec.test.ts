import { describe, it, expect } from 'vitest';
import {
  Account,
  Address,
  Asset,
  Contract,
  Keypair,
  Memo,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from '@stellar/stellar-sdk';
import {
  DEFAULT_XDR_TYPE,
  SUPPORTED_XDR_TYPES,
  XdrCodecError,
  decodeXdr,
  encodeXdr,
  encodeXdrValue,
  isSupportedXdrType,
  parseXdrJson,
  resolveXdrType,
} from '../codec.js';

const TEST_CONTRACT_ID = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4';
const TEST_HASH_HEX = 'ab'.repeat(32);

function makePaymentTransactionXdr(): string {
  const source = Keypair.random();
  return new TransactionBuilder(new Account(source.publicKey(), '9007199254740993'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addMemo(Memo.id('18446744073709551615'))
    .addOperation(
      Operation.payment({
        destination: Keypair.random().publicKey(),
        asset: Asset.native(),
        amount: '10.5',
      }),
    )
    .setTimeout(180)
    .build()
    .toXDR();
}

describe('xdr codec', () => {
  describe('type resolution', () => {
    it('recognizes all supported XDR types and rejects unknown or inherited keys', () => {
      expect(DEFAULT_XDR_TYPE).toBe('TransactionEnvelope');
      expect(SUPPORTED_XDR_TYPES).toContain('TransactionResult');
      expect(SUPPORTED_XDR_TYPES).toContain('TransactionMeta');
      expect(resolveXdrType('TransactionResult')).toBe('TransactionResult');
      expect(resolveXdrType('TransactionMeta')).toBe('TransactionMeta');
      for (const type of SUPPORTED_XDR_TYPES) {
        expect(isSupportedXdrType(type)).toBe(true);
        expect(resolveXdrType(type)).toBe(type);
      }

      expect(isSupportedXdrType('UnknownType')).toBe(false);
      expect(isSupportedXdrType('toString')).toBe(false);
      expect(isSupportedXdrType('')).toBe(false);

      expect(() => resolveXdrType('BadType')).toThrow(XdrCodecError);
      expect(() => resolveXdrType('BadType')).toThrow(
        /Unknown XDR type "BadType"\. Supported types: TransactionEnvelope, TransactionResult, TransactionMeta, ScVal, LedgerKey, Memo, Asset\./,
      );
    });
  });

  describe('parseXdrJson', () => {
    it('parses valid JSON and throws XdrCodecError on malformed JSON', () => {
      expect(parseXdrJson('{"u64":"18446744073709551615"}')).toEqual({
        u64: '18446744073709551615',
      });
      expect(() => parseXdrJson('{not-json')).toThrow(XdrCodecError);
      expect(() => parseXdrJson('{not-json')).toThrow(/Invalid JSON input:/);
    });
  });

  describe('Memo encoding and round-tripping', () => {
    it('encodes and round-trips all Memo variants including BigInt memo IDs', () => {
      const variants: Array<{ label: string; sdkMemo: xdr.Memo; json: string }> = [
        { label: 'none', sdkMemo: Memo.none().toXDRObject(), json: '"none"' },
        {
          label: 'text',
          sdkMemo: Memo.text('hello loom').toXDRObject(),
          json: '{"text":"hello loom"}',
        },
        {
          label: 'id',
          sdkMemo: Memo.id('18446744073709551615').toXDRObject(),
          json: '{"id":"18446744073709551615"}',
        },
        {
          label: 'hash',
          sdkMemo: Memo.hash(TEST_HASH_HEX).toXDRObject(),
          json: JSON.stringify({ hash: TEST_HASH_HEX }),
        },
        {
          label: 'return',
          sdkMemo: Memo.return(TEST_HASH_HEX).toXDRObject(),
          json: JSON.stringify({ return: TEST_HASH_HEX }),
        },
      ];

      for (const { sdkMemo, json } of variants) {
        const expectedB64 = sdkMemo.toXdr('base64');
        const encoded = encodeXdr(json, 'Memo');
        expect(encoded.type).toBe('Memo');
        expect(encoded.xdr).toBe(expectedB64);
        expect(encoded.byteLength).toBe(Buffer.from(expectedB64, 'base64').length);

        const decoded = decodeXdr(encoded.xdr, 'Memo');
        expect(decoded.type).toBe('Memo');
        expect(encodeXdr(JSON.stringify(decoded.value), 'Memo').xdr).toBe(expectedB64);
      }
    });

    it('accepts { "none": null } for void Memo variant and safe integer IDs', () => {
      expect(encodeXdr('{"none":null}', 'Memo').xdr).toBe(
        Memo.none().toXDRObject().toXdr('base64'),
      );
      expect(encodeXdr('{"id":42}', 'Memo').xdr).toBe(Memo.id('42').toXDRObject().toXdr('base64'));
    });
  });

  describe('Asset encoding and round-tripping', () => {
    it('encodes and round-trips native, AlphaNum4, and AlphaNum12 assets', () => {
      const issuer = Keypair.random().publicKey();
      const assets = [
        Asset.native().toXDRObject(),
        new Asset('USDC', issuer).toXDRObject(),
        new Asset('LONGASSET12', issuer).toXDRObject(),
      ];

      for (const asset of assets) {
        const expectedB64 = asset.toXdr('base64');
        const decoded = decodeXdr(expectedB64, 'Asset');
        const reencoded = encodeXdr(JSON.stringify(decoded.value), 'Asset');
        expect(reencoded).toEqual({
          type: 'Asset',
          xdr: expectedB64,
          byteLength: Buffer.from(expectedB64, 'base64').length,
        });
      }
    });

    it('rejects empty asset_code for AlphaNum4 and invalid issuer keys', () => {
      const issuer = Keypair.random().publicKey();
      expect(() =>
        encodeXdr(JSON.stringify({ credit_alphanum4: { asset_code: '', issuer } }), 'Asset'),
      ).toThrow(/expected a non-empty 1-4 character asset code/);

      expect(() =>
        encodeXdr(
          JSON.stringify({ credit_alphanum4: { asset_code: 'USDC', issuer: 'INVALID' } }),
          'Asset',
        ),
      ).toThrow(XdrCodecError);
    });
  });

  describe('ScVal encoding and round-tripping', () => {
    it('encodes and round-trips primitive, BigInt, address, nested vec/map, and instance ScVals', () => {
      const account = Keypair.random().publicKey();
      const values: xdr.ScVal[] = [
        xdr.ScVal.scvBool(true),
        xdr.ScVal.scvVoid(),
        xdr.ScVal.scvU32(42),
        xdr.ScVal.scvI32(-7),
        xdr.ScVal.scvU64(18446744073709551615n),
        xdr.ScVal.scvI64(-9223372036854775808n),
        xdr.ScVal.scvTimepoint(1700000000n),
        xdr.ScVal.scvDuration(3600n),
        nativeToScVal(340282366920938463463374607431768211455n, { type: 'u128' }),
        nativeToScVal(-170141183460469231731687303715884105728n, { type: 'i128' }),
        nativeToScVal((1n << 256n) - 1n, { type: 'u256' }),
        nativeToScVal(-(1n << 255n), { type: 'i256' }),
        xdr.ScVal.scvBytes(Uint8Array.from([0xde, 0xad, 0xbe, 0xef])),
        xdr.ScVal.scvString('hello'),
        xdr.ScVal.scvSymbol('transfer'),
        new Address(account).toScVal(),
        new Address(TEST_CONTRACT_ID).toScVal(),
        xdr.ScVal.scvVec([xdr.ScVal.scvU64(9007199254740993n), xdr.ScVal.scvSymbol('ok')]),
        xdr.ScVal.scvVec(null),
        xdr.ScVal.scvMap([
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('bal'), val: xdr.ScVal.scvU32(100) }),
        ]),
        xdr.ScVal.scvMap(null),
        xdr.ScVal.scvLedgerKeyContractInstance(),
        xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce: 9007199254740995n })),
        xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
            storage: [
              new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('k'), val: xdr.ScVal.scvBool(false) }),
            ],
          }),
        ),
      ];

      for (const scVal of values) {
        const expectedB64 = scVal.toXdr('base64');
        const decoded = decodeXdr(expectedB64, 'ScVal');
        const encoded = encodeXdr(JSON.stringify(decoded.value), 'ScVal');
        expect(encoded.type).toBe('ScVal');
        expect(encoded.xdr).toBe(expectedB64);
        expect(encoded.byteLength).toBe(Buffer.from(expectedB64, 'base64').length);
      }
    });

    it('accepts native bigint values in encodeXdrValue', () => {
      const encoded = encodeXdrValue({ u64: 18446744073709551615n }, 'ScVal');
      expect(encoded.xdr).toBe(xdr.ScVal.scvU64(18446744073709551615n).toXdr('base64'));
    });
  });

  describe('LedgerKey encoding and round-tripping', () => {
    it('encodes and round-trips Account, Trustline, Offer, Data, ContractCode, ContractData, and TTL keys', () => {
      const kp = Keypair.random();
      const keys: xdr.LedgerKey[] = [
        xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: kp.xdrPublicKey() })),
        xdr.LedgerKey.trustline(
          new xdr.LedgerKeyTrustLine({
            accountId: kp.xdrPublicKey(),
            asset: new Asset('USDC', kp.publicKey()).toTrustLineXDRObject(),
          }),
        ),
        xdr.LedgerKey.offer(
          new xdr.LedgerKeyOffer({
            sellerId: kp.xdrPublicKey(),
            offerId: 9007199254740993n,
          }),
        ),
        xdr.LedgerKey.data(
          new xdr.LedgerKeyData({ accountId: kp.xdrPublicKey(), dataName: 'my-data-key' }),
        ),
        xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: TEST_HASH_HEX })),
        xdr.LedgerKey.contractData(
          new xdr.LedgerKeyContractData({
            contract: new Address(TEST_CONTRACT_ID).toScAddress(),
            key: xdr.ScVal.scvSymbol('balance'),
            durability: xdr.ContractDataDurability.persistent,
          }),
        ),
        xdr.LedgerKey.ttl(new xdr.LedgerKeyTtl({ keyHash: TEST_HASH_HEX })),
      ];

      for (const key of keys) {
        const expectedB64 = key.toXdr('base64');
        const decoded = decodeXdr(expectedB64, 'LedgerKey');
        const encoded = encodeXdr(JSON.stringify(decoded.value), 'LedgerKey');
        expect(encoded.type).toBe('LedgerKey');
        expect(encoded.xdr).toBe(expectedB64);
        expect(encoded.byteLength).toBe(Buffer.from(expectedB64, 'base64').length);
      }
    });
  });

  describe('TransactionEnvelope encoding and round-tripping', () => {
    it('round-trips V1 payment, Soroban invoke, and FeeBump transaction envelopes', () => {
      const kp = Keypair.random();
      const paymentXdr = makePaymentTransactionXdr();

      const contract = new Contract(TEST_CONTRACT_ID);
      const sorobanTx = new TransactionBuilder(new Account(kp.publicKey(), '1234567890123456789'), {
        fee: '1000',
        networkPassphrase: Networks.TESTNET,
      })
        .addOperation(
          contract.call(
            'transfer',
            new Address(kp.publicKey()).toScVal(),
            nativeToScVal(1000000000000000000000n, { type: 'i128' }),
          ),
        )
        .setTimeout(60)
        .build();

      const innerTx = new TransactionBuilder(new Account(kp.publicKey(), '10'), {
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
        .build();
      const feeBumpXdr = TransactionBuilder.buildFeeBumpTransaction(
        kp.publicKey(),
        '500',
        innerTx,
        Networks.TESTNET,
      ).toXDR();

      for (const originalXdr of [paymentXdr, sorobanTx.toXDR(), feeBumpXdr]) {
        const decoded = decodeXdr(originalXdr);
        const encoded = encodeXdr(JSON.stringify(decoded.value));
        expect(encoded.type).toBe('TransactionEnvelope');
        expect(encoded.xdr).toBe(originalXdr);
        expect(encoded.byteLength).toBe(Buffer.from(originalXdr, 'base64').length);
      }
    });

    it('allows omitting optional fields like operation source_account and modifying fields before re-encoding', () => {
      const originalXdr = makePaymentTransactionXdr();
      const decoded = decodeXdr(originalXdr, 'TransactionEnvelope').value as {
        tx: {
          tx: {
            fee: number;
            seq_num: string;
            operations: Array<Record<string, unknown>>;
          };
          signatures: unknown[];
        };
      };

      decoded.tx.tx.fee = 250;
      decoded.tx.tx.seq_num = '9007199254740999';
      delete decoded.tx.tx.operations[0].source_account;

      const reencoded = encodeXdrValue(decoded);
      const redecoded = decodeXdr(reencoded.xdr).value as typeof decoded;
      expect(redecoded.tx.tx.fee).toBe(250);
      expect(redecoded.tx.tx.seq_num).toBe('9007199254740999');
      expect(redecoded.tx.tx.operations[0].source_account).toBeNull();
    });
  });

  describe('validation and error handling', () => {
    it('rejects invalid BigInt numbers, unsafe integers, malformed strings, and out-of-range values', () => {
      expect(() => encodeXdr('{"u64":1.5}', 'ScVal')).toThrow(
        /Invalid uint64 at "ScVal\.u64": expected an integer or decimal string/,
      );
      expect(() => encodeXdr('{"u64":18446744073709551615}', 'ScVal')).toThrow(
        /exceeds JavaScript safe precision; pass large integers as decimal strings/,
      );
      expect(() => encodeXdr(JSON.stringify({ u64: '9'.repeat(50) }), 'ScVal')).toThrow(
        /exceeds the \d+-character limit/,
      );
      expect(() => encodeXdr('{"u64":"123abc"}', 'ScVal')).toThrow(
        /is not a valid base-10 integer string/,
      );
      expect(() => encodeXdr('{"u64":true}', 'ScVal')).toThrow(
        /expected a decimal integer string or safe integer, got boolean/,
      );
      expect(() => encodeXdr('{"u64":"-1"}', 'ScVal')).toThrow(/out of range/);
      expect(() => encodeXdr('{"u64":"18446744073709551616"}', 'ScVal')).toThrow(/out of range/);
      expect(() => encodeXdr('{"i64":"-9223372036854775809"}', 'ScVal')).toThrow(/out of range/);
      expect(() =>
        encodeXdr('{"u128":"340282366920938463463374607431768211456"}', 'ScVal'),
      ).toThrow(/out of range/);
    });

    it('rejects missing required fields, unknown fields, and non-object structs', () => {
      expect(() => encodeXdr('{"credit_alphanum4":{"asset_code":"USDC"}}', 'Asset')).toThrow(
        'Missing required field "Asset.credit_alphanum4.issuer".',
      );

      expect(() =>
        encodeXdr(
          JSON.stringify({
            credit_alphanum4: {
              asset_code: 'USDC',
              issuer: Keypair.random().publicKey(),
              extra: true,
            },
          }),
          'Asset',
        ),
      ).toThrow('Unknown field "Asset.credit_alphanum4.extra".');

      expect(() => encodeXdr('{"account":"not-an-object"}', 'LedgerKey')).toThrow(
        /expected a JSON object, got string/,
      );

      expect(() => encodeXdr('{"account":{}}', 'LedgerKey')).toThrow(
        'Missing required field "LedgerKey.account.account_id".',
      );

      expect(() => encodeXdr('{"tx":{"tx":{},"signatures":[]}}', 'TransactionEnvelope')).toThrow(
        'Missing required field "TransactionEnvelope.tx.tx.source_account".',
      );
    });

    it('rejects malformed union and array inputs with descriptive errors', () => {
      expect(() => encodeXdr('"unknown_variant"', 'Memo')).toThrow(
        /Unknown Memo variant "unknown_variant"/,
      );
      expect(() => encodeXdr('"text"', 'Memo')).toThrow(
        /Missing required payload for Memo variant "text"/,
      );
      expect(() => encodeXdr('{}', 'Memo')).toThrow(/expected a single-key object.*got 0 key\(s\)/);
      expect(() => encodeXdr('{"text":"a","id":"1"}', 'Memo')).toThrow(
        /expected a single-key object.*got 2 key\(s\)/,
      );
      expect(() => encodeXdr('{"bogus":"x"}', 'Memo')).toThrow(/Unknown Memo variant "bogus"/);
      expect(() => encodeXdrValue({ text: undefined }, 'Memo')).toThrow(
        /Missing required payload for Memo variant "text"/,
      );
      expect(() => encodeXdr('{"none":"unexpected"}', 'Memo')).toThrow(
        /Unexpected payload for void Memo variant "none"/,
      );
      expect(() => encodeXdr('null', 'Memo')).toThrow(
        /expected a variant string or single-key object, got null/,
      );
      expect(() => encodeXdr('[]', 'Asset')).toThrow(
        /expected a variant string or single-key object, got array/,
      );
      expect(() => encodeXdr('{"vec":"not-an-array"}', 'ScVal')).toThrow(
        /Invalid value at "ScVal\.vec": expected an array, got string/,
      );
    });

    it('rejects invalid base64 XDR during decode', () => {
      expect(() => decodeXdr('not-valid-base64!!!', 'Memo')).toThrow(XdrCodecError);
      expect(() => decodeXdr('AAAAAA==', 'UnknownType')).toThrow(XdrCodecError);
    });
  });
});
