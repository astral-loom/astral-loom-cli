import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { Command } from 'commander';
import {
  HISTORY_LIMIT,
  appendHistory,
  expandTokens,
  extractLast,
  injectSessionOptions,
  isSecretLine,
  loadHistory,
  runRepl,
  tokenize,
  type ReplState,
} from '../session.js';

const HASH = 'ab'.repeat(32);
const G_KEY = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H';
const C_ID = 'CA3D5KRYM6CB7OWQ6TWYRR3Z4T7GNZLKERYNZGGA5SOAOPIFY6YQGAXE';
// Seed-shaped, built at runtime so secret scanners do not flag the test file.
const S_SEED = 'S' + 'A'.repeat(55);

const state = (over: Partial<ReplState> = {}): ReplState => ({ aliases: new Map(), ...over });

/** A small program shaped like loom's, so dispatch can be tested without the network. */
function fakeProgram(calls: string[][]): Command {
  const program = new Command('loom');
  program
    .command('echo')
    .argument('[words...]')
    .action((words: string[]) => {
      calls.push(['echo', ...words]);
      console.log(words.join(' '));
    });
  program.command('hash').action(() => console.log(`Hash: ${HASH}`));
  program.command('fail').action(() => {
    console.error('boom');
    process.exitCode = 1;
  });
  program.command('throw').action(() => {
    throw new Error('handler exploded');
  });
  program.command('reject').action(async () => {
    await Promise.resolve();
    throw 'plain string';
  });
  program
    .command('net')
    .option('-n, --network <network>')
    .option('--rpc-url <url>')
    .action((opts: { network?: string; rpcUrl?: string }) => {
      calls.push(['net', String(opts.network), String(opts.rpcUrl)]);
      console.log(`network=${opts.network} rpc=${opts.rpcUrl}`);
    });
  const account = program.command('account');
  account
    .command('create')
    .option('-n, --network <network>')
    .action((opts: { network?: string }) => {
      calls.push(['account create', String(opts.network)]);
    });
  return program;
}

interface Session {
  out: string;
  err: string;
  failures: number;
  calls: string[][];
}

async function session(
  lines: string[],
  opts: Parameters<typeof runRepl>[0] = {},
  extra: { historyPath?: string; real?: boolean } = {},
): Promise<Session> {
  const input = new PassThrough();
  const output = new PassThrough();
  let out = '';
  let err = '';
  output.on('data', (chunk: Buffer) => (out += chunk.toString()));
  const calls: string[][] = [];
  const running = runRepl(opts, {
    input,
    output,
    errorOutput: { write: (s: string) => (err += s) },
    historyPath: extra.historyPath ?? join(dir, 'history'),
    createProgram: extra.real ? undefined : () => fakeProgram(calls),
  });
  input.end(lines.map((l) => `${l}\n`).join(''));
  const failures = await running;
  return { out, err, failures, calls };
}

let dir: string;
let logSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'loom repl '));
  process.exitCode = undefined;
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe('tokenize', () => {
  it('splits like a shell for quotes and escapes', () => {
    const values = (line: string) => tokenize(line).map((t) => t.value);
    expect(values('  echo  a   b ')).toEqual(['echo', 'a', 'b']);
    expect(values(`echo "two words" 'single "q"' a\\ b "x\\"y" "\\\\"`)).toEqual([
      'echo',
      'two words',
      'single "q"',
      'a b',
      'x"y',
      '\\',
    ]);
    expect(values('echo "" end')).toEqual(['echo', '', 'end']);
    expect(values('echo "a\\nb"')).toEqual(['echo', 'a\\nb']);
  });

  it('marks single-quoted tokens as not expandable', () => {
    expect(tokenize(`'$last' "$last" $last`).map((t) => t.expandable)).toEqual([false, true, true]);
  });

  it('rejects unterminated quotes', () => {
    expect(() => tokenize('echo "open')).toThrow('Unterminated " quote');
    expect(() => tokenize("echo 'open")).toThrow("Unterminated ' quote");
  });
});

describe('expandTokens', () => {
  it('replaces whole-token $last and @alias, including after --flag=', () => {
    const s = state({ last: HASH, aliases: new Map([['acct', G_KEY]]) });
    expect(expandTokens(tokenize('balance @acct --tx=$last x$last me@acct'), s)).toEqual([
      'balance',
      G_KEY,
      `--tx=${HASH}`,
      'x$last',
      'me@acct',
    ]);
    expect(expandTokens(tokenize(`echo '@acct'`), s)).toEqual(['echo', '@acct']);
  });

  it('fails clearly on unset $last and unknown aliases', () => {
    expect(() => expandTokens(tokenize('echo $last'), state())).toThrow('$last is not set yet');
    expect(() => expandTokens(tokenize('echo @nope'), state())).toThrow('Unknown alias @nope');
  });
});

