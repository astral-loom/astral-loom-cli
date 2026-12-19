import { describe, it, expect } from 'vitest';
import { Command } from 'commander';
import {
  Account,
  Asset,
  Keypair,
  Memo,
  Networks,
  Operation,
  Transaction,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import { addMemoOptions, parseCliMemo, type CliMemoOptions } from '../memo.js';

const HASH_HEX = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

function buildTxWithMemo(options: CliMemoOptions) {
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
    .addMemo(parseCliMemo(options))
    .setTimeout(180)
    .build();
}

describe('parseCliMemo', () => {
  it('returns a none memo when no flag is set', () => {
    expect(parseCliMemo()).toBeInstanceOf(Memo);
    expect(parseCliMemo().type).toBe('none');
    expect(parseCliMemo({}).type).toBe('none');
    expect(parseCliMemo({ memoText: undefined }).type).toBe('none');
  });

  it('parses a text memo up to 28 bytes', () => {
    const memo = parseCliMemo({ memoText: 'rent for june' });
    expect(memo.type).toBe('text');
    expect(memo.value).toBe('rent for june');

    expect(parseCliMemo({ memoText: '' }).type).toBe('text');
    expect(parseCliMemo({ memoText: 'x'.repeat(28) }).type).toBe('text');
    expect(() => parseCliMemo({ memoText: 'x'.repeat(29) })).toThrow(/29 bytes/);
  });

  it('counts UTF-8 bytes, not characters, for text memos', () => {
    // 7 rockets: 14 UTF-16 code units, exactly 28 UTF-8 bytes.
    expect(parseCliMemo({ memoText: '🚀'.repeat(7) }).type).toBe('text');
    // 8 rockets: .length is 16, well under 28, but 32 bytes on the wire.
    expect('🚀'.repeat(8).length).toBeLessThanOrEqual(28);
    expect(() => parseCliMemo({ memoText: '🚀'.repeat(8) })).toThrow(/32 bytes/);
    // 15 accented characters: 15 in .length, 30 bytes in UTF-8.
    expect(() => parseCliMemo({ memoText: 'é'.repeat(15) })).toThrow(/30 bytes/);
    expect(parseCliMemo({ memoText: 'é'.repeat(14) }).type).toBe('text');
  });

  it('parses ID memos across the full uint64 range', () => {
    expect(parseCliMemo({ memoId: '0' }).value).toBe('0');
    expect(parseCliMemo({ memoId: '42' }).type).toBe('id');
    expect(parseCliMemo({ memoId: '42' }).value).toBe('42');
    expect(parseCliMemo({ memoId: '00042' }).value).toBe('42');
    expect(parseCliMemo({ memoId: '18446744073709551615' }).value).toBe('18446744073709551615');
  });

  it('rejects negative, overflowing, and non-numeric ID memos', () => {
    expect(() => parseCliMemo({ memoId: '18446744073709551616' })).toThrow(/too large/);
    expect(() => parseCliMemo({ memoId: '-1' })).toThrow(/unsigned 64-bit/);
    expect(() => parseCliMemo({ memoId: '1.5' })).toThrow(/unsigned 64-bit/);
    expect(() => parseCliMemo({ memoId: 'abc' })).toThrow(/unsigned 64-bit/);
    expect(() => parseCliMemo({ memoId: '' })).toThrow(/unsigned 64-bit/);
    expect(() => parseCliMemo({ memoId: ' 42' })).toThrow(/unsigned 64-bit/);
    expect(() => parseCliMemo({ memoId: '+42' })).toThrow(/unsigned 64-bit/);
    expect(() => parseCliMemo({ memoId: '0x2a' })).toThrow(/unsigned 64-bit/);
  });

  it('parses hash and return memos from 64 hex characters', () => {
    const hash = parseCliMemo({ memoHash: HASH_HEX });
    expect(hash.type).toBe('hash');
    expect(Buffer.from(hash.value as Uint8Array).toString('hex')).toBe(HASH_HEX);

    const upper = parseCliMemo({ memoHash: HASH_HEX.toUpperCase() });
    expect(Buffer.from(upper.value as Uint8Array).toString('hex')).toBe(HASH_HEX);

    const ret = parseCliMemo({ memoReturn: HASH_HEX });
    expect(ret.type).toBe('return');
    expect(Buffer.from(ret.value as Uint8Array).toString('hex')).toBe(HASH_HEX);
  });

  it('rejects hash and return memos that are not 64 hex characters', () => {
    expect(() => parseCliMemo({ memoHash: HASH_HEX.slice(0, 63) })).toThrow(/64 hex/);
    expect(() => parseCliMemo({ memoHash: `${HASH_HEX}0` })).toThrow(/64 hex/);
    expect(() => parseCliMemo({ memoHash: 'z'.repeat(64) })).toThrow(/64 hex/);
    expect(() => parseCliMemo({ memoHash: `0x${HASH_HEX}` })).toThrow(/64 hex/);
    expect(() => parseCliMemo({ memoHash: '' })).toThrow(/64 hex/);
    expect(() => parseCliMemo({ memoReturn: 'not-hex' })).toThrow(/64 hex/);
    expect(() => parseCliMemo({ memoReturn: HASH_HEX.slice(2) })).toThrow(/64 hex/);
  });

  it('rejects more than one memo flag at a time', () => {
    expect(() => parseCliMemo({ memoText: 'hi', memoId: '1' })).toThrow(/--memo-text, --memo-id/);
    expect(() => parseCliMemo({ memoHash: HASH_HEX, memoReturn: HASH_HEX })).toThrow(
      /Only one memo option/,
    );
    expect(() =>
      parseCliMemo({
        memoText: 'hi',
        memoId: '1',
        memoHash: HASH_HEX,
        memoReturn: HASH_HEX,
      }),
    ).toThrow(/--memo-text, --memo-id, --memo-hash, --memo-return/);
  });

  it('round-trips every memo type through TransactionBuilder', () => {
    const cases: Array<[CliMemoOptions, string]> = [
      [{}, 'none'],
      [{ memoText: 'hello loom' }, 'text'],
      [{ memoId: '987654321' }, 'id'],
      [{ memoHash: HASH_HEX }, 'hash'],
      [{ memoReturn: HASH_HEX }, 'return'],
    ];
    for (const [options, type] of cases) {
      const tx = buildTxWithMemo(options);
      expect(tx.memo.type).toBe(type);
      const decoded = TransactionBuilder.fromXDR(tx.toXDR(), Networks.TESTNET) as Transaction;
      expect(decoded.memo.type).toBe(type);
    }

    const textTx = buildTxWithMemo({ memoText: 'hello loom' });
    const decodedText = TransactionBuilder.fromXDR(textTx.toXDR(), Networks.TESTNET) as Transaction;
    expect(Buffer.from(decodedText.memo.value as Uint8Array).toString('utf8')).toBe('hello loom');

    const idTx = buildTxWithMemo({ memoId: '987654321' });
    expect(
      (TransactionBuilder.fromXDR(idTx.toXDR(), Networks.TESTNET) as Transaction).memo.value,
    ).toBe('987654321');
  });
});

describe('addMemoOptions', () => {
  it('registers all four memo flags and feeds parseCliMemo', () => {
    const cmd = addMemoOptions(new Command('pay').exitOverride());
    const help = cmd.helpInformation();
    expect(help).toContain('--memo-text <text>');
    expect(help).toContain('--memo-id <id>');
    expect(help).toContain('--memo-hash <hex>');
    expect(help).toContain('--memo-return <hex>');

    cmd.parse(['node', 'pay', '--memo-text', 'invoice 7']);
    expect(parseCliMemo(cmd.opts<CliMemoOptions>()).value).toBe('invoice 7');

    const idCmd = addMemoOptions(new Command('pay').exitOverride());
    idCmd.parse(['node', 'pay', '--memo-id', '123']);
    expect(parseCliMemo(idCmd.opts<CliMemoOptions>()).type).toBe('id');

    const hashCmd = addMemoOptions(new Command('pay').exitOverride());
    hashCmd.parse(['node', 'pay', '--memo-return', HASH_HEX]);
    expect(parseCliMemo(hashCmd.opts<CliMemoOptions>()).type).toBe('return');
  });
});
