import { describe, it, expect } from 'vitest';
import {
  Account,
  MuxedAccount,
  StrKey,
  Asset,
  Keypair,
  Memo,
  Networks,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { Pseudonymizer, sanitizeEnvelope, scrub, type SanitizeOptions } from '../sanitize.js';

const ALL: SanitizeOptions = { redactMemos: true, redactSignatures: true, anonymizeAccounts: true };
const NONE: SanitizeOptions = {
  redactMemos: false,
  redactSignatures: false,
  anonymizeAccounts: false,
};

const alice = Keypair.random();
const bob = Keypair.random();
const carol = Keypair.random();

function buildTx(memo: Memo = Memo.text('customer #4711')) {
  const tx = new TransactionBuilder(new Account(alice.publicKey(), '100'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
    memo,
  })
    .addOperation(
      Operation.payment({ destination: bob.publicKey(), asset: Asset.native(), amount: '10' }),
    )
    .addOperation(
      Operation.payment({
        destination: alice.publicKey(),
        asset: new Asset('USDC', carol.publicKey()),
        amount: '2.5',
      }),
    )
    .addOperation(Operation.manageData({ name: 'k', value: 'secret-value' }))
    .setTimeout(30)
    .build();
  tx.sign(alice);
  return tx;
}

describe('sanitizeEnvelope', () => {
  it('redacts memos and signatures and anonymizes accounts consistently', () => {
    const report = sanitizeEnvelope(buildTx().toXDR(), ALL);
    const text = JSON.stringify(report);

    expect(report.transaction.memo).toEqual({ type: 'text', value: '<redacted>' });
    expect(report.signatures).toEqual({ count: 1, redacted: true });
    for (const key of [alice, bob, carol]) expect(text).not.toContain(key.publicKey());
    expect(text).not.toContain('customer #4711');
    expect(text).not.toContain('secret-value');

    // alice is the source and the destination of op 1: same pseudonym both times.
    expect(report.transaction.source).toBe('G_REDACTED_1');
    expect(report.transaction.operations[0]).toMatchObject({ destination: 'G_REDACTED_2' });
    expect(report.transaction.operations[1]).toMatchObject({
      destination: 'G_REDACTED_1',
      asset: { code: 'USDC', issuer: 'G_REDACTED_3' },
    });
    expect(report.anonymizedAccounts).toBe(3);
  });

  it('keeps structural debugging data', () => {
    const report = sanitizeEnvelope(buildTx().toXDR(), ALL);
    expect(report.envelopeType).toBe('transaction');
    expect(report.transaction.fee).toBe('300');
    expect(report.transaction.sequence).toBe('101');
    expect(report.transaction.preconditions).toHaveProperty('timeBounds');
    expect(report.transaction.operations.map((op) => op.type)).toEqual([
      'payment',
      'payment',
      'manageData',
    ]);
    expect(report.transaction.operations[0]).toMatchObject({ asset: { type: 'native' } });
    expect(report.transaction.operations[0]).toMatchObject({ amount: '10.0000000' });
    // manageData keeps its name but never its value.
    expect(report.transaction.operations[2]).toMatchObject({ name: 'k', value: '<bytes:12>' });
    expect(report.transaction.sorobanData).toBeNull();
  });

  it('is deterministic: the same input always yields the same report', () => {
    const xdrString = buildTx().toXDR();
    expect(sanitizeEnvelope(xdrString, ALL)).toEqual(sanitizeEnvelope(xdrString, ALL));
  });

  it('shows memos, signatures and accounts when asked not to redact them', () => {
    const report = sanitizeEnvelope(buildTx().toXDR(), NONE);
    expect(report.transaction.memo).toEqual({ type: 'text', value: 'customer #4711' });
    expect(report.transaction.source).toBe(alice.publicKey());
    expect(report.anonymizedAccounts).toBe(0);
    const signatures = report.signatures as { count: number; items: Array<{ hint: string }> };
    expect(signatures.count).toBe(1);
    expect(signatures.items[0].hint).toBe(Buffer.from(alice.signatureHint()).toString('hex'));
  });

  it('can redact one category without touching the others', () => {
    const memoOnly = sanitizeEnvelope(buildTx().toXDR(), { ...NONE, redactMemos: true });
    expect(memoOnly.transaction.memo.value).toBe('<redacted>');
    expect(memoOnly.transaction.source).toBe(alice.publicKey());
    expect((memoOnly.signatures as { redacted: boolean }).redacted).toBe(false);
  });

  it.each([
    ['none', Memo.none(), { type: 'none' }],
    ['id', Memo.id('42'), { type: 'id', value: '42' }],
    ['hash', Memo.hash('ab'.repeat(32)), { type: 'hash', value: 'ab'.repeat(32) }],
    ['return', Memo.return('cd'.repeat(32)), { type: 'return', value: 'cd'.repeat(32) }],
  ])('handles a %s memo', (_name, memo, expected) => {
    expect(sanitizeEnvelope(buildTx(memo).toXDR(), NONE).transaction.memo).toEqual(expected);
  });

  it('reports a fee-bump envelope with its inner transaction', () => {
    const inner = buildTx();
    const feeBump = TransactionBuilder.buildFeeBumpTransaction(
      carol,
      '500',
      inner,
      Networks.TESTNET,
    );
    feeBump.sign(carol);
    const report = sanitizeEnvelope(feeBump.toXDR(), ALL);

    expect(report.envelopeType).toBe('feeBump');
    expect(report.feeBump?.feeSource).toBe('G_REDACTED_1');
    expect(report.transaction.source).toBe('G_REDACTED_2');
    expect(report.feeBump?.signatures).toEqual({ count: 1, redacted: true });
    expect(JSON.stringify(report)).not.toContain(carol.publicKey());
  });

  it('anonymizes muxed accounts separately from their G keys', () => {
    const muxed = new MuxedAccount(new Account(bob.publicKey(), '1'), '5').accountId();
    const tx = new TransactionBuilder(new Account(alice.publicKey(), '1'), {
      fee: '100',
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(Operation.payment({ destination: muxed, asset: Asset.native(), amount: '1' }))
      .setTimeout(30)
      .build();
    const report = sanitizeEnvelope(tx.toXDR(), ALL);
    expect(report.transaction.operations[0]).toMatchObject({ destination: 'M_REDACTED_1' });
  });

  it('keeps precondition shape and anonymizes G extra signers', () => {
    const tx = new TransactionBuilder(new Account(alice.publicKey(), '1'), {
      fee: '100',
      networkPassphrase: Networks.TESTNET,
      timebounds: { minTime: 5, maxTime: 99 },
      ledgerbounds: { minLedger: 1, maxLedger: 2 },
      minAccountSequence: '7',
      minAccountSequenceAge: 10n,
      minAccountSequenceLedgerGap: 3,
      extraSigners: [bob.publicKey()],
    })
      .addOperation(Operation.bumpSequence({ bumpTo: '10' }))
      .build();
    const { preconditions } = sanitizeEnvelope(tx.toXDR(), ALL).transaction;
    expect(preconditions).toMatchObject({
      timeBounds: { minTime: '5', maxTime: '99' },
      ledgerBounds: { minLedger: 1, maxLedger: 2 },
      minAccountSequence: '7',
      minAccountSequenceLedgerGap: 3,
      extraSigners: ['G_REDACTED_2'],
    });
  });

  it('summarises Soroban host functions without argument values', () => {
    const contract = StrKey.encodeContract(Buffer.alloc(32, 7));
    const tx = new TransactionBuilder(new Account(alice.publicKey(), '1'), {
      fee: '100',
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.invokeContractFunction({
          contract,
          function: 'transfer',
          args: [xdr.ScVal.scvSymbol('hello'), xdr.ScVal.scvU32(7)],
        }),
      )
      .addOperation(Operation.uploadContractWasm({ wasm: Buffer.alloc(10) }))
      .setTimeout(30)
      .build();
    const { operations } = sanitizeEnvelope(tx.toXDR(), ALL).transaction;
    expect(operations[0]).toMatchObject({
      type: 'invokeHostFunction',
      func: {
        type: 'invokeContract',
        contract,
        function: 'transfer',
        args: ['scvSymbol', 'scvU32'],
      },
      authEntries: 0,
    });
    expect(operations[1]).toMatchObject({ func: { type: 'uploadWasm', wasmBytes: 10 } });
    expect(JSON.stringify(operations)).not.toContain('hello');
  });

  it('rejects input that is not a transaction envelope', () => {
    expect(() => sanitizeEnvelope('not base64 !!', ALL)).toThrow(
      'Invalid transaction envelope XDR',
    );
    expect(() => sanitizeEnvelope('AAAA', ALL)).toThrow('Invalid transaction envelope XDR');
    expect(() => sanitizeEnvelope('', ALL)).toThrow('Invalid transaction envelope XDR');
  });
});

describe('Pseudonymizer', () => {
  it('numbers accounts by first appearance and leaves other strings alone', () => {
    const names = new Pseudonymizer(true);
    expect(names.account(alice.publicKey())).toBe('G_REDACTED_1');
    expect(names.account(bob.publicKey())).toBe('G_REDACTED_2');
    expect(names.account(alice.publicKey())).toBe('G_REDACTED_1');
    expect(names.account('hello')).toBe('hello');
    expect(names.count).toBe(2);
  });

  it('does nothing when disabled', () => {
    expect(new Pseudonymizer(false).account(alice.publicKey())).toBe(alice.publicKey());
  });
});

describe('scrub', () => {
  const names = new Pseudonymizer(true);

  it('passes scalars through and stringifies bigints', () => {
    expect(scrub(null, names)).toBeNull();
    expect(scrub(undefined, names)).toBeUndefined();
    expect(scrub(3, names)).toBe(3);
    expect(scrub(true, names)).toBe(true);
    expect(scrub(10n, names)).toBe('10');
  });

  it('drops raw bytes and opaque XDR objects, keeps lengths and names', () => {
    expect(scrub(Buffer.alloc(4), names)).toBe('<bytes:4>');
    expect(scrub(xdr.ScVal.scvU32(1), names)).toMatch(/^<xdr:/);
  });

  it('stringifies big-number-like values and recurses into arrays and objects', () => {
    const bignumber = { isBigNumber: true, toString: () => '12.5' };
    expect(scrub({ a: [bignumber, alice.publicKey()] }, names)).toEqual({
      a: ['12.5', 'G_REDACTED_1'],
    });
  });

  it('renders assets by code and (anonymized) issuer', () => {
    expect(scrub(Asset.native(), names)).toEqual({ type: 'native' });
    expect(scrub(new Asset('EUR', bob.publicKey()), names)).toEqual({
      code: 'EUR',
      issuer: 'G_REDACTED_2',
    });
  });
});

describe('sanitizeEnvelope with Soroban data', () => {
  it('keeps the resource bounds and entry counts', () => {
    const data = new SorobanDataBuilder()
      .setResourceFee('5000')
      .setResources(1000, 2000, 3000)
      .build();
    const tx = new TransactionBuilder(new Account(alice.publicKey(), '1'), {
      fee: '100',
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(Operation.bumpSequence({ bumpTo: '10' }))
      .setSorobanData(data)
      .setTimeout(30)
      .build();

    expect(sanitizeEnvelope(tx.toXDR(), ALL).transaction.sorobanData).toEqual({
      instructions: 1000,
      readBytes: 2000,
      writeBytes: 3000,
      resourceFee: '5000',
      readOnlyEntries: 0,
      readWriteEntries: 0,
    });
  });
});
