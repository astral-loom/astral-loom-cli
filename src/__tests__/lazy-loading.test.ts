import { describe, it, expect, vi } from 'vitest';
import type { Command } from 'commander';

// Record when the heavy modules are first imported. vi.mock factories only run
// on first import, so these flags flip exactly when something loads them.
const loaded = vi.hoisted(() => ({ sdk: false, table: false }));
vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  loaded.sdk = true;
  return importOriginal();
});
vi.mock('cli-table3', async (importOriginal) => {
  loaded.table = true;
  return importOriginal();
});

import { createProgram } from '../index.js';

function quiet(program: Command): Command {
  program.exitOverride();
  program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  program.commands.forEach(quiet);
  return program;
}

describe('lazy command loading', () => {
  it('serves --help, --version and every subcommand help without the SDK or cli-table3', async () => {
    for (const argv of [
      ['--help'],
      ['--version'],
      ['balance', '--help'],
      ['account', 'create', '-h'],
      ['contract', 'trace', '--help'],
      ['contract', 'footprint-analyze', '--help'],
      ['airgap', 'export', '--help'],
      ['airgap', 'sign', '-h'],
    ]) {
      await expect(quiet(createProgram()).parseAsync(['node', 'loom', ...argv])).rejects.toThrow();
    }
    // Synchronous introspection still works: every command and option is registered up front.
    const program = createProgram();
    const walk = (c: Command): string[] => [c.helpInformation(), ...c.commands.flatMap(walk)];
    expect(walk(program).join('\n')).toContain('--rpc-url <url>');

    expect(loaded.sdk).toBe(false);
    expect(loaded.table).toBe(false);
  });

  it('loads the SDK only once a command that needs it runs', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await createProgram().parseAsync(['node', 'loom', 'xdr', 'decode', 'not-xdr']);
    expect(loaded.sdk).toBe(true);
    expect(loaded.table).toBe(false);
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });
});
