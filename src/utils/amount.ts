/** Number of decimal places in a Stellar amount (1 XLM = 10,000,000 stroops). */
export const STROOP_DECIMALS = 7;

/** Number of stroops in 1 XLM (10^7). */
export const STROOPS_PER_XLM = 10_000_000n;

/** Maximum signed 64-bit integer stroop value (`922337203685.4775807` XLM). */
export const MAX_INT64_STROOPS = 9_223_372_036_854_775_807n;

/** Denominator for basis-point calculations (10,000 bps = 100%). */
export const BPS_DENOMINATOR = 10_000n;

const DECIMAL_PATTERN = /^(-)?(\d+)(?:\.(\d+))?$/;

export interface ParseAmountOptions {
  /** Allow negative amounts. Defaults to `false`. */
  allowNegative?: boolean;
}

export interface FormatAmountOptions {
  /** Keep trailing fractional zeros up to the full decimal precision. Defaults to `false`. */
  fixed?: boolean;
}

function assertValidDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0) {
    throw new Error(`Invalid decimals "${decimals}". Expected a non-negative integer.`);
  }
}

function assertWithinInt64Stroops(stroops: bigint): void {
  if (stroops > MAX_INT64_STROOPS || stroops < -MAX_INT64_STROOPS) {
    throw new Error(
      `Amount exceeds Stellar int64 stroop bound (max ${formatStroopsToAmount(MAX_INT64_STROOPS)}).`,
    );
  }
}

/**
 * Parse a decimal string into its smallest integer unit for an arbitrary-decimal
 * Soroban token without using IEEE-754 floating-point arithmetic.
 */
export function parseUnits(value: string, decimals: number, options?: ParseAmountOptions): bigint {
  assertValidDecimals(decimals);

  const trimmed = value.trim();
  const match = DECIMAL_PATTERN.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid amount "${value}". Expected a plain decimal string without scientific notation.`,
    );
  }

  const [, sign, intPart, fracPart] = match;
  const isNegative = sign === '-';
  if (isNegative && !options?.allowNegative) {
    throw new Error(`Negative amount "${value}" is not allowed.`);
  }

  if (fracPart !== undefined && fracPart.length > decimals) {
    throw new Error(`Amount "${value}" exceeds maximum of ${decimals} decimal places.`);
  }

  const paddedFrac = (fracPart ?? '').padEnd(decimals, '0');
  const magnitude = BigInt(`${intPart}${paddedFrac}`);
  return isNegative && magnitude > 0n ? -magnitude : magnitude;
}

/**
 * Format an integer unit `bigint` into a decimal string for an arbitrary-decimal
 * Soroban token without using IEEE-754 floating-point arithmetic.
 */
export function formatUnits(
  value: bigint,
  decimals: number,
  options?: FormatAmountOptions,
): string {
  assertValidDecimals(decimals);

  if (decimals === 0) {
    return value.toString();
  }

  const isNegative = value < 0n;
  const abs = isNegative ? -value : value;
  const digits = abs.toString().padStart(decimals + 1, '0');
  const intPart = digits.slice(0, digits.length - decimals);
  const rawFrac = digits.slice(digits.length - decimals);
  const fracPart = options?.fixed ? rawFrac : rawFrac.replace(/0+$/, '');
  const prefix = isNegative ? '-' : '';

  return fracPart.length > 0 ? `${prefix}${intPart}.${fracPart}` : `${prefix}${intPart}`;
}

/**
 * Parse a Stellar decimal amount string into exact 7-decimal stroops (`bigint`),
 * enforcing Stellar's signed int64 stroop bound (`922337203685.4775807`).
 */
export function parseAmountToStroops(amount: string, options?: ParseAmountOptions): bigint {
  const stroops = parseUnits(amount, STROOP_DECIMALS, options);
  assertWithinInt64Stroops(stroops);
  return stroops;
}

/**
 * Format a stroop `bigint` into a Stellar decimal amount string.
 */
export function formatStroopsToAmount(stroops: bigint, options?: FormatAmountOptions): string {
  return formatUnits(stroops, STROOP_DECIMALS, options);
}

/**
 * Return `true` if `amount` is a valid Stellar amount string within the
 * 7-decimal precision and int64 stroop bounds.
 */
export function isValidStellarAmount(amount: string, options?: ParseAmountOptions): boolean {
  try {
    parseAmountToStroops(amount, options);
    return true;
  } catch {
    return false;
  }
}

/**
 * Sum an array of Stellar decimal amount strings using exact stroop arithmetic
 * and return the formatted total.
 */
export function addAmounts(amounts: readonly string[], options?: ParseAmountOptions): string {
  let total = 0n;
  for (const amount of amounts) {
    total += parseAmountToStroops(amount, options);
  }
  assertWithinInt64Stroops(total);
  return formatStroopsToAmount(total);
}

/**
 * Apply basis points (`1 bps = 0.01%`, `10_000 bps = 100%`) to a stroop or
 * token-unit `bigint` using exact integer arithmetic (truncated toward zero).
 */
export function applyBps(value: bigint, bps: number | bigint): bigint {
  if (typeof bps === 'number' && !Number.isInteger(bps)) {
    throw new Error(`Invalid basis points "${bps}". Expected an integer.`);
  }
  const bpsBigInt = typeof bps === 'bigint' ? bps : BigInt(bps);
  return (value * bpsBigInt) / BPS_DENOMINATOR;
}
