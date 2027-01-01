/**
 * Handlers for `loom account muxed encode|decode` (#89).
 *
 * A SEP-0023 muxed account (M...) is a G... account plus an unsigned 64-bit id.
 * Ids are handled as `bigint` and printed as strings: a JavaScript number
 * cannot hold the upper part of the uint64 range exactly.
 */
import { Account, MuxedAccount, StrKey } from '@stellar/stellar-sdk';
import { ExitCode, errorMessage } from '../exit-codes.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';

const MAX_UINT64 = 18_446_744_073_709_551_615n;

export interface MuxedAccountInfo {
  muxedAddress: string;
  baseAccount: string;
  id: string;
}

export interface MuxedOptions {
  json?: boolean;
}

/** Parse a muxed account id, returning its canonical decimal form (no leading zeros). */
export function parseMuxedId(raw: string): string {
  if (!/^\d+$/.test(raw) || BigInt(raw) > MAX_UINT64) {
    throw new Error(
      `Invalid muxed account id "${raw}". Expected an unsigned 64-bit integer (0 to ${MAX_UINT64}).`,
    );
  }
  return BigInt(raw).toString();
}

export function encodeMuxedAccount(publicKey: string, rawId: string): MuxedAccountInfo {
  if (!StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error(`Invalid Stellar public key: "${publicKey}". Expected a G... address.`);
  }
  const id = parseMuxedId(rawId);
  // The sequence number is not part of the address, so any value works here.
  const muxed = new MuxedAccount(new Account(publicKey, '0'), id);
  return { muxedAddress: muxed.accountId(), baseAccount: publicKey, id };
}

export function decodeMuxedAccount(muxedAddress: string): MuxedAccountInfo {
  if (!StrKey.isValidMed25519PublicKey(muxedAddress)) {
    throw new Error(`Invalid muxed account address: "${muxedAddress}". Expected an M... address.`);
  }
  const muxed = MuxedAccount.fromAddress(muxedAddress, '0');
  return { muxedAddress, baseAccount: muxed.baseAccount().accountId(), id: muxed.id() };
}

function report(options: MuxedOptions, run: () => MuxedAccountInfo): void {
  try {
    const info = run();
    if (options.json) {
      console.log(JSON.stringify(info));
      return;
    }
    console.log(`Muxed Address: ${info.muxedAddress}`);
    console.log(`Base Account: ${info.baseAccount}`);
    console.log(`ID: ${info.id}`);
  } catch (error: unknown) {
    const message = redactSecrets(errorMessage(error));
    errorSafe(options.json ? JSON.stringify({ error: message }) : `❌ Error: ${message}`);
    process.exitCode = ExitCode.GENERAL_ERROR;
  }
}

export function runMuxedEncode(publicKey: string, id: string, options: MuxedOptions): void {
  report(options, () => encodeMuxedAccount(publicKey, id));
}

export function runMuxedDecode(muxedAddress: string, options: MuxedOptions): void {
  report(options, () => decodeMuxedAccount(muxedAddress));
}
