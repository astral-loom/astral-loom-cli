import { afterEach, describe, expect, it } from 'vitest';
import {
  AUTH_ERROR,
  CliError,
  ExitCode,
  GENERAL_ERROR,
  NETWORK_ERROR,
  OK,
  RESTORE_REQUIRED,
  SIMULATION_ERROR,
  TIMEOUT_ERROR,
  VALIDATION_ERROR,
  classifyExitCode,
  errorMessage,
  exitCodeForHttpStatus,
  handleCommandError,
  resolveSimulationExitCode,
} from '../exit-codes.js';

describe('exit codes and error classification', () => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  it('defines the documented typed constants', () => {
    expect([
      OK,
      GENERAL_ERROR,
      VALIDATION_ERROR,
      NETWORK_ERROR,
      SIMULATION_ERROR,
      RESTORE_REQUIRED,
      AUTH_ERROR,
      TIMEOUT_ERROR,
    ]).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(ExitCode).toEqual({
      OK: 0,
      GENERAL_ERROR: 1,
      VALIDATION_ERROR: 2,
      NETWORK_ERROR: 3,
      SIMULATION_ERROR: 4,
      RESTORE_REQUIRED: 5,
      AUTH_ERROR: 6,
      TIMEOUT_ERROR: 7,
    });
  });

  it('constructs CliError with default, explicit, and cause options', () => {
    const defaultError = new CliError('boom');
    expect(defaultError).toBeInstanceOf(Error);
    expect(defaultError.name).toBe('CliError');
    expect(defaultError.message).toBe('boom');
    expect(defaultError.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(defaultError.cause).toBeUndefined();

    const cause = new Error('root');
    const validation = new CliError('bad input', ExitCode.VALIDATION_ERROR, { cause });
    expect(validation.exitCode).toBe(ExitCode.VALIDATION_ERROR);
    expect(validation.cause).toBe(cause);
  });

  it('maps error messages from all supported shapes', () => {
    expect(errorMessage(new Error('message'))).toBe('message');
    expect(errorMessage('plain')).toBe('plain');
    expect(errorMessage({ message: 'object message' })).toBe('object message');
    expect(errorMessage({ message: 42 })).toBe('');
    expect(errorMessage(null)).toBe('');
    expect(errorMessage(42)).toBe('');
  });

  it('honors explicit CliError exit codes and classifies restore, auth, timeout, simulation, network, and general errors', () => {
    expect(classifyExitCode(new CliError('custom', ExitCode.AUTH_ERROR))).toBe(ExitCode.AUTH_ERROR);
    expect(classifyExitCode('RESTORE_REQUIRED')).toBe(ExitCode.RESTORE_REQUIRED);
    expect(classifyExitCode(new Error('entry is archived'))).toBe(ExitCode.RESTORE_REQUIRED);

    expect(
      classifyExitCode({
        getResultCodes: () => ({ transaction: 'tx_bad_seq', operations: ['op_bad_auth'] }),
      }),
    ).toBe(ExitCode.AUTH_ERROR);
    expect(
      classifyExitCode({
        response: { data: { extras: { result_codes: { transaction: 'tx_bad_auth_extra' } } } },
      }),
    ).toBe(ExitCode.AUTH_ERROR);
    expect(
      classifyExitCode({ extras: { result_codes: { operations: ['op_not_authorized'] } } }),
    ).toBe(ExitCode.AUTH_ERROR);
    expect(classifyExitCode({ result_codes: { operations: ['op_src_not_authorized'] } })).toBe(
      ExitCode.AUTH_ERROR,
    );
    expect(classifyExitCode('HostError: Error(Auth, InvalidAction)')).toBe(ExitCode.AUTH_ERROR);
    expect(classifyExitCode('soroban_auth_error')).toBe(ExitCode.AUTH_ERROR);
    expect(classifyExitCode('authorization failed')).toBe(ExitCode.AUTH_ERROR);

    expect(classifyExitCode({ response: { status: 408 } })).toBe(ExitCode.TIMEOUT_ERROR);
    expect(classifyExitCode({ response: { data: { status: 504 } } })).toBe(ExitCode.TIMEOUT_ERROR);
    expect(classifyExitCode({ status: 504 })).toBe(ExitCode.TIMEOUT_ERROR);
    expect(classifyExitCode({ code: 'ETIMEDOUT' })).toBe(ExitCode.TIMEOUT_ERROR);
    expect(classifyExitCode(new Error('RPC timeout'))).toBe(ExitCode.TIMEOUT_ERROR);
    expect(classifyExitCode('operation timed out')).toBe(ExitCode.TIMEOUT_ERROR);

    expect(classifyExitCode('HostError: Error(Contract, #1)')).toBe(ExitCode.SIMULATION_ERROR);
    expect(classifyExitCode('HostError: Error(WasmVm, InvalidAction)')).toBe(
      ExitCode.SIMULATION_ERROR,
    );
    expect(classifyExitCode('HostError: Error(Storage, MissingValue)')).toBe(
      ExitCode.SIMULATION_ERROR,
    );
    expect(classifyExitCode('resource limit exceeded')).toBe(ExitCode.SIMULATION_ERROR);
    expect(classifyExitCode('simulation failed')).toBe(ExitCode.SIMULATION_ERROR);

    expect(classifyExitCode({ response: { status: 500 } })).toBe(ExitCode.NETWORK_ERROR);
    expect(classifyExitCode({ status: 404 })).toBe(ExitCode.NETWORK_ERROR);
    expect(classifyExitCode({ code: 'ECONNREFUSED', message: '' })).toBe(ExitCode.NETWORK_ERROR);
    expect(classifyExitCode({ code: 42, message: 'unknown' })).toBe(ExitCode.GENERAL_ERROR);
    expect(classifyExitCode(new Error('fetch failed'))).toBe(ExitCode.NETWORK_ERROR);
    expect(classifyExitCode(new Error('Network offline'))).toBe(ExitCode.NETWORK_ERROR);
    expect(classifyExitCode({ status: 302 })).toBe(ExitCode.GENERAL_ERROR);

    expect(
      classifyExitCode({
        response: {
          status: 400,
          data: { extras: { result_codes: { transaction: 'tx_bad_seq' } } },
        },
      }),
    ).toBe(ExitCode.GENERAL_ERROR);
    expect(classifyExitCode(new Error('something else'))).toBe(ExitCode.GENERAL_ERROR);
    expect(classifyExitCode(null)).toBe(ExitCode.GENERAL_ERROR);
    expect(classifyExitCode(42)).toBe(ExitCode.GENERAL_ERROR);
  });

  it('handles malformed and throwing result code shapes safely', () => {
    expect(
      classifyExitCode({
        getResultCodes: () => {
          throw new Error('no codes');
        },
        result_codes: { transaction: 'tx_bad_seq' },
      }),
    ).toBe(ExitCode.GENERAL_ERROR);
    expect(classifyExitCode({ getResultCodes: () => null })).toBe(ExitCode.GENERAL_ERROR);
    expect(classifyExitCode({ result_codes: 'not-an-object' })).toBe(ExitCode.GENERAL_ERROR);
    expect(classifyExitCode({ result_codes: { operations: 'nope' } })).toBe(ExitCode.GENERAL_ERROR);
    expect(
      classifyExitCode({
        result_codes: { transaction: 123, operations: ['op_underfunded', 99] },
      }),
    ).toBe(ExitCode.GENERAL_ERROR);
    expect(classifyExitCode({ response: { data: {} } })).toBe(ExitCode.GENERAL_ERROR);
    expect(classifyExitCode({ response: { data: { status: 'bad' } } })).toBe(
      ExitCode.GENERAL_ERROR,
    );
  });

  it('maps simulation errors to specific categories with SIMULATION_ERROR fallback', () => {
    expect(resolveSimulationExitCode(new CliError('x', ExitCode.AUTH_ERROR))).toBe(
      ExitCode.AUTH_ERROR,
    );
    expect(resolveSimulationExitCode('RESTORE_REQUIRED')).toBe(ExitCode.RESTORE_REQUIRED);
    expect(resolveSimulationExitCode('HostError: Error(Auth, InvalidAction)')).toBe(
      ExitCode.AUTH_ERROR,
    );
    expect(resolveSimulationExitCode('RPC timeout')).toBe(ExitCode.TIMEOUT_ERROR);
    expect(resolveSimulationExitCode('HostError: Error(Contract, #7)')).toBe(
      ExitCode.SIMULATION_ERROR,
    );
  });

  it('maps HTTP statuses and sets process.exitCode through handleCommandError', () => {
    expect(exitCodeForHttpStatus(408)).toBe(ExitCode.TIMEOUT_ERROR);
    expect(exitCodeForHttpStatus(504)).toBe(ExitCode.TIMEOUT_ERROR);
    expect(exitCodeForHttpStatus(400)).toBe(ExitCode.NETWORK_ERROR);
    expect(exitCodeForHttpStatus(500)).toBe(ExitCode.NETWORK_ERROR);

    const code = handleCommandError(new CliError('bad', ExitCode.VALIDATION_ERROR));
    expect(code).toBe(ExitCode.VALIDATION_ERROR);
    expect(process.exitCode).toBe(ExitCode.VALIDATION_ERROR);
  });
});
