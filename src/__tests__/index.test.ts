import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createProgram } from '../index.js';
import { getLoggerOptions, resetLogger } from '../logger.js';
import { getTransportConfig, resetTransportConfig } from '../http/transport.js';

describe('CLI entry point', () => {
  beforeEach(() => {
    resetLogger();
    resetTransportConfig();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    resetLogger();
    resetTransportConfig();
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

  it('configures logger and transport from global flags before actions run', async () => {
    const program = createProgram();
    await program.parseAsync([
      'node',
      'loom',
      '--quiet',
      '--verbose',
      '--debug',
      '--no-color',
      '--timeout',
      '600',
      '--retries',
      '2',
      '--header',
      'X-One: 1',
      '--header',
      'Authorization: Bearer token',
      'config',
      'list',
    ]);
    expect(getLoggerOptions()).toMatchObject({
      quiet: true,
      verbose: true,
      debug: true,
      color: false,
    });
    expect(getTransportConfig()).toMatchObject({
      timeoutMs: 600,
      retries: 2,
      headers: ['X-One: 1', 'Authorization: Bearer token'],
    });
  });
});
