import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  Account,
  Asset,
  FeeBumpTransaction,
  Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';

const configMock = vi.hoisted(() => ({ value: {} as Record<string, string> }));
vi.mock('../config.js', () => ({ readConfig: () => configMock.value }));

import {
  FeeBumpError,
  MIN_BASE_FEE_STROOPS,
  buildFeeBump,
  innerPerOperationFee,
  parseMaxFee,
  signerFromEnv,
} from '../../handlers/xdr.js';
import { xdrCommand } from '../xdr.js';

const SIGN_ENV = 'LOOM_TEST_FEE_BUMP_SECRET';

function payment(): xdr.Operation {
  return Operation.payment({
    destination: Keypair.random().publicKey(),
    asset: Asset.native(),
    amount: '10',
  });
}

function buildInner(
  options: {
    fee?: string;
    operations?: number;
    passphrase?: string;
    sign?: boolean;
    resourceFee?: string;
  } = {},
) {
  const source = Keypair.random();
  const builder = new TransactionBuilder(new Account(source.publicKey(), '42'), {
    fee: options.fee ?? '100',
    networkPassphrase: options.passphrase ?? Networks.TESTNET,
  });
  for (let i = 0; i < (options.operations ?? 1); i += 1) {
    builder.addOperation(payment());
  }
  if (options.resourceFee !== undefined) {
    builder.setSorobanData(new SorobanDataBuilder().setResourceFee(options.resourceFee).build());
  }
  const transaction = builder.setTimeout(180).build();
  if (options.sign ?? true) {
    transaction.sign(source);
  }
  return transaction;
}

