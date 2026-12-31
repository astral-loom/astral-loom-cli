/**
 * Client-side evaluation of Horizon claimable-balance predicates.
 *
 * Horizon serves predicates in its own JSON dialect:
 *
 *   { unconditional: true }
 *   { abs_before: "2027-01-31T00:00:00Z", abs_before_epoch: "1835481600" }
 *   { rel_before: "3600" }
 *   { and: [p, q] }  { or: [p, q] }  { not: p }
 *
 * `rel_before` is measured from the balance's `last_modified_time` (the ledger
 * close time when the balance was created), and `abs_before` is compared with
 * the current close time. Predicates only change truth value at one of those
 * boundary timestamps, so collecting every boundary lets us say whether a
 * balance is claimable now, locked until a future unlock, or permanently
 * expired.
 */

export interface ClaimPredicateJson {
  unconditional?: boolean;
  abs_before?: string;
  abs_before_epoch?: string;
  rel_before?: string;
  and?: ClaimPredicateJson[];
  or?: ClaimPredicateJson[];
  not?: ClaimPredicateJson;
}

export type TimeInput = Date | string | number;

export interface PredicateEvalContext {
  now?: TimeInput;
  lastModifiedTime?: TimeInput;
}

export type ClaimableStatus = 'Now' | 'Locked' | 'Expired';

export interface ClaimabilityResult {
  claimable: boolean;
  status: ClaimableStatus;
  nextUnlock: string | null;
  nextExpiry: string | null;
  nextTimestamp: string | null;
}

type PredicateEvaluator = (nowMs: number) => boolean;

const MAX_DATE_MS = 8_640_000_000_000_000;
const AUTO_SECONDS_CUTOFF = 1_000_000_000_000;

function parseEpochNumber(value: string, label: string): number {
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`Invalid claim predicate: ${label} "${value}" is not whole seconds.`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Invalid claim predicate: ${label} "${value}" is out of range.`);
  }
  return parsed;
}

/** Converts seconds from epoch into milliseconds, validating the JS Date range. */
function secondsToMillis(seconds: number, label: string): number {
  const millis = seconds * 1000;
  if (Math.abs(millis) > MAX_DATE_MS) {
    throw new Error(`Invalid claim predicate: ${label} is outside the supported date range.`);
  }
  return millis;
}

function timeToMillis(value: TimeInput, label: string): number {
  if (value instanceof Date) {
    const millis = value.getTime();
    if (!Number.isFinite(millis)) {
      throw new Error(`Invalid ${label}: Date is invalid.`);
    }
    return millis;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid ${label}: expected a finite timestamp.`);
    }
    return Math.abs(value) < AUTO_SECONDS_CUTOFF ? value * 1000 : value;
  }
  const trimmed = value.trim();
  if (/^-?\d+$/.test(trimmed)) {
    const numeric = Number(trimmed);
    return Math.abs(numeric) < AUTO_SECONDS_CUTOFF ? numeric * 1000 : numeric;
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw new Error(`Invalid ${label}: "${value}" is not an ISO 8601 timestamp.`);
  }
  return parsed;
}

function absoluteBoundary(predicate: ClaimPredicateJson): number {
  const epoch = predicate.abs_before_epoch;
  if (epoch !== undefined) {
    if (typeof epoch !== 'string') {
      throw new Error('Invalid claim predicate: abs_before_epoch must be a string.');
    }
    return secondsToMillis(parseEpochNumber(epoch, 'abs_before_epoch'), 'abs_before_epoch');
  }
  const raw = typeof predicate.abs_before === 'string' ? predicate.abs_before.trim() : '';
  if (raw === '') {
    throw new Error('Invalid claim predicate: missing abs_before timestamp.');
  }
  if (/^-?\d+$/.test(raw)) {
    return secondsToMillis(parseEpochNumber(raw, 'abs_before'), 'abs_before');
  }
  const millis = Date.parse(raw);
  if (Number.isNaN(millis)) {
    throw new Error(
      `Invalid claim predicate: abs_before "${predicate.abs_before}" is not an ISO 8601 timestamp.`,
    );
  }
  return millis;
}

function relativeBoundary(predicate: ClaimPredicateJson, lastModifiedMs: number): number {
  const raw = predicate.rel_before;
  if (typeof raw !== 'string') {
    throw new Error('Invalid claim predicate: rel_before must be a string.');
  }
  const seconds = parseEpochNumber(raw, 'rel_before');
  if (seconds < 0) {
    throw new Error('Invalid claim predicate: rel_before must not be negative.');
  }
  const boundary = lastModifiedMs + seconds * 1000;
  if (Math.abs(boundary) > MAX_DATE_MS) {
    throw new Error('Invalid claim predicate: rel_before is outside the supported date range.');
  }
  return boundary;
}

/**
 * Validates a predicate and compiles it into an evaluator, collecting the
 * atomic absolute/relative boundary timestamps along the way.
 */
