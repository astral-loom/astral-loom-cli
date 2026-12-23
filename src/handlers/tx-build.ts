import type { Command } from 'commander';
import {
  Account,
  Asset,
  BASE_FEE,
  Claimant,
  Horizon,
  Operation,
  StrKey,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import { readConfig } from '../commands/config.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { InputError } from '../io/input.js';
import { resolveNetwork, type CliNetworkConfig } from '../network.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { withSpinner } from '../ui/spinner.js';
import {
  applyBps,
  formatStroopsToAmount,
  MAX_INT64_STROOPS,
  parseAmountToStroops,
  STROOPS_PER_XLM,
} from '../utils/amount.js';
import { formatAssetDisplay, parseCliAsset } from '../utils/asset.js';
import { errorSafe } from '../utils/logger.js';
import { formatPredicate, parsePredicate, toClaimPredicate } from '../xdr/predicates.js';

export interface TxOptions {
  source: string;
  network: string;
  json?: boolean;
}

export interface PathPaymentOptions extends TxOptions {
  mode: string;
  destination: string;
  sendAsset: string;
  destAsset: string;
  amount: string;
  slippageBps: string;
}

export interface TrustlineOptions extends TxOptions {
  action: string;
  asset: string;
  limit?: string;
  offline?: boolean;
  sequence?: string;
}

export interface ClaimableCreateOptions extends TxOptions {
  asset: string;
  amount: string;
  claimant: string[];
}

export interface ClaimableClaimOptions extends TxOptions {
  balanceId: string;
}

type TxOperation = Parameters<TransactionBuilder['addOperation']>[0];

export const TX_TIMEOUT_SECONDS = 180;
const MAX_SLIPPAGE_BPS = 5000;
const MAX_CLAIMANTS = 10;

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

export function resolveTxNetwork(options: TxOptions, command: Command): CliNetworkConfig {
  const isCliOption = command.getOptionValueSource('network') === 'cli';
  return resolveNetwork(isCliOption ? options.network : readConfig().network || options.network);
}

export function assertPublicKey(value: string, flag: string): void {
  if (!StrKey.isValidEd25519PublicKey(value)) {
    throw new InputError(`Invalid ${flag} "${value}". Expected a Stellar public key (G...).`);
  }
}

export function parsePositiveAmount(value: string, flag: string): bigint {
  const stroops = parseAmountToStroops(value);
  if (stroops === 0n) throw new InputError(`${flag} must be greater than 0.`);
  return stroops;
}

export function assetId(asset: Asset): string {
  return formatAssetDisplay(asset, { fullIssuer: true });
}

function loadSource(
  server: Horizon.Server,
  options: TxOptions,
  network: CliNetworkConfig,
): Promise<Horizon.AccountResponse> {
  return withSpinner(
    `Loading ${options.source} on ${network.name}...`,
    () => server.loadAccount(options.source),
    { json: options.json },
  );
}

function buildXdr(
  source: { accountId(): string; sequenceNumber(): string },
  network: CliNetworkConfig,
  operation: TxOperation,
): string {
  return new TransactionBuilder(new Account(source.accountId(), source.sequenceNumber()), {
    fee: BASE_FEE,
    networkPassphrase: network.networkPassphrase,
  })
    .addOperation(operation)
    .setTimeout(TX_TIMEOUT_SECONDS)
    .build()
    .toXDR();
}

function printResult(
  options: TxOptions,
  payload: Record<string, unknown> & { xdr: string },
  lines: string[],
): void {
  if (options.json) {
    console.log(JSON.stringify(payload));
    return;
  }
  for (const line of lines) console.log(line);
  console.log(`\nTransaction XDR (unsigned, valid for ${TX_TIMEOUT_SECONDS / 60} minutes):`);
  console.log(payload.xdr);
}

/** Run a builder and report any failure with exit code 1. */
export async function reportFailures(
  label: string,
  options: TxOptions,
  run: () => Promise<void>,
): Promise<void> {
  try {
    await run();
  } catch (error: unknown) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    // Our own validation messages already say what to fix; hints are for Horizon failures.
    const isInputError = error instanceof InputError;
    if (options.json) {
      const hint = isInputError ? [] : getErrorHints(error);
      errorSafe(JSON.stringify(sanitizeError({ error: message, hint })));
    } else {
      errorSafe(`Error building ${label}:`, message);
      if (!isInputError) printErrorHints(error);
    }
    process.exitCode = 1;
  }
}

