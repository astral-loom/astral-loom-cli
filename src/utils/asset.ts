import { Asset, StrKey } from '@stellar/stellar-sdk';

const ASSET_CODE_REGEX = /^[A-Za-z0-9]{1,12}$/;

export interface ParseCliAssetOptions {
  /**
   * Optional map of alias names (without leading `@`) to Stellar Ed25519 public keys.
   */
  aliases?: Record<string, string>;
  /**
   * Optional callback to resolve an issuer alias name (without leading `@`) to a
   * Stellar Ed25519 public key. Takes precedence over `aliases` when both are provided.
   */
  resolveAlias?: (alias: string) => string | undefined;
}

export interface FormatAssetDisplayOptions {
  /**
   * When true, include the full 56-character issuer public key instead of truncating it.
   */
  fullIssuer?: boolean;
}

function resolveIssuerAlias(rawIssuer: string, options?: ParseCliAssetOptions): string {
  const aliasName = rawIssuer.slice(1);
  if (!aliasName) {
    throw new Error(`Invalid issuer alias "${rawIssuer}". Alias name cannot be empty.`);
  }

  const resolvedFromFn = options?.resolveAlias?.(aliasName);
  if (resolvedFromFn !== undefined) {
    return resolvedFromFn;
  }

  if (options?.aliases && Object.hasOwn(options.aliases, aliasName)) {
    return options.aliases[aliasName];
  }

  throw new Error(`Unknown issuer alias "${rawIssuer}".`);
}

/**
 * Parse a CLI asset shorthand into a `@stellar/stellar-sdk` `Asset`.
 *
 * Supported formats:
 * - `XLM` or `native` (case-insensitive, only when no issuer is specified) -> `Asset.native()`
 * - `CODE:ISSUER` -> issued asset (`AlphaNum4` or `AlphaNum12`)
 * - `CODE:@alias` -> issued asset with issuer resolved via `options`
 *
 * Anti-spoofing: `XLM:G...` (with an explicit issuer) is always parsed as an issued
 * asset rather than native XLM.
 */
export function parseCliAsset(input: string, options?: ParseCliAssetOptions): Asset {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error('Asset specification cannot be empty. Use "XLM", "native", or "CODE:ISSUER".');
  }

  if (!trimmed.includes(':')) {
    const lower = trimmed.toLowerCase();
    if (lower === 'xlm' || lower === 'native') {
      return Asset.native();
    }
    throw new Error(
      `Invalid asset "${input}". Expected "XLM", "native", or "CODE:ISSUER" (e.g., USDC:G...).`,
    );
  }

  const parts = trimmed.split(':');
  if (parts.length !== 2) {
    throw new Error(`Invalid asset "${input}". Expected "CODE:ISSUER" format with a single colon.`);
  }

  const [code, rawIssuer] = parts;
  if (!ASSET_CODE_REGEX.test(code)) {
    throw new Error(
      `Invalid asset code "${code}". Asset codes must be 1-12 alphanumeric characters.`,
    );
  }

  const issuer = rawIssuer.startsWith('@') ? resolveIssuerAlias(rawIssuer, options) : rawIssuer;

  if (!StrKey.isValidEd25519PublicKey(issuer)) {
    throw new Error(
      `Invalid asset issuer "${issuer}". Expected a valid Stellar Ed25519 public key.`,
    );
  }

  return new Asset(code, issuer);
}

/**
 * Format a Stellar `Asset` for human-readable CLI display.
 *
 * - Native XLM -> `"XLM"`
 * - Issued assets -> `"CODE:GAAA...AWHF"` (or `"CODE:FULL_ISSUER"` when `fullIssuer: true`)
 */
export function formatAssetDisplay(asset: Asset, options?: FormatAssetDisplayOptions): string {
  if (asset.isNative()) {
    return 'XLM';
  }

  const code = asset.getCode();
  const issuer = asset.getIssuer() as string;
  if (options?.fullIssuer) {
    return `${code}:${issuer}`;
  }

  const truncated = `${issuer.slice(0, 4)}...${issuer.slice(-4)}`;
  return `${code}:${truncated}`;
}
