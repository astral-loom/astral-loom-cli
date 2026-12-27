import { appendFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { format } from 'node:util';
import { CommanderError, type Command } from 'commander';
import { homeFile } from '../io/paths.js';
import { readTextFile, splitLines } from '../io/text.js';
import { VALID_NETWORK_NAMES } from '../network.js';

/** Most history lines kept in memory and loaded from disk. */
export const HISTORY_LIMIT = 1000;

export interface ReplState {
  network?: string;
  rpcUrl?: string;
  aliases: Map<string, string>;
  last?: string;
}

/** A token plus whether `$last`/`@alias` may be expanded in it (not inside single quotes). */
export interface Token {
  value: string;
  expandable: boolean;
}

/**
 * Lines that must never reach `~/.loom_history`: anything passing a flag named
 * after a secret (`--secret`, `--secret-key`, `--seed`, `--private-key`,
 * `--reveal-secret`) and anything holding what looks like a Stellar secret
 * seed (`S` followed by 55 base32 characters).
 */
const SECRET_FLAG = /(^|\s)--?(reveal-secret|secret[\w-]*|seed|private-key)(?=\s|=|$)/i;
const SECRET_SEED = /\bS[A-Z2-7]{55}\b/;

export function isSecretLine(line: string): boolean {
  return SECRET_FLAG.test(line) || SECRET_SEED.test(line);
}

/**
 * Splits a line the way a POSIX shell would for simple cases: whitespace
 * separates tokens, single quotes are literal, double quotes group but allow
 * `\"` and `\\`, and a backslash outside quotes escapes the next character.
 */
export function tokenize(line: string): Token[] {
  const tokens: Token[] = [];
  let value = '';
  let inToken = false;
  let expandable = true;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else value += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '\\' && (line[i + 1] === '"' || line[i + 1] === '\\')) value += line[++i];
      else value += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      if (ch === "'") expandable = false;
      continue;
    }
    if (ch === '\\' && i + 1 < line.length) {
      value += line[++i];
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) tokens.push({ value, expandable });
      value = '';
      inToken = false;
      expandable = true;
      continue;
    }
    value += ch;
    inToken = true;
  }
  if (quote) throw new Error(`Unterminated ${quote} quote`);
  if (inToken) tokens.push({ value, expandable });
  return tokens;
}

const VARIABLE = /^(--[^=]+=)?(\$last|@[A-Za-z_][\w-]*)$/;

/** Replaces whole-token `$last` and `@alias` references (also after `--flag=`). */
export function expandTokens(tokens: Token[], state: ReplState): string[] {
  return tokens.map(({ value, expandable }) => {
    const match = expandable ? VARIABLE.exec(value) : null;
    if (!match) return value;
    const [, prefix = '', ref] = match;
    if (ref === '$last') {
      if (state.last === undefined) throw new Error('$last is not set yet');
      return prefix + state.last;
    }
    const alias = state.aliases.get(ref.slice(1));
    if (alias === undefined) throw new Error(`Unknown alias ${ref}. Define it with .alias`);
    return prefix + alias;
  });
}

function optionGiven(args: string[], long: string, short?: string): boolean {
  return args.some(
    (arg) =>
      arg === long ||
      arg.startsWith(`${long}=`) ||
      (short !== undefined && (arg === short || (arg.startsWith(short) && !arg.startsWith('--')))),
  );
}

/**
 * Adds `--network` / `--rpc-url` from the session to the command the line
 * targets, but only if that command declares the option and the user did not
 * pass it themselves. The options go straight after the command path so they
 * stay options even when the rest of the line ends with `--`.
 */
export function injectSessionOptions(program: Command, args: string[], state: ReplState): string[] {
  let leaf = program;
  let depth = 0;
  while (depth < args.length) {
    const name = args[depth];
    const sub = leaf.commands.find((c) => c.name() === name || c.aliases().includes(name));
    if (!sub) break;
    leaf = sub;
    depth++;
  }
  const extra: string[] = [];
  const pairs: Array<[string, string | undefined]> = [
    ['--network', state.network],
    ['--rpc-url', state.rpcUrl],
  ];
  for (const [long, value] of pairs) {
    if (value === undefined) continue;
    const option = leaf.options.find((o) => o.long === long);
    if (option && !optionGiven(args.slice(depth), long, option.short)) extra.push(long, value);
  }
  return [...args.slice(0, depth), ...extra, ...args.slice(depth)];
}

