import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import {
  buildSep7TransactionUri,
  parseSep7Uri,
  signSep7UriRequest,
  verifySep7UriRequest,
} from '../sep7.js';
import { xdrCommand } from '../../commands/xdr.js';

const SEP7_PRIVATE_KEY = 'SBPOVRVKTTV7W3IOX2FJPSMPCJ5L2WU2YKTP3HCLYPXNI5MDIGREVNYC';
const SEP7_UNSIGNED_PAY_URI =
  'web+stellar:pay?destination=GCALNQQBXAPZ2WIRSDDBMSTAKCUH5SG6U76YBFLQLIXJTF7FE5AX7AOO&amount=120.1234567&memo=skdjfasf&memo_type=MEMO_TEXT&msg=pay%20me%20with%20lumens&origin_domain=someDomain.com';

function makeXdr(networkPassphrase = Networks.TESTNET, operationCount = 1): string {
  const source = Keypair.random();
  const builder = new TransactionBuilder(new Account(source.publicKey(), '42'), {
    fee: '100',
    networkPassphrase,
  });
  for (let index = 0; index < operationCount; index += 1) {
    builder.addOperation(
      Operation.payment({
        destination: Keypair.random().publicKey(),
        asset: Asset.native(),
        amount: '1',
      }),
    );
  }
  return builder.setTimeout(180).build().toXdr();
}

