import { Command } from 'commander';
import { Asset, Horizon, StrKey } from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { parseAssetSpec } from './asset.js';
import { resolveNetwork, savedEndpoint } from '../network.js';
import { validateEndpointUrl } from '../security/url-guard.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { CliError, ExitCode, handleCommandError } from '../exit-codes.js';
import { errorSafe } from '../utils/logger.js';
import { renderTable } from '../ui/table.js';
import {
  evaluateClaimability,
  type ClaimableStatus,
  type ClaimPredicateJson,
} from '../xdr/predicate-eval.js';

export const DEFAULT_CLAIMABLES_LIMIT = 200;
export const MAX_CLAIMABLES_PAGE = 200;

export interface ClaimablesListOptions {
  network?: string;
  horizonUrl?: string;
  allowHttp?: boolean;
  sponsor?: string;
  asset?: string;
  claimableOnly?: boolean;
  limit?: string;
  json?: boolean;
}

export interface ClaimableBalanceView {
  id: string;
  asset: string;
  amount: string;
  sponsor: string | null;
  status: ClaimableStatus;
  claimable: boolean;
  nextUnlock: string | null;
  nextExpiry: string | null;
  nextTimestamp: string | null;
}

export interface ClaimablesServer {
  claimableBalances(): ClaimablesCallBuilder;
}

export interface ClaimablesCallBuilder {
  claimant(publicKey: string): ClaimablesCallBuilder;
  sponsor?(publicKey: string): ClaimablesCallBuilder;
  asset?(asset: Asset): ClaimablesCallBuilder;
  cursor?(cursor: string): ClaimablesCallBuilder;
  limit?(limit: number): ClaimablesCallBuilder;
  call(): Promise<ClaimablesPage>;
}

export interface ClaimablesPage {
  records: ClaimableBalanceRecord[];
}

export interface ClaimableBalanceRecord {
  id?: string;
  paging_token?: string;
  asset?: string;
  amount?: string;
  sponsor?: string;
  last_modified_time?: string;
  last_modified_ledger?: number;
  claimants?: Array<{
    destination?: string;
    predicate?: ClaimPredicateJson;
  }>;
}

export type CreateClaimablesServer = (
  horizonUrl: string,
  options: { allowHttp: boolean },
) => ClaimablesServer;

export interface ClaimablesDeps {
  createServer?: CreateClaimablesServer;
  readConfig?: () => Record<string, string>;
}

const defaultCreateServer: CreateClaimablesServer = (horizonUrl, options) =>
  new Horizon.Server(horizonUrl, options) as unknown as ClaimablesServer;

export function parseClaimablesLimit(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_CLAIMABLES_LIMIT;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new CliError(
      `Invalid --limit "${raw}". Expected a positive whole number of balances.`,
      ExitCode.VALIDATION_ERROR,
    );
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new CliError(
      `Invalid --limit "${raw}". Expected a positive whole number of balances.`,
      ExitCode.VALIDATION_ERROR,
    );
  }
  return value;
}

function parseClaimableAsset(raw: string): Asset {
  if (raw.trim().toUpperCase() === 'XLM') return Asset.native();
  const parsed = parseAssetSpec(raw);
  return new Asset(parsed.code, parsed.issuer);
}

function validatePublicKey(value: string, label: string): string {
  const trimmed = value.trim();
  if (!StrKey.isValidEd25519PublicKey(trimmed)) {
    throw new CliError(
      redactSecrets(`Invalid ${label} Stellar public key: "${value}"`),
      ExitCode.VALIDATION_ERROR,
    );
  }
  return trimmed;
}

/** Turns Horizon claimable-balance records into rows with live claimability state. */
export function buildClaimableViews(
  records: readonly ClaimableBalanceRecord[],
  publicKey: string,
  now: Date = new Date(),
): ClaimableBalanceView[] {
  return records.map((record) => {
    const claimants = Array.isArray(record.claimants) ? record.claimants : [];
    const claimant =
      claimants.find((entry) => entry.destination === publicKey) ?? claimants[0] ?? undefined;
    const id = typeof record.id === 'string' ? record.id : '';
    const asset = typeof record.asset === 'string' ? record.asset : 'unknown';
    const amount = typeof record.amount === 'string' ? record.amount : '0';
    const sponsor = typeof record.sponsor === 'string' ? record.sponsor : null;
    const lastModified =
      typeof record.last_modified_time === 'string' && record.last_modified_time.trim() !== ''
        ? record.last_modified_time
        : now;

    if (!claimant || typeof claimant.predicate !== 'object' || claimant.predicate === null) {
      return {
        id,
        asset,
        amount,
        sponsor,
        status: 'Expired',
        claimable: false,
        nextUnlock: null,
        nextExpiry: null,
        nextTimestamp: null,
      };
    }

    const evaluation = evaluateClaimability(claimant.predicate, {
      now,
      lastModifiedTime: lastModified,
    });
    return {
      id,
      asset,
      amount,
      sponsor,
      status: evaluation.status,
      claimable: evaluation.claimable,
      nextUnlock: evaluation.nextUnlock,
      nextExpiry: evaluation.nextExpiry,
      nextTimestamp: evaluation.nextTimestamp,
    };
  });
}

export interface FetchClaimablesInput {
  horizonUrl: string;
  publicKey: string;
  sponsor?: string;
  asset?: string;
  limit: number;
  allowHttp?: boolean;
  createServer?: CreateClaimablesServer;
}

