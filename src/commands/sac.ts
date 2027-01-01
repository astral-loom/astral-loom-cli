import { Command } from 'commander';
import {
  Account,
  Address,
  Contract,
  Keypair,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import Table from 'cli-table3';
import { readConfig } from './config.js';
import { SIMULATION_SOURCE_ACCOUNT, resolveNetwork, savedEndpoint } from '../network.js';
import { formatAssetDisplay, parseCliAsset } from '../utils/asset.js';
import { parseUnits } from '../utils/amount.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';

export interface SacTarget {
  contractId: string;
  asset?: string;
}

export interface SacMethodResult {
  ok: boolean;
  value?: unknown;
  error?: string;
  latestLedger?: number;
}

export interface SacAmountResult {
  raw: string | null;
  formatted: string | null;
  error?: string;
}

export interface SacBalanceResult extends SacAmountResult {
  address: string;
}

export interface SacAllowanceResult extends SacAmountResult {
  from: string;
  spender: string;
}

export interface SacInspectResult {
  contractId: string;
  asset: string | null;
  network: string;
  metadata: {
    name: string | null;
    symbol: string | null;
    decimals: number | null;
  };
  balance?: SacBalanceResult;
  allowance?: SacAllowanceResult;
  errors: Record<string, string>;
}

/**
 * Resolves either a `C...` SAC contract ID or a classic asset shorthand (`XLM`, `native`,
 * or `CODE:ISSUER`) into a SAC contract ID for the given network passphrase.
 */
export function resolveSacTarget(input: string, networkPassphrase: string): SacTarget {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error(
      'Contract ID or asset cannot be empty. Expected a C... contract ID, "XLM", or "CODE:ISSUER".',
    );
  }

  if (StrKey.isValidContract(trimmed)) {
    return { contractId: trimmed };
  }

  try {
    const asset = parseCliAsset(trimmed);
    return {
      contractId: asset.contractId(networkPassphrase),
      asset: formatAssetDisplay(asset, { fullIssuer: true }),
    };
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Invalid SAC contract ID or asset "${input}": ${detail} Expected a valid C... contract ID, "XLM", or "CODE:ISSUER".`,
      { cause: error },
    );
  }
}

/**
 * Formats a raw i128 token amount (in base units / stroops) into a human-readable
 * decimal string using the token's `decimals` precision.
 */
export function formatScaledAmount(raw: bigint, decimals: number): string {
  if (decimals <= 0) {
    return raw.toString();
  }

  const isNegative = raw < 0n;
  const abs = isNegative ? -raw : raw;
  const divisor = 10n ** BigInt(decimals);
  const whole = abs / divisor;
  const fraction = abs % divisor;
  const sign = isNegative ? '-' : '';

  if (fraction === 0n) {
    return `${sign}${whole.toString()}`;
  }

  const fracStr = fraction.toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${sign}${whole.toString()}.${fracStr}`;
}

function isValidStellarAddress(value: string): boolean {
  return StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value);
}

function toBigIntValue(value: unknown): bigint {
  if (typeof value === 'bigint') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'string') {
    return BigInt(value);
  }
  throw new Error(`Expected numeric amount, received ${typeof value}`);
}

async function simulateSacMethod(
  server: rpc.Server,
  contract: Contract,
  sourceAddress: string,
  networkPassphrase: string,
  method: string,
  args: xdr.ScVal[] = [],
): Promise<SacMethodResult> {
  try {
    const account = new Account(sourceAddress, '0');
    const tx = new TransactionBuilder(account, {
      fee: '100',
      networkPassphrase,
    })
      .addOperation(contract.call(method, ...args))
      .setTimeout(30)
      .build();

    const simResult = await server.simulateTransaction(tx);
    const rawLatestLedger = (simResult as { latestLedger?: unknown }).latestLedger;
    const latestLedger = typeof rawLatestLedger === 'number' ? rawLatestLedger : undefined;

    if (rpc.Api.isSimulationError(simResult)) {
      return { ok: false, error: simResult.error, latestLedger };
    }

    if (rpc.Api.isSimulationRestore(simResult)) {
      return { ok: false, error: 'RESTORE_REQUIRED', latestLedger };
    }

    if (rpc.Api.isSimulationSuccess(simResult)) {
      const decoded = simResult.result?.retval ? scValToNative(simResult.result.retval) : null;
      return { ok: true, value: decoded, latestLedger };
    }

    return { ok: false, error: 'Simulation failed or incomplete', latestLedger };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: message };
  }
}

