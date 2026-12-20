import { describe, expect, it } from 'vitest';
import {
  BPS_DENOMINATOR,
  MAX_INT64_STROOPS,
  STROOP_DECIMALS,
  STROOPS_PER_XLM,
  addAmounts,
  applyBps,
  formatStroopsToAmount,
  formatUnits,
  isValidStellarAmount,
  parseAmountToStroops,
  parseUnits,
} from '../amount.js';

describe('amount constants', () => {
  it('exposes Stellar stroop and bps constants', () => {
    expect(STROOP_DECIMALS).toBe(7);
    expect(STROOPS_PER_XLM).toBe(10_000_000n);
    expect(MAX_INT64_STROOPS).toBe(9_223_372_036_854_775_807n);
    expect(BPS_DENOMINATOR).toBe(10_000n);
  });
});

describe('parseUnits', () => {
  it('parses integer and decimal strings for arbitrary Soroban token decimals', () => {
    expect(parseUnits('0', 7)).toBe(0n);
    expect(parseUnits('1', 0)).toBe(1n);
    expect(parseUnits('42', 0)).toBe(42n);
    expect(parseUnits('1.5', 6)).toBe(1_500_000n);
    expect(parseUnits('0.000000000000000001', 18)).toBe(1n);
    expect(parseUnits('123456789.123456789012345678', 18)).toBe(123456789_123456789012345678n);
    expect(parseUnits('  10.25  ', 2)).toBe(1025n);
  });

  it('supports negative values only when allowNegative is true', () => {
    expect(() => parseUnits('-1', 7)).toThrow(/Negative amount/);
    expect(parseUnits('-1.25', 7, { allowNegative: true })).toBe(-12_500_000n);
    expect(parseUnits('-0', 7, { allowNegative: true })).toBe(0n);
    expect(parseUnits('-0.0000000', 7, { allowNegative: true })).toBe(0n);
  });

  it('rejects invalid decimals', () => {
    expect(() => parseUnits('1', -1)).toThrow(/Invalid decimals/);
    expect(() => parseUnits('1', 1.5)).toThrow(/Invalid decimals/);
    expect(() => parseUnits('1', Number.NaN)).toThrow(/Invalid decimals/);
  });

  it('rejects malformed amounts, scientific notation, and excess precision', () => {
    expect(() => parseUnits('', 7)).toThrow(/Invalid amount/);
    expect(() => parseUnits('NaN', 7)).toThrow(/Invalid amount/);
    expect(() => parseUnits('Infinity', 7)).toThrow(/Invalid amount/);
    expect(() => parseUnits('1e5', 7)).toThrow(/Invalid amount/);
    expect(() => parseUnits('1E-5', 7)).toThrow(/Invalid amount/);
    expect(() => parseUnits('1.', 7)).toThrow(/Invalid amount/);
    expect(() => parseUnits('.5', 7)).toThrow(/Invalid amount/);
    expect(() => parseUnits('1.12345678', 7)).toThrow(/exceeds maximum of 7 decimal places/);
    expect(() => parseUnits('1.1', 0)).toThrow(/exceeds maximum of 0 decimal places/);
  });
});

describe('formatUnits', () => {
  it('formats bigints for arbitrary decimals', () => {
    expect(formatUnits(0n, 0)).toBe('0');
    expect(formatUnits(42n, 0)).toBe('42');
    expect(formatUnits(-42n, 0)).toBe('-42');
    expect(formatUnits(0n, 7)).toBe('0');
    expect(formatUnits(1n, 7)).toBe('0.0000001');
    expect(formatUnits(10_000_000n, 7)).toBe('1');
    expect(formatUnits(10_500_000n, 7)).toBe('1.05');
    expect(formatUnits(-10_500_000n, 7)).toBe('-1.05');
    expect(formatUnits(1n, 18)).toBe('0.000000000000000001');
  });

  it('preserves trailing zeros when fixed is true', () => {
    expect(formatUnits(0n, 7, { fixed: true })).toBe('0.0000000');
    expect(formatUnits(10_000_000n, 7, { fixed: true })).toBe('1.0000000');
    expect(formatUnits(-10_500_000n, 7, { fixed: true })).toBe('-1.0500000');
  });

  it('rejects invalid decimals', () => {
    expect(() => formatUnits(1n, -1)).toThrow(/Invalid decimals/);
    expect(() => formatUnits(1n, 2.5)).toThrow(/Invalid decimals/);
  });
});