describe('fee-bump helpers', () => {
  it('computes the inner per-operation fee, rounding up and excluding Soroban resource fees', () => {
    expect(innerPerOperationFee(buildInner({ fee: '100', operations: 3 }))).toBe(100n);
    // TransactionBuilder multiplies `fee` by the op count, then adds the resource fee.
    const soroban = buildInner({ fee: '150', resourceFee: '5000' });
    expect(soroban.fee).toBe('5150');
    expect(innerPerOperationFee(soroban)).toBe(150n);

    const odd = buildInner({ fee: '101', operations: 2 });
    const edited = Object.create(odd) as typeof odd;
    Object.defineProperty(edited, 'fee', { value: '201' });
    expect(innerPerOperationFee(edited)).toBe(101n);
  });

  it('parses --max-fee strictly as whole stroops', () => {
    expect(parseMaxFee(' 250 ')).toBe(250n);
    expect(() => parseMaxFee('1.5')).toThrow(FeeBumpError);
    expect(() => parseMaxFee('-10')).toThrow('whole number of stroops');
    expect(() => parseMaxFee('abc')).toThrow(FeeBumpError);
  });

  it('reads a signer from an environment variable', () => {
    const sponsor = Keypair.random();
    vi.stubEnv(SIGN_ENV, ` ${sponsor.secret()} `);
    expect(signerFromEnv(SIGN_ENV).publicKey()).toBe(sponsor.publicKey());

    vi.stubEnv(SIGN_ENV, '');
    expect(() => signerFromEnv(SIGN_ENV)).toThrow('is not set or empty');
    vi.stubEnv(SIGN_ENV, 'not-a-seed');
    expect(() => signerFromEnv(SIGN_ENV)).toThrow('does not hold a valid secret seed');
    vi.unstubAllEnvs();
    expect(() => signerFromEnv('LOOM_TEST_FEE_BUMP_UNSET')).toThrow('is not set or empty');
  });

  it('builds an unsigned fee bump that decodes back via TransactionBuilder.fromXDR', () => {
    const inner = buildInner({ operations: 2 });
    const sponsor = Keypair.random();
    const result = buildFeeBump({
      innerXdr: inner.toXDR(),
      feeSource: sponsor.publicKey(),
      maxFee: 500n,
      networkPassphrase: Networks.TESTNET,
    });

    const decoded = TransactionBuilder.fromXDR(result.xdr, Networks.TESTNET);
    expect(decoded).toBeInstanceOf(FeeBumpTransaction);
    const feeBump = decoded as FeeBumpTransaction;
    expect(feeBump.feeSource).toBe(sponsor.publicKey());
    expect(feeBump.signatures).toHaveLength(0);
    expect(feeBump.innerTransaction.toXDR()).toBe(inner.toXDR());
    // Fee-bump fee covers one extra operation for the wrapper itself.
    expect(result.totalFee).toBe('1500');
    expect(feeBump.fee).toBe('1500');
    expect(result).toMatchObject({
      signed: false,
      maxFee: '500',
      innerFee: '200',
      innerPerOperationFee: '100',
      operationCount: 2,
      innerHash: Buffer.from(inner.hash()).toString('hex'),
      outerHash: Buffer.from(feeBump.hash()).toString('hex'),
    });
    expect(result.innerHash).not.toBe(result.outerHash);
  });

  it('signs the fee bump when the signer is the fee source', () => {
    const sponsor = Keypair.random();
    const result = buildFeeBump({
      innerXdr: buildInner().toXDR(),
      feeSource: sponsor.publicKey(),
      maxFee: 200n,
      networkPassphrase: Networks.TESTNET,
      signer: sponsor,
    });
    const feeBump = TransactionBuilder.fromXDR(result.xdr, Networks.TESTNET) as FeeBumpTransaction;
    expect(result.signed).toBe(true);
    expect(feeBump.signatures).toHaveLength(1);
    expect(
      sponsor.verify(
        Buffer.from(feeBump.hash()),
        Buffer.from(feeBump.signatures[0].signature.toBytes()),
      ),
    ).toBe(true);
  });

  it('accepts a max fee equal to the inner per-operation fee', () => {
    const result = buildFeeBump({
      innerXdr: buildInner({ fee: '300' }).toXDR(),
      feeSource: Keypair.random().publicKey(),
      maxFee: 300n,
      networkPassphrase: Networks.TESTNET,
    });
    expect(result.totalFee).toBe('600');
  });

  it('rejects bad inputs', () => {
    const sponsor = Keypair.random();
    const base = {
      innerXdr: buildInner({ fee: '300' }).toXDR(),
      feeSource: sponsor.publicKey(),
      maxFee: 500n,
      networkPassphrase: Networks.TESTNET,
    };

    expect(() => buildFeeBump({ ...base, feeSource: 'GBAD' })).toThrow('Invalid --fee-source');
    expect(() => buildFeeBump({ ...base, signer: Keypair.random() })).toThrow(
      'does not match --fee-source',
    );
    expect(() => buildFeeBump({ ...base, innerXdr: 'not-xdr' })).toThrow(
      'not a valid transaction envelope',
    );
    expect(() => buildFeeBump({ ...base, maxFee: 299n })).toThrow(
      "below the inner transaction's per-operation fee of 300 stroops",
    );
    expect(() =>
      buildFeeBump({ ...base, innerXdr: buildInner({ fee: '0' }).toXDR(), maxFee: 99n }),
    ).toThrow(`below the network minimum of ${MIN_BASE_FEE_STROOPS} stroops`);
    expect(() => buildFeeBump({ ...base, innerXdr: buildInner({ sign: false }).toXDR() })).toThrow(
      'has no signatures',
    );
  });

  it('rejects double-wrapping an existing fee-bump envelope', () => {
    const sponsor = Keypair.random();
    const wrapped = buildFeeBump({
      innerXdr: buildInner().toXDR(),
      feeSource: sponsor.publicKey(),
      maxFee: 200n,
      networkPassphrase: Networks.TESTNET,
    });
    expect(() =>
      buildFeeBump({
        innerXdr: wrapped.xdr,
        feeSource: sponsor.publicKey(),
        maxFee: 400n,
        networkPassphrase: Networks.TESTNET,
      }),
    ).toThrow('already a FeeBumpTransaction');
  });
});