function formatAmountDisplay(amount: SacAmountResult, symbol: string | null): string {
  if (amount.error) {
    return `Error: ${amount.error}`;
  }
  const symbolSuffix = symbol ? ` ${symbol}` : '';
  if (amount.formatted !== null) {
    return `${amount.formatted}${symbolSuffix} (${amount.raw} stroops)`;
  }
  return `${amount.raw} stroops`;
}

/**
 * Renders a `SacInspectResult` as a consolidated `cli-table3` card.
 */
export function renderSacTable(result: SacInspectResult): string {
  const table = new Table({
    head: ['Field', 'Value'],
    style: { head: ['cyan'] },
  });

  table.push(['Contract ID', result.contractId]);
  if (result.asset) {
    table.push(['Asset', result.asset]);
  }
  table.push(['Network', result.network]);
  table.push([
    'Name',
    result.metadata.name !== null ? result.metadata.name : `Error: ${result.errors.name}`,
  ]);
  table.push([
    'Symbol',
    result.metadata.symbol !== null ? result.metadata.symbol : `Error: ${result.errors.symbol}`,
  ]);
  table.push([
    'Decimals',
    result.metadata.decimals !== null
      ? String(result.metadata.decimals)
      : `Error: ${result.errors.decimals}`,
  ]);

  if (result.balance) {
    table.push(['Balance Address', result.balance.address]);
    table.push(['Balance', formatAmountDisplay(result.balance, result.metadata.symbol)]);
  }

  if (result.allowance) {
    table.push(['Allowance From', result.allowance.from]);
    table.push(['Allowance Spender', result.allowance.spender]);
    table.push(['Allowance', formatAmountDisplay(result.allowance, result.metadata.symbol)]);
  }

  return table.toString();
}

export const sacCommand = new Command('sac').description('Inspect Stellar Asset Contracts (SACs)');

