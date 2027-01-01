import { Command } from 'commander';
import { readFile, readdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import Table from 'cli-table3';
import {
  Account,
  Asset,
  FeeBumpTransaction,
  Horizon,
  Keypair,
  Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
  rpc,
} from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import {
  claimableClaimCommand,
  claimableCreateCommand,
  pathPaymentCommand,
  trustlineCommand,
} from './tx-build.js';
import { batchPaymentCommand, buildPaymentCommand } from './tx-payment.js';
import { preconditionsCommand } from './tx-preconditions.js';
import {
  multisigCollectCommand,
  offerCommand,
  poolDepositCommand,
  poolWithdrawCommand,
  preflightCommand,
} from './tx-market.js';
import { CliNetworkConfig, resolveNetwork, savedEndpoint } from '../network.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { confirmMainnetAction, isMainnetPassphrase } from '../security/mainnet-guard.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';
import { isValidStellarAmount, parseAmountToStroops } from '../utils/amount.js';
import { parseCliAsset } from '../utils/asset.js';
import {
  PaginationError,
  addPaginationOptions,
  resolvePaginationOptions,
} from '../utils/pagination.js';

interface JsonRecord {
  [key: string]: unknown;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (isRecord(error)) {
    const message = stringField(error, 'message');
    if (message) return message;
    const response = error.response;
    if (isRecord(response) && isRecord(response.data)) {
      const detail = stringField(response.data, 'detail');
      if (detail) return detail;
    }
  }
  return String(error);
}

function stringField(record: JsonRecord, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function numericField(record: JsonRecord, key: string): number | undefined {
  const value = record[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return undefined;
}

function resolveCliNetwork(options: { network: string }, command: Command): CliNetworkConfig {
  const isCliOption = command.getOptionValueSource('network') === 'cli';
  const targetNetwork = isCliOption
    ? options.network
    : readConfig().network || options.network || 'testnet';
  return resolveNetwork(targetNetwork);
}

function jsonStringify(value: unknown): string {
  return JSON.stringify(value, (_key, val) => (typeof val === 'bigint' ? val.toString() : val));
}

function reportError(message: string, json: boolean | undefined, error?: unknown): void {
  const clean = redactSecrets(message);
  if (json) {
    const hints = error === undefined ? [] : getErrorHints(error);
    const codes = error === undefined ? null : getResultCodes(error);
    const payload: JsonRecord = { error: clean, hint: hints };
    if (codes) payload.resultCodes = codes;
    errorSafe(jsonStringify(sanitizeError(payload)));
  } else if (error === undefined) {
    errorSafe(`❌ ${clean}`);
  } else {
    errorSafe('❌ Error:', clean);
    printErrorHints(error);
  }
  process.exitCode = 1;
}

interface HorizonAccountLike {
  sequence?: string;
  flags?: JsonRecord;
  balances?: unknown;
}

interface HorizonServerLike {
  loadAccount?: (accountId: string) => Promise<HorizonAccountLike>;
  accounts?: () => {
    accountId: (accountId: string) => { call: () => Promise<HorizonAccountLike> };
  };
}

async function loadHorizonAccount(
  server: HorizonServerLike,
  accountId: string,
): Promise<HorizonAccountLike> {
  if (typeof server.loadAccount === 'function') {
    return server.loadAccount(accountId);
  }
  if (typeof server.accounts === 'function') {
    return server.accounts().accountId(accountId).call();
  }
  throw new Error('Horizon server does not support account loading.');
}

// ---------------------------------------------------------------------------
// simulate-batch (issue #100)
// ---------------------------------------------------------------------------

interface BatchInput {
  xdr: string;
  label: string;
}

interface BatchStepReport {
  index: number;
  label: string;
  source: string | null;
  sequence: string | null;
  expectedSequence: string | null;
  type: string;
  soroban: boolean;
  signatureCount: number;
  sourceSigned: boolean;
  valid: boolean;
  error?: string;
  minResourceFee?: string;
  restoreRequired?: boolean;
  restoreMinResourceFee?: string;
}

const SOROBAN_OPERATION_PATTERN = /(hostfunction|footprint|contract|wasm)/i;

function isSorobanOperationType(type: string): boolean {
  return SOROBAN_OPERATION_PATTERN.test(type);
}

function hasSourceSignature(tx: Transaction, source: string): boolean {
  try {
    const hint = StrKey.decodeEd25519PublicKey(source).subarray(-4);
    return tx.signatures.some((sig) => Buffer.from(sig.hint.toBytes()).equals(hint));
  } catch {
    return false;
  }
}

function parseBatchEntry(value: unknown, index: number, fallbackLabel: string): BatchInput {
  if (typeof value === 'string' && value.trim() !== '') {
    return { xdr: value.trim(), label: `${fallbackLabel} ${index + 1}` };
  }
  if (isRecord(value)) {
    const xdr = stringField(value, 'xdr') ?? stringField(value, 'envelope');
    if (xdr !== undefined) {
      const label =
        stringField(value, 'label') ??
        stringField(value, 'name') ??
        `${fallbackLabel} ${index + 1}`;
      return { xdr, label };
    }
  }
  throw new Error(
    `Invalid batch entry at index ${index}: expected an XDR string or an object with an "xdr" field.`,
  );
}

function extractManifestEntries(parsed: unknown): unknown[] | null {
  if (Array.isArray(parsed)) return parsed;
  if (isRecord(parsed)) {
    if (Array.isArray(parsed.transactions)) return parsed.transactions;
    if (Array.isArray(parsed.envelopes)) return parsed.envelopes;
  }
  return null;
}

async function loadBatchInputs(target: string): Promise<BatchInput[]> {
  const dirEntries = await readdir(target, { withFileTypes: true }).catch(() => null);
  if (dirEntries) {
    const files = dirEntries
      .filter((entry) => entry.isFile() && extname(entry.name).toLowerCase() === '.xdr')
      .map((entry) => entry.name)
      .sort();
    if (files.length === 0) {
      throw new Error(`No .xdr files found in directory "${target}".`);
    }
    const inputs: BatchInput[] = [];
    for (const file of files) {
      const content = (await readFile(join(target, file), 'utf8')).trim();
      if (content === '') {
        throw new Error(`Batch XDR file "${file}" is empty.`);
      }
      inputs.push({ xdr: content, label: file });
    }
    return inputs;
  }

  let content: string;
  try {
    content = (await readFile(target, 'utf8')).trim();
  } catch (error: unknown) {
    throw new Error(`Unable to read batch manifest or directory "${target}": ${messageOf(error)}`, {
      cause: error,
    });
  }
  if (content === '') {
    throw new Error(`Batch manifest "${target}" is empty.`);
  }

  const isJsonFile = extname(target).toLowerCase() === '.json';
  const looksLikeJson = content.startsWith('[') || content.startsWith('{');
  if (isJsonFile || looksLikeJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch (error: unknown) {
      throw new Error(`Invalid JSON batch manifest "${target}": ${messageOf(error)}`, {
        cause: error,
      });
    }
    const entries = extractManifestEntries(parsed);
    if (!entries) {
      throw new Error(
        'Invalid batch manifest: expected a JSON array of envelopes or an object with a "transactions" or "envelopes" array.',
      );
    }
    if (entries.length === 0) {
      throw new Error('Batch manifest contains no envelopes.');
    }
    return entries.map((entry, index) => parseBatchEntry(entry, index, 'step'));
  }

  return [{ xdr: content, label: target }];
}

function isExpiredTimeBound(tx: Transaction): boolean {
  const maxTime = tx.timeBounds?.maxTime;
  if (maxTime === undefined || maxTime === '0') return false;
  return Math.floor(Date.now() / 1000) >= Number(maxTime);
}

function formatShortSource(source: string): string {
  if (source.length <= 12) return source;
  return `${source.slice(0, 4)}...${source.slice(-4)}`;
}

export const simulateBatchCommand = new Command('simulate-batch')
  .description('Validate a sequential batch of XDR envelopes with virtual sequence state')
  .argument('<manifestOrDir>', 'JSON manifest of envelopes or directory of ordered .xdr files')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option('--json', 'Output the validation report as JSON')
  .action(
    async (
      manifestOrDir: string,
      options: { network: string; rpcUrl?: string; json?: boolean },
      command: Command,
    ) => {
      try {
        const netConfig = resolveCliNetwork(options, command);
        const inputs = await loadBatchInputs(manifestOrDir);
        const horizonServer = new Horizon.Server(
          netConfig.horizonUrl,
        ) as unknown as HorizonServerLike;
        const savedConfig = readConfig();
        const rpcUrl =
          options.rpcUrl || savedEndpoint(savedConfig, netConfig, 'rpcUrl') || netConfig.rpcUrl;

        interface ParsedBatchStep {
          input: BatchInput;
          tx?: Transaction | FeeBumpTransaction;
          inner?: Transaction;
          error?: string;
        }

        const parsedSteps: ParsedBatchStep[] = inputs.map((input) => {
          try {
            const tx = TransactionBuilder.fromXDR(input.xdr, netConfig.networkPassphrase);
            const inner = tx instanceof FeeBumpTransaction ? tx.innerTransaction : tx;
            return { input, tx, inner };
          } catch (error: unknown) {
            return {
              input,
              error: `Invalid XDR envelope: ${messageOf(error)}`,
            };
          }
        });

        const sourceAccounts = new Set<string>();
        for (const step of parsedSteps) {
          if (step.inner) sourceAccounts.add(step.inner.source);
        }

        const nextSequences = new Map<string, bigint>();
        const sequenceLoadErrors = new Map<string, string>();
        for (const source of sourceAccounts) {
          try {
            const account = await loadHorizonAccount(horizonServer, source);
            if (account.sequence === undefined) {
              throw new Error('Horizon response did not include an account sequence.');
            }
            nextSequences.set(source, BigInt(account.sequence) + 1n);
          } catch (error: unknown) {
            sequenceLoadErrors.set(source, messageOf(error));
          }
        }

        const usedSequences = new Map<string, Set<string>>();
        const steps: BatchStepReport[] = [];
        const rpcServer = new rpc.Server(rpcUrl);

        for (let index = 0; index < parsedSteps.length; index += 1) {
          const parsed = parsedSteps[index];
          const label = parsed.input.label;
          const inner = parsed.inner;
          const tx = parsed.tx;

          if (!inner || !tx) {
            steps.push({
              index: index + 1,
              label,
              source: null,
              sequence: null,
              expectedSequence: null,
              type: 'unknown',
              soroban: false,
              signatureCount: 0,
              sourceSigned: false,
              valid: false,
              error: parsed.error ?? 'Unable to parse envelope.',
            });
            continue;
          }

          const source = inner.source;
          const sequence = BigInt(inner.sequence);
          const operations = inner.operations;
          const soroban = operations.some((op) => isSorobanOperationType(op.type));
          const type =
            tx instanceof FeeBumpTransaction ? 'fee_bump' : soroban ? 'soroban' : 'classic';
          const signatureCount = tx.signatures.length;
          const sourceSigned = hasSourceSignature(inner, source);
          let error: string | undefined;
          let expectedSequence: bigint | undefined;

          const loadError = sequenceLoadErrors.get(source);
          if (loadError !== undefined) {
            error = `Unable to load sequence number for source ${source}: ${loadError}`;
          } else {
            expectedSequence = nextSequences.get(source);
            const used = usedSequences.get(source) ?? new Set<string>();
            usedSequences.set(source, used);
            const actualKey = sequence.toString();
            if (expectedSequence !== undefined && sequence !== expectedSequence) {
              if (used.has(actualKey)) {
                error = `Duplicate sequence ${actualKey} for source ${source} (expected ${expectedSequence.toString()}).`;
              } else if (sequence < expectedSequence) {
                error = `Out-of-order or duplicate sequence ${actualKey} for source ${source} (expected ${expectedSequence.toString()}).`;
              } else {
                error = `Out-of-order sequence ${actualKey} for source ${source}: gap before expected ${expectedSequence.toString()}.`;
              }
            } else {
              used.add(actualKey);
              if (expectedSequence !== undefined) {
                nextSequences.set(source, expectedSequence + 1n);
              }
            }
          }

          if (error === undefined && isExpiredTimeBound(inner)) {
            error = 'Transaction timebounds have expired.';
          }

          let minResourceFee: string | undefined;
          let restoreRequired = false;
          let restoreMinResourceFee: string | undefined;

          if (soroban) {
            try {
              const simResult = await rpcServer.simulateTransaction(tx);
              if (rpc.Api.isSimulationError(simResult)) {
                error = error ?? `Simulation failed: ${simResult.error}`;
              } else if (rpc.Api.isSimulationRestore(simResult)) {
                restoreRequired = true;
                restoreMinResourceFee = simResult.restorePreamble.minResourceFee;
                minResourceFee = simResult.minResourceFee;
              } else if (rpc.Api.isSimulationSuccess(simResult)) {
                minResourceFee = simResult.minResourceFee;
              } else {
                error = error ?? 'Simulation failed or returned an incomplete response.';
              }
            } catch (simError: unknown) {
              error = error ?? `Simulation error: ${messageOf(simError)}`;
            }
          }

          const report: BatchStepReport = {
            index: index + 1,
            label,
            source,
            sequence: sequence.toString(),
            expectedSequence: expectedSequence?.toString() ?? null,
            type,
            soroban,
            signatureCount,
            sourceSigned,
            valid: error === undefined,
          };
          if (error !== undefined) report.error = error;
          if (minResourceFee !== undefined) report.minResourceFee = minResourceFee;
          if (soroban) {
            report.restoreRequired = restoreRequired;
            if (restoreMinResourceFee !== undefined) {
              report.restoreMinResourceFee = restoreMinResourceFee;
            }
          }
          steps.push(report);
        }

        const validCount = steps.filter((step) => step.valid).length;
        const valid = validCount === steps.length;

        if (options.json) {
          console.log(
            jsonStringify({
              network: netConfig.name,
              valid,
              summary: {
                total: steps.length,
                valid: validCount,
                invalid: steps.length - validCount,
                classic: steps.filter((step) => step.type === 'classic').length,
                soroban: steps.filter((step) => step.soroban).length,
              },
              steps,
            }),
          );
          if (!valid) process.exitCode = 1;
          return;
        }

        const table = new Table({
          head: [
            '#',
            'Label',
            'Source',
            'Seq',
            'Type',
            'Status',
            'Sigs',
            'Resource Fee',
            'Restore',
            'Error',
          ],
          style: { head: ['cyan'] },
          wordWrap: true,
        });
        for (const step of steps) {
          table.push([
            String(step.index),
            step.label,
            step.source ? formatShortSource(step.source) : '-',
            step.sequence ?? '-',
            step.type,
            step.valid ? 'OK' : 'FAIL',
            `${step.signatureCount}${step.sourceSigned ? ' (source)' : ''}`,
            step.minResourceFee ?? '-',
            step.soroban
              ? step.restoreRequired
                ? `required (${step.restoreMinResourceFee ?? '?'})`
                : 'not required'
              : '-',
            step.error ?? '',
          ]);
        }
        console.log(`Batch validation report (${netConfig.name})`);
        console.log(table.toString());
        console.log(
          `Summary: ${validCount}/${steps.length} valid, ${steps.length - validCount} failed.`,
        );
        if (!valid) {
          process.exitCode = 1;
        }
      } catch (error: unknown) {
        reportError(messageOf(error), options.json, error);
      }
    },
  );

// ---------------------------------------------------------------------------
// watch-submit (issue #101)
// ---------------------------------------------------------------------------

interface WatchSubmitOptions {
  network: string;
  json?: boolean;
  yes?: boolean;
  maxAttempts?: string;
  pollInterval?: string;
  autoFeeBump?: boolean;
  maxFee?: string;
  feeSourceEnv?: string;
}

interface SubmittedOutcome {
  ok: boolean;
  hash: string;
  ledger: number | null;
  feeCharged: string | null;
  recoveredFromTimeout: boolean;
  via: 'direct' | 'fee-bump';
  feeBump?: { hash: string; feeSource: string; maxFee: string };
  failureMessage?: string;
}

function getHttpStatus(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined;
  const response = error.response;
  if (isRecord(response)) {
    const status = numericField(response, 'status');
    if (status !== undefined) return status;
  }
  const status = numericField(error, 'status');
  if (status !== undefined) return status;
  return undefined;
}

function getResultCodes(error: unknown): JsonRecord | null {
  if (!isRecord(error)) return null;
  const getCodes = error.getResultCodes;
  if (typeof getCodes === 'function') {
    try {
      const codes: unknown = getCodes.call(error);
      if (isRecord(codes)) return codes;
    } catch {
      // Ignore and continue with the other result-code locations.
    }
  }
  const response = error.response;
  if (isRecord(response) && isRecord(response.data)) {
    const extras = response.data.extras;
    if (isRecord(extras) && isRecord(extras.result_codes)) return extras.result_codes;
  }
  if (isRecord(error.result_codes)) return error.result_codes;
  if (isRecord(error.resultCodes)) return error.resultCodes;
  return null;
}

function isInsufficientFeeError(error: unknown): boolean {
  const codes = getResultCodes(error);
  if (codes) {
    if (codes.transaction === 'tx_insufficient_fee') return true;
    if (Array.isArray(codes.operations) && codes.operations.includes('tx_insufficient_fee')) {
      return true;
    }
  }
  return messageOf(error).includes('tx_insufficient_fee');
}

function extractFeeCharged(record: unknown): string | null {
  if (!isRecord(record)) return null;
  for (const key of ['fee_charged', 'feeCharged', 'feeCharge', 'fee']) {
    const value = record[key];
    if (typeof value === 'number') return String(value);
    if (typeof value === 'string' && value !== '') return value;
  }
  return null;
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function innerTransactionOf(tx: Transaction | FeeBumpTransaction): Transaction {
  return tx instanceof FeeBumpTransaction ? tx.innerTransaction : tx;
}

function watchExpired(tx: Transaction | FeeBumpTransaction): boolean {
  return isExpiredTimeBound(innerTransactionOf(tx));
}

function parsePositiveIntOption(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const text = raw.trim();
  if (!/^\d+$/.test(text) || Number(text) < 1) {
    throw new Error(`${name} must be a positive integer (received "${raw}").`);
  }
  return Number(text);
}

function parseNonNegativeIntOption(
  name: string,
  raw: string | undefined,
  fallback: number,
): number {
  if (raw === undefined) return fallback;
  const text = raw.trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`${name} must be a non-negative integer (received "${raw}").`);
  }
  return Number(text);
}

async function pollTransactionByHash(
  server: Horizon.Server,
  hash: string,
  tx: Transaction | FeeBumpTransaction,
  maxAttempts: number,
  pollInterval: number,
): Promise<
  | { status: 'found'; record: JsonRecord }
  | { status: 'expired' }
  | { status: 'timeout'; lastError: string }
> {
  let lastError = 'Transaction not found.';
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (watchExpired(tx)) {
      return { status: 'expired' };
    }
    try {
      const builder = server.transactions().transaction(hash);
      const record: unknown = await builder.call();
      if (isRecord(record)) {
        return { status: 'found', record };
      }
      lastError = 'Horizon returned an empty transaction record.';
    } catch (error: unknown) {
      lastError = messageOf(error);
    }
    if (attempt < maxAttempts) {
      await delay(pollInterval);
    }
  }
  return { status: 'timeout', lastError };
}

function buildFeeBumpTransaction(
  inner: Transaction,
  options: WatchSubmitOptions,
  networkPassphrase: string,
): { feeBump: FeeBumpTransaction; feeSource: string; maxFee: string } {
  if (!options.maxFee) {
    throw new Error('--max-fee is required when --auto-fee-bump is set.');
  }
  if (!/^\d+$/.test(options.maxFee.trim())) {
    throw new Error(
      `--max-fee must be a positive integer in stroops (received "${options.maxFee}").`,
    );
  }
  const maxFee = options.maxFee.trim();
  const envName = options.feeSourceEnv || 'FEE_SOURCE_SECRET';
  const secret = process.env[envName];
  if (!secret) {
    throw new Error(`Environment variable ${envName} is not set.`);
  }
  if (!StrKey.isValidEd25519SecretSeed(secret)) {
    throw new Error(
      `Environment variable ${envName} does not contain a valid Stellar secret seed.`,
    );
  }
  if (!(inner instanceof Transaction)) {
    throw new Error('Cannot auto fee-bump a transaction that is already a fee bump.');
  }
  const feeSourceKeypair = Keypair.fromSecret(secret);
  const feeBump = TransactionBuilder.buildFeeBumpTransaction(
    feeSourceKeypair,
    maxFee,
    inner,
    networkPassphrase,
  );
  return { feeBump, feeSource: feeSourceKeypair.publicKey(), maxFee };
}

async function submitWithRecovery(
  server: Horizon.Server,
  tx: Transaction | FeeBumpTransaction,
  via: 'direct' | 'fee-bump',
  maxAttempts: number,
  pollInterval: number,
): Promise<SubmittedOutcome> {
  const hash = Buffer.from(tx.hash()).toString('hex');
  try {
    const response: unknown = await server.submitTransaction(tx);
    const responseRecord = isRecord(response) ? response : {};
    const ledger = numericField(responseRecord, 'ledger') ?? null;
    if (responseRecord.successful === false) {
      return {
        ok: false,
        hash,
        ledger,
        feeCharged: extractFeeCharged(responseRecord),
        recoveredFromTimeout: false,
        via,
        failureMessage: 'Transaction was rejected by Horizon.',
      };
    }
    return {
      ok: true,
      hash: stringField(responseRecord, 'hash') ?? hash,
      ledger,
      feeCharged: extractFeeCharged(responseRecord),
      recoveredFromTimeout: false,
      via,
    };
  } catch (error: unknown) {
    const status = getHttpStatus(error);
    if (status === 504 || status === 503) {
      const polled = await pollTransactionByHash(server, hash, tx, maxAttempts, pollInterval);
      if (polled.status === 'found') {
        const record = polled.record;
        const successful = record.successful !== false;
        const ledger = numericField(record, 'ledger') ?? null;
        const feeCharged = extractFeeCharged(record);
        if (!successful) {
          return {
            ok: false,
            hash,
            ledger,
            feeCharged,
            recoveredFromTimeout: true,
            via,
            failureMessage: 'Timed-out transaction was found on-chain but failed.',
          };
        }
        return {
          ok: true,
          hash: stringField(record, 'hash') ?? hash,
          ledger,
          feeCharged,
          recoveredFromTimeout: true,
          via,
        };
      }
      if (polled.status === 'expired') {
        return {
          ok: false,
          hash,
          ledger: null,
          feeCharged: null,
          recoveredFromTimeout: true,
          via,
          failureMessage: 'Transaction timebounds expired before confirmation.',
        };
      }
      return {
        ok: false,
        hash,
        ledger: null,
        feeCharged: null,
        recoveredFromTimeout: true,
        via,
        failureMessage: `Transaction not confirmed after ${maxAttempts} polling attempts. Last error: ${polled.lastError}`,
      };
    }
    throw error;
  }
}

export const watchSubmitCommand = new Command('watch-submit')
  .description(
    'Submit an XDR envelope, recover from Horizon 504/503 timeouts, and optionally fee-bump',
  )
  .argument('<xdrString>', 'Base64 encoded signed transaction XDR')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--yes', 'Confirm state-mutating actions on mainnet')
  .option('--json', 'Output result as JSON')
  .option('--max-attempts <n>', 'Maximum polling attempts after a 504/503 timeout', '10')
  .option('--poll-interval <ms>', 'Delay between polling attempts in milliseconds', '1000')
  .option(
    '--auto-fee-bump',
    'Automatically wrap and resubmit with a fee bump on tx_insufficient_fee',
  )
  .option('--max-fee <stroops>', 'Maximum fee in stroops for automatic fee bumps')
  .option(
    '--fee-source-env <ENV>',
    'Environment variable holding the fee-bump source secret seed',
    'FEE_SOURCE_SECRET',
  )
  .action(async (xdrString: string, options: WatchSubmitOptions, command: Command) => {
    try {
      const netConfig = resolveCliNetwork(options, command);
      const maxAttempts = parsePositiveIntOption('--max-attempts', options.maxAttempts, 10);
      const pollInterval = parseNonNegativeIntOption('--poll-interval', options.pollInterval, 1000);

      if (isMainnetPassphrase(netConfig.networkPassphrase)) {
        const confirmed = await confirmMainnetAction({
          action: 'submit a transaction',
          details: `network ${netConfig.name}`,
          yes: options.yes,
          interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
          ...(options.json
            ? {
                write: (line: string) => {
                  errorSafe(JSON.stringify({ error: line.trim(), hint: [] }));
                },
              }
            : {}),
        });
        if (!confirmed) {
          process.exitCode = 1;
          return;
        }
      }

      let tx: Transaction | FeeBumpTransaction;
      try {
        tx = TransactionBuilder.fromXDR(xdrString, netConfig.networkPassphrase);
      } catch (error: unknown) {
        throw new Error(`Invalid transaction XDR: ${messageOf(error)}`, { cause: error });
      }

      const server = new Horizon.Server(netConfig.horizonUrl);
      let outcome: SubmittedOutcome;
      let feeBumpInfo: { hash: string; feeSource: string; maxFee: string } | undefined;

      try {
        outcome = await submitWithRecovery(server, tx, 'direct', maxAttempts, pollInterval);
        if (!outcome.ok) {
          throw new Error(outcome.failureMessage ?? 'Transaction failed.');
        }
      } catch (error: unknown) {
        if (options.autoFeeBump && isInsufficientFeeError(error)) {
          const inner = innerTransactionOf(tx);
          const built = buildFeeBumpTransaction(inner, options, netConfig.networkPassphrase);
          const feeBumpHash = Buffer.from(built.feeBump.hash()).toString('hex');
          feeBumpInfo = {
            hash: feeBumpHash,
            feeSource: built.feeSource,
            maxFee: built.maxFee,
          };
          try {
            outcome = await submitWithRecovery(
              server,
              built.feeBump,
              'fee-bump',
              maxAttempts,
              pollInterval,
            );
          } catch (feeBumpError: unknown) {
            if (isInsufficientFeeError(feeBumpError)) {
              throw new Error(
                'Fee-bumped transaction was still rejected with tx_insufficient_fee.',
                { cause: feeBumpError },
              );
            }
            throw feeBumpError;
          }
          if (!outcome.ok) {
            throw new Error(outcome.failureMessage ?? 'Fee-bumped transaction failed.', {
              cause: error,
            });
          }
        } else {
          throw error;
        }
      }

      const final = outcome;
      if (feeBumpInfo) final.feeBump = feeBumpInfo;
      const explorer = netConfig.explorerBase ? `${netConfig.explorerBase}/tx/${final.hash}` : null;

      if (options.json) {
        console.log(
          jsonStringify({
            status: 'confirmed',
            hash: final.hash,
            ledger: final.ledger,
            feeCharged: final.feeCharged,
            explorer,
            via: final.via,
            recoveredFromTimeout: final.recoveredFromTimeout,
            ...(final.feeBump ? { feeBump: final.feeBump } : {}),
          }),
        );
        return;
      }

      console.log('✅ Transaction submitted successfully!');
      console.log(`Hash: ${final.hash}`);
      console.log(`Ledger: ${final.ledger ?? 'unknown'}`);
      console.log(
        `Fee Charged: ${final.feeCharged !== null ? `${final.feeCharged} stroops` : 'unknown'}`,
      );
      if (explorer) console.log(`Explorer: ${explorer}`);
      if (final.recoveredFromTimeout) {
        console.log('Recovered from timeout by polling the transaction hash.');
      }
      if (final.feeBump) {
        console.log(`Fee Bump Hash: ${final.feeBump.hash}`);
        console.log(`Fee Bump Source: ${final.feeBump.feeSource}`);
        console.log(`Fee Bump Max Fee: ${final.feeBump.maxFee} stroops`);
      }
    } catch (error: unknown) {
      reportError(messageOf(error), options.json, error);
    }
  });

// ---------------------------------------------------------------------------
// history (issue #102)
// ---------------------------------------------------------------------------

interface HistoryOptions {
  network: string;
  limit?: string;
  cursor?: string;
  all?: boolean;
  maxItems?: string;
  order?: string;
  mode?: string;
  type?: string;
  asset?: string;
  since?: string;
  json?: boolean;
  csv?: boolean;
}

export interface HistoryRow {
  date: string;
  type: string;
  asset: string;
  amount: string;
  counterparty: string;
  txHash: string;
}

function escapeCsvField(value: unknown): string {
  const text = value === undefined || value === null ? '' : String(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function historyRowsToCsv(rows: readonly HistoryRow[]): string {
  const header = ['date', 'type', 'asset', 'amount', 'counterparty', 'tx_hash'];
  const lines = [header.join(',')];
  for (const row of rows) {
    lines.push(
      [row.date, row.type, row.asset, row.amount, row.counterparty, row.txHash]
        .map(escapeCsvField)
        .join(','),
    );
  }
  return lines.join('\n');
}

function recordAssetCandidates(record: JsonRecord): string[] {
  const candidates = new Set<string>();
  const assetType = stringField(record, 'asset_type');
  const asset = stringField(record, 'asset');
  if (assetType === 'native' || asset === 'native') {
    candidates.add('XLM');
  }
  for (const codeKey of ['asset_code', 'source_asset_code']) {
    const code = stringField(record, codeKey);
    if (code) {
      candidates.add(code.toUpperCase());
      const issuer = stringField(
        record,
        codeKey === 'source_asset_code' ? 'source_asset_issuer' : 'asset_issuer',
      );
      if (issuer) candidates.add(`${code}:${issuer}`.toUpperCase());
    }
  }
  return [...candidates];
}

function extractAssetCode(record: JsonRecord): string {
  const assetType = stringField(record, 'asset_type');
  const asset = stringField(record, 'asset');
  if (assetType === 'native' || asset === 'native') return 'XLM';
  return stringField(record, 'asset_code') ?? stringField(record, 'source_asset_code') ?? '';
}

function extractHistoryRow(record: JsonRecord, publicKey: string, mode: 'ops' | 'tx'): HistoryRow {
  if (mode === 'tx') {
    return {
      date: stringField(record, 'created_at') ?? '',
      type: 'transaction',
      asset: '',
      amount: '',
      counterparty: '',
      txHash: stringField(record, 'hash') ?? stringField(record, 'id') ?? '',
    };
  }

  const from =
    stringField(record, 'from') ??
    stringField(record, 'funder') ??
    stringField(record, 'source_account');
  const to =
    stringField(record, 'to') ??
    stringField(record, 'destination') ??
    stringField(record, 'account') ??
    stringField(record, 'into');
  let counterparty: string;
  if (from && to) {
    counterparty = from === publicKey ? to : from;
  } else {
    counterparty =
      to ??
      stringField(record, 'into') ??
      stringField(record, 'account') ??
      stringField(record, 'asset_issuer') ??
      stringField(record, 'source_account') ??
      '';
  }

  return {
    date: stringField(record, 'created_at') ?? '',
    type: stringField(record, 'type') ?? 'unknown',
    asset: extractAssetCode(record),
    amount: stringField(record, 'amount') ?? stringField(record, 'starting_balance') ?? '',
    counterparty,
    txHash: stringField(record, 'transaction_hash') ?? stringField(record, 'hash') ?? '',
  };
}

function getRecordCursor(record: JsonRecord): string | undefined {
  return (
    stringField(record, 'paging_token') ??
    stringField(record, 'id') ??
    stringField(record, 'transaction_hash')
  );
}

function applyCallBuilderOption(builder: unknown, method: string, value: unknown): unknown {
  if (!isRecord(builder)) return builder;
  const fn = builder[method];
  if (typeof fn === 'function') {
    return (fn as (arg: unknown) => unknown).call(builder, value);
  }
  return builder;
}

function matchesHistoryFilters(
  row: HistoryRow,
  record: JsonRecord,
  filters: { type?: string; asset?: string; sinceMs?: number },
): boolean {
  if (filters.type) {
    const expected = filters.type.trim().toLowerCase();
    if (row.type.toLowerCase() !== expected) return false;
  }
  if (filters.asset) {
    const expected = filters.asset.trim().toUpperCase();
    if (!recordAssetCandidates(record).includes(expected)) return false;
  }
  if (filters.sinceMs !== undefined) {
    const timestamp = Date.parse(row.date);
    if (Number.isNaN(timestamp) || timestamp < filters.sinceMs) return false;
  }
  return true;
}

export const historyCommand = addPaginationOptions(
  new Command('history')
    .description('List account operations or transactions with filtering and export')
    .argument('<publicKey>', 'Stellar public key of the account')
    .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
    .option('--order <asc|desc>', 'Sort order (asc or desc)', 'desc')
    .option('--mode <ops|tx>', 'Query operations (ops) or transactions (tx)', 'ops')
    .option('--type <type>', 'Filter by operation type (e.g., payment, invoke_host_function)')
    .option('--asset <CODE>', 'Filter by asset code (e.g., XLM or USDC)')
    .option('--since <ISO>', 'Only include records at or after this ISO-8601 timestamp')
    .option('--json', 'Output records as JSON')
    .option('--csv', 'Output records as RFC-4180 CSV'),
);

historyCommand.action(async (publicKey: string, options: HistoryOptions, command: Command) => {
  try {
    if (!StrKey.isValidEd25519PublicKey(publicKey)) {
      reportError(`Invalid Stellar public key: "${publicKey}"`, options.json);
      return;
    }
    const netConfig = resolveCliNetwork(options, command);

    let pagination;
    try {
      pagination = resolvePaginationOptions({
        limit: options.limit,
        cursor: options.cursor,
        all: options.all,
        maxItems: options.maxItems,
      });
    } catch (error: unknown) {
      if (error instanceof PaginationError) {
        reportError(error.message, options.json);
        return;
      }
      throw error;
    }

    const order = (options.order ?? 'desc').trim().toLowerCase();
    if (order !== 'asc' && order !== 'desc') {
      reportError(`--order must be "asc" or "desc" (received "${options.order}").`, options.json);
      return;
    }
    const mode = (options.mode ?? 'ops').trim().toLowerCase();
    if (mode !== 'ops' && mode !== 'tx') {
      reportError(`--mode must be "ops" or "tx" (received "${options.mode}").`, options.json);
      return;
    }

    let sinceMs: number | undefined;
    if (options.since !== undefined) {
      const parsed = Date.parse(options.since);
      if (Number.isNaN(parsed)) {
        reportError(
          `Invalid --since timestamp "${options.since}". Expected ISO-8601.`,
          options.json,
        );
        return;
      }
      sinceMs = parsed;
    }

    const server = new Horizon.Server(netConfig.horizonUrl);
    const rows: HistoryRow[] = [];
    const target = pagination.all ? pagination.maxItems : pagination.limit;
    const seenCursors = new Set<string>();
    let currentCursor = pagination.cursor;
    if (currentCursor !== undefined) seenCursors.add(currentCursor);
    let lastReturnedCursor: string | undefined;
    let pages = 0;
    let exhausted = false;
    let stopReason = pagination.all ? 'max-items' : 'single-page';

    while (rows.length < target) {
      const pageLimit = Math.min(pagination.limit, target - rows.length);
      const baseBuilder =
        mode === 'tx'
          ? server.transactions().forAccount(publicKey)
          : server.operations().forAccount(publicKey);
      let builder: unknown = applyCallBuilderOption(baseBuilder, 'order', order);
      if (currentCursor !== undefined) {
        builder = applyCallBuilderOption(builder, 'cursor', currentCursor);
      }
      builder = applyCallBuilderOption(builder, 'limit', pageLimit);
      const call = isRecord(builder) ? builder.call : undefined;
      if (typeof call !== 'function') {
        throw new Error('Horizon query builder does not expose call().');
      }
      const page: unknown = await (call as () => Promise<unknown>).call(builder);
      pages += 1;

      const records: JsonRecord[] = Array.isArray(page)
        ? (page as unknown[]).filter(isRecord)
        : isRecord(page) && Array.isArray(page.records)
          ? (page.records as unknown[]).filter(isRecord)
          : [];
      if (records.length === 0) {
        exhausted = true;
        break;
      }

      for (const record of records) {
        const row = extractHistoryRow(record, publicKey, mode);
        if (
          matchesHistoryFilters(row, record, {
            type: options.type,
            asset: options.asset,
            sinceMs,
          })
        ) {
          rows.push(row);
          lastReturnedCursor = getRecordCursor(record) ?? lastReturnedCursor;
          if (rows.length >= target) break;
        }
      }

      const pageLastCursor = getRecordCursor(records[records.length - 1]);
      if (rows.length >= target) {
        stopReason = pagination.all ? 'max-items' : 'single-page';
        break;
      }
      if (records.length < pageLimit || pageLastCursor === undefined) {
        exhausted = true;
        stopReason = 'exhausted';
        break;
      }
      if (seenCursors.has(pageLastCursor)) {
        exhausted = true;
        stopReason = 'repeated-cursor';
        break;
      }
      seenCursors.add(pageLastCursor);
      currentCursor = pageLastCursor;
    }

    const nextCursor = exhausted ? undefined : lastReturnedCursor;
    if (options.json) {
      console.log(
        jsonStringify({
          publicKey,
          network: netConfig.name,
          mode,
          records: rows,
          count: rows.length,
          nextCursor: nextCursor ?? null,
          pagination: {
            count: rows.length,
            pages,
            nextCursor: nextCursor ?? null,
            hasMore: nextCursor !== undefined,
            stopReason,
          },
        }),
      );
      return;
    }
    if (options.csv) {
      console.log(historyRowsToCsv(rows));
      return;
    }
    if (rows.length === 0) {
      console.log(`No ${mode === 'tx' ? 'transactions' : 'operations'} found for ${publicKey}.`);
      return;
    }

    const table = new Table({
      head: ['Date', 'Type', 'Asset', 'Amount', 'Counterparty', 'Tx Hash'],
      style: { head: ['cyan'] },
      wordWrap: true,
    });
    for (const row of rows) {
      table.push([row.date, row.type, row.asset, row.amount, row.counterparty, row.txHash]);
    }
    console.log(table.toString());
    if (nextCursor) {
      console.log(`Next cursor: ${nextCursor}  (continue with --cursor ${nextCursor})`);
    }
  } catch (error: unknown) {
    reportError(messageOf(error), options.json, error);
  }
});

// ---------------------------------------------------------------------------
// clawback (issue #103)
// ---------------------------------------------------------------------------

interface ClawbackOptions {
  network: string;
  from?: string;
  asset?: string;
  amount?: string;
  balanceId?: string;
  source?: string;
  sequence?: string;
  offline?: boolean;
  json?: boolean;
}

interface ClawbackPreflight {
  mode: 'online' | 'offline';
  issuerClawbackEnabled?: boolean;
  trustlineClawbackEnabled?: boolean;
}

function findTrustline(account: HorizonAccountLike, asset: Asset): JsonRecord | undefined {
  if (!Array.isArray(account.balances)) return undefined;
  const code = asset.getCode();
  const issuer = asset.getIssuer();
  return account.balances
    .filter(isRecord)
    .find((balance) => balance.asset_code === code && balance.asset_issuer === issuer);
}

function renderClawbackTable(payload: {
  network: string;
  type: string;
  source: string;
  sequence: string;
  asset?: string;
  from?: string;
  amount?: string;
  balanceId?: string;
  preflight: ClawbackPreflight;
  xdr: string;
}): string {
  const table = new Table({
    head: ['Field', 'Value'],
    style: { head: ['cyan'] },
    wordWrap: true,
  });
  table.push(['Operation', payload.type]);
  table.push(['Network', payload.network]);
  table.push(['Source', payload.source]);
  table.push(['Sequence', payload.sequence]);
  if (payload.asset) table.push(['Asset', payload.asset]);
  if (payload.from) table.push(['From', payload.from]);
  if (payload.amount) table.push(['Amount', payload.amount]);
  if (payload.balanceId) table.push(['Balance ID', payload.balanceId]);
  table.push([
    'Preflight',
    payload.preflight.mode === 'offline' ? 'skipped (--offline)' : 'passed',
  ]);
  table.push(['Unsigned XDR', payload.xdr]);
  return table.toString();
}

export const clawbackCommand = new Command('clawback')
  .description('Build unsigned regulated asset clawback or claimable-balance clawback transactions')
  .option('--from <address>', 'Holder account public key to claw back from (asset clawback)')
  .option('--asset <CODE:ISSUER>', 'Issued asset to claw back (asset clawback)')
  .option('--amount <amount>', 'Amount to claw back (asset clawback)')
  .option('--balance-id <hex>', 'Claimable balance ID to claw back (claimable-balance clawback)')
  .option('-s, --source <address>', 'Transaction source account (defaults to asset issuer)')
  .option('--sequence <n>', 'Account sequence number to use (online defaults to Horizon)')
  .option('--offline', 'Skip Horizon preflight checks and do not fetch the account sequence')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--json', 'Output the audit summary and XDR as JSON')
  .action(async (options: ClawbackOptions, command: Command) => {
    try {
      const netConfig = resolveCliNetwork(options, command);
      const hasBalanceId = options.balanceId !== undefined;
      const hasAssetFields =
        options.from !== undefined || options.asset !== undefined || options.amount !== undefined;

      if (hasBalanceId && hasAssetFields) {
        reportError('Cannot combine --balance-id with --from, --asset, or --amount.', options.json);
        return;
      }
      if (!hasBalanceId && !hasAssetFields) {
        reportError(
          'Provide either claimable-balance clawback options (--balance-id) or asset clawback options (--from, --asset, --amount).',
          options.json,
        );
        return;
      }

      let asset: Asset | undefined;
      let issuer: string | undefined;
      if (hasBalanceId) {
        if (!options.balanceId || !/^[0-9a-fA-F]{72}$/.test(options.balanceId)) {
          reportError(
            'Invalid --balance-id. Expected a 72-character hex claimable balance ID.',
            options.json,
          );
          return;
        }
      } else {
        if (!options.from || !options.asset || !options.amount) {
          reportError('Asset clawback requires --from, --asset, and --amount.', options.json);
          return;
        }
        if (!StrKey.isValidEd25519PublicKey(options.from)) {
          reportError(
            `Invalid --from address: "${options.from}". Expected a Stellar public key.`,
            options.json,
          );
          return;
        }
        try {
          asset = parseCliAsset(options.asset);
        } catch (error: unknown) {
          reportError(messageOf(error), options.json);
          return;
        }
        if (asset.isNative()) {
          reportError(
            'Cannot claw back native XLM. Only issued assets can be clawed back.',
            options.json,
          );
          return;
        }
        issuer = asset.getIssuer();
        if (!isValidStellarAmount(options.amount)) {
          reportError(
            `Invalid --amount "${options.amount}". Expected a positive Stellar amount.`,
            options.json,
          );
          return;
        }
        if (parseAmountToStroops(options.amount) <= 0n) {
          reportError(
            `Invalid --amount "${options.amount}". Amount must be greater than zero.`,
            options.json,
          );
          return;
        }
      }

      const source = options.source ?? issuer;
      if (!source) {
        reportError(
          'Claimable-balance clawback requires --source <issuer public key>.',
          options.json,
        );
        return;
      }
      if (!StrKey.isValidEd25519PublicKey(source)) {
        reportError(
          `Invalid --source address: "${source}". Expected a Stellar public key.`,
          options.json,
        );
        return;
      }
      if (options.sequence !== undefined && !/^\d+$/.test(options.sequence.trim())) {
        reportError(
          `Invalid --sequence "${options.sequence}". Expected a non-negative integer.`,
          options.json,
        );
        return;
      }

      let sequence = options.sequence?.trim();
      let preflight: ClawbackPreflight = { mode: options.offline ? 'offline' : 'online' };

      if (!options.offline) {
        const horizonServer = new Horizon.Server(netConfig.horizonUrl);
        const accountServer = horizonServer as unknown as HorizonServerLike;
        if (asset && issuer && options.from) {
          const issuerAccount = await loadHorizonAccount(accountServer, issuer);
          if (issuerAccount.flags?.auth_clawback_enabled !== true) {
            throw new Error(`Issuer account ${issuer} does not have auth_clawback_enabled set.`);
          }
          const holderAccount = await loadHorizonAccount(accountServer, options.from);
          const trustline = findTrustline(holderAccount, asset);
          if (!trustline) {
            throw new Error(
              `Trustline ${asset.getCode()}:${issuer} was not found on account ${options.from}.`,
            );
          }
          if (trustline.is_clawback_enabled !== true) {
            throw new Error(
              `Trustline ${asset.getCode()}:${issuer} on ${options.from} does not have is_clawback_enabled set.`,
            );
          }
          preflight = {
            mode: 'online',
            issuerClawbackEnabled: true,
            trustlineClawbackEnabled: true,
          };
          if (sequence === undefined) {
            const sourceAccount =
              source === issuer ? issuerAccount : await loadHorizonAccount(accountServer, source);
            sequence = sourceAccount.sequence;
          }
        } else {
          const sourceAccount = await loadHorizonAccount(accountServer, source);
          if (sourceAccount.flags?.auth_clawback_enabled !== true) {
            throw new Error(`Issuer account ${source} does not have auth_clawback_enabled set.`);
          }
          preflight = { mode: 'online', issuerClawbackEnabled: true };
          if (sequence === undefined) {
            sequence = sourceAccount.sequence;
          }
        }
        if (sequence === undefined) {
          throw new Error(`Unable to determine sequence number for source ${source}.`);
        }
      }
      sequence = sequence ?? '0';

      const operation =
        asset && options.from && options.amount
          ? Operation.clawback({
              asset,
              from: options.from,
              amount: options.amount,
            })
          : Operation.clawbackClaimableBalance({
              balanceId: options.balanceId as string,
            });

      const tx = new TransactionBuilder(new Account(source, sequence), {
        fee: '100',
        networkPassphrase: netConfig.networkPassphrase,
      })
        .addOperation(operation)
        .setTimeout(180)
        .build();
      const xdr = tx.toXDR();

      const payload: {
        network: string;
        type: string;
        source: string;
        sequence: string;
        asset?: string;
        from?: string;
        amount?: string;
        balanceId?: string;
        preflight: ClawbackPreflight;
        xdr: string;
      } = {
        network: netConfig.name,
        type: asset ? 'clawback' : 'clawbackClaimableBalance',
        source,
        sequence: tx.sequence,
        ...(asset ? { asset: `${asset.getCode()}:${issuer}`, from: options.from } : {}),
        ...(asset && options.amount ? { amount: options.amount } : {}),
        ...(options.balanceId ? { balanceId: options.balanceId } : {}),
        preflight,
        xdr,
      };

      if (options.json) {
        console.log(jsonStringify(payload));
        return;
      }
      console.log(renderClawbackTable(payload));
    } catch (error: unknown) {
      reportError(messageOf(error), options.json, error);
    }
  });

export const txCommand = new Command('tx').description('Transaction utilities and workflows');
txCommand.addCommand(simulateBatchCommand);
txCommand.addCommand(watchSubmitCommand);
txCommand.addCommand(historyCommand);
txCommand.addCommand(clawbackCommand);
txCommand.addCommand(pathPaymentCommand);
txCommand.addCommand(trustlineCommand);
txCommand.addCommand(claimableCreateCommand);
txCommand.addCommand(claimableClaimCommand);
txCommand.addCommand(buildPaymentCommand);
txCommand.addCommand(batchPaymentCommand);
txCommand.addCommand(preconditionsCommand);
txCommand.addCommand(preflightCommand);
txCommand.addCommand(offerCommand);
txCommand.addCommand(poolDepositCommand);
txCommand.addCommand(poolWithdrawCommand);
txCommand.addCommand(multisigCollectCommand);
