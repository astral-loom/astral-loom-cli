import { describe, it, expect } from 'vitest';
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import { classifyRisk, decodeToTree, diffEnvelopes, diffTrees, stripSignatures } from '../diff.js';

const source = Keypair.random();
const dest = Keypair.random();

function build(opts: { fee?: string; amount?: string; destination?: string; sign?: boolean } = {}) {
  const tx = new TransactionBuilder(new Account(source.publicKey(), '42'), {
    fee: opts.fee ?? '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.payment({
        destination: opts.destination ?? dest.publicKey(),
        asset: Asset.native(),
        amount: opts.amount ?? '10',
      }),
    )
    .setTimeout(0)
    .build();
  if (opts.sign) tx.sign(source);
  return tx.toXDR();
}

describe('diffEnvelopes', () => {
  it('reports zero differences for identical envelopes', () => {
    const x = build();
    expect(diffEnvelopes(x, x)).toEqual({ identical: true, differences: [] });
  });

  it('reports exact paths for modified fields', () => {
    const r = diffEnvelopes(build(), build({ fee: '200', amount: '11' }));
    const paths = r.differences.map((d) => d.path);
    expect(paths).toEqual(['tx.tx.fee', 'tx.tx.operations[0].body.payment.amount']);
    expect(r.differences[0]).toMatchObject({
      kind: 'changed',
      before: 100,
      after: 200,
      risk: 'fee',
    });
    expect(r.differences[1]?.after).toBe('110000000');
  });

  it('flags a changed destination as high risk', () => {
    const other = Keypair.random().publicKey();
    const r = diffEnvelopes(build(), build({ destination: other }));
    expect(r.differences).toHaveLength(1);
    expect(r.differences[0]).toMatchObject({ after: other, risk: 'destination' });
  });

  it('detects signature differences and ignores them on request', () => {
    const unsigned = build();
    const signed = build({ sign: true });
    const full = diffEnvelopes(unsigned, signed);
    expect(full.identical).toBe(false);
    expect(full.differences).toHaveLength(1);
    expect(full.differences[0]).toMatchObject({
      kind: 'added',
      path: 'tx.signatures[0]',
      risk: 'signatures',
    });
    expect(diffEnvelopes(unsigned, signed, { ignoreSignatures: true }).identical).toBe(true);
  });

  it('reports added and removed signature entries', () => {
    const a = decodeToTree(build({ sign: true }));
    const b = decodeToTree(build({ sign: true }));
    const sigs = (t: unknown) => (t as { tx: { signatures: unknown[] } }).tx.signatures;
    sigs(b).push({ hint: 'aa', signature: 'bb' });
    expect(diffTrees(a, b)[0]).toMatchObject({ kind: 'added', path: 'tx.signatures[1]' });
    expect(diffTrees(b, a)[0]).toMatchObject({ kind: 'removed', path: 'tx.signatures[1]' });
  });

  it('reports Soroban resource and footprint changes on real Soroban envelopes', () => {
    const soroban = (fee: number) =>
      new TransactionBuilder(new Account(source.publicKey(), '1'), {
        fee: '100',
        networkPassphrase: Networks.TESTNET,
        sorobanData: new SorobanDataBuilder().setResourceFee(fee).build(),
      })
        .addOperation(Operation.extendFootprintTtl({ extendTo: 10 }))
        .setTimeout(0)
        .build()
        .toXDR();
    const r = diffEnvelopes(soroban(5), soroban(9));
    // The builder also folds the resource fee into the base fee.
    expect(r.differences.map((d) => d.path)).toEqual(['tx.tx.fee', 'tx.tx.ext.v1.resource_fee']);
    expect(r.differences.slice(1)).toEqual([
      {
        kind: 'changed',
        path: 'tx.tx.ext.v1.resource_fee',
        before: '5',
        after: '9',
        risk: 'soroban-data',
      },
    ]);
  });

  it('throws on invalid base64 / XDR', () => {
    expect(() => diffEnvelopes('not-xdr!!', build())).toThrow();
    expect(() => diffEnvelopes(build(), 'AAAA')).toThrow();
  });
});

describe('diffTrees', () => {
  it('handles added/removed keys, type changes and root changes', () => {
    expect(diffTrees({ a: 1 }, { b: 2 })).toEqual([
      { kind: 'removed', path: 'a', before: 1 },
      { kind: 'added', path: 'b', after: 2 },
    ]);
    expect(diffTrees({ a: [1] }, { a: { x: 1 } })).toEqual([
      { kind: 'changed', path: 'a', before: [1], after: { x: 1 } },
    ]);
    expect(diffTrees(null, 'x')).toEqual([{ kind: 'changed', path: '', before: null, after: 'x' }]);
    expect(diffTrees({ a: null }, { a: null })).toEqual([]);
  });

  it('classifies soroban footprint and source account paths', () => {
    expect(classifyRisk('tx.tx.ext.v1.resources.footprint.read_only[0]')).toBe('soroban-footprint');
    expect(classifyRisk('tx.tx.ext.v1.resource_fee')).toBe('soroban-data');
    expect(classifyRisk('tx.tx.source_account')).toBe('source-account');
    expect(classifyRisk('tx.tx.fee_source')).toBe('source-account');
    expect(classifyRisk('tx.tx.memo')).toBeUndefined();
  });
});

describe('stripSignatures', () => {
  it('removes nested signatures keys and keeps scalars', () => {
    expect(stripSignatures({ a: [{ signatures: [1], b: 2 }], signatures: [], c: 'x' })).toEqual({
      a: [{ b: 2 }],
      c: 'x',
    });
  });
});