// ---------------------------------------------------------------------------
// path-payment
// ---------------------------------------------------------------------------

type PathRecord = Horizon.ServerApi.PaymentPathRecord;

function parseSlippageBps(raw: string): number {
  const bps = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (Number.isNaN(bps) || bps > MAX_SLIPPAGE_BPS) {
    throw new InputError(
      `Invalid --slippage-bps "${raw}". Expected an integer from 0 to ${MAX_SLIPPAGE_BPS}.`,
    );
  }
  return bps;
}

/** Best quote first: most delivered (strict-send) or least spent (strict-receive), then fewest hops. */
export function selectBestPath(
  records: readonly PathRecord[],
  strictSend: boolean,
): PathRecord | undefined {
  const quote = (record: PathRecord): bigint =>
    parseAmountToStroops(strictSend ? record.destination_amount : record.source_amount);

  return records
    .filter((record) => quote(record) > 0n)
    .sort((a, b) => {
      const difference = strictSend ? quote(b) - quote(a) : quote(a) - quote(b);
      if (difference !== 0n) return difference > 0n ? 1 : -1;
      return a.path.length - b.path.length;
    })[0];
}

export async function runTxPathPayment(
  options: PathPaymentOptions,
  command: Command,
): Promise<void> {
  await reportFailures('path payment', options, async () => {
    const { mode, source, destination } = options;
    if (mode !== 'strict-send' && mode !== 'strict-receive') {
      throw new InputError(`Invalid --mode "${mode}". Expected strict-send or strict-receive.`);
    }
    const strictSend = mode === 'strict-send';
    assertPublicKey(source, '--source');
    assertPublicKey(destination, '--destination');
    const sendAsset = parseCliAsset(options.sendAsset);
    const destAsset = parseCliAsset(options.destAsset);
    const amountStroops = parsePositiveAmount(options.amount, '--amount');
    const amount = formatStroopsToAmount(amountStroops);
    const slippageBps = parseSlippageBps(options.slippageBps);
    const network = resolveTxNetwork(options, command);

    const server = new Horizon.Server(network.horizonUrl);
    const { records } = await withSpinner(
      `Finding payment paths on ${network.name}...`,
      () =>
        (strictSend
          ? server.strictSendPaths(sendAsset, amount, [destAsset])
          : server.strictReceivePaths([sendAsset], destAsset, amount)
        ).call(),
      { json: options.json },
    );
    const best = selectBestPath(records, strictSend);
    if (!best) {
      throw new InputError(
        `No route found from ${assetId(sendAsset)} to ${assetId(destAsset)} for ${amount} on ${network.name}. Try a smaller amount or another asset pair.`,
      );
    }

    const path = best.path.map((hop) =>
      hop.asset_type === 'native' ? Asset.native() : new Asset(hop.asset_code, hop.asset_issuer),
    );
    const sendStroops = strictSend ? amountStroops : parseAmountToStroops(best.source_amount);
    const destStroops = strictSend ? parseAmountToStroops(best.destination_amount) : amountStroops;
    // applyBps truncates, so rounding never widens the tolerance the user asked for.
    const quoted = strictSend ? destStroops : sendStroops;
    const tolerance = applyBps(quoted, slippageBps);
    let bound = strictSend ? quoted - tolerance : quoted + tolerance;
    if (bound > MAX_INT64_STROOPS) bound = MAX_INT64_STROOPS;
    const boundAmount = formatStroopsToAmount(bound);

    const common = { sendAsset, destination, destAsset, path };
    const operation = strictSend
      ? Operation.pathPaymentStrictSend({ ...common, sendAmount: amount, destMin: boundAmount })
      : Operation.pathPaymentStrictReceive({ ...common, sendMax: boundAmount, destAmount: amount });
    const xdr = buildXdr(await loadSource(server, options, network), network, operation);

    const sendAmount = formatStroopsToAmount(sendStroops);
    const destAmount = formatStroopsToAmount(destStroops);
    const rate = formatStroopsToAmount((destStroops * STROOPS_PER_XLM) / sendStroops);
    const hops = path.map(assetId);
    printResult(
      options,
      {
        network: network.name,
        mode,
        source,
        destination,
        sendAsset: assetId(sendAsset),
        destAsset: assetId(destAsset),
        sendAmount,
        destAmount,
        path: hops,
        rate,
        slippageBps,
        ...(strictSend ? { destMin: boundAmount } : { sendMax: boundAmount }),
        xdr,
      },
      [
        `Path payment (${mode}) on ${network.name}`,
        `Source: ${source}`,
        `Destination: ${destination}`,
        `Send: ${sendAmount} ${assetId(sendAsset)}${strictSend ? '' : ' (quoted)'}`,
        `Receive: ${destAmount} ${assetId(destAsset)}${strictSend ? ' (quoted)' : ''}`,
        `Hops: ${hops.length > 0 ? hops.join(' -> ') : 'none (direct)'}`,
        `Rate: 1 ${sendAsset.getCode()} = ${rate} ${destAsset.getCode()}`,
        `${strictSend ? 'Minimum received' : 'Maximum sent'}: ${boundAmount} (slippage ${slippageBps} bps)`,
      ],
    );
  });
}

