/**
 * Handlers for `loom tx build-payment` (#91) and `loom tx batch-payment` (#92).
 *
 * Both build unsigned classic payment envelopes. Amounts are parsed into
 * `bigint` stroops and never touch floating point, so totals are exact.
 */
import type { Command } from 'commander';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import {
  Account,
  Asset,
  BASE_FEE,
  Horizon,
  Memo,
  MuxedAccount,
  Operation,
  StrKey,
  TransactionBuilder,
  type Transaction,
} from '@stellar/stellar-sdk';
import { InputError } from '../io/input.js';
import type { CliNetworkConfig } from '../network.js';
import { withSpinner } from '../ui/spinner.js';
import { formatStroopsToAmount, parseAmountToStroops } from '../utils/amount.js';
import { parseCliAsset } from '../utils/asset.js';
import { errorSafe } from '../utils/logger.js';
import {
  assertPublicKey,
  assetId,
  parsePositiveAmount,
  reportFailures,
  resolveTxNetwork,
  TX_TIMEOUT_SECONDS,
  type TxOptions,
} from './tx-build.js';

type TxOperation = Parameters<TransactionBuilder['addOperation']>[0];

export const MAX_OPS_PER_TX = 100;
const MAX_MEMO_TEXT_BYTES = 28;
const MAX_UINT64 = 18_446_744_073_709_551_615n;
/** Minimum balance a new account must start with (2 base reserves of 0.5 XLM). */
const MIN_CREATE_ACCOUNT_STROOPS = 10_000_000n;

interface CommonBuildOptions extends TxOptions {
  sequence?: string;
  fee?: string;
  timeout?: string;
}

export interface BuildPaymentOptions extends CommonBuildOptions {
  destination: string;
  amount: string;
  asset: string;
  memoText?: string;
  memoId?: string;
  memoHash?: string;
  memoReturn?: string;
  autoCreate?: boolean;
}

export interface BatchPaymentOptions extends CommonBuildOptions {
  file: string;
  chunkSize: string;
  dryRun?: boolean;
  outDir?: string;
}

// ---------------------------------------------------------------------------
// Shared parsing
// ---------------------------------------------------------------------------

function parseSequence(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw) || BigInt(raw) > 9_223_372_036_854_775_807n) {
    throw new InputError(`Invalid --sequence "${raw}". Expected a non-negative integer.`);
  }
  return raw;
}

function parseFee(raw: string | undefined): string {
  if (raw === undefined) return BASE_FEE;
  if (!/^\d+$/.test(raw) || Number(raw) < Number(BASE_FEE) || Number(raw) > 4_294_967_295) {
    throw new InputError(
      `Invalid --fee "${raw}". Expected a per-operation fee in stroops from ${BASE_FEE} to 4294967295.`,
    );
  }
  return raw;
}

function parseTimeout(raw: string | undefined): number {
  if (raw === undefined) return TX_TIMEOUT_SECONDS;
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 31_536_000) {
    throw new InputError(`Invalid --timeout "${raw}". Expected seconds from 1 to 31536000.`);
  }
  return Number(raw);
}

function isMuxed(address: string): boolean {
  return StrKey.isValidMed25519PublicKey(address);
}

/** The underlying G... account of a muxed M... address (or the address itself). */
export function baseAccountId(address: string): string {
  return isMuxed(address)
    ? MuxedAccount.fromAddress(address, '0').baseAccount().accountId()
    : address;
}

function assertDestination(address: string, flag: string): void {
  if (!StrKey.isValidEd25519PublicKey(address) && !isMuxed(address)) {
    throw new InputError(
      `Invalid ${flag} "${address}". Expected a Stellar public key (G...) or muxed account (M...).`,
    );
  }
}

