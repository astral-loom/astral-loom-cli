import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Account,
  Asset,
  Keypair,
  Memo,
  Networks,
  Operation,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import { sanitizeXdrCommand, xdrCommand } from '../xdr.js';
import { resolveSanitizeOptions } from '../../handlers/xdr.js';

const alice = Keypair.random();
const bob = Keypair.random();

function envelope(): string {
  const tx = new TransactionBuilder(new Account(alice.publicKey(), '1'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
    memo: Memo.text('customer #4711'),
  })
    .addOperation(
      Operation.payment({ destination: bob.publicKey(), asset: Asset.native(), amount: '5' }),
    )
    .setTimeout(30)
    .build();
  tx.sign(alice);
  return tx.toXDR();
}

describe('resolveSanitizeOptions', () => {
  it('redacts memos and signatures by default, never anonymizing accounts unasked', () => {
    expect(resolveSanitizeOptions({})).toEqual({
      redactMemos: true,
      redactSignatures: true,
      anonymizeAccounts: false,
    });
  });

  it('applies exactly the categories named once any flag is given', () => {
    expect(resolveSanitizeOptions({ anonymizeAccounts: true })).toEqual({
      redactMemos: false,
      redactSignatures: false,
      anonymizeAccounts: true,
    });
    expect(resolveSanitizeOptions({ redactMemos: true })).toEqual({
      redactMemos: true,
      redactSignatures: false,
      anonymizeAccounts: false,
    });
  });
});

describe('xdr sanitize', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let dir: string;

  const run = (...args: string[]) => xdrCommand.parseAsync(['node', 'xdr', 'sanitize', ...args]);
  const stdout = () => logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
  const stderr = () =>
    errorSpy.mock.calls.map((call: unknown[]) => call.map(String).join(' ')).join('\n');

  beforeEach(() => {
    // Commander keeps option values on the shared command object between runs.
    for (const option of sanitizeXdrCommand.options) {
      sanitizeXdrCommand.setOptionValueWithSource(option.attributeName(), undefined, 'default');
    }
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    dir = mkdtempSync(join(tmpdir(), 'loom-sanitize-'));
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
    rmSync(dir, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  it('prints a pretty JSON report with memo and signatures redacted by default', async () => {
    await run(envelope());

    expect(process.exitCode).toBeUndefined();
    const text = stdout();
    expect(text).toContain('\n  "envelopeType"');
    const report = JSON.parse(text);
    expect(report.transaction.memo.value).toBe('<redacted>');
    expect(report.signatures.redacted).toBe(true);
    expect(report.transaction.source).toBe(alice.publicKey());
    expect(text).not.toContain('customer #4711');
  });

  it('anonymizes accounts only when asked, and then leaves memos visible', async () => {
    await run(envelope(), '--anonymize-accounts');

    const report = JSON.parse(stdout());
    expect(report.transaction.source).toBe('G_REDACTED_1');
    expect(report.transaction.operations[0].destination).toBe('G_REDACTED_2');
    expect(report.transaction.memo.value).toBe('customer #4711');
  });

  it('prints compact single-line JSON with --json', async () => {
    await run(envelope(), '--json', '--redact-memos', '--redact-signatures');

    expect(stdout()).not.toContain('\n');
    expect(JSON.parse(stdout()).redaction).toMatchObject({
      redactMemos: true,
      redactSignatures: true,
      anonymizeAccounts: false,
    });
  });

  it('writes the report to --out instead of stdout', async () => {
    const file = join(dir, 'report.json');
    await run(envelope(), '--out', file);

    expect(stdout()).toBe('');
    expect(stderr()).toContain(file);
    expect(JSON.parse(readFileSync(file, 'utf8')).envelopeType).toBe('transaction');
  });

  it('exits with code 1 on invalid base64 XDR', async () => {
    await run('definitely-not-xdr');

    expect(process.exitCode).toBe(1);
    expect(stdout()).toBe('');
    expect(stderr()).toContain('Invalid transaction envelope XDR');
  });

  it('reports invalid XDR as JSON with --json', async () => {
    await run('AAAA', '--json');

    expect(process.exitCode).toBe(1);
    expect(JSON.parse(stderr()).error).toContain('Invalid transaction envelope XDR');
  });
});
