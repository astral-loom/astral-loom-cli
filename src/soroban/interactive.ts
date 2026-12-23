import { createInterface } from 'node:readline/promises';
import { contract, xdr } from '@stellar/stellar-sdk';

type ScSpecTypeDef = xdr.ScSpecTypeDef;
type ScSpecFunctionV0 = xdr.ScSpecFunctionV0;

/** Parses one `loom soroban-invoke` argument, as `parseCliScValArg` does. */
export type CliArgParser = (argument: string) => xdr.ScVal;

export interface InteractiveTerminal {
  input: NodeJS.ReadableStream & { isTTY?: boolean };
  output: NodeJS.WritableStream;
}

export interface PromptedInvocation {
  method: string;
  args: xdr.ScVal[];
  /** One `loom soroban-invoke` argument per contract argument. */
  tokens: string[];
  /** Arguments whose token does not reproduce the prompted value exactly. */
  inexact: { name: string; type: string }[];
}

/** A Soroban spec type written the way Rust contract code writes it. */
export function formatSpecType(type: ScSpecTypeDef): string {
  switch (type.type) {
    case 'scSpecTypeVal':
      return 'Val';
    case 'scSpecTypeBool':
      return 'bool';
    case 'scSpecTypeVoid':
      return '()';
    case 'scSpecTypeError':
      return 'Error';
    case 'scSpecTypeU32':
      return 'u32';
    case 'scSpecTypeI32':
      return 'i32';
    case 'scSpecTypeU64':
      return 'u64';
    case 'scSpecTypeI64':
      return 'i64';
    case 'scSpecTypeTimepoint':
      return 'Timepoint';
    case 'scSpecTypeDuration':
      return 'Duration';
    case 'scSpecTypeU128':
      return 'u128';
    case 'scSpecTypeI128':
      return 'i128';
    case 'scSpecTypeU256':
      return 'U256';
    case 'scSpecTypeI256':
      return 'I256';
    case 'scSpecTypeBytes':
      return 'Bytes';
    case 'scSpecTypeString':
      return 'String';
    case 'scSpecTypeSymbol':
      return 'Symbol';
    case 'scSpecTypeAddress':
      return 'Address';
    case 'scSpecTypeMuxedAddress':
      return 'MuxedAddress';
    case 'scSpecTypeOption':
      return `Option<${formatSpecType(type.option.valueType)}>`;
    case 'scSpecTypeResult':
      return `Result<${formatSpecType(type.result.okType)}, ${formatSpecType(type.result.errorType)}>`;
    case 'scSpecTypeVec':
      return `Vec<${formatSpecType(type.vec.elementType)}>`;
    case 'scSpecTypeMap':
      return `Map<${formatSpecType(type.map.keyType)}, ${formatSpecType(type.map.valueType)}>`;
    case 'scSpecTypeTuple':
      return `(${type.tuple.valueTypes.map((valueType) => formatSpecType(valueType)).join(', ')})`;
    case 'scSpecTypeBytesN':
      return `BytesN<${type.bytesN.n}>`;
    case 'scSpecTypeUdt':
      return type.udt.name.toString();
  }
}

/** A function signature, e.g. `transfer(from: Address, amount: i128) -> ()`. */
export function formatFunctionSignature(fn: ScSpecFunctionV0): string {
  const inputs = fn.inputs
    .map((input) => `${input.name.toString()}: ${formatSpecType(input.type)}`)
    .join(', ');
  const output = fn.outputs.length === 0 ? '()' : formatSpecType(fn.outputs[0]);
  return `${fn.name.toString()}(${inputs}) -> ${output}`;
}

/** What to type for a value of `type`, shown next to the prompt. */
export function inputHint(type: ScSpecTypeDef): string {
  switch (type.type) {
    case 'scSpecTypeBool':
      return 'true or false';
    case 'scSpecTypeU32':
    case 'scSpecTypeI32':
    case 'scSpecTypeU64':
    case 'scSpecTypeI64':
    case 'scSpecTypeU128':
    case 'scSpecTypeI128':
    case 'scSpecTypeU256':
    case 'scSpecTypeI256':
    case 'scSpecTypeTimepoint':
    case 'scSpecTypeDuration':
      return 'integer';
    case 'scSpecTypeAddress':
      return 'G... or C... address';
    case 'scSpecTypeMuxedAddress':
      return 'G..., M... or C... address';
    case 'scSpecTypeString':
    case 'scSpecTypeSymbol':
      return 'text';
    case 'scSpecTypeBytes':
    case 'scSpecTypeBytesN':
      return 'hex';
    case 'scSpecTypeOption':
      return `${inputHint(type.option.valueType)}, empty for None`;
    default:
      return 'JSON';
  }
}

