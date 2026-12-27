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

import { Command as CommanderCommand } from 'commander';
import { accountCommand } from '../commands/account.js';
import { xdrCommand } from '../commands/xdr.js';
import { balanceCommand } from '../commands/balance.js';
import { submitCommand } from '../commands/submit.js';
import { claimableCreateCommand, pathPaymentCommand } from '../commands/tx-build.js';
import { sorobanInvokeCommand } from '../commands/soroban-invoke.js';
import { configCommand } from '../commands/config.js';
import { contractCommand } from '../commands/contract-trace.js';
import { contractFootprintCommand } from '../commands/contract-footprint.js';
import { replCommand } from '../commands/repl.js';
import { localCommand } from '../commands/local.js';
import { airgapCommand } from '../commands/airgap.js';

/**
 * A program made of the command modules that keep their SDK code in
 * `src/handlers/*`. Commands added on main since then (keys, soroban-deploy,
 * self-check, ...) still import the SDK when their module loads, so the full
 * `createProgram()` is not used here.
 */
function createProgram(): Command {
  const program = new CommanderCommand('loom').version('1.0.0');
  if (!contractCommand.commands.some((c) => c.name() === contractFootprintCommand.name())) {
    contractCommand.addCommand(contractFootprintCommand);
  }
  for (const command of [
    accountCommand,
    xdrCommand,
    balanceCommand,
    submitCommand,
    pathPaymentCommand,
    claimableCreateCommand,
    sorobanInvokeCommand,
    configCommand,
    contractCommand,
    replCommand,
    localCommand,
    airgapCommand,
  ]) {
    program.addCommand(command);
  }
  return program;
}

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
      ['account', 'multisig-setup', '--help'],
      ['account', 'vanity', '--help'],
      ['path-payment', '--help'],
      ['claimable-create', '-h'],
      ['xdr', 'fee-bump', '--help'],
      ['xdr', 'verify-sig', '-h'],
      ['soroban-invoke', '--help'],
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