/**
 * The value `$last` should hold after a command printed `output`: the last
 * transaction hash (64 hex), Stellar account/contract ID (`G…`/`C…`), or
 * standalone base64 XDR line. Secret seeds (`S…`) are never captured.
 */
export function extractLast(output: string): string | undefined {
  const lines = splitLines(output);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    const isStrKey = /^[GCS][A-Z2-7]{55}$/.test(line);
    if (!isStrKey && /^[A-Za-z0-9+/]{40,}={0,2}$/.test(line) && !/^[0-9a-fA-F]+$/.test(line)) {
      return line;
    }
    const found = [...line.matchAll(/\b([0-9a-fA-F]{64}|[GC][A-Z2-7]{55})\b/g)];
    if (found.length > 0) return found[found.length - 1][1];
  }
  return undefined;
}

export function loadHistory(path: string): string[] {
  if (!existsSync(path)) return [];
  try {
    return splitLines(readTextFile(path))
      .filter((line) => line.trim() !== '' && !isSecretLine(line))
      .slice(-HISTORY_LIMIT)
      .reverse(); // readline wants the most recent entry first.
  } catch {
    return [];
  }
}

export function appendHistory(path: string, line: string): void {
  if (line.trim() === '' || isSecretLine(line)) return;
  try {
    appendFileSync(path, `${line}\n`, { mode: 0o600 });
  } catch {
    // History is a convenience; an unwritable home must not break the session.
  }
}

/** Makes every command throw instead of calling `process.exit`, and routes its output. */
function prepareForRepl(command: Command, out: Writable, err: Writable): void {
  command.exitOverride();
  command.configureOutput({
    writeOut: (s) => out.write(s),
    writeErr: (s) => err.write(s),
  });
  for (const sub of command.commands) prepareForRepl(sub, out, err);
}

interface Writable {
  write(chunk: string): unknown;
}

export interface ReplOptions {
  network?: string;
  rpcUrl?: string;
  history?: boolean;
}

export interface ReplDeps {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  errorOutput?: Writable;
  historyPath?: string;
  createProgram?: () => Command | Promise<Command>;
}

const HELP = `Dot-commands:
  .network [name]       Show or set the session network (${VALID_NETWORK_NAMES.join(', ')})
  .rpc [url]            Show, set, or (with "none") clear the session Soroban RPC URL
  .alias <name> <value> Define @name; use it as a whole argument
  .unalias <name>       Remove @name
  .vars                 Show network, RPC URL, aliases and $last
  .clear                Reset network, RPC URL, aliases and $last to how the session started
  .help                 Show this help
  .exit                 Leave the REPL (Ctrl+D works too)
Anything else runs as a loom command, e.g. "balance $last" or "xdr decode @tx --json".
Type "--help" for the command list.`;

/**
 * Runs the interactive `loom repl` loop until `.exit` or end of input.
 * Returns the number of commands that failed, for tests and scripting.
 */
