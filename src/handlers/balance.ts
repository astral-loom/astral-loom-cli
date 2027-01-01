import type { Command } from 'commander';
import { Horizon, NotFoundError, StrKey } from '@stellar/stellar-sdk';
import Table from 'cli-table3';
import { readConfig } from '../commands/config.js';
import { resolveAddressOrAlias } from '../config/aliases.js';
import {
  resolveNetwork,
  VALID_NETWORK_NAMES,
  type CliNetworkName,
  savedEndpoint,
  httpAllowed,
} from '../network.js';
import { createHorizonServer } from '../network-clients.js';
import {
  extractHttpStatus,
  getErrorHints,
  printErrorHints,
  renderErrorHints,
  type ErrorHint,
} from '../errors/hints.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { validateEndpointUrl } from '../security/url-guard.js';
import { CliError, ExitCode, handleCommandError } from '../exit-codes.js';
import { errorSafe } from '../utils/logger.js';
import { withSpinner } from '../ui/spinner.js';
import { renderTable } from '../ui/table.js';

type BalanceLine = Horizon.HorizonApi.BalanceLine;

/** Result of querying one network in `--all-networks` mode. */
export type NetworkBalanceResult =
  | { network: CliNetworkName; status: 'funded'; balances: BalanceLine[] }
  | { network: CliNetworkName; status: 'not_funded' }
  | { network: CliNetworkName; status: 'error'; error: string; hint: ErrorHint[] };

function truncateIssuer(issuer: string): string {
  if (issuer.length <= 12) return issuer;
  return `${issuer.slice(0, 4)}...${issuer.slice(-4)}`;
}

/** Asset, issuer, balance and limit cells for one Horizon balance line. */
function balanceCells(balance: BalanceLine): [string, string, string, string] {
  let assetCode = 'XLM';
  let issuer = 'Native';

  if (balance.asset_type === 'liquidity_pool_shares') {
    assetCode = 'LP Shares';
    const poolId = 'liquidity_pool_id' in balance ? String(balance.liquidity_pool_id) : '';
    issuer = poolId ? truncateIssuer(poolId) : 'Pool';
  } else if (balance.asset_type !== 'native') {
    assetCode = ('asset_code' in balance ? balance.asset_code : undefined) || 'UNKNOWN';
    const rawIssuer = 'asset_issuer' in balance ? balance.asset_issuer : undefined;
    issuer = rawIssuer ? truncateIssuer(rawIssuer) : '-';
  }

  let limit = 'Unlimited';
  if ('limit' in balance && balance.limit) {
    limit = balance.limit;
  }

  return [assetCode, issuer, balance.balance, limit];
}

function isNotFound(error: unknown): boolean {
  return error instanceof NotFoundError || extractHttpStatus(error) === 404;
}

/**
 * Query every preset network concurrently. One network failing or being
 * unfunded never rejects the whole result.
 */
export async function queryAllNetworks(publicKey: string): Promise<NetworkBalanceResult[]> {
  const settled = await Promise.allSettled(
    VALID_NETWORK_NAMES.map(async (name) => {
      const server = createHorizonServer(resolveNetwork(name));
      return server.accounts().accountId(publicKey).call();
    }),
  );

  return settled.map((outcome, index): NetworkBalanceResult => {
    const network = VALID_NETWORK_NAMES[index];
    if (outcome.status === 'fulfilled') {
      return { network, status: 'funded', balances: outcome.value.balances };
    }
    if (isNotFound(outcome.reason)) {
      return { network, status: 'not_funded' };
    }
    const reason: unknown = outcome.reason;
    const message = reason instanceof Error ? reason.message : String(reason);
    const error = redactSecrets(message) || 'Request failed';
    return { network, status: 'error', error, hint: getErrorHints(reason) };
  });
}

function statusLabel(result: NetworkBalanceResult): string {
  if (result.status === 'funded') return 'Funded';
  if (result.status === 'not_funded') return 'Not funded (404)';
  return `Error: ${result.error}`;
}