/** Parses the memo flags; at most one may be set. */
export function parseMemo(options: BuildPaymentOptions): { memo: Memo; summary: string } {
  const given = (
    [
      ['--memo-text', options.memoText],
      ['--memo-id', options.memoId],
      ['--memo-hash', options.memoHash],
      ['--memo-return', options.memoReturn],
    ] as const
  ).filter(([, value]) => value !== undefined);
  if (given.length > 1) {
    throw new InputError(
      `Only one memo can be set; got ${given.map(([flag]) => flag).join(', ')}.`,
    );
  }
  if (given.length === 0) return { memo: Memo.none(), summary: 'none' };

  const [flag, value] = given[0] as readonly [string, string];
  switch (flag) {
    case '--memo-text': {
      const bytes = Buffer.byteLength(value, 'utf8');
      if (bytes > MAX_MEMO_TEXT_BYTES) {
        throw new InputError(
          `--memo-text is ${bytes} bytes; the maximum is ${MAX_MEMO_TEXT_BYTES} bytes (UTF-8).`,
        );
      }
      return { memo: Memo.text(value), summary: `text "${value}"` };
    }
    case '--memo-id': {
      if (!/^\d+$/.test(value) || BigInt(value) > MAX_UINT64) {
        throw new InputError(`Invalid --memo-id "${value}". Expected an unsigned 64-bit integer.`);
      }
      return { memo: Memo.id(BigInt(value).toString()), summary: `id ${BigInt(value)}` };
    }
    default: {
      if (!/^[0-9a-fA-F]{64}$/.test(value)) {
        throw new InputError(`Invalid ${flag} "${value}". Expected 32 bytes as 64 hex characters.`);
      }
      const hex = value.toLowerCase();
      return flag === '--memo-hash'
        ? { memo: Memo.hash(hex), summary: `hash ${hex}` }
        : { memo: Memo.return(hex), summary: `return ${hex}` };
    }
  }
}

function isNotFound(error: unknown): boolean {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  return status === 404 || (error as { name?: string } | null)?.name === 'NotFoundError';
}

async function loadSequenceAccount(
  options: CommonBuildOptions,
  network: CliNetworkConfig,
  sequence: string | undefined,
  server?: Horizon.Server,
): Promise<{ account: Account; sequenceSource: 'cli' | 'horizon' }> {
  if (sequence !== undefined) {
    return { account: new Account(options.source, sequence), sequenceSource: 'cli' };
  }
  const horizon = server ?? new Horizon.Server(network.horizonUrl);
  const loaded = await withSpinner(
    `Loading ${options.source} on ${network.name}...`,
    () => horizon.loadAccount(options.source),
    { json: options.json },
  );
  return {
    account: new Account(loaded.accountId(), loaded.sequenceNumber()),
    sequenceSource: 'horizon',
  };
}

// ---------------------------------------------------------------------------
// build-payment
// ---------------------------------------------------------------------------

export async function runTxBuildPayment(
  options: BuildPaymentOptions,
  command: Command,
): Promise<void> {
  await reportFailures('payment', options, async () => {
    const { source, destination } = options;
    assertPublicKey(source, '--source');
    assertDestination(destination, '--destination');
    const asset = parseCliAsset(options.asset);
    const amountStroops = parsePositiveAmount(options.amount, '--amount');
    const amount = formatStroopsToAmount(amountStroops);
    const { memo, summary: memoSummary } = parseMemo(options);
    const sequence = parseSequence(options.sequence);
    const fee = parseFee(options.fee);
    const timeout = parseTimeout(options.timeout);
    if (options.autoCreate && sequence !== undefined) {
      throw new InputError(
        '--auto-create checks whether the destination exists on Horizon, so it cannot be combined with --sequence (offline mode).',
      );
    }
    if (destination === source) {
      throw new InputError('--destination must differ from --source.');
    }
    const network = resolveTxNetwork(options, command);
    const server = sequence === undefined ? new Horizon.Server(network.horizonUrl) : undefined;

    let operationType: 'payment' | 'createAccount' = 'payment';
    if (options.autoCreate && server) {
      const funded = await withSpinner(
        `Checking whether ${destination} exists on ${network.name}...`,
        async () => {
          try {
            await server.loadAccount(baseAccountId(destination));
            return true;
          } catch (error: unknown) {
            if (isNotFound(error)) return false;
            throw error;
          }
        },
        { json: options.json },
      );
      if (!funded) {
        if (!asset.isNative()) {
          throw new InputError(
            `Destination ${destination} is not funded, and only XLM can create an account. Send XLM first or drop --auto-create.`,
          );
        }
        if (isMuxed(destination)) {
          throw new InputError(
            'Cannot create a muxed (M...) destination. Pass its underlying G... account to --destination.',
          );
        }
        if (amountStroops < MIN_CREATE_ACCOUNT_STROOPS) {
          throw new InputError(
            `Destination is not funded and creating it needs at least ${formatStroopsToAmount(MIN_CREATE_ACCOUNT_STROOPS)} XLM; got ${amount}.`,
          );
        }
        operationType = 'createAccount';
      }
    }

    const { account, sequenceSource } = await loadSequenceAccount(
      options,
      network,
      sequence,
      server,
    );
    const operation: TxOperation =
      operationType === 'createAccount'
        ? Operation.createAccount({ destination, startingBalance: amount })
        : Operation.payment({ destination, asset, amount });
    const tx = new TransactionBuilder(account, {
      fee,
      networkPassphrase: network.networkPassphrase,
      memo,
    })
      .addOperation(operation)
      .setTimeout(timeout)
      .build();
    const xdr = tx.toXDR();

    const payload = {
      network: network.name,
      operation: operationType,
      source,
      destination,
      asset: assetId(asset),
      amount,
      memo: memoSummary,
      fee,
      sequence: tx.sequence,
      sequenceSource,
      timeoutSeconds: timeout,
      hash: Buffer.from(tx.hash()).toString('hex'),
      xdr,
    };
    if (options.json) {
      console.log(JSON.stringify(payload));
      return;
    }
    console.log(
      `${operationType === 'createAccount' ? 'Create account' : 'Payment'} on ${network.name}`,
    );
    console.log(`Source: ${source}`);
    console.log(`Destination: ${destination}`);
    console.log(`Amount: ${amount} ${assetId(asset)}`);
    if (operationType === 'createAccount') {
      console.log('Destination is unfunded: building createAccount (--auto-create).');
    }
    console.log(`Memo: ${memoSummary}`);
    console.log(`Fee: ${fee} stroops`);
    console.log(
      `Sequence: ${tx.sequence} (${sequenceSource === 'cli' ? 'from --sequence, offline' : 'from Horizon'})`,
    );
    console.log(`Hash: ${payload.hash}`);
    console.log(`\nTransaction XDR (unsigned, valid for ${timeout} seconds):`);
    console.log(xdr);
  });
}

