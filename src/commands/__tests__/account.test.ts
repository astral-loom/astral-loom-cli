import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { accountCommand } from '../account.js';

describe('account command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  describe('account generate', () => {
    it('masks secret by default, reveals with --reveal-secret, and prints JSON with --json', async () => {
      await accountCommand.parseAsync(['node', 'account', 'generate']);
      expect(logSpy).toHaveBeenCalledWith(expect.stringMatching(/^Public Key: G/));
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('[hidden]'));

      logSpy.mockClear();
      await accountCommand.parseAsync(['node', 'account', 'generate', '--reveal-secret']);
      expect(logSpy).toHaveBeenCalledWith(expect.stringMatching(/^Secret Key: S/));

      logSpy.mockClear();
      await accountCommand.parseAsync(['node', 'account', 'generate', '--json']);
      const parsed = JSON.parse(String(logSpy.mock.calls[0][0])) as {
        publicKey: string;
        secretKey: string;
      };
      expect(parsed.publicKey).toMatch(/^G/);
      expect(parsed.secretKey).toMatch(/^S/);
    });
  });

  describe('account create', () => {
    it('creates and funds an account on testnet and reveals secret when requested', async () => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce({ ok: true, status: 200 } as Response);

      await accountCommand.parseAsync(['node', 'account', 'create', '--reveal-secret']);

      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining('https://friendbot.stellar.org?addr=G'),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(logSpy).toHaveBeenCalledWith(expect.stringMatching(/^Secret Key: S/));
      expect(logSpy).toHaveBeenCalledWith('SUCCESS! Account funded successfully.');
      expect(process.exitCode).toBeUndefined();
    });

    it('masks secret by default and supports futurenet', async () => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce({ ok: true, status: 200 } as Response);

      await accountCommand.parseAsync(['node', 'account', 'create', '-n', 'futurenet']);
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining('https://friendbot-futurenet.stellar.org?addr=G'),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('[hidden]'));
    });

    it('rejects mainnet (no Friendbot) with exitCode 1', async () => {
      await accountCommand.parseAsync(['node', 'account', 'create', '-n', 'mainnet']);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('not available on "mainnet"'));
      expect(process.exitCode).toBe(1);
    });

    it('handles JSON and non-JSON Friendbot errors and network exceptions with exitCode 1', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        text: async () => JSON.stringify({ detail: 'Already funded' }),
      } as Response);

      await accountCommand.parseAsync(['node', 'account', 'create']);
      expect(errorSpy).toHaveBeenCalledWith(
        'FAILED! Friendbot responded with an error:',
        'Already funded',
      );
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        text: async () => '<html>503</html>',
      } as Response);

      await accountCommand.parseAsync(['node', 'account', 'create', '--retries', '0']);
      expect(errorSpy).toHaveBeenCalledWith(
        'FAILED! Friendbot responded with an error:',
        '<html>503</html>',
      );
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('network down'));
      await accountCommand.parseAsync([
        'node',
        'account',
        'create',
        '--retries',
        '0',
        '--timeout',
        '5000',
        '--header',
        'X-Custom-Key: super-secret-token',
      ]);
      process.exitCode = undefined;
      vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce('string error');
      await accountCommand.parseAsync(['node', 'account', 'create', '--retries', '0']);
      expect(errorSpy).toHaveBeenCalledWith('Error creating account:', 'string error');
      expect(process.exitCode).toBe(1);
    });
  });
});