function renderAllNetworks(results: NetworkBalanceResult[]): string {
  const table = new Table({
    head: ['Network', 'Status', 'Asset', 'Issuer', 'Balance', 'Limit'],
    style: { head: ['cyan'] },
  });

  for (const result of results) {
    if (result.status === 'funded') {
      for (const balance of result.balances) {
        table.push([result.network, statusLabel(result), ...balanceCells(balance)]);
      }
    } else {
      table.push([result.network, statusLabel(result), '-', '-', '-', '-']);
    }
  }

  return table.toString();
}

async function runAllNetworks(publicKey: string, json: boolean | undefined): Promise<void> {
  if (!json) {
    console.log(`Querying ${VALID_NETWORK_NAMES.join(', ')} for account: ${publicKey}\n`);
  }

  const results = await withSpinner(
    'Fetching balances on all networks...',
    () => queryAllNetworks(publicKey),
    { json },
  );

  if (json) {
    console.log(JSON.stringify({ account: publicKey, networks: results }));
  } else {
    console.log(renderAllNetworks(results));
    for (const result of results) {
      if (result.status !== 'error') continue;
      for (const line of renderErrorHints(result.hint)) {
        errorSafe(`${result.network}: ${line}`);
      }
    }
  }

  // Only a total transport/validation failure fails the command: an
  // unfunded (404) network is a valid answer, not an error.
  if (results.every((result) => result.status === 'error')) {
    process.exitCode = 1;
  }
}

export async function runBalance(
  publicKey: string,
  options: {
    network: string;
    allNetworks?: boolean;
    horizonUrl?: string;
    allowHttp?: boolean;
    json?: boolean;
  },
  command: Command,
): Promise<void> {
  try {
    if (options.allNetworks) {
      const resolvedKey = resolveAddressOrAlias(publicKey, 'testnet');
      if (!StrKey.isValidEd25519PublicKey(resolvedKey)) {
        const message = redactSecrets(`Invalid Stellar public key: "${resolvedKey}"`);
        if (options.json) {
          errorSafe(JSON.stringify({ error: message, hint: [] }));
        } else {
          errorSafe(message);
        }
        handleCommandError(new CliError(message, ExitCode.VALIDATION_ERROR));
        return;
      }
      await runAllNetworks(resolvedKey, options.json);
      return;
    }

    const savedConfig = readConfig();
    const isCliOption = command.getOptionValueSource('network') === 'cli';
    const targetNetwork = isCliOption
      ? options.network
      : savedConfig.network || options.network || 'testnet';
    const netConfig = resolveNetwork(targetNetwork);

    const resolvedKey = resolveAddressOrAlias(publicKey, netConfig.name);
    if (!StrKey.isValidEd25519PublicKey(resolvedKey)) {
      const message = redactSecrets(`Invalid Stellar public key: "${resolvedKey}"`);
      if (options.json) {
        errorSafe(JSON.stringify({ error: message, hint: [] }));
      } else {
        errorSafe(message);
      }
      handleCommandError(new CliError(message, ExitCode.VALIDATION_ERROR));
      return;
    }

    const horizonUrl =
      options.horizonUrl ||
      savedEndpoint(savedConfig, netConfig, 'horizonUrl') ||
      netConfig.horizonUrl;
    const allowHttp = httpAllowed(horizonUrl, netConfig, options.allowHttp);
    validateEndpointUrl(horizonUrl, { allowHttpLocalhost: allowHttp });

    const server = createHorizonServer(horizonUrl, {
      allowHttp: allowHttp && horizonUrl.startsWith('http://'),
    });

    if (!options.json) {
      console.log(`Querying ${netConfig.name} for account: ${resolvedKey}\n`);
    }

    const account = await withSpinner(
      `Fetching balances on ${netConfig.name}...`,
      () => server.accounts().accountId(resolvedKey).call(),
      { json: options.json },
    );

    if (options.json) {
      console.log(
        JSON.stringify({
          account: resolvedKey,
          network: netConfig.name,
          balances: account.balances,
        }),
      );
      return;
    }

    const rows: string[][] = account.balances.map((balance) => [...balanceCells(balance)]);
    console.log(renderTable(['Asset', 'Issuer', 'Balance', 'Limit'], rows));
  } catch (error: unknown) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    if (options.json) {
      errorSafe(JSON.stringify(sanitizeError({ error: message, hint: getErrorHints(error) })));
    } else {
      errorSafe('Error fetching balance:', message);
      printErrorHints(error);
    }
    handleCommandError(error);
  }
}