// ---------------------------------------------------------------------------
// batch-payment
// ---------------------------------------------------------------------------

export interface PaymentRow {
  /** 1-based line (CSV) or entry (JSON) number in the manifest. */
  line: number;
  destination: string;
  amount: string;
  amountStroops: bigint;
  asset: Asset;
}

export interface ManifestParseResult {
  rows: PaymentRow[];
  errors: string[];
}

function validateRow(
  line: number,
  label: string,
  destination: unknown,
  amount: unknown,
  asset: unknown,
): PaymentRow | string {
  const where = `${label} ${line}`;
  if (typeof destination !== 'string' || !destination.trim()) {
    return `${where}: missing destination`;
  }
  const dest = destination.trim();
  if (!StrKey.isValidEd25519PublicKey(dest) && !isMuxed(dest)) {
    return `${where}: invalid destination "${dest}" (expected G... or M...)`;
  }
  if (typeof amount !== 'string' && typeof amount !== 'number') {
    return `${where}: missing amount`;
  }
  // Numbers from JSON are accepted only when they print as a plain decimal.
  const amountText = String(amount).trim();
  let stroops: bigint;
  try {
    stroops = parseAmountToStroops(amountText);
  } catch (error: unknown) {
    return `${where}: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (stroops === 0n) return `${where}: amount must be greater than 0`;
  let parsedAsset: Asset;
  try {
    parsedAsset = parseCliAsset(
      asset === undefined || asset === null || asset === '' ? 'XLM' : String(asset),
    );
  } catch (error: unknown) {
    return `${where}: ${error instanceof Error ? error.message : String(error)}`;
  }
  return {
    line,
    destination: dest,
    amount: formatStroopsToAmount(stroops),
    amountStroops: stroops,
    asset: parsedAsset,
  };
}

/** Splits one CSV line, honouring double-quoted fields. */
function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      out.push(field);
      field = '';
    } else {
      field += ch;
    }
  }
  out.push(field);
  return out.map((f) => f.trim());
}

/**
 * Parses a `destination,amount,asset` CSV manifest. A header row is optional;
 * blank lines and `#` comments are skipped. The asset column defaults to XLM.
 */
export function parseCsvManifest(text: string): ManifestParseResult {
  const rows: PaymentRow[] = [];
  const errors: string[] = [];
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  lines.forEach((raw, index) => {
    const line = index + 1;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    const cells = splitCsvLine(trimmed);
    if (rows.length === 0 && errors.length === 0 && cells[0]?.toLowerCase() === 'destination') {
      return; // header
    }
    if (cells.length < 2 || cells.length > 3) {
      errors.push(
        `line ${line}: expected destination,amount[,asset] but got ${cells.length} column(s)`,
      );
      return;
    }
    const result = validateRow(line, 'line', cells[0], cells[1], cells[2]);
    if (typeof result === 'string') errors.push(result);
    else rows.push(result);
  });
  return { rows, errors };
}

/** Parses a JSON manifest: an array of `{destination, amount, asset?}` or `{payments: [...]}`. */
export function parseJsonManifest(text: string): ManifestParseResult {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error: unknown) {
    return {
      rows: [],
      errors: [`invalid JSON: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
  const list = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && Array.isArray((data as { payments?: unknown }).payments)
      ? (data as { payments: unknown[] }).payments
      : null;
  if (!list) {
    return {
      rows: [],
      errors: ['JSON manifest must be an array of payments or an object with a "payments" array'],
    };
  }
  const rows: PaymentRow[] = [];
  const errors: string[] = [];
  list.forEach((entry, index) => {
    const line = index + 1;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`entry ${line}: expected an object with destination and amount`);
      return;
    }
    const e = entry as Record<string, unknown>;
    const result = validateRow(line, 'entry', e.destination, e.amount, e.asset);
    if (typeof result === 'string') errors.push(result);
    else rows.push(result);
  });
  return { rows, errors };
}

export function parseManifest(path: string, text: string): ManifestParseResult {
  const ext = extname(path).toLowerCase();
  if (ext === '.json') return parseJsonManifest(text);
  if (ext === '.csv') return parseCsvManifest(text);
  return {
    rows: [],
    errors: [`unsupported manifest extension "${ext || '(none)'}"; use .csv or .json`],
  };
}

/** Exact per-asset totals in stroops, keyed by the full asset id. */
export function totalsByAsset(rows: readonly PaymentRow[]): Map<string, bigint> {
  const totals = new Map<string, bigint>();
  for (const row of rows) {
    const key = assetId(row.asset);
    totals.set(key, (totals.get(key) ?? 0n) + row.amountStroops);
  }
  return totals;
}

/** Destinations that appear more than once (same address, any asset), with their line numbers. */
export function duplicateRecipients(
  rows: readonly PaymentRow[],
): Array<{ destination: string; lines: number[] }> {
  const seen = new Map<string, number[]>();
  for (const row of rows)
    seen.set(row.destination, [...(seen.get(row.destination) ?? []), row.line]);
  return Array.from(seen.entries())
    .filter(([, lines]) => lines.length > 1)
    .map(([destination, lines]) => ({ destination, lines }));
}

export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function parseChunkSize(raw: string): number {
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > MAX_OPS_PER_TX) {
    throw new InputError(
      `Invalid --chunk-size "${raw}". Expected an integer from 1 to ${MAX_OPS_PER_TX}.`,
    );
  }
  return n;
}

function totalsObject(totals: Map<string, bigint>): Record<string, string> {
  return Object.fromEntries(
    Array.from(totals.entries()).map(([asset, stroops]) => [asset, formatStroopsToAmount(stroops)]),
  );
}

export async function runTxBatchPayment(
  options: BatchPaymentOptions,
  command: Command,
): Promise<void> {
  await reportFailures('batch payment', options, async () => {
    assertPublicKey(options.source, '--source');
    const chunkSize = parseChunkSize(options.chunkSize);
    const sequence = parseSequence(options.sequence);
    const fee = parseFee(options.fee);
    const timeout = parseTimeout(options.timeout);

    const path = resolve(options.file);
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (error: unknown) {
      throw new InputError(
        `Cannot read --file "${options.file}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    // Report every invalid row before building anything.
    const { rows, errors } = parseManifest(path, text);
    if (errors.length > 0) {
      throw new InputError(
        `Manifest has ${errors.length} invalid row(s); no envelopes were built:\n  ${errors.join('\n  ')}`,
      );
    }
    if (rows.length === 0) throw new InputError('Manifest contains no payments.');
    const self = rows.find((r) => r.destination === options.source);
    if (self) {
      throw new InputError(`Row ${self.line} pays the source account itself; remove it.`);
    }

    const totals = totalsByAsset(rows);
    const duplicates = duplicateRecipients(rows);
    const warnings = duplicates.map(
      (d) => `duplicate recipient ${d.destination} on rows ${d.lines.join(', ')}`,
    );
    const chunks = chunk(rows, chunkSize);
    const network = resolveTxNetwork(options, command);

    if (!options.json) for (const w of warnings) errorSafe(`Warning: ${w}`);

    if (options.dryRun) {
      const base = sequence === undefined ? null : BigInt(sequence);
      const plan = chunks.map((ops, i) => ({
        index: i + 1,
        operations: ops.length,
        sequence: base === null ? `+${i + 1}` : (base + BigInt(i + 1)).toString(),
        fee: (BigInt(fee) * BigInt(ops.length)).toString(),
        totals: totalsObject(totalsByAsset(ops)),
      }));
      const report = {
        network: network.name,
        source: options.source,
        dryRun: true,
        recipients: rows.length,
        transactions: chunks.length,
        chunkSize,
        totals: totalsObject(totals),
        warnings,
        plan,
      };
      if (options.json) {
        console.log(JSON.stringify(report));
        return;
      }
      console.log(
        `Batch payment dry run on ${network.name}: ${rows.length} payments in ${chunks.length} transaction(s)`,
      );
      console.log('');
      console.log(['#', 'Ops', 'Sequence', 'Fee (stroops)', 'Totals'].join('\t'));
      for (const p of plan) {
        console.log(
          [
            p.index,
            p.operations,
            p.sequence,
            p.fee,
            Object.entries(p.totals)
              .map(([a, v]) => `${v} ${a}`)
              .join('; '),
          ].join('\t'),
        );
      }
      console.log('');
      for (const [asset, total] of Object.entries(report.totals))
        console.log(`Total ${asset}: ${total}`);
      return;
    }

    const { account, sequenceSource } = await loadSequenceAccount(options, network, sequence);
    // Building from one Account increments its sequence per transaction, so
    // envelopes carry consecutive sequence numbers and must be submitted in order.
    const built: Transaction[] = chunks.map((ops) => {
      const builder = new TransactionBuilder(account, {
        fee,
        networkPassphrase: network.networkPassphrase,
      });
      for (const row of ops) {
        builder.addOperation(
          Operation.payment({ destination: row.destination, asset: row.asset, amount: row.amount }),
        );
      }
      return builder.setTimeout(timeout).build();
    });

    const transactions = built.map((tx, i) => ({
      index: i + 1,
      file: `tx-${String(i + 1).padStart(3, '0')}.xdr`,
      operations: tx.operations.length,
      sequence: tx.sequence,
      fee: tx.fee,
      hash: Buffer.from(tx.hash()).toString('hex'),
      totals: totalsObject(totalsByAsset(chunks[i] as PaymentRow[])),
      xdr: tx.toXDR(),
    }));
    const manifest = {
      network: network.name,
      source: options.source,
      sequenceSource,
      recipients: rows.length,
      chunkSize,
      timeoutSeconds: timeout,
      totals: totalsObject(totals),
      warnings,
      transactions,
    };

    if (options.outDir) {
      const dir = resolve(options.outDir);
      mkdirSync(dir, { recursive: true });
      for (const t of transactions) writeFileSync(join(dir, t.file), `${t.xdr}\n`, 'utf8');
      writeFileSync(
        join(dir, 'manifest.json'),
        `${JSON.stringify({ ...manifest, transactions: transactions.map(({ xdr: _xdr, ...rest }) => rest) }, null, 2)}\n`,
        'utf8',
      );
    }

    if (options.json) {
      console.log(
        JSON.stringify({ ...manifest, outDir: options.outDir ? resolve(options.outDir) : null }),
      );
      return;
    }
    console.log(
      `Batch payment on ${network.name}: ${rows.length} payments in ${transactions.length} transaction(s)`,
    );
    for (const t of transactions) {
      console.log(
        `  #${t.index}: ${t.operations} ops, sequence ${t.sequence}, fee ${t.fee} stroops, hash ${t.hash}`,
      );
    }
    for (const [asset, total] of Object.entries(manifest.totals))
      console.log(`Total ${asset}: ${total}`);
    if (options.outDir) {
      console.log(
        `\nWrote ${transactions.length} XDR envelope(s) and manifest.json to ${resolve(options.outDir)}`,
      );
      console.log('Sign and submit them in order: each uses the next sequence number.');
    } else {
      console.log('\nTransaction XDRs (unsigned, submit in order):');
      for (const t of transactions) console.log(t.xdr);
    }
  });
}
