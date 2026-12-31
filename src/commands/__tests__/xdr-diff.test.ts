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

const source = Keypair.random();
const dest = Keypair.random().publicKey();

function build(fee: string, sign = false, timeout = 0): string {
  const tx = new TransactionBuilder(new Account(source.publicKey(), '42'), {
    fee,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.payment({ destination: dest, asset: Asset.native(), amount: '10' }))
    .setTimeout(timeout)
    .build();
  if (sign) tx.sign(source);
  return tx.toXDR();
}

// Commander keeps option values on the shared command between parses, so the
// flag-free cases run first and flags are only ever added, never expected off.
describe('xdr diff command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  const run = (...args: string[]) => xdrCommand.parseAsync(['node', 'xdr', 'diff', ...args]);
  const out = () => logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');

  it('prints no differences for identical envelopes and leaves exit code alone', async () => {
    const x = build('100');
    await run(x, x);
    expect(out()).toContain('No differences found.');
    expect(process.exitCode).toBeUndefined();
  });

  it('prints high-risk differences with JSON paths', async () => {
    await run(build('100'), build('250', true));
    expect(out()).toContain('2 difference(s) found:');
    expect(out()).toContain('~ tx.tx.fee: 100 -> 250 [HIGH-RISK: fee]');
    expect(out()).toContain('[HIGH-RISK: signatures]');
    expect(process.exitCode).toBeUndefined();
  });

  it('sets exitCode 1 when the first input is invalid base64', async () => {
    await run('not-valid-base64!!!', build('100'));
    expect(errorSpy).toHaveBeenCalledWith(
      'Failed to decode XDR as TransactionEnvelope:',
      expect.any(String),
    );
    expect(process.exitCode).toBe(1);
  });

  it('sets exitCode 1 when the second input is invalid base64', async () => {
    await run(build('100'), '@@@@');
    expect(process.exitCode).toBe(1);
  });

  it('prints removed entries (signed vs unsigned) as high risk', async () => {
    await run(build('100', true), build('100'));
    expect(out()).toMatch(/- tx\.signatures\[0\]: .*\[HIGH-RISK: signatures\]/);
  });

  it('prints non-risk changes without a warning marker', async () => {
    await run(build('100'), build('100', false, 90));
    expect(out()).toContain('~ tx.tx.cond.time.max_time:');
    expect(out()).not.toContain('HIGH-RISK');
  });

  it('--json emits machine-readable output', async () => {
    await run(build('100'), build('250'), '--json');
    const parsed = JSON.parse(out()) as { identical: boolean; differences: { path: string }[] };
    expect(parsed.identical).toBe(false);
    expect(parsed.differences[0]?.path).toBe('tx.tx.fee');
  });

  it('--ignore-signatures treats signed and unsigned payloads as identical', async () => {
    await run(build('100'), build('100', true), '--ignore-signatures', '--json');
    expect(JSON.parse(out())).toEqual({ identical: true, differences: [] });
  });

  it('--exit-code returns 1 when differences exist', async () => {
    await run(build('100'), build('250'), '--exit-code');
    expect(process.exitCode).toBe(1);
  });

  it('--exit-code returns 0 when nothing differs', async () => {
    const x = build('100');
    await run(x, x, '--exit-code');
    expect(process.exitCode).toBeUndefined();
  });
});
