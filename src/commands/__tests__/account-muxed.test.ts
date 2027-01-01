import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { accountCommand } from '../account.js';
// Loaded up front so that the first test does not pay for importing the SDK.
import '../../handlers/account-muxed.js';

// Address pairs from the SEP-0023 specification's valid test cases.
const BASE = 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ';
const MUXED_ZERO = 'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAACJUQ';
const ID_2_63 = '9223372036854775808';
const MUXED_2_63 = 'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVAAAAAAAAAAAAAJLK';
const UINT64_MAX = '18446744073709551615';

describe('account muxed', () => {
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

  const run = (...args: string[]) =>
    accountCommand.parseAsync(['node', 'account', 'muxed', ...args]);
  const printed = (spy: ReturnType<typeof vi.spyOn>) =>
    spy.mock.calls.map((call: unknown[]) => call.join(' ')).join('\n');

  // Commander keeps option values between parses of one command instance, so
  // the plain-text cases run before any case that passes --json.
  it('prints an encoded account as text', async () => {
    await run('encode', BASE, '0');
    expect(printed(logSpy)).toBe(
      [`Muxed Address: ${MUXED_ZERO}`, `Base Account: ${BASE}`, 'ID: 0'].join('\n'),
    );
    expect(process.exitCode).toBeUndefined();
  });

  it('prints a decoded account as text', async () => {
    await run('decode', MUXED_2_63);
    expect(printed(logSpy)).toBe(
      [`Muxed Address: ${MUXED_2_63}`, `Base Account: ${BASE}`, `ID: ${ID_2_63}`].join('\n'),
    );
  });

  it.each([
    ['a negative id', '-1'],
    ['an id one above the uint64 maximum', '18446744073709551616'],
    ['a fractional id', '1.5'],
    ['a hexadecimal id', '0x10'],
    ['an empty id', ''],
  ])('rejects %s with exit code 1', async (_label, id) => {
    await run('encode', BASE, id);
    expect(process.exitCode).toBe(1);
    expect(printed(errorSpy)).toContain(`Invalid muxed account id "${id}"`);
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('rejects a G... address with a bad checksum', async () => {
    await run('encode', `${BASE.slice(0, -1)}A`, '1');
    expect(process.exitCode).toBe(1);
    expect(printed(errorSpy)).toContain('Invalid Stellar public key');
  });

  it('rejects an M... address where a G... address is expected, and the reverse', async () => {
    await run('encode', MUXED_ZERO, '1');
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    await run('decode', BASE);
    expect(process.exitCode).toBe(1);
    expect(printed(errorSpy)).toContain('Invalid muxed account address');
  });

  it('rejects an M... address with a bad checksum', async () => {
    await run('decode', `${MUXED_ZERO.slice(0, -1)}A`);
    expect(process.exitCode).toBe(1);
    expect(printed(errorSpy)).toContain('Invalid muxed account address');
  });

  it.each(['0', '1', ID_2_63, UINT64_MAX])('round-trips id %s through --json', async (id) => {
    await run('encode', BASE, id, '--json');
    const encoded = JSON.parse(printed(logSpy)) as { muxedAddress: string };
    expect(encoded).toEqual({
      muxedAddress: expect.stringMatching(/^M[A-Z2-7]{68}$/),
      baseAccount: BASE,
      id,
    });

    logSpy.mockClear();
    await run('decode', encoded.muxedAddress, '--json');
    expect(JSON.parse(printed(logSpy))).toEqual(encoded);
  });

  it('normalises leading zeros in the id', async () => {
    await run('encode', BASE, '000', '--json');
    expect(JSON.parse(printed(logSpy))).toEqual({
      muxedAddress: MUXED_ZERO,
      baseAccount: BASE,
      id: '0',
    });
  });

  it('reports errors as JSON with --json', async () => {
    await run('decode', 'MNOTVALID', '--json');
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(printed(errorSpy))).toEqual({
      error: expect.stringContaining('Invalid muxed account address: "MNOTVALID"'),
    });
  });
});
