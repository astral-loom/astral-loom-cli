/** Stroops (1e-7 XLM) arithmetic for threshold checks. No floats anywhere. */
export const STROOPS_PER_XLM = 10_000_000n;

/** Stellar's base reserve when the ledger does not report one (0.5 XLM). */
export const DEFAULT_BASE_RESERVE_STROOPS = 5_000_000n;

/**
 * Parses a decimal amount ("1", "12.5", "0.0000001") into stroops.
 *
 * @throws if it is negative, malformed, or has more than 7 decimal places.
 */
export function parseAmountToStroops(value: string, label: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,7}))?$/.exec(value.trim());
  if (!match) {
    throw new Error(
      `${label} must be a non-negative amount with at most 7 decimal places, got "${value}"`,
    );
  }
  return BigInt(match[1]) * STROOPS_PER_XLM + BigInt((match[2] ?? '').padEnd(7, '0'));
}

/** Formats stroops as a 7-decimal amount, keeping the sign of a shortfall. */
export function formatStroops(stroops: bigint): string {
  const negative = stroops < 0n;
  const abs = negative ? -stroops : stroops;
  const whole = abs / STROOPS_PER_XLM;
  const fraction = (abs % STROOPS_PER_XLM).toString().padStart(7, '0');
  return `${negative ? '-' : ''}${whole}.${fraction}`;
}

export interface AccountSnapshot {
  /** Native balance in stroops. */
  balance: bigint;
  /** Native selling liabilities in stroops (open sell offers). */
  sellingLiabilities: bigint;
  subentryCount: number;
  numSponsoring: number;
  numSponsored: number;
  baseReserve: bigint;
  /** Balance of the monitored issued asset, in stroops (0 when there is no trustline). */
  assetBalance?: bigint;
}

/** Minimum balance: (2 + subentries + sponsoring - sponsored) base reserves. */
export function minimumReserve(snapshot: AccountSnapshot): bigint {
  const entries =
    2n +
    BigInt(snapshot.subentryCount) +
    BigInt(snapshot.numSponsoring) -
    BigInt(snapshot.numSponsored);
  return (entries < 0n ? 0n : entries) * snapshot.baseReserve;
}

/** XLM that can actually be spent: balance minus reserve minus selling liabilities. */
export function spendableStroops(snapshot: AccountSnapshot): bigint {
  return snapshot.balance - minimumReserve(snapshot) - snapshot.sellingLiabilities;
}

export interface Thresholds {
  minXlm?: bigint;
  minSpendableXlm?: bigint;
  minAsset?: bigint;
}

export type AlertCheck = 'min-xlm' | 'min-spendable-xlm' | 'min-asset';

export interface Alert {
  check: AlertCheck;
  breached: boolean;
  actual: string;
  threshold: string;
}

export interface MonitorResult {
  healthy: boolean;
  balance: string;
  reserve: string;
  sellingLiabilities: string;
  spendable: string;
  assetBalance?: string;
  alerts: Alert[];
}

/** Compares a snapshot with the thresholds. A value equal to its minimum is healthy. */
export function evaluateThresholds(
  snapshot: AccountSnapshot,
  thresholds: Thresholds,
): MonitorResult {
  const spendable = spendableStroops(snapshot);
  const alerts: Alert[] = [];
  const check = (name: AlertCheck, actual: bigint, minimum: bigint | undefined): void => {
    if (minimum === undefined) return;
    alerts.push({
      check: name,
      breached: actual < minimum,
      actual: formatStroops(actual),
      threshold: formatStroops(minimum),
    });
  };
  check('min-xlm', snapshot.balance, thresholds.minXlm);
  check('min-spendable-xlm', spendable, thresholds.minSpendableXlm);
  check('min-asset', snapshot.assetBalance ?? 0n, thresholds.minAsset);

  return {
    healthy: alerts.every((alert) => !alert.breached),
    balance: formatStroops(snapshot.balance),
    reserve: formatStroops(minimumReserve(snapshot)),
    sellingLiabilities: formatStroops(snapshot.sellingLiabilities),
    spendable: formatStroops(spendable),
    ...(snapshot.assetBalance === undefined
      ? {}
      : { assetBalance: formatStroops(snapshot.assetBalance) }),
    alerts,
  };
}
