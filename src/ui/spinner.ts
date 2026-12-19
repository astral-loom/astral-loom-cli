export interface SpinnerStream {
  isTTY?: boolean;
  write(chunk: string): boolean;
}

export interface SpinnerOptions {
  /** Explicitly disable the spinner when set to true. */
  json?: boolean;
  /** Explicitly disable the spinner when set to true. */
  quiet?: boolean;
  /** Frame interval in milliseconds (default: 80). */
  intervalMs?: number;
  /** Target output stream (default: process.stderr). */
  stream?: SpinnerStream;
  /** CLI arguments used to detect --json / --quiet (default: process.argv). */
  argv?: readonly string[];
  /** Environment variables used to detect CI=true (default: process.env). */
  env?: Readonly<Record<string, string | undefined>>;
}

export interface WithSpinnerOptions extends SpinnerOptions {
  /** Optional message to render with succeed() when the async function resolves. */
  successText?: string;
  /** Optional message to render with fail() when the async function rejects. */
  failText?: string;
}

export interface Spinner {
  readonly enabled: boolean;
  start(): void;
  stop(): void;
  succeed(message?: string): void;
  fail(message?: string): void;
}

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;
const DEFAULT_INTERVAL_MS = 80;
const CLEAR_LINE = '\r\x1b[2K';

export function isSpinnerEnabled(options: SpinnerOptions = {}): boolean {
  const stream = options.stream ?? process.stderr;
  const argv = options.argv ?? process.argv;
  const env = options.env ?? process.env;

  if (stream.isTTY !== true) {
    return false;
  }
  if (options.json === true || argv.includes('--json')) {
    return false;
  }
  if (options.quiet === true || argv.includes('--quiet')) {
    return false;
  }
  if (env.CI === 'true') {
    return false;
  }
  return true;
}

export function createSpinner(label: string, options: SpinnerOptions = {}): Spinner {
  const stream = options.stream ?? process.stderr;
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const enabled = isSpinnerEnabled(options);

  let timer: ReturnType<typeof setInterval> | null = null;
  let frameIndex = 0;
  let active = false;

  const renderFrame = (): void => {
    const frame = SPINNER_FRAMES[frameIndex % SPINNER_FRAMES.length];
    frameIndex += 1;
    stream.write(`${CLEAR_LINE}${frame} ${label}`);
  };

  const clearTimerAndLine = (): void => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    if (active) {
      active = false;
      stream.write(CLEAR_LINE);
    }
  };

  return {
    enabled,
    start(): void {
      if (!enabled || timer !== null) {
        return;
      }
      active = true;
      frameIndex = 0;
      renderFrame();
      timer = setInterval(renderFrame, intervalMs);
      timer.unref?.();
    },
    stop(): void {
      clearTimerAndLine();
    },
    succeed(message?: string): void {
      clearTimerAndLine();
      if (enabled) {
        stream.write(`✔ ${message ?? label}\n`);
      }
    },
    fail(message?: string): void {
      clearTimerAndLine();
      if (enabled) {
        stream.write(`✖ ${message ?? label}\n`);
      }
    },
  };
}

export async function withSpinner<T>(
  label: string,
  asyncFn: (spinner: Spinner) => Promise<T>,
  options: WithSpinnerOptions = {},
): Promise<T> {
  const spinner = createSpinner(label, options);
  spinner.start();
  try {
    const result = await asyncFn(spinner);
    if (options.successText !== undefined) {
      spinner.succeed(options.successText);
    } else {
      spinner.stop();
    }
    return result;
  } catch (error) {
    if (options.failText !== undefined) {
      spinner.fail(options.failText);
    } else {
      spinner.stop();
    }
    throw error;
  } finally {
    spinner.stop();
  }
}
