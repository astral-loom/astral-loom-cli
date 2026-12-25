/**
 * `loom tx preconditions` — attach CAP-21 preconditions to an unsigned envelope.
 *
 * Kept in its own module, like tx-build.ts and tx-payment.ts, so src/commands/tx.ts
 * stays a thin composition root rather than growing another few hundred lines.
 */
import { Command } from 'commander';
import { Networks, StrKey, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { resolveNetwork } from '../network.js';
import { errorSafe, logSafe } from '../utils/logger.js';
import { redactSecrets } from '../security/redact.js';

/** CAP-21 allows at most two extra signers on a transaction. */
export const MAX_EXTRA_SIGNERS = 2;

/** The CAP-21 preconditions this command can attach. */
export interface PreconditionInputs {
  minLedger?: number;
  maxLedger?: number;
  minAccountSequence?: string;
  minAccountSequenceAge?: bigint;
  minAccountSequenceLedgerGap?: number;
  extraSigners?: string[];
}

/** What the command reports back, in JSON mode and in the table. */
export interface PreconditionsResult {
  ledgerBounds: { minLedger: number; maxLedger: number } | null;
  minAccountSequence: string | null;
  minAccountSequenceAge: string | null;
  minAccountSequenceLedgerGap: number | null;
  extraSigners: string[];
  signaturesDropped: number;
  xdr: string;
}

/**
 * Whether a key may be used as a CAP-21 extra signer.
 *
 * CAP-21 admits ed25519 accounts (`G`), pre-authorised transaction hashes
 * (`T`), SHA-256 hash preimages (`X`) and signed payloads (`P`). The SDK only
 * ships validators for the first and last, so the hash forms are checked on
 * their StrKey prefix and length.
 */
export function isValidExtraSigner(key: string): boolean {
  const trimmed = key.trim();
  if (StrKey.isValidEd25519PublicKey(trimmed)) return true;
  if (StrKey.isValidSignedPayload(trimmed)) return true;
  // T and X are both 32-byte payloads, so they share the 56-character form.
  return /^[TX][A-Z2-7]{55}$/.test(trimmed);
}

/** Parse a non-negative integer CLI option. */
export function parseNonNegativeInteger(value: string, flag: string): number {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${flag} value: "${value}". Expected a non-negative integer.`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Invalid ${flag} value: "${value}". Number is too large.`);
  }
  return parsed;
}