const INTEGER = /^-?\d+$/;

function parseHex(raw: string): Uint8Array {
  const hex = raw.trim().replace(/^0x/i, '');
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new Error(`expected hex bytes, got "${raw}"`);
  }
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

function findStruct(spec: contract.Spec, name: string): xdr.ScSpecUdtStructV0 | undefined {
  try {
    const entry = spec.findEntry(name);
    return entry.type === 'scSpecEntryUdtStructV0' ? entry.udtStructV0 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Turns parsed JSON into the native value `Spec.nativeToScVal` expects for
 * `type`: maps become `Map`s, hex strings for byte types become bytes, and
 * vectors, tuples, options and struct fields are converted element by element.
 * Everything else, such as integers given as strings or enum and union values,
 * is passed through for the SDK to check.
 */
export function jsonToNative(value: unknown, type: ScSpecTypeDef, spec: contract.Spec): unknown {
  switch (type.type) {
    case 'scSpecTypeBytes':
    case 'scSpecTypeBytesN':
      return typeof value === 'string' ? parseHex(value) : value;
    case 'scSpecTypeOption':
      return value === null ? null : jsonToNative(value, type.option.valueType, spec);
    case 'scSpecTypeVec':
      return Array.isArray(value)
        ? value.map((item) => jsonToNative(item, type.vec.elementType, spec))
        : value;
    case 'scSpecTypeTuple':
      return Array.isArray(value)
        ? value.map((item, index) =>
            index < type.tuple.valueTypes.length
              ? jsonToNative(item, type.tuple.valueTypes[index], spec)
              : item,
          )
        : value;
    case 'scSpecTypeMap': {
      let pairs: unknown[];
      if (Array.isArray(value)) {
        pairs = value;
      } else if (value !== null && typeof value === 'object') {
        pairs = Object.entries(value);
      } else {
        return value;
      }
      for (const pair of pairs) {
        if (!Array.isArray(pair) || pair.length !== 2) {
          throw new Error('a map given as a JSON array needs [key, value] pairs');
        }
      }
      return new Map(
        (pairs as [unknown, unknown][]).map(([key, item]) => [
          jsonToNative(key, type.map.keyType, spec),
          jsonToNative(item, type.map.valueType, spec),
        ]),
      );
    }
    case 'scSpecTypeUdt': {
      const struct = findStruct(spec, type.udt.name.toString());
      if (!struct || value === null || typeof value !== 'object' || Array.isArray(value)) {
        return value;
      }
      const fields = value as Record<string, unknown>;
      const converted: Record<string, unknown> = { ...fields };
      for (const field of struct.fields) {
        const name = field.name.toString();
        if (Object.hasOwn(fields, name)) {
          converted[name] = jsonToNative(fields[name], field.type, spec);
        }
      }
      return converted;
    }
    default:
      return value;
  }
}

/** The native JS value for one typed answer, before `Spec.nativeToScVal`. */
function answerToNative(raw: string, type: ScSpecTypeDef, spec: contract.Spec): unknown {
  const trimmed = raw.trim();
  switch (type.type) {
    case 'scSpecTypeVoid':
      return null;
    case 'scSpecTypeBool': {
      const lower = trimmed.toLowerCase();
      if (lower !== 'true' && lower !== 'false') {
        throw new Error(`expected true or false, got "${raw}"`);
      }
      return lower === 'true';
    }
    case 'scSpecTypeU32':
    case 'scSpecTypeI32':
      if (!INTEGER.test(trimmed)) throw new Error(`expected an integer, got "${raw}"`);
      return Number(trimmed);
    case 'scSpecTypeU64':
    case 'scSpecTypeI64':
    case 'scSpecTypeU128':
    case 'scSpecTypeI128':
    case 'scSpecTypeU256':
    case 'scSpecTypeI256':
    case 'scSpecTypeTimepoint':
    case 'scSpecTypeDuration':
      if (!INTEGER.test(trimmed)) throw new Error(`expected an integer, got "${raw}"`);
      return BigInt(trimmed);
    case 'scSpecTypeAddress':
    case 'scSpecTypeMuxedAddress':
      return trimmed;
    case 'scSpecTypeString':
    case 'scSpecTypeSymbol':
      return raw;
    case 'scSpecTypeBytes':
    case 'scSpecTypeBytesN':
      return parseHex(raw);
    case 'scSpecTypeOption':
      return trimmed === '' ? null : answerToNative(raw, type.option.valueType, spec);
    default: {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        throw new Error(`expected JSON for ${formatSpecType(type)}, got "${raw}"`);
      }
      return jsonToNative(parsed, type, spec);
    }
  }
}

/** Converts one typed answer to the `ScVal` the contract expects, or throws. */
export function parseAnswer(raw: string, type: ScSpecTypeDef, spec: contract.Spec): xdr.ScVal {
  return spec.nativeToScVal(answerToNative(raw, type, spec), type);
}

const PREFIXED_TYPES: Partial<Record<ScSpecTypeDef['type'], string>> = {
  scSpecTypeU32: 'u32',
  scSpecTypeI32: 'i32',
  scSpecTypeU64: 'u64',
  scSpecTypeI64: 'i64',
  scSpecTypeU128: 'u128',
  scSpecTypeI128: 'i128',
  scSpecTypeSymbol: 'symbol',
  scSpecTypeString: 'string',
  scSpecTypeAddress: 'address',
  scSpecTypeMuxedAddress: 'address',
};

function jsonText(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (typeof item === 'bigint') return item.toString();
    if (item instanceof Map) return Object.fromEntries(item);
    if (item instanceof Uint8Array) return Buffer.from(item).toString('hex');
    return item;
  });
}