describe('parseAmountToStroops and formatStroopsToAmount', () => {
  it('handles exact 7-decimal edge values without IEEE-754 drift', () => {
    expect(parseAmountToStroops('0.0000001')).toBe(1n);
    expect(formatStroopsToAmount(1n)).toBe('0.0000001');

    expect(parseAmountToStroops('922337203685.4775807')).toBe(MAX_INT64_STROOPS);
    expect(formatStroopsToAmount(MAX_INT64_STROOPS)).toBe('922337203685.4775807');

    expect(parseAmountToStroops('-922337203685.4775807', { allowNegative: true })).toBe(
      -MAX_INT64_STROOPS,
    );
    expect(formatStroopsToAmount(-MAX_INT64_STROOPS)).toBe('-922337203685.4775807');
  });

  it('rejects values exceeding Stellar int64 stroop bounds', () => {
    expect(() => parseAmountToStroops('922337203685.4775808')).toThrow(/int64 stroop bound/);
    expect(() => parseAmountToStroops('-922337203685.4775808', { allowNegative: true })).toThrow(
      /int64 stroop bound/,
    );
  });

  it('rejects NaN, Infinity, 1e5, -1, and 1.12345678 cleanly', () => {
    for (const invalid of ['NaN', 'Infinity', '1e5', '-1', '1.12345678']) {
      expect(() => parseAmountToStroops(invalid)).toThrow();
    }
  });
});

describe('isValidStellarAmount', () => {
  it('returns true for valid Stellar amounts and false for invalid ones', () => {
    expect(isValidStellarAmount('0')).toBe(true);
    expect(isValidStellarAmount('0.0000001')).toBe(true);
    expect(isValidStellarAmount('922337203685.4775807')).toBe(true);
    expect(isValidStellarAmount('-1', { allowNegative: true })).toBe(true);

    expect(isValidStellarAmount('NaN')).toBe(false);
    expect(isValidStellarAmount('Infinity')).toBe(false);
    expect(isValidStellarAmount('1e5')).toBe(false);
    expect(isValidStellarAmount('-1')).toBe(false);
    expect(isValidStellarAmount('1.12345678')).toBe(false);
    expect(isValidStellarAmount('922337203685.4775808')).toBe(false);
  });
});

describe('addAmounts', () => {
  it('sums Stellar amounts with zero IEEE-754 floating-point drift', () => {
    expect(addAmounts([])).toBe('0');
    expect(addAmounts(['0.1', '0.2'])).toBe('0.3');
    expect(addAmounts(['0.0000001', '0.0000002'])).toBe('0.0000003');
    expect(addAmounts(['100.1234567', '0.8765433'])).toBe('101');
    expect(addAmounts(['10', '-2.5'], { allowNegative: true })).toBe('7.5');
  });

  it('throws if the sum exceeds Stellar int64 stroop bounds', () => {
    expect(() => addAmounts(['922337203685.4775807', '0.0000001'])).toThrow(/int64 stroop bound/);
  });
});

describe('applyBps', () => {
  it('calculates exact basis-point proportions for fees and slippage', () => {
    // 0.5% (50 bps) of 10 XLM = 0.05 XLM (500,000 stroops)
    expect(applyBps(100_000_000n, 50)).toBe(500_000n);
    // 99.5% (9950 bps) slippage floor on 10 XLM = 9.95 XLM
    expect(applyBps(100_000_000n, 9950n)).toBe(99_500_000n);
    // 100% (10_000 bps)
    expect(applyBps(MAX_INT64_STROOPS, 10_000)).toBe(MAX_INT64_STROOPS);
    // Negative bps
    expect(applyBps(100_000_000n, -100)).toBe(-1_000_000n);
  });

  it('rejects non-integer number bps', () => {
    expect(() => applyBps(100_000_000n, 0.5)).toThrow(/Invalid basis points/);
    expect(() => applyBps(100_000_000n, Number.NaN)).toThrow(/Invalid basis points/);
    expect(() => applyBps(100_000_000n, Number.POSITIVE_INFINITY)).toThrow(/Invalid basis points/);
  });
});
