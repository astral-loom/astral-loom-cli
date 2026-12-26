import { describe, it, expect } from 'vitest';
import {
  DEFAULT_BASE_RESERVE_STROOPS,
  evaluateThresholds,
  formatStroops,
  minimumReserve,
  parseAmountToStroops,
  spendableStroops,
  type AccountSnapshot,
} from '../evaluate.js';

const snapshot = (over: Partial<AccountSnapshot> = {}): AccountSnapshot => ({
  balance: 100_0000000n,
  sellingLiabilities: 0n,
  subentryCount: 0,
  numSponsoring: 0,
  numSponsored: 0,
  baseReserve: DEFAULT_BASE_RESERVE_STROOPS,
  ...over,
});

describe('parseAmountToStroops', () => {
  it('parses whole and fractional amounts exactly', () => {
    expect(parseAmountToStroops('1', 'x')).toBe(10_000_000n);
    expect(parseAmountToStroops('12.5', 'x')).toBe(125_000_000n);
    expect(parseAmountToStroops('0.0000001', 'x')).toBe(1n);
    expect(parseAmountToStroops(' 7.1234567 ', 'x')).toBe(71_234_567n);
    expect(parseAmountToStroops('922337203685.4775807', 'x')).toBe(9223372036854775807n);
  });

  it.each(['', '-1', '1.', '.5', '1.12345678', 'abc', '1e3', '1,5'])('rejects %j', (bad) => {
    expect(() => parseAmountToStroops(bad, '--min-xlm')).toThrow('--min-xlm');
  });
});

describe('formatStroops', () => {
  it('always prints 7 decimals and keeps the sign', () => {
    expect(formatStroops(0n)).toBe('0.0000000');
    expect(formatStroops(1n)).toBe('0.0000001');
    expect(formatStroops(125_000_000n)).toBe('12.5000000');
    expect(formatStroops(-5_000_001n)).toBe('-0.5000001');
  });
});

describe('reserve and spendable', () => {
  it('is (2 + subentries + sponsoring - sponsored) base reserves', () => {
    expect(minimumReserve(snapshot())).toBe(10_000_000n);
    expect(minimumReserve(snapshot({ subentryCount: 3 }))).toBe(25_000_000n);
    expect(minimumReserve(snapshot({ subentryCount: 1, numSponsoring: 2, numSponsored: 1 }))).toBe(
      20_000_000n,
    );
  });

  it('never goes below zero', () => {
    expect(minimumReserve(snapshot({ numSponsored: 10 }))).toBe(0n);
  });

  it('subtracts the reserve and selling liabilities, exactly', () => {
    expect(
      spendableStroops(
        snapshot({ balance: 100_0000001n, subentryCount: 2, sellingLiabilities: 12_3456789n }),
      ),
    ).toBe(100_0000001n - 20_000_000n - 12_3456789n);
  });

  it('can be negative when the account is below its reserve', () => {
    expect(spendableStroops(snapshot({ balance: 5_000_000n }))).toBe(-5_000_000n);
  });
});

describe('evaluateThresholds', () => {
  it('is healthy with no thresholds and reports the numbers', () => {
    const result = evaluateThresholds(snapshot({ subentryCount: 1 }), {});
    expect(result).toMatchObject({
      healthy: true,
      balance: '100.0000000',
      reserve: '1.5000000',
      sellingLiabilities: '0.0000000',
      spendable: '98.5000000',
      alerts: [],
    });
    expect(result).not.toHaveProperty('assetBalance');
  });

  it('treats a value exactly at its minimum as healthy and one stroop below as a breach', () => {
    const exact = evaluateThresholds(snapshot(), { minXlm: 100_0000000n });
    expect(exact.healthy).toBe(true);
    const below = evaluateThresholds(snapshot({ balance: 99_9999999n }), { minXlm: 100_0000000n });
    expect(below.healthy).toBe(false);
    expect(below.alerts[0]).toEqual({
      check: 'min-xlm',
      breached: true,
      actual: '99.9999999',
      threshold: '100.0000000',
    });
  });

  it('flags low spendable XLM even when the total balance is fine', () => {
    const result = evaluateThresholds(
      snapshot({ balance: 50_0000000n, subentryCount: 10, sellingLiabilities: 40_0000000n }),
      { minXlm: 10_0000000n, minSpendableXlm: 10_0000000n },
    );
    expect(result.healthy).toBe(false);
    expect(result.alerts.map((a) => [a.check, a.breached])).toEqual([
      ['min-xlm', false],
      ['min-spendable-xlm', true],
    ]);
    expect(result.spendable).toBe('4.0000000');
  });

  it('checks an issued asset, treating a missing trustline as zero', () => {
    const held = evaluateThresholds(snapshot({ assetBalance: 5_0000000n }), {
      minAsset: 5_0000000n,
    });
    expect(held.healthy).toBe(true);
    expect(held.assetBalance).toBe('5.0000000');
    const missing = evaluateThresholds(snapshot(), { minAsset: 1n });
    expect(missing.alerts[0]).toMatchObject({
      check: 'min-asset',
      breached: true,
      actual: '0.0000000',
    });
  });
});
