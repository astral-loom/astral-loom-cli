import { Command } from 'commander';
import { Memo } from '@stellar/stellar-sdk';

/**
 * Memo flags as Commander hands them over after camel-casing the option
 * names registered by {@link addMemoOptions} (`--memo-text` becomes
 * `memoText`, and so on). Every field stays a raw string here; validation
 * happens in {@link parseCliMemo} so all commands reject bad memos the
 * same way.
 */
export interface CliMemoOptions {
  memoText?: string;
  memoId?: string;
  memoHash?: string;
  memoReturn?: string;
}

/** Stellar text memos hold at most 28 bytes of UTF-8. */
const MAX_MEMO_TEXT_BYTES = 28;

/** Largest value a memo ID can hold: 2^64 - 1. */
const MAX_MEMO_ID = (1n << 64n) - 1n;

/** Hash and return memos are 32 bytes, written as 64 hex characters. */
const HEX_32_BYTES = /^[0-9a-fA-F]{64}$/;

const MEMO_FLAGS: Array<[keyof CliMemoOptions, string]> = [
  ['memoText', '--memo-text'],
  ['memoId', '--memo-id'],
  ['memoHash', '--memo-hash'],
  ['memoReturn', '--memo-return'],
];

function parseHashMemo(flag: string, value: string): string {
  if (!HEX_32_BYTES.test(value)) {
    throw new Error(`${flag} must be 64 hex characters (32 bytes, no 0x prefix), got "${value}"`);
  }
  return value.toLowerCase();
}

/**
 * Turns CLI memo flags into a Stellar {@link Memo}.
 *
 * With no flags set this returns `Memo.none()`, so callers can always pass
 * the result straight to `TransactionBuilder.addMemo`. Setting more than
 * one flag is an error, since a transaction carries a single memo.
 */
export function parseCliMemo(options: CliMemoOptions = {}): Memo {
  const provided = MEMO_FLAGS.filter(([key]) => options[key] !== undefined);
  if (provided.length > 1) {
    const flags = provided.map(([, flag]) => flag).join(', ');
    throw new Error(`Only one memo option can be used at a time, got: ${flags}`);
  }

  const { memoText, memoId, memoHash, memoReturn } = options;

  if (memoText !== undefined) {
    // Byte length, not string length: a 16-character string of emoji can
    // still be 32 bytes once UTF-8 encoded, and the network counts bytes.
    const byteLength = Buffer.byteLength(memoText, 'utf8');
    if (byteLength > MAX_MEMO_TEXT_BYTES) {
      throw new Error(
        `--memo-text is ${byteLength} bytes when UTF-8 encoded, ` +
          `but a text memo holds at most ${MAX_MEMO_TEXT_BYTES} bytes`,
      );
    }
    return Memo.text(memoText);
  }

  if (memoId !== undefined) {
    if (!/^\d+$/.test(memoId)) {
      throw new Error(`--memo-id must be an unsigned 64-bit integer, got "${memoId}"`);
    }
    const id = BigInt(memoId);
    if (id > MAX_MEMO_ID) {
      throw new Error(`--memo-id ${memoId} is too large, the maximum is ${MAX_MEMO_ID.toString()}`);
    }
    return Memo.id(id.toString());
  }

  if (memoHash !== undefined) {
    return Memo.hash(parseHashMemo('--memo-hash', memoHash));
  }

  if (memoReturn !== undefined) {
    return Memo.return(parseHashMemo('--memo-return', memoReturn));
  }

  return Memo.none();
}

/**
 * Registers the four memo options on a command so every
 * transaction-building command spells them the same way. Pair with
 * {@link parseCliMemo} in the action handler.
 */
export function addMemoOptions(cmd: Command): Command {
  return cmd
    .option('--memo-text <text>', 'Attach a text memo (max 28 bytes of UTF-8)')
    .option('--memo-id <id>', 'Attach an ID memo (unsigned 64-bit integer)')
    .option('--memo-hash <hex>', 'Attach a hash memo (64 hex characters)')
    .option('--memo-return <hex>', 'Attach a return memo (64 hex characters)');
}
