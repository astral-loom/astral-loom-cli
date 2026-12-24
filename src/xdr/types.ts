/**
 * The XDR type names `loom xdr` accepts. SDK-free, so command metadata can
 * list them without loading the Stellar SDK.
 */

/** XDR types supported by `loom xdr decode` and `loom xdr encode`. */
export const SUPPORTED_XDR_TYPES = [
  'TransactionEnvelope',
  'ScVal',
  'LedgerKey',
  'Memo',
  'Asset',
] as const;

export type SupportedXdrType = (typeof SUPPORTED_XDR_TYPES)[number];

/** Default XDR type when `--type` is omitted. */
export const DEFAULT_XDR_TYPE: SupportedXdrType = 'TransactionEnvelope';