sacCommand
  .command('inspect')
  .description('Inspect metadata, balance, and allowance of a Stellar Asset Contract')
  .argument('<contractIdOrAsset>', 'SAC contract ID (C...) or classic asset (XLM or CODE:ISSUER)')
  .option('-b, --balance <address>', 'Query token balance for a Stellar address (G... or C...)')
  .option(
    '--from <address>',
    'Owner address (G... or C...) for allowance query (requires --spender)',
  )
  .option(
    '--spender <address>',
    'Spender address (G... or C...) for allowance query (requires --from)',
  )
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option(
    '-s, --source <address>',
    'Source account address used for simulation',
    SIMULATION_SOURCE_ACCOUNT,
  )
  .option('--json', 'Output result as JSON')
  .action(
    async (
      contractIdOrAsset: string,
      options: {
        balance?: string;
        from?: string;
        spender?: string;
        network: string;
        rpcUrl?: string;
        source: string;
        json?: boolean;
      },
      command: Command,
    ) => {
      try {
        if ((options.from && !options.spender) || (!options.from && options.spender)) {
          const message =
            '❌ Both --from and --spender must be provided together to query allowance.';
          if (options.json) {
            console.error(JSON.stringify({ error: message, hint: [] }));
          } else {
            console.error(message);
          }
          process.exitCode = 1;
          return;
        }

        if (options.balance && !isValidStellarAddress(options.balance)) {
          const message = `❌ Invalid --balance address: "${options.balance}"`;
          if (options.json) {
            console.error(JSON.stringify({ error: message, hint: [] }));
          } else {
            console.error(message);
          }
          process.exitCode = 1;
          return;
        }

        if (options.from && !isValidStellarAddress(options.from)) {
          const message = `❌ Invalid --from address: "${options.from}"`;
          if (options.json) {
            console.error(JSON.stringify({ error: message, hint: [] }));
          } else {
            console.error(message);
          }
          process.exitCode = 1;
          return;
        }

        if (options.spender && !isValidStellarAddress(options.spender)) {
          const message = `❌ Invalid --spender address: "${options.spender}"`;
          if (options.json) {
            console.error(JSON.stringify({ error: message, hint: [] }));
          } else {
            console.error(message);
          }
          process.exitCode = 1;
          return;
        }

        const savedConfig = readConfig();
        const isCliNetwork = command.getOptionValueSource('network') === 'cli';
        const targetNetwork = isCliNetwork
          ? options.network
          : savedConfig.network || options.network || 'testnet';
        const netConfig = resolveNetwork(targetNetwork);
        const rpcUrl =
          options.rpcUrl || savedEndpoint(savedConfig, netConfig, 'rpcUrl') || netConfig.rpcUrl;

        const target = resolveSacTarget(contractIdOrAsset, netConfig.networkPassphrase);
        const server = new rpc.Server(rpcUrl);
        const contract = new Contract(target.contractId);

        const [nameRes, symbolRes, decimalsRes, balanceRes, allowanceRes] = await Promise.all([
          simulateSacMethod(server, contract, options.source, netConfig.networkPassphrase, 'name'),
          simulateSacMethod(
            server,
            contract,
            options.source,
            netConfig.networkPassphrase,
            'symbol',
          ),
          simulateSacMethod(
            server,
            contract,
            options.source,
            netConfig.networkPassphrase,
            'decimals',
          ),
          options.balance
            ? simulateSacMethod(
                server,
                contract,
                options.source,
                netConfig.networkPassphrase,
                'balance',
                [new Address(options.balance).toScVal()],
              )
            : Promise.resolve(undefined),
          options.from && options.spender
            ? simulateSacMethod(
                server,
                contract,
                options.source,
                netConfig.networkPassphrase,
                'allowance',
                [new Address(options.from).toScVal(), new Address(options.spender).toScVal()],
              )
            : Promise.resolve(undefined),
        ]);

        const errors: Record<string, string> = {};

        const name = nameRes.ok && nameRes.value !== null ? String(nameRes.value) : null;
        if (!nameRes.ok) {
          errors.name = nameRes.error ?? 'Unknown error';
        }

        const symbol = symbolRes.ok && symbolRes.value !== null ? String(symbolRes.value) : null;
        if (!symbolRes.ok) {
          errors.symbol = symbolRes.error ?? 'Unknown error';
        }

        let decimals: number | null = null;
        if (decimalsRes.ok && decimalsRes.value !== null) {
          decimals = Number(decimalsRes.value);
        } else if (!decimalsRes.ok) {
          errors.decimals = decimalsRes.error ?? 'Unknown error';
        }

        const result: SacInspectResult = {
          contractId: target.contractId,
          asset: target.asset ?? null,
          network: netConfig.name,
          metadata: {
            name,
            symbol,
            decimals,
          },
          errors,
        };

        if (options.balance && balanceRes) {
          if (balanceRes.ok && balanceRes.value !== null) {
            const rawBigInt = toBigIntValue(balanceRes.value);
            result.balance = {
              address: options.balance,
              raw: rawBigInt.toString(),
              formatted: decimals !== null ? formatScaledAmount(rawBigInt, decimals) : null,
            };
          } else {
            const errMsg = balanceRes.error ?? 'Unknown error';
            errors.balance = errMsg;
            result.balance = {
              address: options.balance,
              raw: null,
              formatted: null,
              error: errMsg,
            };
          }
        }

        if (options.from && options.spender && allowanceRes) {
          if (allowanceRes.ok && allowanceRes.value !== null) {
            const rawBigInt = toBigIntValue(allowanceRes.value);
            result.allowance = {
              from: options.from,
              spender: options.spender,
              raw: rawBigInt.toString(),
              formatted: decimals !== null ? formatScaledAmount(rawBigInt, decimals) : null,
            };
          } else {
            const errMsg = allowanceRes.error ?? 'Unknown error';
            errors.allowance = errMsg;
            result.allowance = {
              from: options.from,
              spender: options.spender,
              raw: null,
              formatted: null,
              error: errMsg,
            };
          }
        }

        if (options.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(renderSacTable(result));
        }

        const totalQueries = 3 + (options.balance ? 1 : 0) + (options.from ? 1 : 0);
        if (Object.keys(errors).length === totalQueries) {
          process.exitCode = 1;
        }
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        if (options.json) {
          console.error(JSON.stringify({ error: message, hint: getErrorHints(error) }));
        } else {
          console.error('❌ Error:', message);
          printErrorHints(error);
        }
        process.exitCode = 1;
      }
    },
  );

