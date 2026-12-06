import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import { xdrCommand } from '../xdr.js';

function makeValidXdr(): string {
  const source = Keypair.random();
  return new TransactionBuilder(new Account(source.publicKey(), '42'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.payment({
        destination: Keypair.random().publicKey(),
        asset: Asset.native(),
        amount: '10',
      }),
    )
    .setTimeout(180)
    .build()
    .toXDR();
}

describe('xdr decode command', () => {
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

  it('pretty-prints a valid TransactionEnvelope XDR by default', async () => {
    const validXdr = makeValidXdr();
    await xdrCommand.parseAsync(['node', 'xdr', 'decode', validXdr]);

    expect(logSpy).toHaveBeenCalledTimes(1);
    const out = String(logSpy.mock.calls[0][0]);
    expect(out).toContain('\n');
    expect(() => JSON.parse(out)).not.toThrow();
    expect(process.exitCode).toBeUndefined();
  });

  it('outputs compact single-line JSON when --json is passed', async () => {
    const validXdr = makeValidXdr();
    await xdrCommand.parseAsync(['node', 'xdr', 'decode', validXdr, '--json']);

    const out = String(logSpy.mock.calls[0][0]);
    expect(out).not.toContain('\n');
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it('logs an error and sets exitCode 1 for invalid XDR input', async () => {
    await xdrCommand.parseAsync(['node', 'xdr', 'decode', 'not-valid-base64-xdr!!!']);

    expect(errorSpy).toHaveBeenCalledWith(
      'Failed to decode XDR as TransactionEnvelope:',
      expect.any(String),
    );
    expect(process.exitCode).toBe(1);
  });
});