describe('injectSessionOptions', () => {
  const program = fakeProgram([]);

  it('adds session options right after the command path when the command declares them', () => {
    const s = state({ network: 'futurenet', rpcUrl: 'http://rpc' });
    expect(injectSessionOptions(program, ['net', 'x'], s)).toEqual([
      'net',
      '--network',
      'futurenet',
      '--rpc-url',
      'http://rpc',
      'x',
    ]);
    expect(injectSessionOptions(program, ['account', 'create'], s)).toEqual([
      'account',
      'create',
      '--network',
      'futurenet',
    ]);
  });

  it('leaves commands alone that lack the option, or where the user passed it', () => {
    const s = state({ network: 'futurenet' });
    expect(injectSessionOptions(program, ['echo', 'hi'], s)).toEqual(['echo', 'hi']);
    for (const given of [
      ['-n', 'mainnet'],
      ['-nmainnet'],
      ['--network', 'mainnet'],
      ['--network=mainnet'],
    ]) {
      expect(injectSessionOptions(program, ['net', ...given], s)).toEqual(['net', ...given]);
    }
    expect(injectSessionOptions(program, ['nosuch'], s)).toEqual(['nosuch']);
    expect(injectSessionOptions(program, ['net'], state())).toEqual(['net']);
  });
});

describe('extractLast', () => {
  it('captures the last hash, account or contract ID, or base64 XDR line', () => {
    expect(extractLast(`Hash: ${HASH}\nExplorer: https://x/tx/${HASH}`)).toBe(HASH);
    expect(extractLast(`Public Key: ${G_KEY}\nSecret Key: [hidden]`)).toBe(G_KEY);
    expect(extractLast(`Simulating on contract ${C_ID} (testnet)...`)).toBe(C_ID);
    const xdr = 'AAAAAgAAAAB'.padEnd(60, 'A') + '==';
    expect(extractLast(`Signed:\n${xdr}\n`)).toBe(xdr);
  });

  it('never captures a secret seed and returns undefined when nothing matches', () => {
    expect(extractLast(`Secret Key: ${S_SEED}`)).toBeUndefined();
    expect(extractLast(S_SEED)).toBeUndefined();
    expect(extractLast('No configuration values set.')).toBeUndefined();
  });
});

describe('history', () => {
  it('detects secret flags and raw secret seeds', () => {
    expect(isSecretLine('account generate --reveal-secret')).toBe(true);
    expect(isSecretLine('sign --secret-key abc')).toBe(true);
    expect(isSecretLine('sign --secret=abc')).toBe(true);
    expect(isSecretLine('import --seed x')).toBe(true);
    expect(isSecretLine('import --private-key x')).toBe(true);
    expect(isSecretLine(`.alias me ${S_SEED}`)).toBe(true);
    expect(isSecretLine(`balance ${G_KEY}`)).toBe(false);
    expect(isSecretLine('soroban-invoke C... f -s G...')).toBe(false);
  });

  it('loads newest first, skipping blanks and secret lines, capped at the limit', () => {
    const path = join(dir, 'h');
    expect(loadHistory(path)).toEqual([]);
    writeFileSync(path, `config list\r\n\r\naccount generate --reveal-secret\r\nbalance x\r\n`);
    expect(loadHistory(path)).toEqual(['balance x', 'config list']);
    writeFileSync(path, Array.from({ length: HISTORY_LIMIT + 5 }, (_, i) => `cmd ${i}`).join('\n'));
    const loaded = loadHistory(path);
    expect(loaded).toHaveLength(HISTORY_LIMIT);
    expect(loaded[0]).toBe(`cmd ${HISTORY_LIMIT + 4}`);
  });

  it('returns no history when the file cannot be read', () => {
    expect(loadHistory(dir)).toEqual([]);
  });

  it('appends only non-secret lines, owner-only, and ignores write errors', () => {
    const path = join(dir, 'h');
    appendHistory(path, 'config list');
    appendHistory(path, '   ');
    appendHistory(path, 'account generate --reveal-secret');
    expect(readFileSync(path, 'utf-8')).toBe('config list\n');
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(() => appendHistory(join(dir, 'missing', 'h'), 'x')).not.toThrow();
  });
});

