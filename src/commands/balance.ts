import { Command } from 'commander';
import { StrKey } from '@stellar/stellar-sdk';
import Table from 'cli-table3';
import { readConfig } from './config.js';
import { createHorizonServer, resolveNetwork } from '../network.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';
import { withSpinner } from '../ui/spinner.js';
import { getTableStyle, logger } from '../logger.js';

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
        const targetNetwork = isCliOption
          ? options.network
          : readConfig().network || options.network || 'testnet';
        const netConfig = resolveNetwork(targetNetwork);

        const server = createHorizonServer(netConfig);

        if (!options.json) {
          logger.info(`Querying ${netConfig.name} for account: ${publicKey}\n`);
        }

        const account = await withSpinner(
          `Fetching balances on ${netConfig.name}...`,
          () => server.accounts().accountId(publicKey).call(),
          { json: options.json },
        );

        if (options.json) {
          logger.data(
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
          style: getTableStyle(),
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

        logger.data(table.toString());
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
