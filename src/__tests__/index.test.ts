import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import { createProgram, formatAliasHelp } from '../index.js';
import { getLoggerOptions, resetLogger } from '../logger.js';
import { getTransportConfig, resetTransportConfig } from '../http/transport.js';

/** The parts of a Commander command the collision check reads. */
interface CommandNode {
  name(): string;
  aliases(): string[];
  readonly commands: readonly CommandNode[];
}

/**
 * Commander resolves a command among its siblings by name or alias, so every
 * name and alias must be unique among siblings at each level of the tree.
 * `help` is reserved wherever Commander adds its implicit help command.
 */
function findNameCollisions(root: CommandNode): string[] {
  const collisions: string[] = [];
  const walk = (command: CommandNode, path: string) => {
    const owners = new Map<string, string>();
    if (command.commands.length > 0) owners.set('help', `${path} help (built-in)`);
    for (const sub of command.commands) {
      const subPath = `${path} ${sub.name()}`;
      for (const token of [sub.name(), ...sub.aliases()]) {
        const owner = owners.get(token);
        if (owner === undefined) {
          owners.set(token, subPath);
        } else {
          collisions.push(`"${path} ${token}" resolves to both ${owner} and ${subPath}`);
        }
      }
      walk(sub, subPath);
    }
  };
  walk(root, root.name());
  return collisions;
}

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
      'soroban-upgrade',
      'soroban-auth-sign',
      'soroban-bindings',
      'soroban-budget',
      'soroban-inspect',
      'soroban-tx-status',
      'soroban-diff',
      'soroban-ledger-entries',
      'soroban-verify-wasm',
      'soroban-storage',
      'config',
      'env',
      'plugin',
      'script',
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
      'init',
      'completion',
      'doctor',
      'claimables',
      'dex',
      'horizon',
      'rpc',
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

  it('registers the concise command aliases', () => {
    const program = createProgram();
    const aliases = Object.fromEntries(
      program.commands
        .filter((command) => command.aliases().length > 0)
        .map((command) => [command.name(), command.aliases()]),
    );
    expect(aliases).toEqual({
      account: ['acc'],
      balance: ['bal'],
      submit: ['sub'],
      'soroban-invoke': ['invoke', 'inv'],
      config: ['cfg'],
    });
  });

  it('has no duplicate command names or aliases anywhere in the command tree', () => {
    expect(findNameCollisions(createProgram())).toEqual([]);
  });

  it('detects duplicate names, aliases and the reserved help name', () => {
    // Plain nodes: Commander itself refuses some of these trees at registration.
    const node = (name: string, aliases: string[] = [], commands: CommandNode[] = []) => ({
      name: () => name,
      aliases: () => aliases,
      commands,
    });
    const root = node(
      'loom',
      [],
      [
        node('balance', ['bal']),
        node('bal'),
        node('assist', ['help']),
        node('group', [], [node('list', ['ls']), node('remove', ['ls'])]),
      ],
    );

    expect(findNameCollisions(root)).toEqual([
      '"loom bal" resolves to both loom balance and loom bal',
      '"loom help" resolves to both loom help (built-in) and loom assist',
      '"loom group ls" resolves to both loom group list and loom group remove',
    ]);
  });

  it('lists every alias at the end of loom --help', () => {
    const program = createProgram();
    let help = '';
    program.configureOutput({
      writeOut: (text) => {
        help += text;
      },
    });
    program.outputHelp();

    expect(help).toContain('account|acc');
    expect(help).toContain('soroban-invoke|invoke');
    expect(help).toContain(
      [
        'Aliases:',
        '  acc          account',
        '  bal          balance',
        '  sub          submit',
        '  invoke, inv  soroban-invoke',
        '  cfg          config',
      ].join('\n'),
    );
  });

  it('prints no alias section for a program without aliases', () => {
    const program = new Command('bare');
    program.addCommand(new Command('plain'));
    expect(formatAliasHelp(program)).toBe('');
  });
});
