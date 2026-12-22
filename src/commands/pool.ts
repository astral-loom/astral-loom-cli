import { Command } from 'commander';
import {
  Asset,
  Horizon,
  LiquidityPoolFeeV18,
  NotFoundError,
  StrKey,
  getLiquidityPoolId,
} from '@stellar/stellar-sdk';
import Table from 'cli-table3';
import { readConfig } from './config.js';
import { resolveNetwork } from '../network.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';
import { withSpinner } from '../ui/spinner.js';
import { formatAssetDisplay, parseCliAsset } from '../utils/asset.js';
import { formatStroopsToAmount, parseAmountToStroops } from '../utils/amount.js';

export const POOL_ID_PATTERN = /^[0-9a-f]{64}$/i;

export interface PoolReserve {
  /** Horizon's canonical asset string: `native` or `CODE:ISSUER`. */
  asset: string;
  amount: string;
}

export interface ClaimableAmount {
  asset: string;
  amount: string;
}

export interface ShareValuation {
  shares: string;
  /** Share of the pool as a percentage with 4 decimals. */
  poolSharePercent: string;
  claimable: ClaimableAmount[];
}

/**
 * Derive the constant-product pool ID for two assets. The protocol requires the
 * pair in lexicographic order, so the arguments may be given either way round.
 */
export function poolIdForPair(first: Asset, second: Asset): string {
  if (first.equals(second)) {
    throw new Error('Pool assets must differ.');
  }
  const [assetA, assetB] = Asset.compare(first, second) < 0 ? [first, second] : [second, first];
  const id = getLiquidityPoolId('constant_product', { assetA, assetB, fee: LiquidityPoolFeeV18 });
  return Buffer.from(id).toString('hex');
}

export function resolvePoolId(poolId: string | undefined, pair: string[] | undefined): string {
  if (poolId !== undefined && pair !== undefined) {
    throw new Error('Pass either a <poolId> or --pair <assetA> <assetB>, not both.');
  }
  if (pair !== undefined) {
    if (pair.length !== 2) {
      throw new Error(`--pair expects exactly two assets, got ${pair.length}.`);
    }
    return poolIdForPair(parseCliAsset(pair[0]), parseCliAsset(pair[1]));
  }
  if (poolId === undefined) {
    throw new Error('Pass a <poolId> or --pair <assetA> <assetB>.');
  }
  if (!POOL_ID_PATTERN.test(poolId)) {
    throw new Error(`Invalid pool ID "${poolId}". Expected 64 hexadecimal characters.`);
  }
  return poolId.toLowerCase();
}

function ratio(numerator: bigint, denominator: bigint, decimals: number): string {
  const scale = 10n ** BigInt(decimals);
  const scaled = (numerator * scale * 2n + denominator) / (denominator * 2n);
  return `${scaled / scale}.${(scaled % scale).toString().padStart(decimals, '0')}`;
}

/** Spot price of each reserve asset in units of the other, or `null` when a reserve is empty. */
export function spotPrices(
  reserves: readonly PoolReserve[],
): { aPerB: string; bPerA: string } | null {
  const a = parseAmountToStroops(reserves[0].amount);
  const b = parseAmountToStroops(reserves[1].amount);
  if (a === 0n || b === 0n) return null;
  return { aPerB: ratio(a, b, 7), bPerA: ratio(b, a, 7) };
}

/**
 * Underlying amounts an LP share balance can withdraw: `reserve * shares /
 * totalShares` per asset, rounded down as the protocol does, in stroops.
 */
export function valueShares(
  reserves: readonly PoolReserve[],
  totalShares: string,
  shares: string,
): ShareValuation {
  const held = parseAmountToStroops(shares);
  const total = parseAmountToStroops(totalShares);
  if (held <= 0n) {
    throw new Error(`Invalid share amount "${shares}". Expected a positive amount.`);
  }
  if (total === 0n) {
    throw new Error('The pool has no shares outstanding.');
  }
  if (held > total) {
    throw new Error(`Share amount ${shares} exceeds the pool's total shares (${totalShares}).`);
  }
  return {
    shares: formatStroopsToAmount(held, { fixed: true }),
    poolSharePercent: ratio(held * 100n, total, 4),
    claimable: reserves.map((reserve) => ({
      asset: reserve.asset,
      amount: formatStroopsToAmount((parseAmountToStroops(reserve.amount) * held) / total, {
        fixed: true,
      }),
    })),
  };
}

export function displayPoolAsset(asset: string, fullIssuer = false): string {
  if (asset === 'native') return 'XLM';
  const [code, issuer] = asset.split(':');
  return formatAssetDisplay(new Asset(code, issuer), { fullIssuer });
}

function isNotFound(error: unknown): boolean {
  if (error instanceof NotFoundError) return true;
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  return status === 404;
}

interface InspectOptions {
  pair?: string[];
  shares?: string;
  account?: string;
  network: string;
  json?: boolean;
}

