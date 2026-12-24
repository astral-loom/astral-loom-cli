/**
 * Stable CLI exit codes so scripts and CI pipelines can branch on the kind of
 * failure instead of treating every error as a generic exit code 1.
 */
export const OK = 0 as const;
export const GENERAL_ERROR = 1 as const;
export const VALIDATION_ERROR = 2 as const;
export const NETWORK_ERROR = 3 as const;
export const SIMULATION_ERROR = 4 as const;
export const RESTORE_REQUIRED = 5 as const;
export const AUTH_ERROR = 6 as const;
export const TIMEOUT_ERROR = 7 as const;

export const ExitCode = {
  OK,
  GENERAL_ERROR,
  VALIDATION_ERROR,
  NETWORK_ERROR,
  SIMULATION_ERROR,
  RESTORE_REQUIRED,
  AUTH_ERROR,
  TIMEOUT_ERROR,
} as const;

export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode];

export interface CliErrorOptions {
  cause?: unknown;
}

/** Error carrying an explicit CLI exit code. */
export class CliError extends Error {
  readonly exitCode: ExitCode;

  constructor(
    message: string,
    exitCode: ExitCode = ExitCode.GENERAL_ERROR,
    options: CliErrorOptions = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | null {
  return typeof value === 'object' && value !== null ? (value as UnknownRecord) : null;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  const record = asRecord(error);
  return typeof record?.message === 'string' ? record.message : '';
}

function extractErrorCode(error: unknown): string | null {
  const record = asRecord(error);
  if (!record) return null;
  return typeof record.code === 'string' ? record.code : null;
}

function extractHttpStatus(error: unknown): number | null {
  const record = asRecord(error);
  if (!record) return null;
  const response = asRecord(record.response);
  const data = asRecord(response?.data);
  for (const candidate of [response?.status, record.status, data?.status]) {
    if (typeof candidate === 'number') return candidate;
  }
  return null;
}

function extractResultCodes(error: unknown): string[] {
  const record = asRecord(error);
  if (!record) return [];
  let codes: unknown;
  if (typeof record.getResultCodes === 'function') {
    try {
      codes = (record.getResultCodes as () => unknown)();
    } catch {
      codes = undefined;
    }
  }
  const response = asRecord(record.response);
  const data = asRecord(response?.data);
  const extras = asRecord(data?.extras) ?? asRecord(record.extras);
  codes ??= extras?.result_codes ?? record.result_codes;

  const codesRecord = asRecord(codes);
  if (!codesRecord) return [];
  const codesList: string[] = [];
  if (typeof codesRecord.transaction === 'string') codesList.push(codesRecord.transaction);
  if (Array.isArray(codesRecord.operations)) {
    for (const op of codesRecord.operations) {
      if (typeof op === 'string') codesList.push(op);
    }
  }
  return codesList;
}

const AUTH_CODES = new Set([
  'tx_bad_auth',
  'tx_bad_auth_extra',
  'op_bad_auth',
  'op_not_authorized',
  'op_src_not_authorized',
]);

const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ABORT_ERR']);
const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);

const RESTORE_PATTERN = /restore_required|state restoration|archived/i;
const AUTH_PATTERN =
  /Error\(Auth,|soroban_auth_error|auth(?:entication|orization)? (?:failed|rejected)/i;
const TIMEOUT_PATTERN = /timed?\s*out|timeout|aborted/i;
const SIMULATION_PATTERN =
  /HostError|Error\((?:Contract|WasmVm|Storage|Budget)|simulation (?:failed|error)|budget exceeded|resource limit/i;
const NETWORK_PATTERN =
  /fetch failed|network|socket hang up|connect ECONN|getaddrinfo|request failed with status code/i;

function isRestoreError(message: string): boolean {
  return RESTORE_PATTERN.test(message);
}

function isAuthError(message: string, resultCodes: string[]): boolean {
  return resultCodes.some((code) => AUTH_CODES.has(code)) || AUTH_PATTERN.test(message);
}

function isTimeoutError(message: string, status: number | null, code: string | null): boolean {
  return (
    status === 408 ||
    status === 504 ||
    (code !== null && TIMEOUT_CODES.has(code)) ||
    TIMEOUT_PATTERN.test(message)
  );
}

function isSimulationError(message: string): boolean {
  return SIMULATION_PATTERN.test(message);
}

function isNetworkError(
  message: string,
  status: number | null,
  code: string | null,
  resultCodes: string[],
): boolean {
  if (resultCodes.length > 0) return false;
  if (status !== null && status >= 400) return true;
  if (code !== null && NETWORK_CODES.has(code)) return true;
  return NETWORK_PATTERN.test(message);
}

/**
 * Maps an arbitrary thrown value to the closest semantic CLI exit code.
 */
export function classifyExitCode(error: unknown): ExitCode {
  if (error instanceof CliError) return error.exitCode;

  const message = errorMessage(error);
  const resultCodes = extractResultCodes(error);
  const status = extractHttpStatus(error);
  const code = extractErrorCode(error);

  if (isRestoreError(message)) return ExitCode.RESTORE_REQUIRED;
  if (isAuthError(message, resultCodes)) return ExitCode.AUTH_ERROR;
  if (isTimeoutError(message, status, code)) return ExitCode.TIMEOUT_ERROR;
  if (isSimulationError(message)) return ExitCode.SIMULATION_ERROR;
  if (resultCodes.length > 0) return ExitCode.GENERAL_ERROR;
  if (isNetworkError(message, status, code, resultCodes)) return ExitCode.NETWORK_ERROR;
  return ExitCode.GENERAL_ERROR;
}

/**
 * Maps a Soroban simulation failure string to a specific exit code, falling
 * back to SIMULATION_ERROR when it is not auth, restore, or timeout related.
 */
export function resolveSimulationExitCode(error: unknown): ExitCode {
  if (error instanceof CliError) return error.exitCode;
  const message = errorMessage(error);
  const resultCodes = extractResultCodes(error);
  if (isRestoreError(message)) return ExitCode.RESTORE_REQUIRED;
  if (isAuthError(message, resultCodes)) return ExitCode.AUTH_ERROR;
  if (isTimeoutError(message, extractHttpStatus(error), extractErrorCode(error))) {
    return ExitCode.TIMEOUT_ERROR;
  }
  return ExitCode.SIMULATION_ERROR;
}

export function exitCodeForHttpStatus(status: number): ExitCode {
  return status === 408 || status === 504 ? ExitCode.TIMEOUT_ERROR : ExitCode.NETWORK_ERROR;
}

/** Sets `process.exitCode` from an error and returns the chosen code. */
export function handleCommandError(error: unknown): ExitCode {
  const code = classifyExitCode(error);
  process.exitCode = code;
  return code;
}