const MAX_U32 = 4_294_967_295;
const MIN_I128 = -(1n << 127n);
const MAX_I128 = (1n << 127n) - 1n;
const MAX_TOKEN_DECIMALS = 255;
const DEFAULT_TTL_LEDGERS = 1000;

export interface SacWriteOptions {
  decimals?: string;
  ttlLedgers?: string;
  dryRun?: boolean;
  send?: boolean;
  network: string;
  rpcUrl?: string;
  source?: string;
  secret?: string;
  json?: boolean;
  from?: string;
  to?: string;
  spender?: string;
  amount?: string;
}

export interface SacWriteResult {
  command: 'transfer' | 'approve';
  method: 'transfer' | 'approve';
  contractId: string;
  asset: string | null;
  network: string;
  from: string;
  to?: string;
  spender?: string;
  amount: string;
  decimals: number;
  rawAmount: string;
  ttlLedgers?: number;
  latestLedger?: number;
  expirationLedger?: number;
  dryRun: boolean;
  status: 'simulated' | 'submitted';
  minResourceFee: string | null;
  returnValue: unknown;
  hash?: string;
  txHash?: string;
  ledger?: number | null;
  explorer?: string;
  xdr: string;
}

interface SacSigningContext {
  simulationSource: string;
  signer?: Keypair;
}

export interface LatestLedgerSource {
  getLatestLedger?: () => Promise<{ sequence?: unknown }>;
}

/**
 * Parse a human-readable decimal token amount into exact base units using
 * BigInt string math, rejecting excess precision and out-of-range i128 values.
 */
export function parseScaledAmount(amount: string, decimals: number): bigint {
  const value = parseUnits(amount, decimals);
  if (value < MIN_I128 || value > MAX_I128) {
    throw new Error(`Amount "${amount}" is outside the signed 128-bit integer range.`);
  }
  return value;
}

/** Validate an explicit `--decimals` value. */
export function parseDecimalsOption(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid --decimals "${raw}". Expected a non-negative integer.`);
  }
  const decimals = Number(trimmed);
  if (!Number.isSafeInteger(decimals) || decimals > MAX_TOKEN_DECIMALS) {
    throw new Error(
      `Invalid --decimals "${raw}". Expected an integer between 0 and ${MAX_TOKEN_DECIMALS}.`,
    );
  }
  return decimals;
}

/** Validate `--ttl-ledgers` and return the positive integer ledger offset. */
export function parseTtlLedgers(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid --ttl-ledgers "${raw}". Expected a positive integer.`);
  }
  const ttl = Number(trimmed);
  if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > MAX_U32) {
    throw new Error(
      `Invalid --ttl-ledgers "${raw}". Expected an integer between 1 and ${MAX_U32}.`,
    );
  }
  return ttl;
}

/** Compute the u32 expiration ledger for an approve call. */
export function computeExpirationLedger(latestLedger: number, ttlLedgers: number): number {
  if (!Number.isInteger(latestLedger) || latestLedger < 0) {
    throw new Error(`Invalid latest ledger "${latestLedger}". Expected a non-negative integer.`);
  }
  if (!Number.isInteger(ttlLedgers) || ttlLedgers <= 0) {
    throw new Error(`Invalid ttlLedgers "${ttlLedgers}". Expected a positive integer.`);
  }
  const expirationLedger = latestLedger + ttlLedgers;
  if (!Number.isSafeInteger(expirationLedger) || expirationLedger > MAX_U32) {
    throw new Error(`Expiration ledger ${expirationLedger} exceeds the u32 limit (${MAX_U32}).`);
  }
  return expirationLedger;
}

