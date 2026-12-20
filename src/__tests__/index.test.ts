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
      'soroban-invoke',
      'config',
      'contract',
      'local',
      'airgap',
    ]);
    expect(program.name()).toBe('loom');
    expect(program.version()).toBe('1.0.0');
  });

  it('wires the config list command cleanly', async () => {
    const program = createProgram();
    await program.parseAsync(['node', 'loom', 'config', 'list']);
    expect(console.log).toHaveBeenCalled();
  });
});
