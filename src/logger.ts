import { redactSecrets } from './security/redact.js';

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_PATTERN = /\u001B\[[0-9;?]*[ -/]*[@-~]/g;

export type LogWriter = (line: string) => void;

export interface LoggerOptions {
  quiet?: boolean;
  verbose?: boolean;
  debug?: boolean;
  noColor?: boolean;
  machineReadable?: boolean;
  env?: NodeJS.ProcessEnv;
  stdoutIsTTY?: boolean;
  stdout?: LogWriter;
  stderr?: LogWriter;
}

export interface TableStyleConfig {
  style: {
    head: string[];
    border?: string[];
  };
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_PATTERN, '');
}

export function shouldUseColor(
  options: Pick<LoggerOptions, 'noColor' | 'env' | 'stdoutIsTTY'> = {},
): boolean {
  if (options.noColor) return false;
  const env = options.env ?? process.env;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') {
    return false;
  }
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '') {
    return env.FORCE_COLOR !== '0';
  }
  return options.stdoutIsTTY ?? Boolean(process.stdout.isTTY);
}

export function createTableStyleOptions(
  options: Pick<LoggerOptions, 'noColor' | 'env' | 'stdoutIsTTY'> = {},
): TableStyleConfig {
  if (shouldUseColor(options)) {
    return { style: { head: ['cyan'] } };
  }
  return { style: { head: [], border: [] } };
}

export class CliLogger {
  private quiet: boolean;
  private verboseEnabled: boolean;
  private debugEnabled: boolean;
  private noColorFlag: boolean;
  private machineReadable: boolean;
  private env: NodeJS.ProcessEnv;
  private stdoutIsTTY?: boolean;
  private stdoutWriter: LogWriter;
  private stderrWriter: LogWriter;

  constructor(options: LoggerOptions = {}) {
    this.quiet = Boolean(options.quiet);
    this.verboseEnabled = Boolean(options.verbose);
    this.debugEnabled = Boolean(options.debug);
    this.noColorFlag = Boolean(options.noColor);
    this.machineReadable = Boolean(options.machineReadable);
    this.env = options.env ?? process.env;
    this.stdoutIsTTY = options.stdoutIsTTY;
    this.stdoutWriter = options.stdout ?? ((line) => console.log(line));
    this.stderrWriter = options.stderr ?? ((line) => console.error(line));
  }

  get colorEnabled(): boolean {
    return shouldUseColor({
      noColor: this.noColorFlag,
      env: this.env,
      stdoutIsTTY: this.stdoutIsTTY,
    });
  }

  get isQuiet(): boolean {
    return this.quiet;
  }

  get isVerbose(): boolean {
    return this.verboseEnabled || this.debugEnabled;
  }

  get isDebug(): boolean {
    return this.debugEnabled;
  }

  get tableStyle(): TableStyleConfig {
    return createTableStyleOptions({
      noColor: this.noColorFlag,
      env: this.env,
      stdoutIsTTY: this.stdoutIsTTY,
    });
  }

  configure(options: Partial<LoggerOptions>): void {
    if (options.quiet !== undefined) this.quiet = options.quiet;
    if (options.verbose !== undefined) this.verboseEnabled = options.verbose;
    if (options.debug !== undefined) this.debugEnabled = options.debug;
    if (options.noColor !== undefined) this.noColorFlag = options.noColor;
    if (options.machineReadable !== undefined) this.machineReadable = options.machineReadable;
    if (options.env !== undefined) this.env = options.env;
    if (options.stdoutIsTTY !== undefined) this.stdoutIsTTY = options.stdoutIsTTY;
    if (options.stdout !== undefined) this.stdoutWriter = options.stdout;
    if (options.stderr !== undefined) this.stderrWriter = options.stderr;
  }

  private formatLine(message: string, redact = true): string {
    const safe = redact ? redactSecrets(message) : message;
    return this.colorEnabled ? safe : stripAnsi(safe);
  }

  private writeDiagnostic(line: string): void {
    if (this.machineReadable) {
      this.stderrWriter(line);
    } else {
      this.stdoutWriter(line);
    }
  }

  info(message: string): void {
    if (this.quiet) return;
    this.writeDiagnostic(this.formatLine(message));
  }

  success(message: string): void {
    if (this.quiet) return;
    this.writeDiagnostic(this.formatLine(message));
  }

  warn(message: string): void {
    this.stderrWriter(this.formatLine(`WARN: ${message}`));
  }

  error(message: string): void {
    this.stderrWriter(this.formatLine(message));
  }

  verbose(message: string): void {
    if (this.quiet || !this.isVerbose) return;
    this.stderrWriter(this.formatLine(`[verbose] ${message}`));
  }

  logRequestTiming(label: string, url: string, durationMs: number): void {
    this.verbose(`${label} ${url} (${durationMs.toFixed(1)}ms)`);
  }

  debug(message: string): void {
    if (this.quiet || !this.debugEnabled) return;
    this.stderrWriter(this.formatLine(`[debug] ${message}`));
  }

  data(payload: string): void {
    this.stdoutWriter(this.formatLine(payload, false));
  }
}

export function createLogger(options?: LoggerOptions): CliLogger {
  return new CliLogger(options);
}

export const logger = createLogger();

export function configureLogger(options: Partial<LoggerOptions>): CliLogger {
  logger.configure(options);
  return logger;
}

export function resetLogger(): void {
  logger.configure({
    quiet: false,
    verbose: false,
    debug: false,
    noColor: false,
    machineReadable: false,
    env: process.env,
    stdoutIsTTY: undefined,
    stdout: (line) => console.log(line),
    stderr: (line) => console.error(line),
  });
}
