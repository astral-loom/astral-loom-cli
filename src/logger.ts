import { redactSecrets, sanitizeError } from './security/redact.js';

export type LogLevel = 'quiet' | 'normal' | 'verbose' | 'debug';

export interface LoggerOptions {
  quiet?: boolean;
  verbose?: boolean;
  debug?: boolean;
  color?: boolean;
  machineReadable?: boolean;
}

export interface LoggerState {
  quiet: boolean;
  verbose: boolean;
  debug: boolean;
  color: boolean;
  machineReadable: boolean;
}

export interface TableStyle {
  head: string[];
  border: string[];
}

const ANSI = {
  reset: '\x1b[0m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  dim: '\x1b[2m',
} as const;

const ESCAPE_CHAR = String.fromCharCode(27);
const ANSI_PATTERN = new RegExp(`${ESCAPE_CHAR}\\[[0-9;]*m`, 'g');

/**
 * Detect whether ANSI color output should be enabled for the current process.
 * `NO_COLOR` disables color, `FORCE_COLOR` enables it, and otherwise color is
 * enabled only when stdout is an interactive terminal.
 */
export function detectColorSupport(
  env: Readonly<Record<string, string | undefined>> = process.env,
  isTTY: boolean | undefined = process.stdout.isTTY,
): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '0') {
    return false;
  }
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '0') {
    return true;
  }
  return Boolean(isTTY);
}

function createInitialState(): LoggerState {
  return {
    quiet: false,
    verbose: false,
    debug: false,
    color: detectColorSupport(),
    machineReadable: false,
  };
}

let state: LoggerState = createInitialState();

/**
 * Configure process-wide logger behavior. Global CLI flags call this before a
 * command action runs.
 */
export function configureLogger(options: LoggerOptions = {}): LoggerState {
  state = {
    quiet: options.quiet ?? state.quiet,
    verbose: options.verbose ?? state.verbose,
    debug: options.debug ?? state.debug,
    machineReadable: options.machineReadable ?? state.machineReadable,
    color: options.color ?? detectColorSupport(),
  };
  return { ...state };
}

/** Reset logger state to process defaults (primarily useful in tests). */
export function resetLogger(): LoggerState {
  state = createInitialState();
  return { ...state };
}

export function getLoggerOptions(): LoggerState {
  return { ...state };
}

export function isColorEnabled(): boolean {
  return state.color;
}

export function setMachineReadable(enabled: boolean): void {
  state.machineReadable = enabled;
}

export function setJsonMode(enabled: boolean): void {
  state.machineReadable = enabled;
}

export function getLogLevel(): LogLevel {
  if (state.quiet) return 'quiet';
  if (state.debug) return 'debug';
  if (state.verbose) return 'verbose';
  return 'normal';
}

/** Remove all ANSI escape sequences from a string. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}

function style(text: string, code: string, enabled: boolean = state.color): string {
  if (!enabled) return text;
  return `${code}${text}${ANSI.reset}`;
}

function sanitizeArg(arg: unknown): unknown {
  if (typeof arg === 'string') return redactSecrets(arg);
  if (arg instanceof Error || (typeof arg === 'object' && arg !== null)) return sanitizeError(arg);
  return arg;
}

function sanitizeArgs(args: unknown[]): unknown[] {
  return args.map(sanitizeArg);
}

function writeInfo(...args: unknown[]): void {
  if (state.quiet) return;
  const target = state.machineReadable ? console.error : console.log;
  target(...sanitizeArgs(args));
}

function writeError(channel: string, color: string, args: unknown[]): void {
  const [first, ...rest] = args;
  const safe = sanitizeArgs([first, ...rest]);
  if (typeof safe[0] === 'string') {
    const prefix = style(`${channel} `, color);
    console.error([`${prefix}${safe[0]}`, ...safe.slice(1)].join(' '));
    return;
  }
  console.error(...safe);
}

/**
 * Structured CLI logger. Informational channels write to stdout (or stderr in
 * machine-readable mode); diagnostics always write to stderr so JSON output on
 * stdout stays clean.
 */
export const logger = {
  info(...args: unknown[]): void {
    writeInfo(...args);
  },
  success(...args: unknown[]): void {
    if (state.quiet) return;
    const target = state.machineReadable ? console.error : console.log;
    const [first, ...rest] = sanitizeArgs(args);
    if (typeof first === 'string') {
      target(style(`✔ ${first}`, ANSI.green), ...rest);
    } else {
      target(first, ...rest);
    }
  },
  warn(...args: unknown[]): void {
    writeError('⚠', ANSI.yellow, args);
  },
  error(...args: unknown[]): void {
    writeError('✖', ANSI.red, args);
  },
  debug(...args: unknown[]): void {
    if (!state.debug || state.quiet) return;
    const safe = sanitizeArgs(args);
    const [first, ...rest] = safe;
    if (typeof first === 'string') {
      console.error(style(`[debug] ${first}`, ANSI.dim), ...rest);
    } else {
      console.error(...safe);
    }
  },
  verbose(...args: unknown[]): void {
    if (state.quiet || (!state.verbose && !state.debug)) return;
    const safe = sanitizeArgs(args);
    const [first, ...rest] = safe;
    if (typeof first === 'string') {
      console.error(style(`[verbose] ${first}`, ANSI.dim), ...rest);
    } else {
      console.error(...safe);
    }
  },
  data(...args: unknown[]): void {
    console.log(...args);
  },
  logRequestTiming(label: string, durationMs: number, url?: string): void {
    if (state.quiet || (!state.verbose && !state.debug)) return;
    const safeLabel = redactSecrets(label);
    const targetUrl = url ? ` ${redactSecrets(url)}` : '';
    const duration = Number.isFinite(durationMs) ? `${Math.round(durationMs)}ms` : 'unknown';
    console.error(style(`[verbose] ${safeLabel}${targetUrl} (${duration})`, ANSI.dim));
  },
};

export const info = logger.info;
export const success = logger.success;
export const warn = logger.warn;
export const error = logger.error;
export const debug = logger.debug;
export const verbose = logger.verbose;
export const data = logger.data;
export const logRequestTiming = logger.logRequestTiming;

/**
 * Return cli-table3 style options that automatically disable ANSI colors when
 * color output is disabled or stdout is not a TTY.
 */
export function getTableStyle(colorEnabled: boolean = state.color): TableStyle {
  return colorEnabled ? { head: ['cyan'], border: [] } : { head: [], border: [] };
}

export function colorize(text: string, color: 'red' | 'green' | 'yellow' | 'cyan' | 'dim'): string {
  const code = ANSI[color];
  return style(text, code, state.color);
}

/** Compatibility object using the same channel names as the structured logger. */
export const cliLogger = logger;