export const poolCommand = new Command('pool').description('Inspect Stellar AMM liquidity pools');

poolCommand
  .command('inspect')
  .description(
    'Show reserves, total shares, trustlines, fee, and spot price for a liquidity pool, and value an LP share balance',
  )
  .argument('[poolId]', '64-character hex liquidity pool ID')
  .option('--pair <assets...>', 'Resolve the pool from two assets (XLM, native, or CODE:ISSUER)')
  .option('--shares <amount>', 'LP share amount to convert into underlying reserve amounts')
  .option('--account <publicKey>', "Value this account's LP share balance in the pool")
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--json', 'Output result as JSON, with error hints under a hint field')
  .action(async (poolIdArg: string | undefined, options: InspectOptions, command: Command) => {
    try {
      if (options.shares !== undefined && options.account !== undefined) {
        throw new Error('Use either --shares or --account, not both.');
      }
      if (options.account !== undefined && !StrKey.isValidEd25519PublicKey(options.account)) {
        throw new Error(`Invalid Stellar public key: "${options.account}"`);
      }
      const poolId = resolvePoolId(poolIdArg, options.pair);

      const isCliOption = command.getOptionValueSource('network') === 'cli';
      const targetNetwork = isCliOption
        ? options.network
        : readConfig().network || options.network || 'testnet';
      const netConfig = resolveNetwork(targetNetwork);
      const server = new Horizon.Server(netConfig.horizonUrl);

      const pool = await withSpinner(
        `Fetching liquidity pool on ${netConfig.name}...`,
        () => server.liquidityPools().liquidityPoolId(poolId).call(),
        { json: options.json },
      ).catch((error: unknown) => {
        if (isNotFound(error)) {
          throw new Error(`Liquidity pool ${poolId} not found on ${netConfig.name}.`);
        }
        throw error;
      });

      let shares = options.shares;
      if (options.account !== undefined) {
        const accountId = options.account;
        const account = await withSpinner(
          `Fetching LP share balance for ${accountId}...`,
          () => server.accounts().accountId(accountId).call(),
          { json: options.json },
        );
        const holding = account.balances.find(
          (balance) =>
            balance.asset_type === 'liquidity_pool_shares' &&
            'liquidity_pool_id' in balance &&
            balance.liquidity_pool_id === pool.id,
        );
        if (!holding) {
          throw new Error(`Account ${accountId} holds no shares in pool ${pool.id}.`);
        }
        shares = holding.balance;
      }

      const reserves: PoolReserve[] = pool.reserves.map((r) => ({
        asset: r.asset,
        amount: r.amount,
      }));
      const spot = spotPrices(reserves);
      const valuation =
        shares === undefined ? null : valueShares(reserves, pool.total_shares, shares);

      if (options.json) {
        console.log(
          JSON.stringify({
            network: netConfig.name,
            poolId: pool.id,
            type: pool.type,
            feeBps: pool.fee_bp,
            totalShares: pool.total_shares,
            totalTrustlines: pool.total_trustlines,
            reserves,
            spotPrice: spot,
            ...(options.account !== undefined ? { account: options.account } : {}),
            valuation,
          }),
        );
        return;
      }

      const [assetA, assetB] = reserves.map((r) => displayPoolAsset(r.asset));
      console.log(`Liquidity pool ${pool.id} on ${netConfig.name}\n`);
      const table = new Table({ head: ['Asset', 'Reserve'], style: { head: ['cyan'] } });
      for (const reserve of reserves) {
        table.push([displayPoolAsset(reserve.asset, true), reserve.amount]);
      }
      console.log(table.toString());
      console.log(`Total shares:      ${pool.total_shares}`);
      console.log(`Total trustlines:  ${pool.total_trustlines}`);
      console.log(`Fee:               ${pool.fee_bp} bps`);
      if (spot) {
        console.log(`Spot price:        1 ${assetA} = ${spot.bPerA} ${assetB}`);
        console.log(`                   1 ${assetB} = ${spot.aPerB} ${assetA}`);
      } else {
        console.log('Spot price:        - (pool has an empty reserve)');
      }

      if (valuation) {
        console.log(
          `\nValue of ${valuation.shares} shares (${valuation.poolSharePercent}% of the pool):`,
        );
        const claimTable = new Table({ head: ['Asset', 'Claimable'], style: { head: ['cyan'] } });
        for (const claim of valuation.claimable) {
          claimTable.push([displayPoolAsset(claim.asset, true), claim.amount]);
        }
        console.log(claimTable.toString());
      }
    } catch (error: unknown) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      if (options.json) {
        errorSafe(JSON.stringify(sanitizeError({ error: message, hint: getErrorHints(error) })));
      } else {
        errorSafe('Error inspecting liquidity pool:', message);
        printErrorHints(error);
      }
      process.exitCode = 1;
    }
  });