function parseContractDecimals(value: unknown): number {
  const decimals = toBigIntValue(value);
  if (decimals < 0n || decimals > BigInt(MAX_TOKEN_DECIMALS)) {
    throw new Error(`SAC decimals() returned out-of-range value ${decimals.toString()}.`);
  }
  return Number(decimals);
}

function resolveSigningContext(options: SacWriteOptions, from: string): SacSigningContext {
  const sourceOption = options.source?.trim();
  const secretOption = options.secret?.trim();
  const secretCandidate =
    secretOption ||
    (sourceOption && StrKey.isValidEd25519SecretSeed(sourceOption) ? sourceOption : undefined) ||
    process.env.LOOM_SECRET_KEY?.trim();

  let signer: Keypair | undefined;
  if (secretCandidate) {
    try {
      signer = Keypair.fromSecret(secretCandidate);
    } catch {
      throw new Error('Invalid source secret key. Provide a valid Stellar secret seed (S...).');
    }
  }

  if (sourceOption && !StrKey.isValidEd25519SecretSeed(sourceOption)) {
    if (!isValidStellarAddress(sourceOption)) {
      throw new Error(`Invalid --source address: "${sourceOption}"`);
    }
    return { simulationSource: sourceOption, signer };
  }

  if (signer) {
    return { simulationSource: signer.publicKey(), signer };
  }

  return {
    simulationSource: StrKey.isValidEd25519PublicKey(from) ? from : SIMULATION_SOURCE_ACCOUNT,
  };
}

/**
 * Resolve the latest ledger from RPC, falling back to the ledger reported by a
 * decimals() simulation when getLatestLedger is unavailable or fails.
 */
export async function resolveLatestLedger(
  source: LatestLedgerSource,
  cached?: number,
): Promise<number> {
  if (typeof source.getLatestLedger === 'function') {
    try {
      const response = await source.getLatestLedger();
      if (typeof response?.sequence === 'number') {
        return response.sequence;
      }
    } catch {
      // Fall back to the cached simulation ledger below.
    }
  }
  if (typeof cached === 'number') {
    return cached;
  }
  throw new Error(
    'Unable to determine the latest ledger. Use an RPC endpoint that supports getLatestLedger.',
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, ms);
  });
}

async function waitForTransaction(
  server: rpc.Server,
  hash: string,
): Promise<rpc.Api.GetSuccessfulTransactionResponse | null> {
  if (typeof server.pollTransaction === 'function') {
    const response = await server.pollTransaction(hash);
    if (response) {
      if (response.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new Error(`Transaction ${hash} failed on-chain.`);
      }
      if (response.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return response as rpc.Api.GetSuccessfulTransactionResponse;
      }
    }
  }

  if (typeof server.getTransaction !== 'function') {
    return null;
  }

  const maxAttempts = 30;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const response = await server.getTransaction(hash);
    if (!response) return null;
    if (response.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return response as rpc.Api.GetSuccessfulTransactionResponse;
    }
    if (response.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`Transaction ${hash} failed on-chain.`);
    }
    await delay(1000);
  }
  throw new Error(`Timed out waiting for transaction ${hash} to confirm.`);
}