/** Parse a non-negative big integer CLI option, for 64-bit sequence fields. */
export function parseNonNegativeBigInt(value: string, flag: string): bigint {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${flag} value: "${value}". Expected a non-negative integer.`);
  }
  return BigInt(trimmed);
}

export function collectExtraSigner(value: string, previous: string[] = []): string[] {
  if (!isValidExtraSigner(value)) {
    throw new Error(
      `Invalid --extra-signer value: "${value}". Expected a G, T, X, or P StrKey address.`,
    );
  }
  const next = [...previous, value.trim()];
  if (next.length > MAX_EXTRA_SIGNERS) {
    throw new Error(`CAP-21 allows at most ${MAX_EXTRA_SIGNERS} extra signers.`);
  }
  return next;
}

/**
 * Reject precondition combinations the network would, before building.
 *
 * An inverted ledger bound produces a transaction that can never validate, so
 * it is caught here rather than at submission.
 */
export function validatePreconditions(inputs: PreconditionInputs): void {
  const { minLedger, maxLedger } = inputs;
  if (
    minLedger !== undefined &&
    maxLedger !== undefined &&
    maxLedger !== 0 &&
    minLedger > maxLedger
  ) {
    throw new Error(
      `--min-ledger (${minLedger}) cannot exceed --max-ledger (${maxLedger}); the transaction could never validate.`,
    );
  }
  if ((inputs.extraSigners?.length ?? 0) > MAX_EXTRA_SIGNERS) {
    throw new Error(`CAP-21 allows at most ${MAX_EXTRA_SIGNERS} extra signers.`);
  }
  if (
    minLedger === undefined &&
    maxLedger === undefined &&
    inputs.minAccountSequence === undefined &&
    inputs.minAccountSequenceAge === undefined &&
    inputs.minAccountSequenceLedgerGap === undefined &&
    (inputs.extraSigners?.length ?? 0) === 0
  ) {
    throw new Error('No preconditions given. Pass at least one precondition flag.');
  }
}

/**
 * Attach CAP-21 preconditions to an unsigned transaction envelope.
 *
 * The transaction is rebuilt rather than mutated, because preconditions are
 * covered by the signature payload: any existing signature is void once they
 * change. `cloneFrom` therefore drops signatures, and the count is reported
 * so the caller learns what was discarded instead of discovering it at
 * submission.
 */
export function attachPreconditions(
  envelopeXdr: string,
  networkPassphrase: string,
  inputs: PreconditionInputs,
): PreconditionsResult {
  validatePreconditions(inputs);

  let parsed: Transaction;
  try {
    const candidate = TransactionBuilder.fromXDR(envelopeXdr.trim(), networkPassphrase);
    if ('innerTransaction' in candidate) {
      throw new Error('Fee-bump transactions cannot carry preconditions; pass the inner envelope.');
    }
    parsed = candidate;
  } catch (error) {
    if (error instanceof Error && error.message.includes('Fee-bump')) throw error;
    throw new Error(
      `Could not decode transaction envelope: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  const signaturesDropped = parsed.signatures.length;
  const builder = TransactionBuilder.cloneFrom(parsed);

  if (inputs.minLedger !== undefined || inputs.maxLedger !== undefined) {
    builder.setLedgerbounds(inputs.minLedger ?? 0, inputs.maxLedger ?? 0);
  }
  if (inputs.minAccountSequence !== undefined) {
    builder.setMinAccountSequence(inputs.minAccountSequence);
  }
  if (inputs.minAccountSequenceAge !== undefined) {
    builder.setMinAccountSequenceAge(inputs.minAccountSequenceAge);
  }
  if (inputs.minAccountSequenceLedgerGap !== undefined) {
    builder.setMinAccountSequenceLedgerGap(inputs.minAccountSequenceLedgerGap);
  }
  if (inputs.extraSigners && inputs.extraSigners.length > 0) {
    builder.setExtraSigners(inputs.extraSigners);
  }

  const rebuilt = builder.build();

  // `rebuilt.extraSigners` holds XDR SignerKey unions, not StrKeys, so the
  // validated inputs are reported instead — but only after confirming the
  // rebuilt transaction really carries them.
  const requestedSigners = inputs.extraSigners ?? [];
  const attachedCount = rebuilt.extraSigners?.length ?? 0;
  if (attachedCount !== requestedSigners.length) {
    throw new Error(
      `Expected ${requestedSigners.length} extra signer(s) on the rebuilt transaction, found ${attachedCount}.`,
    );
  }

  return {
    ledgerBounds: rebuilt.ledgerBounds
      ? {
          minLedger: rebuilt.ledgerBounds.minLedger,
          maxLedger: rebuilt.ledgerBounds.maxLedger,
        }
      : null,
    minAccountSequence: rebuilt.minAccountSequence ?? null,
    minAccountSequenceAge:
      rebuilt.minAccountSequenceAge === undefined ? null : String(rebuilt.minAccountSequenceAge),
    minAccountSequenceLedgerGap: rebuilt.minAccountSequenceLedgerGap ?? null,
    extraSigners: [...requestedSigners],
    signaturesDropped,
    xdr: rebuilt.toXDR(),
  };
}

/** Render the resulting preconditions for a terminal. */
export function formatPreconditions(result: PreconditionsResult): string {
  const lines = ['Preconditions attached:'];
  lines.push(
    result.ledgerBounds
      ? `  Ledger bounds            ${result.ledgerBounds.minLedger} → ${result.ledgerBounds.maxLedger}`
      : '  Ledger bounds            (none)',
  );
  lines.push(`  Min account sequence     ${result.minAccountSequence ?? '(none)'}`);
  lines.push(`  Min account seq age      ${result.minAccountSequenceAge ?? '(none)'}`);
  lines.push(`  Min account seq gap      ${result.minAccountSequenceLedgerGap ?? '(none)'}`);
  lines.push(
    `  Extra signers            ${result.extraSigners.length > 0 ? result.extraSigners.join(', ') : '(none)'}`,
  );
  return lines.join('\n');
}