describe('xdr fee-bump command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  const stdout = (): string =>
    logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
  const stderr = (): string =>
    errorSpy.mock.calls.map((call: unknown[]) => call.map(String).join(' ')).join('\n');

  beforeEach(() => {
    configMock.value = {};
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('prints only the envelope on stdout and the hashes on stderr', async () => {
    const inner = buildInner();
    const sponsor = Keypair.random();
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'fee-bump',
      inner.toXDR(),
      '--fee-source',
      sponsor.publicKey(),
      '--max-fee',
      '400',
      '-n',
      'testnet',
    ]);

    expect(process.exitCode).toBeUndefined();
    const envelope = stdout();
    expect(TransactionBuilder.fromXDR(envelope, Networks.TESTNET)).toBeInstanceOf(
      FeeBumpTransaction,
    );
    const info = stderr();
    expect(info).toContain('Network: testnet');
    expect(info).toContain(`Fee source: ${sponsor.publicKey()}`);
    expect(info).toContain('400 stroops per operation, 800 total (inner paid 100)');
    expect(info).toContain(`Inner hash: ${Buffer.from(inner.hash()).toString('hex')}`);
    expect(info).toContain('Outer hash:');
    expect(info).toContain('Unsigned');
  });

  it('signs with --sign-env and prints JSON', async () => {
    const sponsor = Keypair.random();
    vi.stubEnv(SIGN_ENV, sponsor.secret());
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'fee-bump',
      buildInner().toXDR(),
      '--fee-source',
      sponsor.publicKey(),
      '--max-fee',
      '200',
      '--network',
      'testnet',
      '--sign-env',
      SIGN_ENV,
      '--json',
    ]);

    expect(process.exitCode).toBeUndefined();
    const json = JSON.parse(stdout());
    expect(json).toMatchObject({ network: 'testnet', signed: true, totalFee: '400' });
    const feeBump = TransactionBuilder.fromXDR(json.xdr, Networks.TESTNET) as FeeBumpTransaction;
    expect(feeBump.signatures).toHaveLength(1);
    expect(stdout()).not.toContain(sponsor.secret());
  });

  it('prints a signed note in text mode', async () => {
    const sponsor = Keypair.random();
    vi.stubEnv(SIGN_ENV, sponsor.secret());
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'fee-bump',
      buildInner().toXDR(),
      '--fee-source',
      sponsor.publicKey(),
      '--max-fee',
      '200',
      '--sign-env',
      SIGN_ENV,
    ]);
    expect(stderr()).toContain('Signed by the fee source.');
  });

  it('uses the ~/.loomrc.json network when -n is not given', async () => {
    configMock.value = { network: 'mainnet' };
    const inner = buildInner({ passphrase: Networks.PUBLIC });
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'fee-bump',
      inner.toXDR(),
      '--fee-source',
      Keypair.random().publicKey(),
      '--max-fee',
      '200',
      '--json',
    ]);
    const json = JSON.parse(stdout());
    expect(json.network).toBe('mainnet');
    // The inner hash depends on the network passphrase.
    expect(json.innerHash).toBe(Buffer.from(inner.hash()).toString('hex'));
    const decoded = TransactionBuilder.fromXDR(json.xdr, Networks.PUBLIC) as FeeBumpTransaction;
    expect(decoded.networkPassphrase).toBe(Networks.PUBLIC);
  });

  it('falls back to testnet when no network is configured', async () => {
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'fee-bump',
      buildInner().toXDR(),
      '--fee-source',
      Keypair.random().publicKey(),
      '--max-fee',
      '200',
      '--json',
    ]);
    expect(JSON.parse(stdout()).network).toBe('testnet');
  });

  it('reports errors in text and JSON modes', async () => {
    const sponsor = Keypair.random();
    const inner = buildInner({ fee: '300' }).toXDR();
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'fee-bump',
      inner,
      '--fee-source',
      sponsor.publicKey(),
      '--max-fee',
      '250',
      '-n',
      'testnet',
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ Fee-bump error:',
      expect.stringContaining('per-operation fee of 300 stroops'),
    );
    expect(logSpy).not.toHaveBeenCalled();

    process.exitCode = undefined;
    errorSpy.mockClear();
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'fee-bump',
      inner,
      '--fee-source',
      sponsor.publicKey(),
      '--max-fee',
      '400',
      '-n',
      'testnet',
      '--sign-env',
      'LOOM_TEST_FEE_BUMP_UNSET',
      '--json',
    ]);
    expect(process.exitCode).toBe(1);
    const payload = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(payload.error).toContain('LOOM_TEST_FEE_BUMP_UNSET is not set or empty');
  });

  it('reports non-Error throws as strings', async () => {
    vi.spyOn(TransactionBuilder, 'buildFeeBumpTransaction').mockImplementation(() => {
      throw 'boom';
    });
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'fee-bump',
      buildInner().toXDR(),
      '--fee-source',
      Keypair.random().publicKey(),
      '--max-fee',
      '200',
    ]);
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith('❌ Fee-bump error:', 'boom');
  });
});