export async function runRepl(options: ReplOptions = {}, deps: ReplDeps = {}): Promise<number> {
  const input = deps.input ?? process.stdin;
  const output = deps.output ?? process.stdout;
  const errorOutput = deps.errorOutput ?? process.stderr;
  const useHistory = options.history !== false;
  const historyPath = deps.historyPath ?? homeFile('.loom_history');
  const makeProgram =
    deps.createProgram ?? (async () => (await import('../program.js')).createProgram());

  if (
    options.network !== undefined &&
    !(VALID_NETWORK_NAMES as string[]).includes(options.network)
  ) {
    errorOutput.write(
      `Invalid network "${options.network}". Valid values: ${VALID_NETWORK_NAMES.join(', ')}\n`,
    );
    process.exitCode = 1;
    return 1;
  }

  const initial = { network: options.network, rpcUrl: options.rpcUrl };
  const state: ReplState = { ...initial, aliases: new Map() };
  const say = (text: string) => output.write(`${text}\n`);
  const complain = (text: string) => errorOutput.write(`${text}\n`);
  let failures = 0;

  const rl = createInterface({
    input,
    output,
    terminal: (output as { isTTY?: boolean }).isTTY === true,
    history: useHistory ? loadHistory(historyPath) : [],
    historySize: HISTORY_LIMIT,
    removeHistoryDuplicates: true,
  });
  rl.on('SIGINT', () => {
    // Like the Node REPL: Ctrl+C abandons the current line, it does not quit.
    rl.write('', { ctrl: true, name: 'u' });
    output.write('\n(To exit, type .exit or press Ctrl+D)\n');
    rl.prompt();
  });
  // Piped input (`echo cmd | loom repl`) ends while commands may still be
  // running; queued lines are still delivered, but the interface is closed.
  let closed = false;
  rl.on('close', () => {
    closed = true;
  });
  const prompt = () => {
    if (closed) return;
    rl.setPrompt(`loom${state.network ? `(${state.network})` : ''}> `);
    rl.prompt();
  };

  /** Returns false when the session should end. */
  const handleDot = (args: string[]): boolean => {
    const [cmd, ...rest] = args;
    switch (cmd) {
      case '.exit':
        return false;
      case '.help':
        say(HELP);
        break;
      case '.network':
        if (rest.length === 0) {
          say(state.network ?? '(not set: commands use ~/.loomrc.json or their default)');
        } else if ((VALID_NETWORK_NAMES as string[]).includes(rest[0])) {
          state.network = rest[0];
          say(`network = ${rest[0]}`);
        } else {
          complain(`Invalid network "${rest[0]}". Valid values: ${VALID_NETWORK_NAMES.join(', ')}`);
        }
        break;
      case '.rpc':
        if (rest.length === 0) say(state.rpcUrl ?? '(not set)');
        else {
          state.rpcUrl = rest[0] === 'none' ? undefined : rest[0];
          say(`rpcUrl = ${state.rpcUrl ?? '(not set)'}`);
        }
        break;
      case '.alias':
        if (rest.length !== 2 || !/^[A-Za-z_][\w-]*$/.test(rest[0])) {
          complain('Usage: .alias <name> <value>  (name: letters, digits, _ or -)');
        } else {
          state.aliases.set(rest[0], rest[1]);
          say(`@${rest[0]} = ${rest[1]}`);
        }
        break;
      case '.unalias':
        if (rest.length === 1 && state.aliases.delete(rest[0])) say(`Removed @${rest[0]}`);
        else complain(`Unknown alias @${rest[0] ?? ''}`);
        break;
      case '.vars':
        say(`network = ${state.network ?? '(not set)'}`);
        say(`rpcUrl  = ${state.rpcUrl ?? '(not set)'}`);
        say(`$last   = ${state.last ?? '(not set)'}`);
        for (const [name, value] of state.aliases) say(`@${name} = ${value}`);
        break;
      case '.clear':
        state.network = initial.network;
        state.rpcUrl = initial.rpcUrl;
        state.aliases.clear();
        state.last = undefined;
        say('Session reset.');
        break;
      default:
        complain(`Unknown REPL command "${cmd}". Type .help for the list.`);
    }
    return true;
  };

  const runCommand = async (args: string[]): Promise<void> => {
    const program = await makeProgram();
    prepareForRepl(program, output, errorOutput);
    const argv = injectSessionOptions(program, args, state);
    const captured: string[] = [];
    const originalLog = console.log;
    console.log = (...parts: unknown[]) => {
      captured.push(format(...parts));
      originalLog(...parts);
    };
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      await program.parseAsync(argv, { from: 'user' });
    } catch (error: unknown) {
      if (error instanceof CommanderError) {
        // Commander already printed the message (or the help text, exitCode 0).
        if (error.exitCode !== 0) process.exitCode = error.exitCode;
      } else {
        complain(`Error: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
      }
    } finally {
      console.log = originalLog;
    }
    const failed = process.exitCode !== undefined && process.exitCode !== 0;
    process.exitCode = previousExitCode;
    if (failed) {
      failures++;
      return;
    }
    const last = extractLast(captured.join('\n'));
    if (last !== undefined) state.last = last;
  };

  prompt();
  for await (const line of rl) {
    const trimmed = line.trim();
    if (trimmed !== '' && useHistory) appendHistory(historyPath, trimmed);
    let args: string[];
    try {
      args = expandTokens(tokenize(trimmed), state);
    } catch (error: unknown) {
      complain(`Error: ${(error as Error).message}`);
      failures++;
      prompt();
      continue;
    }
    if (args[0] === 'loom') args.shift();
    if (args.length > 0) {
      if (args[0].startsWith('.')) {
        if (!handleDot(args)) break;
      } else {
        await runCommand(args);
      }
    }
    prompt();
  }
  if (!closed) rl.close();
  return failures;
}
