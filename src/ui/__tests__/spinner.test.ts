import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSpinner, isSpinnerEnabled, withSpinner, type SpinnerStream } from '../spinner.js';

function createMockStream(isTTY?: boolean): {
  stream: SpinnerStream;
  chunks: string[];
  write: ReturnType<typeof vi.fn>;
} {
  const chunks: string[] = [];
  const write = vi.fn((chunk: string) => {
    chunks.push(chunk);
    return true;
  });
  return {
    stream: { isTTY, write },
    chunks,
    write,
  };
}

describe('spinner utility', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('isSpinnerEnabled', () => {
    it('returns true when stderr is TTY and no disabling flags or CI env are set', () => {
      const { stream } = createMockStream(true);
      expect(isSpinnerEnabled({ stream, argv: ['node', 'loom'], env: {} })).toBe(true);
    });

    it('returns false when stream is not a TTY', () => {
      expect(
        isSpinnerEnabled({ stream: createMockStream(false).stream, argv: ['node'], env: {} }),
      ).toBe(false);
      expect(
        isSpinnerEnabled({ stream: createMockStream(undefined).stream, argv: ['node'], env: {} }),
      ).toBe(false);
    });

    it('returns false when CI=true', () => {
      const { stream } = createMockStream(true);
      expect(isSpinnerEnabled({ stream, argv: ['node', 'loom'], env: { CI: 'true' } })).toBe(false);
    });

    it('returns false when --json is passed via argv or options', () => {
      const { stream } = createMockStream(true);
      expect(isSpinnerEnabled({ stream, argv: ['node', 'loom', '--json'], env: {} })).toBe(false);
      expect(isSpinnerEnabled({ stream, argv: ['node', 'loom'], env: {}, json: true })).toBe(false);
    });

    it('returns false when --quiet is passed via argv or options', () => {
      const { stream } = createMockStream(true);
      expect(isSpinnerEnabled({ stream, argv: ['node', 'loom', '--quiet'], env: {} })).toBe(false);
      expect(isSpinnerEnabled({ stream, argv: ['node', 'loom'], env: {}, quiet: true })).toBe(
        false,
      );
    });
  });

  describe('createSpinner', () => {
    it('renders frames to stderr in TTY mode and clears timer and line on stop', () => {
      const { stream, chunks } = createMockStream(true);
      const spinner = createSpinner('Loading...', {
        stream,
        argv: ['node', 'loom'],
        env: {},
        intervalMs: 50,
      });

      expect(spinner.enabled).toBe(true);
      spinner.start();
      // Calling start again while running should be a no-op
      spinner.start();

      expect(chunks).toHaveLength(1);
      expect(chunks[0]).toContain('Loading...');

      vi.advanceTimersByTime(100);
      expect(chunks).toHaveLength(3);
      expect(vi.getTimerCount()).toBe(1);

      spinner.stop();
      expect(vi.getTimerCount()).toBe(0);
      expect(chunks[chunks.length - 1]).toBe('\r\x1b[2K');

      // Stopping again is a no-op
      const countAfterStop = chunks.length;
      spinner.stop();
      expect(chunks).toHaveLength(countAfterStop);
    });

    it('supports succeed and fail with default and custom messages in TTY mode', () => {
      const { stream, chunks } = createMockStream(true);
      const spinner = createSpinner('Working', { stream, argv: ['node'], env: {} });

      spinner.start();
      spinner.succeed();
      expect(chunks[chunks.length - 1]).toBe('✔ Working\n');
      expect(vi.getTimerCount()).toBe(0);

      spinner.start();
      spinner.succeed('All done');
      expect(chunks[chunks.length - 1]).toBe('✔ All done\n');

      spinner.start();
      spinner.fail();
      expect(chunks[chunks.length - 1]).toBe('✖ Working\n');

      spinner.start();
      spinner.fail('Boom');
      expect(chunks[chunks.length - 1]).toBe('✖ Boom\n');
    });

    it('produces zero writes or ANSI control characters when non-TTY, CI, --json, or --quiet', () => {
      const cases = [
        { stream: createMockStream(false), argv: ['node'], env: {} },
        { stream: createMockStream(true), argv: ['node'], env: { CI: 'true' } },
        { stream: createMockStream(true), argv: ['node', '--json'], env: {} },
        { stream: createMockStream(true), argv: ['node', '--quiet'], env: {} },
      ];

      for (const testCase of cases) {
        const spinner = createSpinner('Silent', {
          stream: testCase.stream.stream,
          argv: testCase.argv,
          env: testCase.env,
          intervalMs: 50,
        });

        expect(spinner.enabled).toBe(false);
        spinner.start();
        vi.advanceTimersByTime(200);
        spinner.succeed('Done');
        spinner.fail('Failed');
        spinner.stop();

        expect(testCase.stream.write).not.toHaveBeenCalled();
        expect(testCase.stream.chunks).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);
      }
    });
  });

  describe('withSpinner', () => {
    it('resolves with result and clears timer in TTY mode', async () => {
      const { stream, chunks } = createMockStream(true);
      const result = await withSpinner(
        'Fetching data',
        async () => {
          vi.advanceTimersByTime(160);
          return 42;
        },
        { stream, argv: ['node'], env: {}, intervalMs: 80 },
      );

      expect(result).toBe(42);
      expect(vi.getTimerCount()).toBe(0);
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks[chunks.length - 1]).toBe('\r\x1b[2K');
    });

    it('renders successText when provided', async () => {
      const { stream, chunks } = createMockStream(true);
      const result = await withSpinner('Submitting', async () => 'ok', {
        stream,
        argv: ['node'],
        env: {},
        successText: 'Submitted',
      });

      expect(result).toBe('ok');
      expect(vi.getTimerCount()).toBe(0);
      expect(chunks[chunks.length - 1]).toBe('✔ Submitted\n');
    });

    it('clears timers in finally when wrapped promise rejects', async () => {
      const { stream, chunks } = createMockStream(true);
      await expect(
        withSpinner(
          'Failing task',
          async () => {
            vi.advanceTimersByTime(160);
            throw new Error('network down');
          },
          { stream, argv: ['node'], env: {}, intervalMs: 80 },
        ),
      ).rejects.toThrow('network down');

      expect(vi.getTimerCount()).toBe(0);
      expect(chunks[chunks.length - 1]).toBe('\r\x1b[2K');
    });

    it('renders failText when wrapped promise rejects and failText is provided', async () => {
      const { stream, chunks } = createMockStream(true);
      await expect(
        withSpinner(
          'Failing task',
          async () => {
            throw new Error('boom');
          },
          { stream, argv: ['node'], env: {}, failText: 'Task failed' },
        ),
      ).rejects.toThrow('boom');

      expect(vi.getTimerCount()).toBe(0);
      expect(chunks[chunks.length - 1]).toBe('✖ Task failed\n');
    });

    it('produces zero output in non-TTY mode', async () => {
      const { stream, write } = createMockStream(false);
      const result = await withSpinner('Quiet task', async () => 'done', {
        stream,
        argv: ['node'],
        env: {},
        successText: 'Done',
      });

      expect(result).toBe('done');
      expect(write).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
