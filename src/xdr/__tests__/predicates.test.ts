import { describe, it, expect } from 'vitest';
import { Claimant } from '@stellar/stellar-sdk';
import { formatPredicate, parsePredicate, toClaimPredicate } from '../predicates.js';

const compile = (input: string) => toClaimPredicate(parsePredicate(input)).toXdr('base64');

describe('claim predicate DSL', () => {
  it('compiles every predicate type to the same XDR as the SDK builders', () => {
    const abs = Claimant.predicateBeforeAbsoluteTime('1800000000');
    const rel = Claimant.predicateBeforeRelativeTime('3600');
    const any = Claimant.predicateUnconditional();
    expect(compile('unconditional')).toBe(any.toXdr('base64'));
    expect(compile('before-abs:1800000000')).toBe(abs.toXdr('base64'));
    expect(compile('before-rel:3600')).toBe(rel.toXdr('base64'));
    expect(compile('or( unconditional , and(before-rel:3600,not(before-abs:1800000000)) )')).toBe(
      Claimant.predicateOr(any, Claimant.predicateAnd(rel, Claimant.predicateNot(abs))).toXdr(
        'base64',
      ),
    );
  });

  it.each([
    ['before-abs:2027-01-15T08:00:00Z', 'before-abs:1800000000'],
    ['before-abs:2027-01-15T09:00:00.900+01:00', 'before-abs:1800000000'],
    ['before-abs:2028-02-29', 'before-abs:1835395200'],
    ['before-rel:007', 'before-rel:7'],
    ['and(not(unconditional),or(before-rel:1,before-rel:2))', undefined],
  ])('normalises %s', (input, expected) => {
    expect(formatPredicate(parsePredicate(input))).toBe(expected ?? input);
  });

  it.each([
    ['', 'missing predicate'],
    ['sometimes', 'unknown predicate "sometimes"'],
    ['not', 'expected "(" but found the end'],
    ['not(unconditional', 'expected ")" but found the end'],
    ['and(unconditional)', 'expected "," but found ")"'],
    ['or(unconditional,)', 'missing predicate'],
    ['unconditional)', 'unexpected ")"'],
    ['before-rel:-5', 'Invalid before-rel duration'],
    ['before-rel:9223372036854775808', 'Invalid before-rel duration'],
    ['before-abs:tomorrow', 'Invalid before-abs time'],
    ['before-abs:2027-02-30', 'Invalid before-abs time'],
    ['before-abs:2027-13-01', 'Invalid before-abs time'],
    ['before-abs:2027-01-15T08:00:00', 'with a time zone'],
    ['before-abs:1960-01-01', 'Invalid before-abs time'],
    ['not(not(not(not(unconditional))))', 'at most 4 levels'],
  ])('rejects %j', (input, message) => {
    expect(() => parsePredicate(input)).toThrow(message);
  });
});