// ---------------------------------------------------------------------------
// trustline
// ---------------------------------------------------------------------------

function parseTrustLimit(options: TrustlineOptions): string {
  const { action, limit } = options;
  if (action === 'remove') {
    if (limit !== undefined) {
      throw new InputError('--limit cannot be used with --action remove (the limit is always 0).');
    }
    return '0';
  }
  if (limit === undefined) {
    if (action === 'update') throw new InputError('--action update requires --limit <amount>.');
    return formatStroopsToAmount(MAX_INT64_STROOPS);
  }
  const stroops = parseAmountToStroops(limit);
  if (stroops === 0n) {
    throw new InputError('--limit 0 removes the trustline. Use --action remove instead.');
  }
  return formatStroopsToAmount(stroops);
}

/** Refuse a change that the network is certain to reject. */
function assertTrustlineChangeAllowed(
  account: Horizon.AccountResponse,
  asset: Asset,
  action: string,
  limit: string,
): void {
  const line = account.balances.find(
    (balance) =>
      'asset_code' in balance &&
      balance.asset_code === asset.getCode() &&
      balance.asset_issuer === asset.getIssuer(),
  ) as Horizon.HorizonApi.BalanceLineAsset | undefined;

  if (!line) {
    if (action === 'add') return;
    throw new InputError(`Cannot ${action}: the account has no trustline for ${assetId(asset)}.`);
  }

  const balance = parseAmountToStroops(line.balance);
  const buying = parseAmountToStroops(line.buying_liabilities);
  const selling = parseAmountToStroops(line.selling_liabilities);
  if (action === 'remove') {
    if (balance > 0n || buying > 0n || selling > 0n) {
      throw new InputError(
        `Cannot remove the ${assetId(asset)} trustline: balance ${line.balance}, selling liabilities ${line.selling_liabilities}, buying liabilities ${line.buying_liabilities}. Send away the balance and cancel open offers first.`,
      );
    }
  } else if (parseAmountToStroops(limit) < balance + buying) {
    throw new InputError(
      `Limit ${limit} is below the current balance plus buying liabilities (${formatStroopsToAmount(balance + buying)}) of the ${assetId(asset)} trustline.`,
    );
  }
}

function offlineAccount(options: TrustlineOptions): Account {
  if (options.sequence === undefined || !/^\d+$/.test(options.sequence)) {
    throw new InputError(
      '--offline requires --sequence <number>, the current sequence number of the source account.',
    );
  }
  return new Account(options.source, options.sequence);
}

export async function runTxTrustline(options: TrustlineOptions, command: Command): Promise<void> {
  await reportFailures('trustline transaction', options, async () => {
    const { action, source } = options;
    if (!['add', 'update', 'remove'].includes(action)) {
      throw new InputError(`Invalid --action "${action}". Expected add, update or remove.`);
    }
    assertPublicKey(source, '--source');
    const asset = parseCliAsset(options.asset);
    if (asset.isNative()) {
      throw new InputError(
        'Native XLM does not use trustlines. Pass an issued asset as CODE:ISSUER.',
      );
    }
    if (asset.getIssuer() === source) {
      throw new InputError('An issuer cannot hold a trustline to its own asset.');
    }
    const limit = parseTrustLimit(options);
    if (options.sequence !== undefined && !options.offline) {
      throw new InputError('--sequence can only be used with --offline.');
    }
    const network = resolveTxNetwork(options, command);

    let account: Account | Horizon.AccountResponse;
    if (options.offline) {
      account = offlineAccount(options);
    } else {
      const loaded = await loadSource(new Horizon.Server(network.horizonUrl), options, network);
      assertTrustlineChangeAllowed(loaded, asset, action, limit);
      account = loaded;
    }

    const xdr = buildXdr(account, network, Operation.changeTrust({ asset, limit }));
    const preflight = options.offline ? 'skipped' : 'passed';
    printResult(
      options,
      { network: network.name, action, source, asset: assetId(asset), limit, preflight, xdr },
      [
        `Trustline ${action} on ${network.name}`,
        `Source: ${source}`,
        `Asset: ${assetId(asset)}`,
        `Limit: ${limit}`,
        `Preflight checks: ${preflight}${options.offline ? ' (--offline)' : ''}`,
      ],
    );
  });
}