function resolveNetworkPassphrase(
  optionNetwork: string | undefined,
  explicitPassphrase: string | undefined,
  fromCli: boolean,
): string {
  if (explicitPassphrase) return explicitPassphrase;
  const savedConfig = readConfig();
  const targetNetwork = fromCli
    ? (optionNetwork ?? 'testnet')
    : savedConfig.network || optionNetwork || 'testnet';
  return resolveNetwork(targetNetwork).networkPassphrase ?? Networks.TESTNET;
}

export const preconditionsCommand = new Command('preconditions')
  .argument('<xdrString>', 'Base64 transaction envelope XDR')
  .description('Attach CAP-21 preconditions to an unsigned transaction envelope')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--network-passphrase <passphrase>', 'Explicit network passphrase')
  .option('--min-ledger <n>', 'Earliest ledger the transaction is valid in')
  .option('--max-ledger <n>', 'Latest ledger the transaction is valid in (0 means unbounded)')
  .option('--min-seq-num <n>', 'Minimum source account sequence number')
  .option('--min-seq-age <sec>', 'Minimum source account sequence age, in seconds')
  .option('--min-seq-ledger-gap <n>', 'Minimum ledger gap since the source account last changed')
  .option(
    '--extra-signer <key>',
    'Extra required signer (repeatable, max 2)',
    collectExtraSigner,
    [],
  )
  .option('--json', 'Output the preconditions summary and XDR as JSON')
  .action(
    (
      xdrString: string,
      options: {
        network?: string;
        networkPassphrase?: string;
        minLedger?: string;
        maxLedger?: string;
        minSeqNum?: string;
        minSeqAge?: string;
        minSeqLedgerGap?: string;
        extraSigner?: string[];
        json?: boolean;
      },
      command: Command,
    ) => {
      try {
        const inputs: PreconditionInputs = {
          ...(options.minLedger !== undefined
            ? { minLedger: parseNonNegativeInteger(options.minLedger, '--min-ledger') }
            : {}),
          ...(options.maxLedger !== undefined
            ? { maxLedger: parseNonNegativeInteger(options.maxLedger, '--max-ledger') }
            : {}),
          ...(options.minSeqNum !== undefined
            ? {
                minAccountSequence: String(
                  parseNonNegativeBigInt(options.minSeqNum, '--min-seq-num'),
                ),
              }
            : {}),
          ...(options.minSeqAge !== undefined
            ? { minAccountSequenceAge: parseNonNegativeBigInt(options.minSeqAge, '--min-seq-age') }
            : {}),
          ...(options.minSeqLedgerGap !== undefined
            ? {
                minAccountSequenceLedgerGap: parseNonNegativeInteger(
                  options.minSeqLedgerGap,
                  '--min-seq-ledger-gap',
                ),
              }
            : {}),
          ...(options.extraSigner && options.extraSigner.length > 0
            ? { extraSigners: options.extraSigner }
            : {}),
        };

        const networkPassphrase = resolveNetworkPassphrase(
          options.network,
          options.networkPassphrase,
          command.getOptionValueSource('network') === 'cli',
        );

        const result = attachPreconditions(xdrString, networkPassphrase, inputs);

        if (options.json) {
          logSafe(JSON.stringify(result, null, 2));
        } else {
          if (result.signaturesDropped > 0) {
            errorSafe(
              `⚠️  Dropped ${result.signaturesDropped} existing signature(s): preconditions are ` +
                `covered by the signature payload, so they must be re-signed.`,
            );
          }
          logSafe(formatPreconditions(result));
          logSafe(`\n${result.xdr}`);
        }
      } catch (error) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        if (options.json) errorSafe(JSON.stringify({ error: message }));
        else errorSafe(`❌ ${message}`);
        process.exitCode = 1;
      }
    },
  );
