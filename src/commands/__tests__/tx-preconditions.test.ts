import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
} from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  config: {} as Record<string, string>,
}));

vi.mock('../config.js', () => ({
  readConfig: () => state.config,
}));

import { Command } from 'commander';
import {
  MAX_EXTRA_SIGNERS,
  attachPreconditions,
  collectExtraSigner,
  formatPreconditions,
  isValidExtraSigner,
  parseNonNegativeBigInt,
  parseNonNegativeInteger,
  preconditionsCommand,
  validatePreconditions,
} from '../tx-preconditions.js';
import { txCommand } from '../tx.js';

/**
 * A minimal `tx` parent so the subcommand can be driven through the same argv
 * shape a user types, without pulling in every other tx subcommand.
 */
const harness = new Command('tx');
harness.addCommand(preconditionsCommand);

const SOURCE = Keypair.random();
const SIGNER = Keypair.random();

/** An unsigned payment envelope, as a user would pipe in. */
function buildEnvelope(sign = false): string {
  const tx = new TransactionBuilder(new Account(SOURCE.publicKey(), '1'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.payment({
        destination: SIGNER.publicKey(),
        asset: Asset.native(),
        amount: '1',
      }),
    )
    .setTimeout(300)
    .build();
  if (sign) tx.sign(SOURCE);
  return tx.toXDR();
}

beforeEach(() => {
  state.config = {};
  process.exitCode = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe('isValidExtraSigner', () => {
  it('accepts an ed25519 account address', () => {
    expect(isValidExtraSigner(SIGNER.publicKey())).toBe(true);
  });

  it('accepts a signed payload address', () => {
    const payload = StrKey.encodeSignedPayload(
      Buffer.concat([
        StrKey.decodeEd25519PublicKey(SIGNER.publicKey()),
        Buffer.from([0, 0, 0, 4]),
        Buffer.from([1, 2, 3, 4]),
      ]),
    );

    expect(isValidExtraSigner(payload)).toBe(true);
  });

  it('accepts pre-auth (T) and hash-preimage (X) signer keys', () => {
    // The SDK ships no validator for these, so the StrKey form is checked.
    expect(isValidExtraSigner(`T${'A'.repeat(55)}`)).toBe(true);
    expect(isValidExtraSigner(`X${'A'.repeat(55)}`)).toBe(true);
  });

  it.each(['', 'nonsense', 'MABC', `T${'A'.repeat(54)}`, SOURCE.secret()])(
    'rejects %o',
    (input) => {
      expect(isValidExtraSigner(input)).toBe(false);
    },
  );
});

describe('option parsing', () => {
  it.each(['-1', '1.5', 'abc', ''])('rejects %o as a non-negative integer', (input) => {
    expect(() => parseNonNegativeInteger(input, '--min-ledger')).toThrow(/Invalid --min-ledger/);
  });

  it('accepts zero, which CAP-21 uses to mean unbounded', () => {
    expect(parseNonNegativeInteger('0', '--max-ledger')).toBe(0);
  });

  it('rejects an integer beyond safe range rather than silently rounding', () => {
    expect(() => parseNonNegativeInteger('9007199254740993', '--min-ledger')).toThrow(/too large/);
  });

  it('parses a 64-bit sequence value without losing precision', () => {
    // Sequence numbers exceed Number.MAX_SAFE_INTEGER, so they must stay bigint.
    expect(parseNonNegativeBigInt('9223372036854775807', '--min-seq-num')).toBe(
      9223372036854775807n,
    );
  });

  it('rejects a negative big integer', () => {
    expect(() => parseNonNegativeBigInt('-5', '--min-seq-age')).toThrow(/Invalid --min-seq-age/);
  });
});

describe('collectExtraSigner', () => {
  it('accumulates valid signers', () => {
    expect(collectExtraSigner(SIGNER.publicKey(), [SOURCE.publicKey()])).toEqual([
      SOURCE.publicKey(),
      SIGNER.publicKey(),
    ]);
  });

  it('rejects an invalid signer key', () => {
    expect(() => collectExtraSigner('nope')).toThrow(/Invalid --extra-signer/);
  });

  it(`refuses more than the CAP-21 limit of ${MAX_EXTRA_SIGNERS}`, () => {
    const two = [SOURCE.publicKey(), SIGNER.publicKey()];

    expect(() => collectExtraSigner(Keypair.random().publicKey(), two)).toThrow(
      /at most 2 extra signers/,
    );
  });
});

describe('validatePreconditions', () => {
  it('rejects an inverted ledger bound', () => {
    expect(() => validatePreconditions({ minLedger: 200, maxLedger: 100 })).toThrow(
      /could never validate/,
    );
  });

  it('allows maxLedger of 0, which means unbounded', () => {
    expect(() => validatePreconditions({ minLedger: 200, maxLedger: 0 })).not.toThrow();
  });

  it('allows equal bounds', () => {
    expect(() => validatePreconditions({ minLedger: 100, maxLedger: 100 })).not.toThrow();
  });

  it('rejects more than two extra signers', () => {
    expect(() =>
      validatePreconditions({
        extraSigners: [SOURCE.publicKey(), SIGNER.publicKey(), Keypair.random().publicKey()],
      }),
    ).toThrow(/at most 2 extra signers/);
  });

  it('refuses a no-op invocation rather than rewriting the envelope for nothing', () => {
    expect(() => validatePreconditions({})).toThrow(/No preconditions given/);
  });
});

describe('attachPreconditions', () => {
  it('attaches every CAP-21 field and produces a decodable envelope', () => {
    const result = attachPreconditions(buildEnvelope(), Networks.TESTNET, {
      minLedger: 100,
      maxLedger: 200,
      minAccountSequence: '5',
      minAccountSequenceAge: 60n,
      minAccountSequenceLedgerGap: 3,
      extraSigners: [SIGNER.publicKey()],
    });

    expect(result).toMatchObject({
      ledgerBounds: { minLedger: 100, maxLedger: 200 },
      minAccountSequence: '5',
      minAccountSequenceAge: '60',
      minAccountSequenceLedgerGap: 3,
      extraSigners: [SIGNER.publicKey()],
    });

    const reparsed = TransactionBuilder.fromXDR(result.xdr, Networks.TESTNET);
    expect('ledgerBounds' in reparsed ? reparsed.ledgerBounds : null).toMatchObject({
      minLedger: 100,
      maxLedger: 200,
    });
  });

  it('reports the signatures it dropped', () => {
    // Preconditions are covered by the signature payload, so an existing
    // signature is void once they change.
    const result = attachPreconditions(buildEnvelope(true), Networks.TESTNET, { minLedger: 1 });

    expect(result.signaturesDropped).toBe(1);
    expect(TransactionBuilder.fromXDR(result.xdr, Networks.TESTNET).signatures).toHaveLength(0);
  });

  it('reports zero dropped signatures for an unsigned envelope', () => {
    expect(
      attachPreconditions(buildEnvelope(), Networks.TESTNET, { minLedger: 1 }).signaturesDropped,
    ).toBe(0);
  });

  it('attaches a lower bound alone, leaving the upper unbounded', () => {
    const result = attachPreconditions(buildEnvelope(), Networks.TESTNET, { minLedger: 42 });

    expect(result.ledgerBounds).toMatchObject({ minLedger: 42, maxLedger: 0 });
  });

  it('preserves a 64-bit sequence number exactly', () => {
    const result = attachPreconditions(buildEnvelope(), Networks.TESTNET, {
      minAccountSequence: '9223372036854775807',
    });

    expect(result.minAccountSequence).toBe('9223372036854775807');
  });

  it('rejects an envelope that is not valid XDR', () => {
    expect(() => attachPreconditions('not-xdr', Networks.TESTNET, { minLedger: 1 })).toThrow(
      /Could not decode transaction envelope/,
    );
  });

  it('rejects a fee-bump envelope, which cannot carry preconditions', () => {
    const inner = TransactionBuilder.fromXDR(buildEnvelope(true), Networks.TESTNET);
    const feeBump = TransactionBuilder.buildFeeBumpTransaction(
      SOURCE,
      '200',
      inner as never,
      Networks.TESTNET,
    );

    expect(() => attachPreconditions(feeBump.toXDR(), Networks.TESTNET, { minLedger: 1 })).toThrow(
      /Fee-bump/,
    );
  });

  it('propagates the no-preconditions guard', () => {
    expect(() => attachPreconditions(buildEnvelope(), Networks.TESTNET, {})).toThrow(
      /No preconditions given/,
    );
  });

  it('tolerates surrounding whitespace in the envelope argument', () => {
    const result = attachPreconditions(`  ${buildEnvelope()}\n`, Networks.TESTNET, {
      minLedger: 7,
    });

    expect(result.ledgerBounds?.minLedger).toBe(7);
  });
});

describe('formatPreconditions', () => {
  it('shows every attached value', () => {
    const output = formatPreconditions(
      attachPreconditions(buildEnvelope(), Networks.TESTNET, {
        minLedger: 10,
        maxLedger: 20,
        extraSigners: [SIGNER.publicKey()],
      }),
    );

    expect(output).toContain('10 → 20');
    expect(output).toContain(SIGNER.publicKey());
  });

  it('marks absent values rather than leaving blanks', () => {
    const output = formatPreconditions(
      attachPreconditions(buildEnvelope(), Networks.TESTNET, { minAccountSequence: '3' }),
    );

    expect(output).toContain('(none)');
    expect(output).toContain('3');
  });
});

describe('command wiring', () => {
  it('is registered as a tx subcommand', () => {
    expect(txCommand.commands.map((c) => c.name())).toContain('preconditions');
  });

  it('prints the summary and XDR, warning about dropped signatures', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await harness.parseAsync([
      'node',
      'loom',
      'preconditions',
      buildEnvelope(true),
      '--min-ledger',
      '5',
    ]);

    expect(process.exitCode).toBeUndefined();
    expect(errorSpy.mock.calls.flat().join(' ')).toMatch(/Dropped 1 existing signature/);
    expect(logSpy.mock.calls.flat().join('\n')).toContain('Preconditions attached:');
  });

  it('does not warn when the envelope was unsigned', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await harness.parseAsync([
      'node',
      'loom',
      'preconditions',
      buildEnvelope(),
      '--min-ledger',
      '5',
    ]);

    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('emits JSON with the summary and XDR under --json', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await harness.parseAsync([
      'node',
      'loom',
      'preconditions',
      buildEnvelope(),
      '--min-seq-age',
      '90',
      '--json',
    ]);

    const payload = JSON.parse(logSpy.mock.calls[0]?.[0] as string) as Record<string, unknown>;
    expect(payload).toMatchObject({ minAccountSequenceAge: '90' });
    expect(typeof payload.xdr).toBe('string');
  });

  it('reports an inverted ledger bound as JSON with a failing exit code', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await harness.parseAsync([
      'node',
      'loom',
      'preconditions',
      buildEnvelope(),
      '--min-ledger',
      '200',
      '--max-ledger',
      '100',
      '--json',
    ]);

    expect(process.exitCode).toBe(1);
    expect(JSON.parse(errorSpy.mock.calls[0]?.[0] as string)).toHaveProperty('error');
  });

  it('fails on an undecodable envelope', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await harness.parseAsync(['node', 'loom', 'preconditions', 'garbage', '--min-ledger', '1']);

    expect(process.exitCode).toBe(1);
    expect(errorSpy.mock.calls.flat().join(' ')).toMatch(/Could not decode/);
  });

  it('honours an explicit --network-passphrase', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await harness.parseAsync([
      'node',
      'loom',
      'preconditions',
      buildEnvelope(),
      '--network-passphrase',
      Networks.TESTNET,
      '--min-ledger',
      '1',
      '--json',
    ]);

    expect(process.exitCode).toBeUndefined();
    expect(logSpy).toHaveBeenCalled();
  });

  it('uses the saved network when --network was not given on the command line', async () => {
    state.config = { network: 'testnet' };
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await harness.parseAsync([
      'node',
      'loom',
      'preconditions',
      buildEnvelope(),
      '--min-ledger',
      '1',
      '--json',
    ]);

    expect(logSpy).toHaveBeenCalled();
  });
});
