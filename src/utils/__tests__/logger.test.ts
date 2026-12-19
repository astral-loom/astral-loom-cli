import { afterEach, describe, expect, it, vi } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';
import { errorSafe, logSafe } from '../logger.js';
import { REDACTED_SECRET } from '../../security/redact.js';

describe('safe logger wrappers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('redacts strings and objects in logSafe', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const secret = Keypair.random().secret();
    logSafe('seed', secret, 42, null, { nested: secret });
    expect(spy).toHaveBeenCalledWith('seed', REDACTED_SECRET, 42, null, {
      nested: REDACTED_SECRET,
    });
  });

  it('redacts errors and objects in errorSafe', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const secret = Keypair.random().secret();
    const error = new Error(`failed ${secret}`);
    errorSafe('boom', error, { token: `Bearer ${secret}` });
    expect(spy).toHaveBeenCalledTimes(1);
    const args = spy.mock.calls[0] as unknown[];
    expect(args[0]).toBe('boom');
    expect((args[1] as Error).message).toBe(`failed ${REDACTED_SECRET}`);
    expect(args[2]).toEqual({ token: `Bearer ${REDACTED_SECRET}` });
  });
});