/** Fetches up to `limit` claimable balances, following Horizon cursors across pages. */
export async function fetchClaimableBalances(
  input: FetchClaimablesInput,
): Promise<ClaimableBalanceRecord[]> {
  const createServer = input.createServer ?? defaultCreateServer;
  const server = createServer(input.horizonUrl, { allowHttp: input.allowHttp === true });
  const asset = input.asset ? parseClaimableAsset(input.asset) : undefined;
  const collected: ClaimableBalanceRecord[] = [];
  const seenKeys = new Set<string>();
  let cursor: string | undefined;

  while (collected.length < input.limit) {
    const remaining = input.limit - collected.length;
    const pageLimit = Math.min(MAX_CLAIMABLES_PAGE, remaining);
    let builder = server.claimableBalances().claimant(input.publicKey);
    if (input.sponsor) builder = builder.sponsor?.(input.sponsor) ?? builder;
    if (asset && typeof builder.asset === 'function') builder = builder.asset(asset);
    if (cursor !== undefined) {
      if (typeof builder.cursor !== 'function') break;
      builder = builder.cursor(cursor);
    }
    if (typeof builder.limit === 'function') builder = builder.limit(pageLimit);

    const page = await builder.call();
    const records = Array.isArray(page?.records) ? page.records : [];
    if (records.length === 0) break;

    let added = 0;
    for (const record of records) {
      if (collected.length >= input.limit) break;
      const key = record.id ?? record.paging_token;
      if (typeof key === 'string') {
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
      }
      collected.push(record);
      added += 1;
    }
    if (added === 0 || collected.length >= input.limit) break;
    if (records.length < pageLimit) break;

    const last = records[records.length - 1];
    const nextCursor =
      typeof last?.paging_token === 'string'
        ? last.paging_token
        : typeof last?.id === 'string'
          ? last.id
          : undefined;
    if (nextCursor === undefined || nextCursor === cursor) break;
    cursor = nextCursor;
  }

  return collected;
}

export function renderClaimablesTable(views: readonly ClaimableBalanceView[]): string {
  if (views.length === 0) return 'No claimable balances found.';
  return renderTable(
    ['Balance ID', 'Asset', 'Amount', 'Sponsor', 'Status', 'Next unlock/expiry'],
    views.map((view) => [
      view.id || '-',
      view.asset,
      view.amount,
      view.sponsor ?? '-',
      view.status,
      view.nextTimestamp ?? '-',
    ]),
  );
}

function resolveTarget(
  options: ClaimablesListOptions,
  fromCli: boolean,
  readConfigImpl: () => Record<string, string>,
): { networkName: string; horizonUrl: string } {
  const savedConfig = readConfigImpl();
  const targetNetwork = fromCli
    ? (options.network ?? 'testnet')
    : savedConfig.network || options.network || 'testnet';
  const netConfig = resolveNetwork(targetNetwork);
  return {
    networkName: netConfig.name,
    horizonUrl:
      options.horizonUrl ||
      savedEndpoint(savedConfig, netConfig, 'horizonUrl') ||
      netConfig.horizonUrl,
  };
}

export function createClaimableListCommand(deps: ClaimablesDeps = {}): Command {
  const readConfigImpl = deps.readConfig ?? readConfig;
  return new Command('list')
    .description('List claimable balances for a claimant with live predicate evaluation')
    .argument('<publicKey>', 'Stellar public key (G...) of the claimant')
    .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
    .option('--horizon-url <url>', 'Custom Horizon endpoint URL')
    .option('--allow-http', 'Allow http://localhost endpoints for local development')
    .option('--sponsor <publicKey>', 'Only show balances sponsored by this account')
    .option('--asset <CODE:ISSUER>', 'Only show balances of this asset (or XLM)')
    .option('--claimable-only', 'Only show balances that can be claimed now')
    .option('--limit <n>', 'Maximum number of balances to return', String(DEFAULT_CLAIMABLES_LIMIT))
    .option('--json', 'Output balances as JSON')
    .action(async (publicKey: string, options: ClaimablesListOptions, command: Command) => {
      try {
        const fromCli = command.getOptionValueSource('network') === 'cli';
        const { networkName, horizonUrl } = resolveTarget(options, fromCli, readConfigImpl);
        const resolvedKey = validatePublicKey(publicKey, 'claimant');
        const sponsor = options.sponsor ? validatePublicKey(options.sponsor, 'sponsor') : undefined;
        const limit = parseClaimablesLimit(options.limit);
        validateEndpointUrl(horizonUrl, { allowHttpLocalhost: options.allowHttp === true });

        const records = await fetchClaimableBalances({
          horizonUrl,
          publicKey: resolvedKey,
          sponsor,
          asset: options.asset,
          limit,
          allowHttp: options.allowHttp === true,
          createServer: deps.createServer,
        });
        let views = buildClaimableViews(records, resolvedKey);
        if (options.claimableOnly) views = views.filter((view) => view.claimable);

        if (options.json) {
          console.log(JSON.stringify(views));
        } else {
          if (views.length > 0) {
            console.log(`Claimable balances for ${resolvedKey} on ${networkName}\n`);
          }
          console.log(renderClaimablesTable(views));
        }
      } catch (error: unknown) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        if (options.json) {
          errorSafe(JSON.stringify(sanitizeError({ error: message, hint: getErrorHints(error) })));
        } else {
          errorSafe('Error fetching claimable balances:', message);
          printErrorHints(error);
        }
        handleCommandError(error);
      }
    });
}

export function createClaimablesCommand(deps: ClaimablesDeps = {}): Command {
  return new Command('claimables')
    .description('List and evaluate Stellar claimable balances')
    .addCommand(createClaimableListCommand(deps));
}

export const claimablesCommand = createClaimablesCommand();
export const listClaimablesCommand = claimablesCommand.commands[0];