/**
 * The `loom soroban-invoke` argument for one answer: a typed prefix where the
 * CLI has one (`i128:100`, `address:G...`), `void:` for an absent option, and
 * JSON otherwise.
 */
export function answerToToken(raw: string, type: ScSpecTypeDef, spec: contract.Spec): string {
  const trimmed = raw.trim();
  if (type.type === 'scSpecTypeVoid') return 'void:';
  if (type.type === 'scSpecTypeOption') {
    return trimmed === '' ? 'void:' : answerToToken(raw, type.option.valueType, spec);
  }
  if (type.type === 'scSpecTypeBool') return `bool:${trimmed.toLowerCase()}`;
  const prefix = PREFIXED_TYPES[type.type];
  if (prefix) {
    const text = prefix === 'symbol' || prefix === 'string' ? raw : trimmed;
    return `${prefix}:${text}`;
  }
  return jsonText(answerToNative(raw, type, spec));
}

function sameScVal(left: xdr.ScVal, right: xdr.ScVal): boolean {
  return left.toXDR('base64') === right.toXDR('base64');
}

/** Quotes `word` for a POSIX shell when it is not plainly safe. */
export function shellQuote(word: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

export interface EquivalentCommandParts {
  contractId: string;
  method: string;
  tokens: string[];
  network: string;
  rpcUrl?: string;
  source?: string;
  json?: boolean;
  printXdr?: boolean;
}

/** The non-interactive command that repeats an interactive invocation. */
export function formatEquivalentCommand(parts: EquivalentCommandParts): string {
  const words = ['loom', 'soroban-invoke', parts.contractId, parts.method, ...parts.tokens];
  words.push('-n', parts.network);
  if (parts.rpcUrl) words.push('--rpc-url', parts.rpcUrl);
  if (parts.source) words.push('--source', parts.source);
  if (parts.json) words.push('--json');
  if (parts.printXdr) words.push('--print-xdr');
  return words.map((word) => shellQuote(word)).join(' ');
}

/** True when both the prompt stream and the answer stream are a terminal. */
export function isInteractiveTerminal(
  input: { isTTY?: boolean } = process.stdin,
  output: { isTTY?: boolean } = process.stderr,
): boolean {
  return input.isTTY === true && output.isTTY === true;
}

class InputEndedError extends Error {
  constructor() {
    super('Input ended before every value was entered');
  }
}

/**
 * Asks for the method (when `method` is not given) and then for each of its
 * arguments, re-asking after an answer that does not fit the spec type.
 * Prompts are written to `terminal.output`, so stdout stays free for
 * `--json` output.
 */
export async function promptInvocation(options: {
  spec: contract.Spec;
  method?: string;
  terminal: InteractiveTerminal;
  parse: CliArgParser;
}): Promise<PromptedInvocation> {
  const { spec, terminal, parse } = options;
  const out = (text: string) => terminal.output.write(`${text}\n`);
  const functions = spec.funcs();
  if (functions.length === 0) {
    throw new Error('The contract spec declares no functions');
  }
  const names = functions.map((fn) => fn.name.toString());

  if (options.method !== undefined && !names.includes(options.method)) {
    throw new Error(
      `The contract has no method "${options.method}". Its methods: ${names.join(', ')}`,
    );
  }

  const isTerminal = terminal.input.isTTY === true;
  const rl = isTerminal
    ? createInterface({ input: terminal.input, output: terminal.output, terminal: true })
    : undefined;
  const lines: AsyncIterator<unknown> = rl
    ? (rl[Symbol.asyncIterator]() as AsyncIterator<unknown>)
    : ((terminal.input as unknown as AsyncIterable<unknown>)[
        Symbol.asyncIterator
      ]() as AsyncIterator<unknown>);
  let buffer = '';
  let inputEnded = false;
  const nextLine = async (): Promise<string> => {
    while (true) {
      const newline = buffer.indexOf('\n');
      if (newline >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        return line;
      }
      if (inputEnded) {
        if (buffer.length > 0) {
          const line = buffer;
          buffer = '';
          return line;
        }
        throw new InputEndedError();
      }
      const next = await lines.next();
      if (next.done) {
        inputEnded = true;
      } else {
        buffer += typeof next.value === 'string' ? next.value : String(next.value);
      }
    }
  };
  const ask = async (prompt: string): Promise<string> => {
    if (rl) {
      rl.setPrompt(prompt);
      rl.prompt();
      const next = await lines.next();
      if (next.done) throw new InputEndedError();
      return String(next.value);
    }
    terminal.output.write(prompt);
    return nextLine();
  };

  try {
    let method = options.method;
    if (method === undefined) {
      out('Methods:');
      functions.forEach((fn, index) => out(`  ${index + 1}) ${formatFunctionSignature(fn)}`));
      while (method === undefined) {
        const answer = (await ask('Method (number or name): ')).trim();
        const index = INTEGER.test(answer) ? Number(answer) - 1 : -1;
        if (index >= 0 && index < names.length) {
          method = names[index];
        } else if (names.includes(answer)) {
          method = answer;
        } else {
          out(`  No method "${answer}". Enter 1-${names.length} or a name from the list.`);
        }
      }
    }

    const fn = spec.getFunc(method);
    out(`${formatFunctionSignature(fn)}`);
    const docText = fn.doc.toString().trim();
    if (docText) out(`  ${docText}`);

    const args: xdr.ScVal[] = [];
    const tokens: string[] = [];
    const inexact: { name: string; type: string }[] = [];
    for (const input of fn.inputs) {
      const name = input.name.toString();
      const typeText = formatSpecType(input.type);
      const inputDoc = input.doc.toString().trim();
      if (inputDoc) out(`  ${name}: ${inputDoc}`);
      let value: xdr.ScVal | undefined;
      let raw = '';
      if (input.type.type === 'scSpecTypeVoid') {
        value = xdr.ScVal.scvVoid();
      }
      while (value === undefined) {
        raw = await ask(`  ${name} (${typeText}; ${inputHint(input.type)}): `);
        try {
          value = parseAnswer(raw, input.type, spec);
        } catch (error) {
          out(`  ✗ ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const token = answerToToken(raw, input.type, spec);
      let exact: boolean;
      try {
        exact = sameScVal(parse(token), value);
      } catch {
        exact = false;
      }
      if (!exact) inexact.push({ name, type: typeText });
      args.push(value);
      tokens.push(token);
    }
    return { method, args, tokens, inexact };
  } finally {
    rl?.close();
  }
}
