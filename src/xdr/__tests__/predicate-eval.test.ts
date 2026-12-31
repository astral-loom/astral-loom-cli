import { describe, expect, it } from 'vitest';
import {
  evaluateClaimability,
  evaluatePredicate,
  type ClaimPredicateJson,
} from '../predicate-eval.js';

const NOW = '2026-01-01T00:00:00.000Z';
const LAST_MODIFIED = '2025-12-31T23:00:00.000Z';

describe('predicate evaluator', () => {
  it('evaluates unconditional predicates with default and explicit contexts', () => {
    expect(evaluatePredicate({ unconditional: true })).toBe(true);
    expect(evaluatePredicate({ unconditional: true }, NOW)).toBe(true);
    expect(evaluatePredicate({ unconditional: true }, new Date(NOW))).toBe(true);
    expect(evaluatePredicate({ unconditional: true }, { now: NOW })).toBe(true);
    expect(evaluatePredicate({ unconditional: true }, {})).toBe(true);
  });

  it('evaluates absolute deadlines in ISO, epoch and numeric-string forms', () => {
    const future = '2026-01-02T00:00:00.000Z';
    expect(evaluatePredicate({ abs_before: future }, NOW)).toBe(true);
    expect(evaluatePredicate({ abs_before: NOW }, NOW)).toBe(false);
    expect(evaluatePredicate({ abs_before: '2025-01-01T00:00:00Z' }, NOW)).toBe(false);
    expect(
      evaluatePredicate(
        { abs_before: future, abs_before_epoch: String(Date.parse(future) / 1000) },
        NOW,
      ),
    ).toBe(true);
    // abs_before_epoch takes precedence over abs_before.
    expect(evaluatePredicate({ abs_before: future, abs_before_epoch: '0' }, NOW)).toBe(false);
    expect(evaluatePredicate({ abs_before: String(Date.parse(future) / 1000) }, NOW)).toBe(true);
  });

  it('evaluates relative deadlines from last_modified_time', () => {
    const rel: ClaimPredicateJson = { rel_before: '7200' };
    expect(evaluatePredicate(rel, NOW, LAST_MODIFIED)).toBe(true);
    expect(evaluatePredicate(rel, '2026-01-01T00:00:00.000Z', '2025-12-31T22:00:00.000Z')).toBe(
      false,
    );
    expect(evaluatePredicate(rel, { now: NOW, lastModifiedTime: LAST_MODIFIED })).toBe(true);
    // Without last_modified_time, relative predicates are measured from now.
    expect(evaluatePredicate({ rel_before: '60' }, NOW)).toBe(true);
  });

  it('accepts Date, millisecond numbers, second numbers and numeric strings for time', () => {
    const deadline = '2026-01-02T00:00:00.000Z';
    const nowMs = Date.parse(NOW);
    expect(evaluatePredicate({ abs_before: deadline }, nowMs)).toBe(true);
    expect(evaluatePredicate({ abs_before: deadline }, nowMs / 1000)).toBe(true);
    expect(evaluatePredicate({ abs_before: deadline }, String(nowMs))).toBe(true);
    expect(evaluatePredicate({ abs_before: deadline }, new Date(nowMs))).toBe(true);
  });

  it('evaluates nested and, or and not predicates', () => {
    const predicate: ClaimPredicateJson = {
      and: [
        { rel_before: '7200' },
        {
          or: [
            { abs_before: '2025-01-01T00:00:00.000Z' },
            { not: { abs_before: '2026-01-02T00:00:00.000Z' } },
          ],
        },
      ],
    };
    expect(evaluatePredicate(predicate, NOW, LAST_MODIFIED)).toBe(false);

    const negative: ClaimPredicateJson = { not: { unconditional: true } };
    expect(evaluatePredicate(negative, NOW)).toBe(false);

    const either: ClaimPredicateJson = {
      or: [{ abs_before: '2025-01-01T00:00:00Z' }, { rel_before: '7200' }],
    };
    expect(evaluatePredicate(either, NOW, LAST_MODIFIED)).toBe(true);

    const both: ClaimPredicateJson = {
      and: [{ rel_before: '7200' }, { abs_before: '2027-01-01T00:00:00Z' }],
    };
    expect(evaluatePredicate(both, NOW, LAST_MODIFIED)).toBe(true);
  });

  it('reports Now, Locked and Expired states with next timestamps', () => {
    const now = evaluateClaimability({ unconditional: true }, NOW);
    expect(now).toEqual({
      claimable: true,
      status: 'Now',
      nextUnlock: null,
      nextExpiry: null,
      nextTimestamp: null,
    });

    const expiresSoon = evaluateClaimability({ abs_before: '2026-01-03T00:00:00.000Z' }, NOW);
    expect(expiresSoon).toMatchObject({
      claimable: true,
      status: 'Now',
      nextExpiry: '2026-01-03T00:00:00.000Z',
      nextTimestamp: '2026-01-03T00:00:00.000Z',
    });

    const relative = evaluateClaimability(
      { rel_before: '7200' },
      { now: NOW, lastModifiedTime: LAST_MODIFIED },
    );
    expect(relative.nextExpiry).toBe('2026-01-01T01:00:00.000Z');

    const locked = evaluateClaimability({ not: { abs_before: '2026-02-01T00:00:00.000Z' } }, NOW);
    expect(locked).toEqual({
      claimable: false,
      status: 'Locked',
      nextUnlock: '2026-02-01T00:00:00.000Z',
      nextExpiry: null,
      nextTimestamp: '2026-02-01T00:00:00.000Z',
    });

    const expired = evaluateClaimability({ abs_before: '2025-01-01T00:00:00.000Z' }, NOW);
    expect(expired).toEqual({
      claimable: false,
      status: 'Expired',
      nextUnlock: null,
      nextExpiry: null,
      nextTimestamp: null,
    });

    const lockedRelative = evaluateClaimability(
      { not: { rel_before: '7200' } },
      { now: NOW, lastModifiedTime: LAST_MODIFIED },
    );
    expect(lockedRelative.status).toBe('Locked');
  });

  it('skips future boundaries that do not change the result', () => {
    const predicate: ClaimPredicateJson = {
      or: [{ abs_before: '2026-01-02T00:00:00.000Z' }, { abs_before: '2026-01-03T00:00:00.000Z' }],
    };
    const result = evaluateClaimability(predicate, NOW);
    expect(result.status).toBe('Now');
    expect(result.nextExpiry).toBe('2026-01-03T00:00:00.000Z');

    const unchanged = evaluateClaimability(
      { or: [{ unconditional: true }, { abs_before: '2026-01-02T00:00:00.000Z' }] },
      NOW,
    );
    expect(unchanged.nextExpiry).toBeNull();

    const neverUnlocks = evaluateClaimability(
      {
        and: [
          { abs_before: '2025-01-01T00:00:00.000Z' },
          { abs_before: '2026-01-02T00:00:00.000Z' },
        ],
      },
      NOW,
    );
    expect(neverUnlocks.status).toBe('Expired');
  });

  it('rejects malformed timestamps and contexts', () => {
    expect(() => evaluatePredicate({ unconditional: true }, new Date('invalid'))).toThrow(
      /Date is invalid/,
    );
    expect(() => evaluatePredicate({ unconditional: true }, Number.NaN)).toThrow(
      /finite timestamp/,
    );
    expect(() => evaluatePredicate({ unconditional: true }, 'not-a-date')).toThrow(
      /not an ISO 8601 timestamp/,
    );
    expect(() => evaluatePredicate({ unconditional: true }, '  ')).toThrow(
      /not an ISO 8601 timestamp/,
    );
    expect(() =>
      evaluatePredicate({ unconditional: true }, { now: NOW, lastModifiedTime: 'bad' }),
    ).toThrow(/lastModifiedTime/);
  });

  it('rejects malformed predicates and out-of-range deadlines', () => {
    expect(() => evaluatePredicate(null as unknown as ClaimPredicateJson, NOW)).toThrow(
      /expected a JSON object/,
    );
    expect(() => evaluatePredicate([] as unknown as ClaimPredicateJson, NOW)).toThrow(
      /expected a JSON object/,
    );
    expect(() => evaluatePredicate('nope' as unknown as ClaimPredicateJson, NOW)).toThrow(
      /expected a JSON object/,
    );
    expect(() => evaluatePredicate({}, NOW)).toThrow(/expected unconditional/);
    expect(() => evaluatePredicate({ unconditional: false }, NOW)).toThrow(
      /expected unconditional/,
    );
    expect(() => evaluatePredicate({ abs_before: '' }, NOW)).toThrow(/missing abs_before/);
    expect(() => evaluatePredicate({ abs_before: 123 as unknown as string }, NOW)).toThrow(
      /missing abs_before/,
    );
    expect(() => evaluatePredicate({ abs_before: 'not-a-date' }, NOW)).toThrow(
      /not an ISO 8601 timestamp/,
    );
    expect(() => evaluatePredicate({ abs_before_epoch: 123 as unknown as string }, NOW)).toThrow(
      /must be a string/,
    );
    expect(() => evaluatePredicate({ abs_before_epoch: '1.5' }, NOW)).toThrow(/whole seconds/);
    expect(() => evaluatePredicate({ abs_before_epoch: '9007199254740992' }, NOW)).toThrow(
      /out of range/,
    );
    expect(() => evaluatePredicate({ abs_before: '900719925474099' }, NOW)).toThrow(
      /outside the supported date range/,
    );
    expect(() => evaluatePredicate({ rel_before: 5 as unknown as string }, NOW)).toThrow(
      /must be a string/,
    );
    expect(() => evaluatePredicate({ rel_before: 'soon' }, NOW)).toThrow(/whole seconds/);
    expect(() => evaluatePredicate({ rel_before: '-1' }, NOW)).toThrow(/must not be negative/);
    expect(() => evaluatePredicate({ rel_before: '900719925474099' }, NOW)).toThrow(
      /outside the supported date range/,
    );
    expect(() => evaluatePredicate({ and: [] }, NOW)).toThrow(/non-empty array/);
    expect(() => evaluatePredicate({ and: 'x' as unknown as [] }, NOW)).toThrow(/non-empty array/);
    expect(() => evaluatePredicate({ or: [] }, NOW)).toThrow(/non-empty array/);
    expect(() => evaluatePredicate({ or: {} as unknown as [] }, NOW)).toThrow(/non-empty array/);
    expect(() => evaluatePredicate({ not: null as unknown as ClaimPredicateJson }, NOW)).toThrow(
      /expected a JSON object/,
    );
  });
});