// ---------------------------------------------------------------------------
// claimable balances
// ---------------------------------------------------------------------------

interface ParsedClaimant {
  destination: string;
  predicate: string;
  claimant: Claimant;
}

function parseClaimant(raw: string): ParsedClaimant {
  // Only the first colon separates the key; predicates contain colons themselves.
  const separator = raw.indexOf(':');
  if (separator === -1) {
    throw new InputError(
      `Invalid --claimant "${raw}". Expected <G...:predicate>, e.g. G...:unconditional.`,
    );
  }
  const destination = raw.slice(0, separator).trim();
  assertPublicKey(destination, '--claimant key');
  const node = parsePredicate(raw.slice(separator + 1));
  return {
    destination,
    predicate: formatPredicate(node),
    claimant: new Claimant(destination, toClaimPredicate(node)),
  };
}

function parseClaimants(values: string[]): ParsedClaimant[] {
  if (values.length === 0 || values.length > MAX_CLAIMANTS) {
    throw new InputError(`Provide between 1 and ${MAX_CLAIMANTS} --claimant options.`);
  }
  const claimants = values.map(parseClaimant);
  if (new Set(claimants.map((c) => c.destination)).size !== claimants.length) {
    throw new InputError(
      'Each claimant can appear only once. Combine conditions with or(<p1>,<p2>).',
    );
  }
  return claimants;
}

export async function runTxClaimableCreate(
  options: ClaimableCreateOptions,
  command: Command,
): Promise<void> {
  await reportFailures('claimable balance', options, async () => {
    const { source } = options;
    assertPublicKey(source, '--source');
    const asset = parseCliAsset(options.asset);
    const amount = formatStroopsToAmount(parsePositiveAmount(options.amount, '--amount'));
    const claimants = parseClaimants(options.claimant);
    const network = resolveTxNetwork(options, command);

    const account = await loadSource(new Horizon.Server(network.horizonUrl), options, network);
    const xdr = buildXdr(
      account,
      network,
      Operation.createClaimableBalance({
        asset,
        amount,
        claimants: claimants.map((c) => c.claimant),
      }),
    );
    printResult(
      options,
      {
        network: network.name,
        source,
        asset: assetId(asset),
        amount,
        claimants: claimants.map(({ destination, predicate }) => ({ destination, predicate })),
        xdr,
      },
      [
        `Claimable balance on ${network.name}`,
        `Source: ${source}`,
        `Amount: ${amount} ${assetId(asset)}`,
        'Claimants:',
        ...claimants.map((c) => `  ${c.destination}  ${c.predicate}`),
      ],
    );
  });
}

export async function runTxClaimableClaim(
  options: ClaimableClaimOptions,
  command: Command,
): Promise<void> {
  await reportFailures('claim transaction', options, async () => {
    const { source } = options;
    assertPublicKey(source, '--source');
    const balanceId = options.balanceId.toLowerCase();
    // 4-byte type (always 0, the only version) followed by a 32-byte hash.
    if (!/^0{8}[0-9a-f]{64}$/.test(balanceId)) {
      throw new InputError(
        `Invalid --balance-id "${options.balanceId}". Expected 72 hex characters starting with 00000000.`,
      );
    }
    const network = resolveTxNetwork(options, command);

    const account = await loadSource(new Horizon.Server(network.horizonUrl), options, network);
    const xdr = buildXdr(account, network, Operation.claimClaimableBalance({ balanceId }));
    printResult(options, { network: network.name, source, balanceId, xdr }, [
      `Claim claimable balance on ${network.name}`,
      `Source: ${source}`,
      `Balance ID: ${balanceId}`,
    ]);
  });
}