function compilePredicate(
  predicate: ClaimPredicateJson,
  lastModifiedMs: number,
  boundaries: number[],
): PredicateEvaluator {
  if (typeof predicate !== 'object' || predicate === null || Array.isArray(predicate)) {
    throw new Error('Invalid claim predicate: expected a JSON object.');
  }
  if (predicate.unconditional === true) return () => true;

  if (predicate.abs_before !== undefined || predicate.abs_before_epoch !== undefined) {
    const boundary = absoluteBoundary(predicate);
    boundaries.push(boundary);
    return (nowMs) => nowMs < boundary;
  }
  if (predicate.rel_before !== undefined) {
    const boundary = relativeBoundary(predicate, lastModifiedMs);
    boundaries.push(boundary);
    return (nowMs) => nowMs < boundary;
  }
  if (predicate.and !== undefined) {
    if (!Array.isArray(predicate.and) || predicate.and.length === 0) {
      throw new Error('Invalid claim predicate: "and" must be a non-empty array.');
    }
    const children = predicate.and.map((child) =>
      compilePredicate(child, lastModifiedMs, boundaries),
    );
    return (nowMs) => children.every((child) => child(nowMs));
  }
  if (predicate.or !== undefined) {
    if (!Array.isArray(predicate.or) || predicate.or.length === 0) {
      throw new Error('Invalid claim predicate: "or" must be a non-empty array.');
    }
    const children = predicate.or.map((child) =>
      compilePredicate(child, lastModifiedMs, boundaries),
    );
    return (nowMs) => children.some((child) => child(nowMs));
  }
  if (predicate.not !== undefined) {
    const child = compilePredicate(predicate.not, lastModifiedMs, boundaries);
    return (nowMs) => !child(nowMs);
  }
  throw new Error(
    'Invalid claim predicate: expected unconditional, abs_before, rel_before, and, or or not.',
  );
}

function splitContext(
  nowOrContext: TimeInput | PredicateEvalContext = new Date(),
  lastModifiedTime?: TimeInput,
): { now: TimeInput; lastModified: TimeInput | undefined } {
  if (
    nowOrContext instanceof Date ||
    typeof nowOrContext === 'number' ||
    typeof nowOrContext === 'string'
  ) {
    return { now: nowOrContext, lastModified: lastModifiedTime };
  }
  const context = nowOrContext as PredicateEvalContext;
  return { now: context.now ?? new Date(), lastModified: context.lastModifiedTime };
}

export function evaluatePredicate(
  predicate: ClaimPredicateJson,
  nowOrContext: TimeInput | PredicateEvalContext = new Date(),
  lastModifiedTime?: TimeInput,
): boolean {
  const { now, lastModified } = splitContext(nowOrContext, lastModifiedTime);
  const nowMs = timeToMillis(now, 'now');
  const lastModifiedMs = timeToMillis(lastModified ?? now, 'lastModifiedTime');
  const boundaries: number[] = [];
  const evaluator = compilePredicate(predicate, lastModifiedMs, boundaries);
  return evaluator(nowMs);
}

function formatTimestamp(millis: number): string {
  return new Date(millis).toISOString();
}

/** Evaluates a predicate at `now` and describes when (if ever) it next changes. */
export function evaluateClaimability(
  predicate: ClaimPredicateJson,
  nowOrContext: TimeInput | PredicateEvalContext = new Date(),
  lastModifiedTime?: TimeInput,
): ClaimabilityResult {
  const { now, lastModified } = splitContext(nowOrContext, lastModifiedTime);
  const nowMs = timeToMillis(now, 'now');
  const lastModifiedMs = timeToMillis(lastModified ?? now, 'lastModifiedTime');
  const boundaries: number[] = [];
  const evaluator = compilePredicate(predicate, lastModifiedMs, boundaries);
  const uniqueFuture = [...new Set(boundaries)]
    .filter((boundary) => boundary > nowMs)
    .sort((left, right) => left - right);

  if (evaluator(nowMs)) {
    const expiry = uniqueFuture.find((boundary) => !evaluator(boundary));
    const nextExpiry = expiry === undefined ? null : formatTimestamp(expiry);
    return {
      claimable: true,
      status: 'Now',
      nextUnlock: null,
      nextExpiry,
      nextTimestamp: nextExpiry,
    };
  }

  const unlock = uniqueFuture.find((boundary) => evaluator(boundary));
  if (unlock === undefined) {
    return {
      claimable: false,
      status: 'Expired',
      nextUnlock: null,
      nextExpiry: null,
      nextTimestamp: null,
    };
  }
  const nextUnlock = formatTimestamp(unlock);
  return {
    claimable: false,
    status: 'Locked',
    nextUnlock,
    nextExpiry: null,
    nextTimestamp: nextUnlock,
  };
}