describe('runRepl', () => {
  it('runs commands in sequence, keeping network and $last across them', async () => {
    const s = await session(['.network futurenet', 'net', 'hash', 'echo $last', 'net -n mainnet']);
    expect(s.calls).toEqual([
      ['net', 'futurenet', 'undefined'],
      ['echo', HASH],
      ['net', 'mainnet', 'undefined'],
    ]);
    expect(s.out).toContain('loom(futurenet)> ');
    expect(s.failures).toBe(0);
  });

  it('starts from --network/--rpc-url and supports aliases, .vars, .rpc and .clear', async () => {
    const s = await session(
      [
        'loom net',
        `.alias acct ${G_KEY}`,
        'echo @acct',
        '.rpc',
        '.rpc http://other',
        'net',
        '.vars',
        '.unalias acct',
        '.unalias acct',
        '.rpc none',
        '.network',
        '.clear',
        '.vars',
        '.network mainnet',
        '.network bogus',
        '.alias',
        '.alias bad! x',
        '.help',
        '.wat',
        '',
      ],
      { network: 'testnet', rpcUrl: 'http://rpc' },
    );
    expect(s.calls).toEqual([
      ['net', 'testnet', 'http://rpc'],
      ['echo', G_KEY],
      ['net', 'testnet', 'http://other'],
    ]);
    expect(s.out).toContain(`@acct = ${G_KEY}`);
    expect(s.out).toContain(`$last   = ${G_KEY}`);
    expect(s.out).toContain('rpcUrl  = http://other');
    expect(s.out).toContain('Removed @acct');
    expect(s.out).toContain('rpcUrl = (not set)');
    expect(s.out).toContain('Session reset.');
    expect(s.out).toContain('rpcUrl  = http://rpc');
    expect(s.out).toContain('Dot-commands:');
    expect(s.out).toContain('network = mainnet');
    expect(s.err).toContain('Unknown alias @acct');
    expect(s.err).toContain('Invalid network "bogus"');
    expect(s.err).toContain('Usage: .alias');
    expect(s.err).toContain('Unknown REPL command ".wat"');
  });

  it('shows unset session values', async () => {
    const s = await session(['.network', '.rpc', '.vars']);
    expect(s.out).toContain('(not set: commands use ~/.loomrc.json or their default)');
    expect(s.out).toContain('$last   = (not set)');
  });

  it('recovers from command failures, thrown errors, parse errors and bad input', async () => {
    const s = await session([
      'fail',
      'throw',
      'reject',
      'nosuch',
      'echo "open',
      'echo $last',
      'echo still alive',
    ]);
    expect(s.calls).toEqual([['echo', 'still', 'alive']]);
    expect(s.err).toContain('Error: handler exploded');
    expect(s.err).toContain('Error: plain string');
    expect(s.err).toContain("unknown command 'nosuch'");
    expect(s.err).toContain('Unterminated " quote');
    expect(s.err).toContain('$last is not set yet');
    expect(s.failures).toBe(6);
    expect(process.exitCode).toBeUndefined();
  });

  it('does not overwrite $last when a command fails', async () => {
    const s = await session(['hash', 'fail', 'echo $last']);
    expect(s.calls).toEqual([['echo', HASH]]);
  });

  it('treats --help as success and stops at .exit', async () => {
    const s = await session(['--help', '.exit', 'echo never']);
    expect(s.out).toContain('Usage: loom');
    expect(s.calls).toEqual([]);
    expect(s.failures).toBe(0);
  });

  it('persists non-secret history and honours --no-history', async () => {
    const historyPath = join(dir, '.loom_history');
    await session(
      ['echo one', 'account generate --reveal-secret', `.alias k ${S_SEED}`],
      {},
      { historyPath },
    );
    expect(readFileSync(historyPath, 'utf-8')).toBe('echo one\n');

    const off = join(dir, 'off');
    await session(['echo two'], { history: false }, { historyPath: off });
    expect(existsSync(off)).toBe(false);
  });

  it('rejects an invalid starting network', async () => {
    const s = await session([], { network: 'devnet' });
    expect(s.failures).toBe(1);
    expect(s.err).toContain('Invalid network "devnet"');
    expect(process.exitCode).toBe(1);
  });

  it('drives the real loom program, recovering from a failed decode', async () => {
    const s = await session(
      ['xdr decode not-xdr', 'account generate', 'echo $last'],
      {},
      { real: true },
    );
    expect(console.error).toHaveBeenCalledWith(
      'Failed to decode XDR as TransactionEnvelope:',
      expect.any(String),
    );
    expect(logSpy).toHaveBeenCalledWith(expect.stringMatching(/^Public Key: G/));
    // "echo" is not a loom command: the real program reports it and the loop carries on.
    expect(s.err).toContain("unknown command 'echo'");
    expect(s.failures).toBe(2);
  });

  it('clears the line on Ctrl+C in a terminal instead of exiting', async () => {
    const input = new PassThrough();
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
    let out = '';
    output.on('data', (chunk: Buffer) => (out += chunk.toString()));
    const running = runRepl(
      { history: false },
      { input, output, errorOutput: { write: () => true }, createProgram: () => fakeProgram([]) },
    );
    input.write('half typed\u0003');
    input.end('.exit\n');
    await running;
    expect(out).toContain('(To exit, type .exit or press Ctrl+D)');
  });
});
