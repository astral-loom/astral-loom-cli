import { describe, it, expect, vi, afterEach } from 'vitest';
import Table from 'cli-table3';
import {
  configureLogger,
  createLogger,
  createTableStyleOptions,
  logger,
  resetLogger,
  shouldUseColor,
  stripAnsi,
} from '../logger.js';
import { createProgram } from '../index.js';

describe('Structured CLI logger (#130)', () => {
  afterEach(() => {
    resetLogger();
    vi.restoreAllMocks();
  });

  describe('color detection and ANSI stripping', () => {
    it('respects --no-color, NO_COLOR, FORCE_COLOR, and stdoutIsTTY', () => {
      expect(shouldUseColor({ noColor: true, stdoutIsTTY: true, env: { FORCE_COLOR: '1' } })).toBe(
        false,
      );
      expect(shouldUseColor({ env: { NO_COLOR: '1' }, stdoutIsTTY: true })).toBe(false);
      expect(shouldUseColor({ env: { FORCE_COLOR: '0' }, stdoutIsTTY: true })).toBe(false);
      expect(shouldUseColor({ env: { FORCE_COLOR: '1' }, stdoutIsTTY: false })).toBe(true);
      expect(shouldUseColor({ env: {}, stdoutIsTTY: true })).toBe(true);
      expect(shouldUseColor({ env: {}, stdoutIsTTY: false })).toBe(false);
    });

    it('strips ANSI sequences when NO_COLOR=1 and disables cli-table3 styles', () => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const log = createLogger({
        env: { NO_COLOR: '1' },
        stdoutIsTTY: true,
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      });

      expect(log.colorEnabled).toBe(false);
      expect(stripAnsi('\u001B[36mhello\u001B[0m')).toBe('hello');

      log.info('\u001B[36mQuerying testnet\u001B[0m');
      log.data('\u001B[32m{"ok":true}\u001B[0m');
      expect(stdout).toEqual(['Querying testnet', '{"ok":true}']);

      const plainTable = new Table({
        head: ['Asset', 'Balance'],
        ...log.tableStyle,
      });
      plainTable.push(['XLM', '100']);
      expect(plainTable.toString()).not.toContain('\u001B[');

      const coloredStyle = createTableStyleOptions({ env: {}, stdoutIsTTY: true });
      expect(coloredStyle).toEqual({ style: { head: ['cyan'] } });
    });
  });

  describe('log channels, --quiet, --verbose, --debug, and machine-readable routing', () => {
    it('suppresses info/success/verbose/debug under --quiet while preserving error, warn, and data', () => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const log = createLogger({
        quiet: true,
        verbose: true,
        debug: true,
        stdoutIsTTY: false,
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      });

      expect(log.isQuiet).toBe(true);
      expect(log.isVerbose).toBe(true);
      expect(log.isDebug).toBe(true);

      log.info('banner');
      log.success('done');
      log.verbose('url');
      log.debug('trace');
      log.warn('careful');
      log.error('boom');
      log.data('{"result":1}');

      expect(stdout).toEqual(['{"result":1}']);
      expect(stderr).toEqual(['WARN: careful', 'boom']);
    });

    it('emits resolved network URLs and request timings to stderr under --verbose and --debug', () => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const log = createLogger({
        verbose: true,
        debug: false,
        stdoutIsTTY: false,
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      });

      log.info('normal info');
      log.success('all good');
      log.logRequestTiming('GET', 'https://horizon-testnet.stellar.org/accounts/GABC', 42.34);
      log.debug('hidden debug');

      expect(stdout).toEqual(['normal info', 'all good']);
      expect(stderr).toEqual([
        '[verbose] GET https://horizon-testnet.stellar.org/accounts/GABC (42.3ms)',
      ]);

      log.configure({ debug: true, verbose: false, noColor: false, stdoutIsTTY: true, env: {} });
      log.debug('debug details');
      expect(stderr).toContain('[debug] debug details');
    });

    it('routes info and success banners to stderr when machineReadable is active', () => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const log = createLogger({
        machineReadable: true,
        stdoutIsTTY: false,
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      });

      log.info('fetching');
      log.success('fetched');
      log.data('{"ok":true}');

      expect(stdout).toEqual(['{"ok":true}']);
      expect(stderr).toEqual(['fetching', 'fetched']);
    });

    it('wires global --quiet, --verbose, --debug, and --no-color flags on createProgram()', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});

      const program = createProgram();
      await program.parseAsync([
        'node',
        'loom',
        '--quiet',
        '--verbose',
        '--debug',
        '--no-color',
        'config',
        'list',
      ]);

      expect(logger.isQuiet).toBe(true);
      expect(logger.isVerbose).toBe(true);
      expect(logger.isDebug).toBe(true);
      expect(logger.colorEnabled).toBe(false);

      configureLogger({ quiet: false });
      expect(logger.isQuiet).toBe(false);
    });
  });
});
