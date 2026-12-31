import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  logger,
  info,
  success,
  warn,
  error,
  debug,
  verbose,
  data,
  logRequestTiming,
  cliLogger,
  configureLogger,
  resetLogger,
  getLoggerOptions,
  detectColorSupport,
  isColorEnabled,
  setMachineReadable,
  setJsonMode,
  getLogLevel,
  stripAnsi,
  getTableStyle,
  colorize,
} from '../logger.js';

describe('structured CLI logger', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.NO_COLOR;
    delete process.env.FORCE_COLOR;
    vi.clearAllMocks();
    resetLogger();
    configureLogger({ color: false });
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    resetLogger();
    vi.restoreAllMocks();
  });

  describe('color detection', () => {
    it('respects NO_COLOR, FORCE_COLOR, and TTY defaults', () => {
      expect(detectColorSupport({}, true)).toBe(true);
      expect(detectColorSupport({}, false)).toBe(false);
      expect(detectColorSupport({}, undefined)).toBe(false);
      expect(detectColorSupport({ NO_COLOR: '1' }, true)).toBe(false);
      expect(detectColorSupport({ NO_COLOR: '1', FORCE_COLOR: '1' }, true)).toBe(false);
      expect(detectColorSupport({ NO_COLOR: '0' }, true)).toBe(true);
      expect(detectColorSupport({ FORCE_COLOR: '1' }, false)).toBe(true);
      expect(detectColorSupport({ FORCE_COLOR: '0' }, false)).toBe(false);
    });

    it('computes color from environment on reset and configure', () => {
      process.env.NO_COLOR = '1';
      resetLogger();
      expect(isColorEnabled()).toBe(false);
      expect(getLoggerOptions().color).toBe(false);

      process.env.NO_COLOR = '0';
      process.env.FORCE_COLOR = '1';
      resetLogger();
      expect(isColorEnabled()).toBe(true);

      configureLogger({ color: false });
      expect(isColorEnabled()).toBe(false);
      configureLogger({ color: true });
      expect(isColorEnabled()).toBe(true);
    });

    it('strips ANSI sequences and builds table styles', () => {
      configureLogger({ color: true });
      const colored = colorize('hello', 'green');
      expect(colored).toContain('\x1b[32m');
      expect(stripAnsi(colored)).toBe('hello');
      expect(stripAnsi('plain')).toBe('plain');

      expect(getTableStyle(true)).toEqual({ head: ['cyan'], border: [] });
      expect(getTableStyle(false)).toEqual({ head: [], border: [] });
      configureLogger({ color: true });
      expect(getTableStyle()).toEqual({ head: ['cyan'], border: [] });
    });
  });

  describe('configuration', () => {
    it('merges options and reports log level', () => {
      expect(getLogLevel()).toBe('normal');
      const state = configureLogger({ quiet: true });
      expect(state.quiet).toBe(true);
      expect(getLoggerOptions().quiet).toBe(true);
      expect(getLogLevel()).toBe('quiet');

      configureLogger({ quiet: false, verbose: true });
      expect(getLogLevel()).toBe('verbose');
      configureLogger({ verbose: false, debug: true });
      expect(getLogLevel()).toBe('debug');
      configureLogger({ debug: false, verbose: false, quiet: false, machineReadable: false });
      expect(getLogLevel()).toBe('normal');

      configureLogger();
      expect(getLoggerOptions().quiet).toBe(false);
    });

    it('switches machine-readable mode', () => {
      setMachineReadable(true);
      expect(getLoggerOptions().machineReadable).toBe(true);
      setJsonMode(false);
      expect(getLoggerOptions().machineReadable).toBe(false);
    });
  });

  describe('channels', () => {
    it('writes info and success to stdout and routes to stderr in machine mode', () => {
      logger.info('hello');
      expect(logSpy).toHaveBeenCalledWith('hello');

      logSpy.mockClear();
      logger.success('done');
      expect(logSpy).toHaveBeenCalledWith('✔ done');

      logSpy.mockClear();
      configureLogger({ machineReadable: true });
      logger.info('json-mode');
      logger.success('done-json');
      expect(logSpy).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith('json-mode');
      expect(errorSpy).toHaveBeenCalledWith('✔ done-json');

      configureLogger({ machineReadable: false, quiet: true });
      errorSpy.mockClear();
      logger.info('hidden');
      logger.success('hidden');
      expect(logSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('handles non-string arguments for success', () => {
      const obj = { ok: true };
      logger.success(obj);
      expect(logSpy).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
    });

    it('writes warn and error to stderr even when quiet', () => {
      logger.warn('careful');
      expect(errorSpy).toHaveBeenCalledWith('⚠ careful');
      errorSpy.mockClear();
      logger.error('boom');
      expect(errorSpy).toHaveBeenCalledWith('✖ boom');

      configureLogger({ quiet: true, color: false });
      errorSpy.mockClear();
      logger.warn('still', { detail: 'kept' });
      logger.error(123, 'oops');
      expect(errorSpy).toHaveBeenCalledWith('⚠ still [object Object]');
      expect(errorSpy).toHaveBeenCalledWith(123, 'oops');
    });

    it('writes debug messages only when enabled and not quiet', () => {
      logger.debug('hidden');
      expect(errorSpy).not.toHaveBeenCalled();

      configureLogger({ debug: true, color: false });
      logger.debug('shown');
      expect(errorSpy).toHaveBeenCalledWith('[debug] shown');

      errorSpy.mockClear();
      logger.debug({ structured: true });
      expect(errorSpy).toHaveBeenCalledWith(expect.objectContaining({ structured: true }));

      configureLogger({ quiet: true, debug: true });
      errorSpy.mockClear();
      logger.debug('quiet-hidden');
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('writes verbose messages with verbose or debug enabled', () => {
      logger.verbose('hidden');
      expect(errorSpy).not.toHaveBeenCalled();

      configureLogger({ verbose: true, color: false });
      logger.verbose('network', 'resolved');
      expect(errorSpy).toHaveBeenCalledWith('[verbose] network', 'resolved');

      errorSpy.mockClear();
      logger.verbose({ url: 'https://example.com' });
      expect(errorSpy).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://example.com' }),
      );

      configureLogger({ verbose: false, debug: true, color: false });
      errorSpy.mockClear();
      logger.verbose('debug-verbose');
      expect(errorSpy).toHaveBeenCalledWith('[verbose] debug-verbose');

      configureLogger({ quiet: true, verbose: true });
      errorSpy.mockClear();
      logger.verbose('quiet-hidden');
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('writes primary data output even when quiet', () => {
      configureLogger({ quiet: true });
      logger.data('{"ok":true}');
      expect(logSpy).toHaveBeenCalledWith('{"ok":true}');
    });

    it('emits request timings only in verbose mode', () => {
      logger.logRequestTiming('GET', 12, 'https://example.com');
      expect(errorSpy).not.toHaveBeenCalled();

      configureLogger({ verbose: true, color: false });
      logger.logRequestTiming('GET', 12.4, 'https://example.com');
      expect(errorSpy).toHaveBeenCalledWith('[verbose] GET https://example.com (12ms)');

      errorSpy.mockClear();
      logger.logRequestTiming('POST', Number.NaN);
      expect(errorSpy).toHaveBeenCalledWith('[verbose] POST (unknown)');

      errorSpy.mockClear();
      configureLogger({ verbose: true, quiet: true });
      logger.logRequestTiming('GET', 1, 'https://example.com');
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('redacts secrets in channel messages', () => {
      logger.info('Bearer supersecret');
      expect(String(logSpy.mock.calls[0][0])).toContain('[REDACTED_SECRET]');
      expect(String(logSpy.mock.calls[0][0])).not.toContain('supersecret');
    });

    it('exposes named and compatibility aliases', () => {
      info('a');
      success('b');
      warn('c');
      error('d');
      data('e');
      expect(cliLogger.info).toBe(logger.info);
      expect(typeof debug).toBe('function');
      expect(typeof verbose).toBe('function');
      expect(typeof logRequestTiming).toBe('function');
      expect(logSpy).toHaveBeenCalledWith('a');
      expect(errorSpy).toHaveBeenCalledWith('⚠ c');
      expect(errorSpy).toHaveBeenCalledWith('✖ d');
    });
  });
});
