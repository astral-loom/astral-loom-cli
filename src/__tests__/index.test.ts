import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createProgram } from '../index.js';

describe('CLI entry point', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('registers all expected subcommands', () => {
    const program = createProgram();
    const names = program.commands.map((c) => c.name());
    expect(names).toEqual([
      'account',
      'xdr',
      'balance',
      'submit',
      'tx',
      'soroban-invoke',
      'soroban-deploy',
      'soroban-events',
      'soroban-install',
      'soroban-bindings',
      'soroban-budget',
      'soroban-inspect',
      'soroban-tx-status',
      'soroban-diff',
      'soroban-verify-wasm',
      'soroban-storage',
      'config',
      'monitor',
      'keys',
      'contract',
      'repl',
      'local',
      'airgap',
      'help-export',
      'contract-batch',
      'self-check',
      'alias',
      'soroban',
      'snapshot',
      'network-benchmark',
      'rpc-health',
      'sep10',
      'asset',
      'stream',
      'ledger',
    ]);
    expect(program.name()).toBe('loom');
    expect(program.version()).toBe('1.0.0');
    const contract = program.commands.find((c) => c.name() === 'contract');
    expect(contract?.commands.map((c) => c.name())).toEqual([
      'trace',
      'footprint-analyze',
      'state-diff',
    ]);
    // Rebuilding the program must not duplicate contract subcommands.
    const rebuilt = createProgram();
    const rebuiltContract = rebuilt.commands.find((c) => c.name() === 'contract');
    expect(rebuiltContract?.commands.map((c) => c.name())).toEqual([
      'trace',
      'footprint-analyze',
      'state-diff',
    ]);
  });

  it('wires the config list command cleanly', async () => {
    const program = createProgram();
    await program.parseAsync(['node', 'loom', 'config', 'list']);
    expect(console.log).toHaveBeenCalled();
  });
});
