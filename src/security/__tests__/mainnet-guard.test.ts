import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Keypair, Networks } from '@stellar/stellar-sdk';

const readlineMocks = vi.hoisted(() => ({ question: vi.fn(), close: vi.fn() }));

vi.mock('node:readline/promises', () => ({
  createInterface: () => ({ question: readlineMocks.question, close: readlineMocks.close }),
}));

import {
  MAINNET_CONFIRM_ENV,
  confirmMainnetAction,
  isMainnetPassphrase,
} from '../mainnet-guard.js';
import { REDACTED_SECRET } from '../redact.js';

describe('mainnet guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('identifies the Mainnet passphrase', () => {
    expect(isMainnetPassphrase(Networks.PUBLIC)).toBe(true);
    expect(isMainnetPassphrase(Networks.TESTNET)).toBe(false);
  });

  it('allows immediately with --yes or LOOM_CONFIRM_MAINNET=true', async () => {
    const write = vi.fn();
    const ask = vi.fn();
    await expect(
      confirmMainnetAction({ action: 'submit', yes: true, interactive: false, write, ask }),
    ).resolves.toBe(true);
    await expect(
      confirmMainnetAction({
        action: 'submit',
        interactive: false,
        env: { [MAINNET_CONFIRM_ENV]: ' TRUE ' },
        write,
        ask,
      }),
    ).resolves.toBe(true);
    expect(write).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
  });

  it('blocks non-interactive runs without --yes and explains how to confirm', async () => {
    const write = vi.fn();
    const allowed = await confirmMainnetAction({
      action: 'submit a transaction',
      details: 'network mainnet',
      interactive: false,
      write,
    });
    expect(allowed).toBe(false);
    expect(write).toHaveBeenCalledTimes(1);
    const message = String(write.mock.calls[0][0]);
    expect(message).toContain('Refusing to submit a transaction (network mainnet)');
    expect(message).toContain('--yes');
    expect(message).toContain(`${MAINNET_CONFIRM_ENV}=true`);
  });

  it('writes the default refusal through the sanitized logger and redacts details', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const secret = Keypair.random().secret();
    const allowed = await confirmMainnetAction({
      action: 'submit',
      details: `seed ${secret}`,
      interactive: false,
    });
    expect(allowed).toBe(false);
    const printed = errorSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(printed).not.toContain(secret);
    expect(printed).toContain(REDACTED_SECRET);
  });

  it('asks for y/N on a TTY and accepts y or yes', async () => {
    const write = vi.fn();
    const ask = vi.fn().mockResolvedValueOnce('y').mockResolvedValueOnce('YES');
    await expect(
      confirmMainnetAction({ action: 'submit', interactive: true, write, ask }),
    ).resolves.toBe(true);
    await expect(
      confirmMainnetAction({ action: 'submit', interactive: true, write, ask }),
    ).resolves.toBe(true);
    expect(ask.mock.calls[0][0]).toContain('MAINNET');
    expect(write).not.toHaveBeenCalled();
  });

  it('cancels when the interactive answer is not y/yes', async () => {
    const write = vi.fn();
    const ask = vi.fn().mockResolvedValueOnce('n').mockResolvedValueOnce('');
    await expect(
      confirmMainnetAction({ action: 'submit', interactive: true, write, ask }),
    ).resolves.toBe(false);
    await expect(
      confirmMainnetAction({ action: 'submit', interactive: true, write, ask }),
    ).resolves.toBe(false);
    expect(write).toHaveBeenCalledWith('Mainnet submit cancelled.');
  });

  it('uses readline for the default interactive prompt', async () => {
    readlineMocks.question.mockResolvedValueOnce('y');
    await expect(confirmMainnetAction({ action: 'submit', interactive: true })).resolves.toBe(true);
    expect(readlineMocks.question).toHaveBeenCalledWith(expect.stringContaining('submit'));
    expect(readlineMocks.close).toHaveBeenCalled();
  });

  it('treats a missing interactive flag as non-interactive when stdin is not a TTY', async () => {
    const write = vi.fn();
    await expect(confirmMainnetAction({ action: 'submit', write })).resolves.toBe(false);
    expect(write).toHaveBeenCalledTimes(1);
  });
});