function serializeSacWriteResult(result: SacWriteResult, json: boolean): string {
  if (json) {
    return JSON.stringify(
      result,
      (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
      2,
    );
  }

  const lines: string[] = [];
  if (result.dryRun) {
    lines.push(`🧪 Dry Run: SAC ${result.method} simulated on ${result.network} (not submitted).`);
  } else {
    lines.push(`✅ SAC ${result.method} submitted on ${result.network}.`);
  }
  lines.push(`Contract ID: ${result.contractId}`);
  if (result.asset) {
    lines.push(`Asset: ${result.asset}`);
  }
  lines.push(`From: ${result.from}`);
  if (result.to) lines.push(`To: ${result.to}`);
  if (result.spender) lines.push(`Spender: ${result.spender}`);
  lines.push(`Amount: ${result.amount} (decimals: ${result.decimals})`);
  lines.push(`Raw Amount: ${result.rawAmount}`);
  if (result.method === 'approve') {
    lines.push(`TTL Ledgers: ${result.ttlLedgers}`);
    lines.push(`Latest Ledger: ${result.latestLedger}`);
    lines.push(`Expiration Ledger: ${result.expirationLedger}`);
  }
  if (result.minResourceFee !== null) {
    lines.push(`Min Resource Fee: ${result.minResourceFee} stroops`);
  }
  if (result.returnValue !== null && result.returnValue !== undefined) {
    lines.push(
      `Return Value: ${JSON.stringify(result.returnValue, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`,
    );
  }
  if (result.hash) lines.push(`Transaction Hash: ${result.hash}`);
  if (result.ledger !== null && result.ledger !== undefined) {
    lines.push(`Ledger: ${result.ledger}`);
  }
  if (result.explorer) lines.push(`Explorer: ${result.explorer}`);
  if (result.dryRun) lines.push(`XDR: ${result.xdr}`);
  return lines.join('\n');
}

function requireSendSigner(isSend: boolean, signer?: Keypair): Keypair | undefined {
  if (!isSend) return undefined;
  if (!signer) {
    throw new Error(
      'Missing source secret key. Pass --source <secret>, --secret <secret>, or set LOOM_SECRET_KEY.',
    );
  }
  return signer;
}

async function executeSacWrite(
  method: 'transfer' | 'approve',
  contractArg: string | undefined,
  fromArg: string | undefined,
  recipientArg: string | undefined,
  amountArg: string | undefined,
  options: SacWriteOptions,
  command: Command,
): Promise<void> {
  const contractInput = (contractArg ?? '').trim();
  const from = (fromArg ?? options.from ?? '').trim();
  const recipient = (
    recipientArg ??
    (method === 'transfer' ? options.to : options.spender) ??
    ''
  ).trim();
  const amountInput = (amountArg ?? options.amount ?? '').trim();
  const recipientLabel = method === 'transfer' ? 'to' : 'spender';

  if (!contractInput) {
    throw new Error(
      'Missing SAC contract ID or asset. Provide a C... contract ID, "XLM", or "CODE:ISSUER".',
    );
  }
  if (!from) {
    throw new Error('Missing from address. Provide <from> or --from <address>.');
  }
  if (!recipient) {
    throw new Error(
      `Missing ${recipientLabel} address. Provide <${recipientLabel}> or --${recipientLabel} <address>.`,
    );
  }
  if (!amountInput) {
    throw new Error('Missing amount. Provide <amount> or --amount <amount>.');
  }
  if (options.dryRun && options.send) {
    throw new Error('Provide only one of --dry-run or --send.');
  }
  if (!/^\d+(?:\.\d+)?$/.test(amountInput)) {
    throw new Error(
      `Invalid amount "${amountInput}". Expected a non-negative decimal string without scientific notation.`,
    );
  }

  if (!isValidStellarAddress(from)) {
    throw new Error(`Invalid from address: "${from}"`);
  }
  if (!isValidStellarAddress(recipient)) {
    throw new Error(`Invalid ${recipientLabel} address: "${recipient}"`);
  }

  const providedDecimals =
    options.decimals !== undefined ? parseDecimalsOption(options.decimals) : undefined;
  const ttlLedgers =
    method === 'approve'
      ? parseTtlLedgers(options.ttlLedgers ?? String(DEFAULT_TTL_LEDGERS))
      : undefined;

  const savedConfig = readConfig();
  const isCliNetwork = command.getOptionValueSource('network') === 'cli';
  const targetNetwork = isCliNetwork
    ? options.network
    : savedConfig.network || options.network || 'testnet';
  const netConfig = resolveNetwork(targetNetwork);
  const rpcUrl =
    options.rpcUrl || savedEndpoint(savedConfig, netConfig, 'rpcUrl') || netConfig.rpcUrl;
  const target = resolveSacTarget(contractInput, netConfig.networkPassphrase);

  const isSend = Boolean(options.send);
  const signing = resolveSigningContext(options, from);
  const sendSigner = requireSendSigner(isSend, signing.signer);
  const simulationSource = sendSigner ? sendSigner.publicKey() : signing.simulationSource;

  const server = new rpc.Server(rpcUrl);
  const contract = new Contract(target.contractId);

  let decimals = providedDecimals;
  let decimalsLatestLedger: number | undefined;
  if (decimals === undefined) {
    const decimalsRes = await simulateSacMethod(
      server,
      contract,
      simulationSource,
      netConfig.networkPassphrase,
      'decimals',
    );
    decimalsLatestLedger = decimalsRes.latestLedger;
    if (!decimalsRes.ok || decimalsRes.value === null || decimalsRes.value === undefined) {
      throw new Error(
        `Failed to query SAC decimals(): ${decimalsRes.error ?? 'empty response'}. Pass --decimals <n> to provide it explicitly.`,
      );
    }
    decimals = parseContractDecimals(decimalsRes.value);
  }

  const rawAmount = parseScaledAmount(amountInput, decimals);
  const amountScVal = nativeToScVal(rawAmount, { type: 'i128' });

  let latestLedger: number | undefined;
  let expirationLedger: number | undefined;
  if (method === 'approve') {
    latestLedger = await resolveLatestLedger(server, decimalsLatestLedger);
    expirationLedger = computeExpirationLedger(latestLedger, ttlLedgers as number);
  }

  const args: xdr.ScVal[] = [
    new Address(from).toScVal(),
    new Address(recipient).toScVal(),
    amountScVal,
  ];
  if (method === 'approve') {
    args.push(nativeToScVal(expirationLedger as number, { type: 'u32' }));
  }

  const sourceAccount =
    isSend && typeof server.getAccount === 'function'
      ? await server.getAccount(simulationSource)
      : new Account(simulationSource, '0');
  const tx = new TransactionBuilder(sourceAccount, {
    fee: '100',
    networkPassphrase: netConfig.networkPassphrase,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();

  const simResult = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(simResult)) {
    throw new Error(redactSecrets(simResult.error));
  }
  if (rpc.Api.isSimulationRestore(simResult)) {
    const restoreFee = (simResult as { restorePreamble?: { minResourceFee?: string } })
      .restorePreamble?.minResourceFee;
    throw new Error(
      restoreFee
        ? `RESTORE_REQUIRED (restore min resource fee: ${restoreFee} stroops)`
        : 'RESTORE_REQUIRED',
    );
  }
  if (!rpc.Api.isSimulationSuccess(simResult)) {
    throw new Error('Simulation failed or incomplete');
  }

  const returnValue = simResult.result?.retval ? scValToNative(simResult.result.retval) : null;
  const minResourceFee = simResult.minResourceFee ?? null;
  const baseResult: SacWriteResult = {
    command: method,
    method,
    contractId: target.contractId,
    asset: target.asset ?? null,
    network: netConfig.name,
    from,
    ...(method === 'transfer' ? { to: recipient } : { spender: recipient }),
    amount: amountInput,
    decimals,
    rawAmount: rawAmount.toString(),
    ...(method === 'approve' ? { ttlLedgers, latestLedger, expirationLedger } : {}),
    dryRun: !isSend,
    status: isSend ? 'submitted' : 'simulated',
    minResourceFee,
    returnValue,
    xdr: tx.toXDR(),
  };

  if (!sendSigner) {
    console.log(serializeSacWriteResult(baseResult, Boolean(options.json)));
    return;
  }

  const preparedTx = rpc.assembleTransaction(tx, simResult).build();
  preparedTx.sign(sendSigner);
  const sendResponse = await server.sendTransaction(preparedTx);
  if (sendResponse.status === 'ERROR') {
    throw new Error(`Transaction submission failed for hash ${sendResponse.hash}.`);
  }

  const hash = sendResponse.hash;
  const confirmation = await waitForTransaction(server, hash);
  const ledger = typeof confirmation?.ledger === 'number' ? confirmation.ledger : null;
  const result: SacWriteResult = {
    ...baseResult,
    xdr: preparedTx.toXDR(),
    hash,
    txHash: hash,
    ledger,
    ...(netConfig.explorerBase ? { explorer: `${netConfig.explorerBase}/tx/${hash}` } : {}),
  };
  console.log(serializeSacWriteResult(result, Boolean(options.json)));
}

async function runSacWrite(
  method: 'transfer' | 'approve',
  contractArg: string | undefined,
  fromArg: string | undefined,
  recipientArg: string | undefined,
  amountArg: string | undefined,
  options: SacWriteOptions,
  command: Command,
): Promise<void> {
  try {
    await executeSacWrite(method, contractArg, fromArg, recipientArg, amountArg, options, command);
  } catch (error: unknown) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    if (options.json) {
      console.error(JSON.stringify(sanitizeError({ error: message, hint: getErrorHints(error) })));
    } else {
      console.error('❌ Error:', message);
      printErrorHints(error);
    }
    process.exitCode = 1;
  }
}

function withSacWriteOptions(command: Command): Command {
  return command
    .option('--decimals <n>', 'Token decimals; skips the on-chain decimals() query')
    .option('--dry-run', 'Simulate the invocation without sending a transaction')
    .option('--send', 'Sign and submit the transaction to the network')
    .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
    .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
    .option(
      '-s, --source <secretOrAddress>',
      'Signer secret (S...) or source address for simulation',
    )
    .option('--secret <seed>', 'Source account secret seed (S...) used to sign with --send')
    .option('--json', 'Output the result as JSON');
}

export const sacTransferCommand = withSacWriteOptions(
  sacCommand
    .command('transfer')
    .description('Transfer Stellar Asset Contract (SAC) tokens using decimal amount scaling')
    .argument('<contractIdOrAsset>', 'SAC contract ID (C...) or classic asset (XLM or CODE:ISSUER)')
    .argument('[from]', 'Owner/sender address (G... or C...)')
    .argument('[to]', 'Recipient address (G... or C...)')
    .argument('[amount]', 'Amount in token decimal units (for example 12.5)')
    .option('--from <address>', 'Owner/sender address (alternative to positional)')
    .option('--to <address>', 'Recipient address (alternative to positional)')
    .option('--amount <amount>', 'Amount in token decimal units (alternative to positional)'),
).action(
  async (
    contractIdOrAsset: string | undefined,
    from: string | undefined,
    to: string | undefined,
    amount: string | undefined,
    options: SacWriteOptions,
    command: Command,
  ) => {
    await runSacWrite('transfer', contractIdOrAsset, from, to, amount, options, command);
  },
);

export const sacApproveCommand = withSacWriteOptions(
  sacCommand
    .command('approve')
    .description('Approve a spender allowance on a Stellar Asset Contract (SAC)')
    .argument('<contractIdOrAsset>', 'SAC contract ID (C...) or classic asset (XLM or CODE:ISSUER)')
    .argument('[from]', 'Owner address (G... or C...)')
    .argument('[spender]', 'Spender address (G... or C...)')
    .argument('[amount]', 'Amount in token decimal units (for example 12.5)')
    .option('--from <address>', 'Owner address (alternative to positional)')
    .option('--spender <address>', 'Spender address (alternative to positional)')
    .option('--amount <amount>', 'Amount in token decimal units (alternative to positional)')
    .option(
      '--ttl-ledgers <n>',
      'Number of ledgers until the approval expires (expiration_ledger = latestLedger + n)',
      String(DEFAULT_TTL_LEDGERS),
    ),
).action(
  async (
    contractIdOrAsset: string | undefined,
    from: string | undefined,
    spender: string | undefined,
    amount: string | undefined,
    options: SacWriteOptions,
    command: Command,
  ) => {
    await runSacWrite('approve', contractIdOrAsset, from, spender, amount, options, command);
  },
);