describe('SEP-0007 URI helpers', () => {
  it('generates a spec-compliant tx URI with URL-encoded optional fields', () => {
    const xdr = makeXdr();
    const result = buildSep7TransactionUri(xdr, {
      callback: 'url:https://sign.example.com/callback?ref=123',
      msg: 'invoice #42 & payment',
      networkPassphrase: Networks.TESTNET,
    });

    const parsed = new URL(result.uri);
    expect(parsed.protocol).toBe('web+stellar:');
    expect(parsed.pathname).toBe('tx');
    expect(parsed.searchParams.get('xdr')).toBe(xdr);
    expect(parsed.searchParams.get('callback')).toBe(
      'url:https://sign.example.com/callback?ref=123',
    );
    expect(parsed.searchParams.get('msg')).toBe('invoice #42 & payment');
    expect(parsed.searchParams.get('network_passphrase')).toBe(Networks.TESTNET);
    expect(result.transaction?.operationCount).toBe(1);
    expect(result.warnings).toEqual([]);
  });

  it('omits network_passphrase for the public network by default', () => {
    const result = buildSep7TransactionUri(makeXdr(Networks.PUBLIC));
    expect(result.parameters.network_passphrase).toBeUndefined();
    expect(result.uri).not.toContain('network_passphrase=');
  });

  it('rejects invalid XDR before creating a URI', () => {
    expect(() => buildSep7TransactionUri('not-valid-xdr')).toThrow(
      /Invalid TransactionEnvelope XDR/,
    );
  });

  it('requires origin_domain and a signing key together', () => {
    expect(() => buildSep7TransactionUri(makeXdr(), { originDomain: 'example.com' })).toThrow(
      /require both/,
    );
    expect(() =>
      buildSep7TransactionUri(makeXdr(), { signingSecret: SEP7_PRIVATE_KEY }),
    ).toThrow(/require both/);
  });

  it('matches the published SEP-0007 Ed25519 signature example', () => {
    const signature = signSep7UriRequest(SEP7_UNSIGNED_PAY_URI, SEP7_PRIVATE_KEY);
    expect(signature).toBe(
      'tbsLtlK/fouvRWk2UWFP47yHYeI1g1NEC/fEQvuXG6V8P+beLxplYbOVtTk1g94Wp97cHZ3pVJy/tZNYobl3Cw==',
    );
    expect(
      verifySep7UriRequest(
        SEP7_UNSIGNED_PAY_URI,
        signature,
        Keypair.fromSecret(SEP7_PRIVATE_KEY).publicKey(),
      ),
    ).toBe(true);
  });

  it('generates a URI signature from origin_domain and a local signing key', () => {
    const result = buildSep7TransactionUri(makeXdr(), {
      originDomain: 'wallet.example.com',
      signingSecret: SEP7_PRIVATE_KEY,
    });
    expect(result.uri).toContain('&signature=');
    expect(result.signature).toEqual({
      present: true,
      verified: true,
      publicKey: Keypair.fromSecret(SEP7_PRIVATE_KEY).publicKey(),
    });
    expect(
      result.uri.endsWith('signature=' + encodeURIComponent(result.parameters.signature)),
    ).toBe(true);
  });

  it('rejects invalid domain names and callback URLs', () => {
    expect(() =>
      buildSep7TransactionUri(makeXdr(), { originDomain: 'https://example.com' }),
    ).toThrow(/fully qualified domain name/);
    expect(() =>
      buildSep7TransactionUri(makeXdr(), { callback: 'javascript:alert(1)' }),
    ).toThrow(/callback/);
    expect(() =>
      buildSep7TransactionUri(makeXdr(), { callback: 'url:not-a-url' }),
    ).toThrow(/callback/);
  });

  it('rejects msg values above the SEP-0007 300-character limit', () => {
    expect(() => buildSep7TransactionUri(makeXdr(), { msg: 'x'.repeat(301) })).toThrow(
      /300 characters/,
    );
  });

  it('parses tx URIs and summarizes embedded transaction XDR', () => {
    const xdr = makeXdr(Networks.TESTNET, 2);
    const uri = buildSep7TransactionUri(xdr, {
      callback: 'url:https://wallet.example.com/return',
      networkPassphrase: Networks.TESTNET,
      msg: 'hello',
    }).uri;
    const result = parseSep7Uri(uri);

    expect(result.operation).toBe('tx');
    expect(result.parameters.xdr).toBe(xdr);
    expect(result.transaction?.operationCount).toBe(2);
    expect(result.transaction?.operationTypes).toEqual(['payment', 'payment']);
  });

  it('parses valid pay URIs with native assets and optional fields', () => {
    const destination = Keypair.random().publicKey();
    const uri =
      'web+stellar:pay?destination=' +
      destination +
      '&amount=10.1234567&memo=invoice%2042&memo_type=MEMO_TEXT&msg=please%20pay';
    const result = parseSep7Uri(uri);

    expect(result.operation).toBe('pay');
    expect(result.parameters.destination).toBe(destination);
    expect(result.parameters.amount).toBe('10.1234567');
    expect(result.transaction).toBeNull();
  });

  it('accepts muxed destinations and validates credit asset issuer keys', () => {
    const destination = Keypair.random().publicKey();
    const muxed = StrKey.encodeMed25519PublicKey(
      Buffer.concat([StrKey.decodeEd25519PublicKey(destination), Buffer.alloc(8)]),
    );
    const issuer = Keypair.random().publicKey();
    const uri =
      'web+stellar:pay?destination=' +
      muxed +
      '&asset_code=USDC&asset_issuer=' +
      issuer;
    expect(parseSep7Uri(uri).parameters.asset_issuer).toBe(issuer);
  });

  it('rejects malformed URI schemes and missing required parameters', () => {
    expect(() => parseSep7Uri('https://example.com')).toThrow(/scheme or operation/);
    expect(() => parseSep7Uri('web+stellar:pay?amount=1')).toThrow(/destination/);
    expect(() => parseSep7Uri('web+stellar:tx?callback=url%3Ahttps%3A%2F%2Fexample.com')).toThrow(
      /required xdr/,
    );
  });

  it('rejects invalid destination and issuer StrKeys', () => {
    expect(() => parseSep7Uri('web+stellar:pay?destination=GINVALID')).toThrow(/destination/);
    expect(() =>
      parseSep7Uri(
        'web+stellar:pay?destination=' +
          Keypair.random().publicKey() +
          '&asset_code=USD&asset_issuer=GINVALID',
      ),
    ).toThrow(/asset_issuer/);
  });

  it('rejects incomplete assets, malformed amounts, and unsupported memos', () => {
    const destination = Keypair.random().publicKey();
    expect(() =>
      parseSep7Uri('web+stellar:pay?destination=' + destination + '&asset_code=USD'),
    ).toThrow(/asset_code and asset_issuer/);
    expect(() =>
      parseSep7Uri('web+stellar:pay?destination=' + destination + '&amount=1.12345678'),
    ).toThrow(/amount/);
    expect(() =>
      parseSep7Uri('web+stellar:pay?destination=' + destination + '&memo=bad&memo_type=MEMO_HASH'),
    ).toThrow(/32-byte/);
    expect(() =>
      parseSep7Uri('web+stellar:pay?destination=' + destination + '&memo=x&memo_type=UNKNOWN'),
    ).toThrow(/memo_type/);
  });

  it('rejects invalid embedded transaction XDR and malformed percent-encoding', () => {
    expect(() => parseSep7Uri('web+stellar:tx?xdr=not-valid-xdr')).toThrow(
      /Invalid embedded TransactionEnvelope XDR/,
    );
    expect(() =>
      parseSep7Uri('web+stellar:pay?destination=' + Keypair.random().publicKey() + '&msg=%ZZ'),
    ).toThrow(/malformed query/);
  });

  it('rejects duplicate query parameters and non-final signatures', () => {
    const destination = Keypair.random().publicKey();
    expect(() =>
      parseSep7Uri('web+stellar:pay?destination=' + destination + '&destination=' + destination),
    ).toThrow(/duplicate query parameter/);
    expect(() =>
      parseSep7Uri(
        'web+stellar:pay?destination=' +
          destination +
          '&origin_domain=example.com&signature=AAAA&msg=too-late',
      ),
    ).toThrow(/final URI query parameter/);
  });

  it('verifies valid signatures and rejects tampering', () => {
    const uri = buildSep7TransactionUri(makeXdr(), {
      originDomain: 'wallet.example.com',
      signingSecret: SEP7_PRIVATE_KEY,
    }).uri;
    const publicKey = Keypair.fromSecret(SEP7_PRIVATE_KEY).publicKey();
    const parsed = parseSep7Uri(uri, { verifyPublicKey: publicKey });

    expect(parsed.signature).toEqual({ present: true, verified: true, publicKey });
    const tampered = uri.replace('wallet.example.com', 'attacker.example.com');
    expect(() => parseSep7Uri(tampered, { verifyPublicKey: publicKey })).toThrow(
      /verification failed/,
    );
  });

  it(
    'requires origin_domain and signature as a pair and supports an unverified parse state',
    () => {
      const destination = Keypair.random().publicKey();
      expect(() =>
        parseSep7Uri('web+stellar:pay?destination=' + destination + '&origin_domain=example.com'),
      ).toThrow(/must be supplied together/);

      const signed = buildSep7TransactionUri(makeXdr(), {
        originDomain: 'wallet.example.com',
        signingSecret: SEP7_PRIVATE_KEY,
      }).uri;
      const unverified = parseSep7Uri(signed);
      expect(unverified.signature?.verified).toBeNull();
      expect(unverified.warnings.join(' ')).toContain('has not been verified');
      expect(() =>
        parseSep7Uri(signed, { verifyPublicKey: Keypair.random().publicKey() }),
      ).toThrow(/verification failed/);
    },
  );

  it('warns when a URI exceeds the practical 2048-character compatibility threshold', () => {
    const destination = Keypair.random().publicKey();
    const longUri =
      'web+stellar:pay?destination=' + destination + '&extra=' + 'x'.repeat(2100);
    expect(parseSep7Uri(longUri).warnings.join(' ')).toContain('Long deep links may be truncated');
  });
});

describe('xdr sep7 CLI command', () => {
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

  it('prints parsed pay URI JSON', async () => {
    const destination = Keypair.random().publicKey();
    await xdrCommand.parseAsync([
      'node',
      'xdr',
      'sep7',
      '--parse',
      'web+stellar:pay?destination=' + destination,
      '--json',
    ]);
    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(String(logSpy.mock.calls[0][0])).operation).toBe('pay');
  });

  it('sets exitCode 1 for malformed URIs', async () => {
    await xdrCommand.parseAsync(['node', 'xdr', 'sep7', '--parse', 'https://example.com']);
    expect(errorSpy).toHaveBeenCalledWith('Failed to process SEP-0007 URI:', expect.any(String));
    expect(process.exitCode).toBe(1);
  });

  it('requires exactly one of --from-xdr or --parse', async () => {
    await xdrCommand.parseAsync(['node', 'xdr', 'sep7']);
    expect(errorSpy).toHaveBeenCalledWith(
      '❌ SEP-0007 input error:',
      'Provide exactly one of --from-xdr or --parse.',
    );
    expect(process.exitCode).toBe(1);
  });
});
