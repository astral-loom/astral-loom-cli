import { Command } from 'commander';
import { Horizon, StrKey } from '@stellar/stellar-sdk';
import Table from 'cli-table3';
import { readConfig } from './config.js';
import { loadResolvedConfig } from '../config/loader.js';
import { resolveNetwork } from '../network.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';

function truncateIssuer(issuer: string): string {
  if (issuer.length <= 12) return issuer;
  return `${issuer.slice(0, 4)}...${issuer.slice(-4)}`;
}

export const balanceCommand = new Command('balance')
  .description('Check account balances and trustlines')
  .argument('<publicKey>', 'Public key of the account')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--json', 'Output result as JSON, with error hints under a hint field')
  .action(
    async (publicKey: string, options: { network: string; json?: boolean }, command: Command) => {
      try {
        if (!StrKey.isValidEd25519PublicKey(publicKey)) {
          const message = redactSecrets(`Invalid Stellar public key: "${publicKey}"`);
          if (options.json) {
            errorSafe(JSON.stringify({ error: message, hint: [] }));
          } else {
            errorSafe(message);
          }
          process.exitCode = 1;
          return;
        }

        const isCliOption = command.getOptionValueSource('network') === 'cli';
        const resolved = loadResolvedConfig({
          cli: { network: isCliOption ? options.network : undefined },
          globalConfig: readConfig(),
        });
        const targetNetwork = resolved.values.network || options.network || 'testnet';
        const netConfig = resolveNetwork(targetNetwork);
        const horizonUrl =
          resolved.sources.horizonUrl?.source !== 'default'
            ? resolved.values.horizonUrl
            : netConfig.horizonUrl;

        const server = new Horizon.Server(horizonUrl);

        if (!options.json) {
          console.log(`Querying ${netConfig.name} for account: ${publicKey}\n`);
        }

        const account = await server.accounts().accountId(publicKey).call();

        if (options.json) {
          console.log(
            JSON.stringify({
              account: publicKey,
              network: netConfig.name,
              balances: account.balances,
            }),
          );
          return;
        }

        const table = new Table({
          head: ['Asset', 'Issuer', 'Balance', 'Limit'],
          style: { head: ['cyan'] },
        });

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

          table.push([assetCode, issuer, balance.balance, limit]);
        });

        console.log(table.toString());
      } catch (error: unknown) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        if (options.json) {
          errorSafe(JSON.stringify(sanitizeError({ error: message, hint: getErrorHints(error) })));
        } else {
          errorSafe('Error fetching balance:', message);
          printErrorHints(error);
        }
        process.exitCode = 1;
      }
    },
  );
