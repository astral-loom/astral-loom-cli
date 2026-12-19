import { describe, it, expect, vi, afterEach } from 'vitest';
import { KNOWN_HINT_CODES, getErrorHints, printErrorHints, renderErrorHints } from '../hints.js';

describe('error hint engine', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('covers at least 15 failure modes, each with explanation and loom next steps', () => {
    expect(KNOWN_HINT_CODES.length).toBeGreaterThanOrEqual(15);
    for (const code of KNOWN_HINT_CODES) {
      const hints = getErrorHints(code);
      expect(hints).toHaveLength(1);
      expect(hints[0].code).toBe(code);
      expect(hints[0].explanation.length).toBeGreaterThan(20);
      expect(hints[0].nextSteps.length).toBeGreaterThan(0);
      expect(hints[0].nextSteps.join(' ')).toContain('loom ');
    }
  });

  it('maps Horizon tx and op result codes, preserving the original codes', () => {
    const hints = getErrorHints({
      response: {
        status: 400,
        data: {
          extras: {
            result_codes: { transaction: 'tx_bad_seq', operations: ['op_no_trust', 'op_success'] },
          },
        },
      },
    });
    expect(hints.map((h) => h.code)).toEqual(['tx_bad_seq', 'op_no_trust']);
    expect(hints[0].explanation).toContain('sequence');
    expect(hints[1].nextSteps.join(' ')).toContain('trustline');
  });

  it('reads SDK getResultCodes and skips the generic tx_failed wrapper', () => {
    const hints = getErrorHints({
      getResultCodes: () => ({ transaction: 'tx_failed', operations: ['op_underfunded'] }),
    });
    expect(hints.map((h) => h.code)).toEqual(['op_underfunded']);
  });

  it('survives a throwing getResultCodes and non-object errors', () => {
    expect(
      getErrorHints({
        getResultCodes: () => {
          throw new Error('no codes');
        },
      }),
    ).toEqual([]);
    expect(getErrorHints(null)).toEqual([]);
    expect(getErrorHints(42)).toEqual([]);
    expect(getErrorHints(new Error('something entirely new'))).toEqual([]);
    expect(getErrorHints({ response: { data: {} } })).toEqual([]);
    expect(getErrorHints({ result_codes: 'not-an-object' })).toEqual([]);
    expect(getErrorHints({ extras: { result_codes: { operations: 'nope' } } })).toEqual([]);
  });

  it('maps HTTP 404, 429 and 504 from response, top level, and data status', () => {
    expect(getErrorHints({ response: { status: 404 } })[0].code).toBe('http_404');
    expect(getErrorHints({ status: 429 })[0].code).toBe('http_429');
    expect(getErrorHints({ response: { data: { status: 504 } } })[0].code).toBe('http_504');
    expect(getErrorHints({ status: 418 })).toEqual([]);
  });

  it('maps Soroban simulation and restore error strings', () => {
    expect(getErrorHints('RESTORE_REQUIRED')[0].code).toBe('RESTORE_REQUIRED');
    expect(getErrorHints(new Error('entry is archived, restore required'))[0].code).toBe(
      'RESTORE_REQUIRED',
    );
    expect(getErrorHints('HostError: Error(Contract, #7)')[0].code).toBe('soroban_contract_error');
    expect(getErrorHints('HostError: Error(Auth, InvalidAction)')[0].code).toBe(
      'soroban_auth_error',
    );
    expect(getErrorHints('HostError: Error(Storage, MissingValue)')[0].code).toBe(
      'soroban_storage_error',
    );
    expect(getErrorHints('HostError: Error(WasmVm, InvalidAction)')[0].code).toBe(
      'soroban_wasm_error',
    );
    expect(getErrorHints('budget exceeded: cpu instructions')[0].code).toBe(
      'soroban_budget_exceeded',
    );
    expect(getErrorHints({ message: 'Simulation failed or incomplete' })[0].code).toBe(
      'simulation_failed',
    );
  });

  it('dedupes repeated codes from result codes and message', () => {
    const hints = getErrorHints({
      message: 'tx_bad_seq',
      response: { data: { extras: { result_codes: { transaction: 'tx_bad_seq' } } } },
    });
    expect(hints).toHaveLength(1);
  });

  it('renders and prints hint lines with the raw code first', () => {
    const hints = getErrorHints('tx_insufficient_fee');
    const lines = renderErrorHints(hints);
    expect(lines[0]).toContain('Hint (tx_insufficient_fee)');
    expect(lines[1]).toContain('Next:');
    expect(renderErrorHints([])).toEqual([]);

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const printed = printErrorHints({ status: 429 });
    expect(printed[0].code).toBe('http_429');
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Hint (http_429)'));
    expect(printErrorHints(new Error('unknown'))).toEqual([]);
  });
});
