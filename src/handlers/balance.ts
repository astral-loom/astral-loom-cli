import type { Command } from 'commander';
import { Horizon, StrKey } from '@stellar/stellar-sdk';
import { readConfig } from '../commands/config.js';
import { resolveAddressOrAlias } from '../config/aliases.js';
import { resolveNetwork } from '../network.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { withSpinner } from '../ui/spinner.js';
import { renderTable } from '../ui/table.js';

function truncateIssuer(issuer: string): string {
  if (issuer.length <= 12) return issuer;
  return `${issuer.slice(0, 4)}...${issuer.slice(-4)}`;
}

export async function runBalance(
  publicKey: string,
  options: { network: string; json?: boolean },
  command: Command,
): Promise<void> {
  try {
    const isCliOption = command.getOptionValueSource('network') === 'cli';
    const targetNetwork = isCliOption
      ? options.network
      : readConfig().network || options.network || 'testnet';
    const netConfig = resolveNetwork(targetNetwork);

    const resolvedKey = resolveAddressOrAlias(publicKey, netConfig.name);
    if (!StrKey.isValidEd25519PublicKey(resolvedKey)) {
      const message = `Invalid Stellar public key: "${resolvedKey}"`;
      if (options.json) {
        console.error(JSON.stringify({ error: message, hint: [] }));
      } else {
        console.error(message);
      }
      process.exitCode = 1;
      return;
    }

    const server = new Horizon.Server(netConfig.horizonUrl);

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

    const rows: string[][] = [];

    account.balances.forEach((balance) => {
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

      rows.push([assetCode, issuer, balance.balance, limit]);
    });

    console.log(renderTable(['Asset', 'Issuer', 'Balance', 'Limit'], rows));
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (options.json) {
      console.error(JSON.stringify({ error: message, hint: getErrorHints(error) }));
    } else {
      console.error('Error fetching balance:', message);
      printErrorHints(error);
    }
    process.exitCode = 1;
  }
}
