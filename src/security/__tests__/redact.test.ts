import { describe, expect, it } from 'vitest';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { REDACTED_SECRET, redactSecrets, sanitizeError } from '../redact.js';

const MNEMONIC_12 =
  'abandon ability able about above absent absorb abstract absurd abuse access accident';
const MNEMONIC_24 =
  'abandon ability able about above absent absorb abstract absurd abuse access accident ' +
  'account accuse achieve acid acoustic acquire across act action actor actress actual';

describe('redactSecrets', () => {
  it('redacts valid Stellar secret seeds embedded in text and JSON', () => {
    const secret = Keypair.random().secret();
    expect(redactSecrets(secret)).toBe(REDACTED_SECRET);
    expect(redactSecrets(`seed=${secret}&next=1`)).toBe(`seed=${REDACTED_SECRET}&next=1`);
    expect(redactSecrets(JSON.stringify({ secretKey: secret }))).toBe(
      JSON.stringify({ secretKey: REDACTED_SECRET }),
    );
  });

  it('does not redact invalid seeds or seeds embedded in longer base32 tokens', () => {
    const invalid = `S${'A'.repeat(55)}`;
    expect(StrKey.isValidEd25519SecretSeed(invalid)).toBe(false);
    expect(redactSecrets(invalid)).toBe(invalid);

    const secret = Keypair.random().secret();
    expect(redactSecrets(`prefix${secret}suffix`)).toBe(`prefix${secret}suffix`);
  });

  it('redacts 12-word and 24-word mnemonic phrases', () => {
    expect(redactSecrets(`phrase: ${MNEMONIC_12} end`)).toBe(`phrase: ${REDACTED_SECRET} end`);
    expect(redactSecrets(MNEMONIC_24)).toBe(REDACTED_SECRET);
    expect(redactSecrets(`note: ${MNEMONIC_24} suffix`)).toBe(`note: ${REDACTED_SECRET} suffix`);
  });

  it('redacts bearer tokens while preserving the scheme', () => {
    expect(redactSecrets('Authorization: Bearer abc.DEF-123_~+/=')).toBe(
      `Authorization: Bearer ${REDACTED_SECRET}`,
    );
    expect(redactSecrets('bearer t0k3n')).toBe(`Bearer ${REDACTED_SECRET}`);
  });

  it('leaves public keys, contract IDs, muxed accounts, hashes, and XDR untouched', () => {
    const publicKey = Keypair.random().publicKey();
    const contractId = StrKey.encodeContract(Buffer.alloc(32, 9));
    const muxed = 'MAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const txHash = 'a'.repeat(64);
    const xdr = Buffer.from('hello stellar xdr').toString('base64');
    const text = [publicKey, contractId, muxed, txHash, xdr].join(' ');
    expect(redactSecrets(text)).toBe(text);
  });

  it('is idempotent', () => {
    const secret = Keypair.random().secret();
    const once = redactSecrets(`Bearer ${secret}`);
    expect(once).toBe(`Bearer ${REDACTED_SECRET}`);
    expect(redactSecrets(once)).toBe(once);
  });
});

describe('sanitizeError', () => {
  it('redacts strings, errors, stacks, custom properties, and nested causes', () => {
    const secret = Keypair.random().secret();
    const root = new Error(`boom ${secret}`);
    root.name = `SecretError ${secret}`;
    root.stack = `Error: ${secret}\n    at test`;
    const cause = new Error(`cause ${secret}`);
    Object.assign(root, { cause, meta: { nested: [secret, 7] } });

    const safe = sanitizeError(root) as Error & {
      meta: { nested: [string, number] };
      cause: Error;
    };
    expect(safe).toBeInstanceOf(Error);
    expect(safe).not.toBe(root);
    expect(safe.message).toBe(`boom ${REDACTED_SECRET}`);
    expect(safe.name).toBe(`SecretError ${REDACTED_SECRET}`);
    expect(safe.stack).toContain(REDACTED_SECRET);
    expect(safe.stack).not.toContain(secret);
    expect(safe.cause.message).toBe(`cause ${REDACTED_SECRET}`);
    expect(safe.meta).toEqual({ nested: [REDACTED_SECRET, 7] });
  });

  it('redacts passphrase-shaped keys at any depth', () => {
    expect(
      sanitizeError({
        networkPassphrase: 'Test SDF Network ; September 2015',
        nested: { network_passphrase: 'x', passphrase: 'y', network: 'testnet' },
      }),
    ).toEqual({
      networkPassphrase: REDACTED_SECRET,
      nested: {
        network_passphrase: REDACTED_SECRET,
        passphrase: REDACTED_SECRET,
        network: 'testnet',
      },
    });
    const error = new Error('boom') as Error & Record<string, unknown>;
    error.networkPassphrase = 'Test SDF Network ; September 2015';
    expect((sanitizeError(error) as Record<string, unknown>).networkPassphrase).toBe(
      REDACTED_SECRET,
    );
  });

  it('handles primitives, arrays, plain objects, and circular references', () => {
    const secret = Keypair.random().secret();
    expect(sanitizeError(secret)).toBe(REDACTED_SECRET);
    expect(sanitizeError(42)).toBe(42);
    expect(sanitizeError(null)).toBeNull();
    expect(sanitizeError([secret, { nested: secret }])).toEqual([
      REDACTED_SECRET,
      { nested: REDACTED_SECRET },
    ]);

    const circular: Record<string, unknown> = { secret };
    circular.self = circular;
    const safeCircular = sanitizeError(circular) as Record<string, unknown>;
    expect(safeCircular.secret).toBe(REDACTED_SECRET);
    expect(safeCircular.self).toBe(safeCircular);

    const circularError = new Error(secret);
    circularError.cause = circularError;
    const safeError = sanitizeError(circularError) as Error;
    expect(safeError.message).toBe(REDACTED_SECRET);
    expect(safeError.cause).toBe(safeError);
  });
});
