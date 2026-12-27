import { describe, it, expect } from 'vitest';
import { fitColumnWidths, wrapCell } from '../table.js';

describe('fitColumnWidths', () => {
  it('keeps natural widths when they fit', () => {
    expect(fitColumnWidths([7, 10, 9], 80)).toEqual([7, 10, 9]);
  });

  it('trims the widest columns first and fills the budget exactly', () => {
    // 4 columns -> 5 border characters, budget 55.
    const widths = fitColumnWidths([7, 58, 13, 14], 60);
    expect(widths.reduce((a, b) => a + b, 0)).toBe(55);
    expect(widths[0]).toBe(7);
    expect(widths[1]).toBeLessThan(58);
  });

  it('spreads a tight budget evenly between equally wide columns', () => {
    expect(fitColumnWidths([40, 40], 43)).toEqual([20, 20]);
    expect(fitColumnWidths([40, 40], 44)).toEqual([21, 20]);
  });

  it('never goes below the minimum drawable width', () => {
    expect(fitColumnWidths([1, 50, 50], 5)).toEqual([3, 3, 3]);
  });
});

describe('wrapCell', () => {
  it('wraps on spaces and hard-breaks words longer than the line', () => {
    expect(wrapCell('pool share with words', 10)).toBe('pool share\nwith words');
    expect(wrapCell('ABCDEFGHIJKL', 5)).toBe('ABCDE\nFGHIJ\nKL');
    expect(wrapCell('ab ABCDEFGHIJ', 4)).toBe('ab\nABCD\nEFGH\nIJ');
  });

  it('keeps existing newlines and copes with empty cells and zero width', () => {
    expect(wrapCell('a\nb', 10)).toBe('a\nb');
    expect(wrapCell('', 10)).toBe('');
    expect(wrapCell('abc', 0)).toBe('a\nb\nc');
  });
});
