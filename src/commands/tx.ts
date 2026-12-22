import { Command } from 'commander';
import { readFile, writeFile } from 'node:fs/promises';
import {
  Account,
  Asset,
  Keypair,
  Memo,
  Operation,
  StrKey,
  TransactionBuilder,
  getLiquidityPoolId,
  xdr,
  type Transaction,
  type FeeBumpTransaction,
} from '@stellar/stellar-sdk';
import Table from 'cli-table3';
import { resolveNetwork, createHorizonServer } from '../network.js';
import { readConfig } from './config.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe, logSafe } from '../utils/logger.js';
import { withSpinner } from '../ui/spinner.js';
import { parseCliAsset, formatAssetDisplay } from '../utils/asset.js';
import { getErrorHints } from '../errors/hints.js';

type ParsedTx = Transaction | FeeBumpTransaction;

function resolveTargetNetwork(options: { network: string }, command: Command): string {
  const savedConfig = readConfig();
  const isCli = command.getOptionValueSource('network') === 'cli';
  return isCli ? options.network : savedConfig.network || options.network || 'testnet';
}

function outputXdr(
  xdrString: string,
  json: boolean | undefined,
  extra: Record<string, unknown> = {},
): void {
  if (json) {
    console.log(
      JSON.stringify(
        { xdr: xdrString, transactionXdr: xdrString, unsignedXdr: xdrString, ...extra },
        null,
        2,
      ),
    );
  } else {
    console.log(xdrString);
  }
}

function reportError(error: unknown, json?: boolean): void {
  const message = redactSecrets(error instanceof Error ? error.message : String(error));
  if (json) {
    errorSafe(JSON.stringify({ error: message, hint: getErrorHints(error) }));
  } else {
    errorSafe('Error:', message);
  }
  process.exitCode = 1;
}

function txHashHex(tx: ParsedTx): string {
  return Buffer.from(tx.hash()).toString('hex');
}

function getSignatures(tx: ParsedTx): xdr.DecoratedSignature[] {
  return (tx as { signatures?: xdr.DecoratedSignature[] }).signatures ?? [];
}

function isFeeBump(tx: ParsedTx): boolean {
  return tx.constructor?.name === 'FeeBumpTransaction';
}

function assetFromString(input: string): Asset {
  return parseCliAsset(input);
}

export const txCommand = new Command('tx').description('Build and inspect Stellar transactions');

// ---------------- preflight ----------------
txCommand
  .command('preflight')
  .description('Validate a classic transaction envelope before submission')
  .argument('<xdrString>', 'Base64 encoded transaction XDR')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--json', 'Output result as JSON')
  .action(
    async (xdrString: string, options: { network: string; json?: boolean }, command: Command) => {
      const checks: { check: string; passed: boolean; detail: string }[] = [];
      let allPassed = true;
      const fail = (check: string, detail: string) => {
        checks.push({ check, passed: false, detail });
        allPassed = false;
      };
      const pass = (check: string, detail: string) => {
        checks.push({ check, passed: true, detail });
      };
      try {
        const netConfig = resolveNetwork(resolveTargetNetwork(options, command));
        const server = createHorizonServer(netConfig);
        const tx = TransactionBuilder.fromXDR(
          xdrString.trim(),
          netConfig.networkPassphrase,
        ) as ParsedTx;
        const inner = isFeeBump(tx)
          ? (tx as FeeBumpTransaction).innerTransaction
          : (tx as Transaction);
        const source = inner.source;
        const sequence = inner.sequence;
        const fee = tx.fee;
        const timeBounds = inner.timeBounds;
        type Acct = {
          sequence?: string;
          balances?: Array<{
            asset_type?: string;
            asset_code?: string;
            asset_issuer?: string;
            balance?: string;
          }>;
          subentry_count?: number;
          num_sponsoring?: number;
        };
        let account: Acct | null = null;
        try {
          account = (await withSpinner(
            'Fetching source account...',
            () => server.accounts().accountId(source).call(),
            { json: options.json },
          )) as Acct;
          pass('source account exists', source);
        } catch {
          account = null;
          fail('source account exists', `Account ${source} not found`);
        }
        if (account) {
          const expected = String(BigInt(account.sequence ?? '0') + 1n);
          if (String(sequence) === expected)
            pass('sequence number', `tx.seq=${sequence} == account.seq+1`);
          else fail('sequence number', `tx.seq=${sequence}, expected ${expected} (tx_bad_seq)`);
        } else {
          fail('sequence number', 'source account missing');
        }
        const now = Math.floor(Date.now() / 1000);
        if (timeBounds) {
          const minTime = Number(timeBounds.minTime ?? 0);
          const maxTime = Number(timeBounds.maxTime ?? 0);
          if (minTime > 0 && now < minTime)
            fail('timebounds', `not yet valid (minTime ${minTime}, now ${now})`);
          else if (maxTime > 0 && now > maxTime)
            fail('timebounds', `expired (maxTime ${maxTime}, now ${now})`);
          else pass('timebounds', `valid (min ${minTime}, max ${maxTime})`);
        } else {
          pass('timebounds', 'none set');
        }
        const paymentOps = inner.operations.filter(
          (op: { type?: string }) => op.type === 'payment',
        );
        let nativeOutgoing = 0;
        for (const op of paymentOps as Array<{ asset?: Asset; amount?: string }>) {
          if (op.asset && op.asset.isNative()) nativeOutgoing += parseFloat(op.amount ?? '0');
        }
        const destinations = new Set(
          (paymentOps as Array<{ destination?: string }>)
            .map((op) => op.destination)
            .filter(Boolean) as string[],
        );
        for (const dest of destinations) {
          type DAcct = {
            balances?: Array<{ asset_type?: string; asset_code?: string; asset_issuer?: string }>;
          };
          let destAccount: DAcct | null = null;
          try {
            destAccount = (await server.accounts().accountId(dest).call()) as DAcct;
            pass('destination exists', dest);
          } catch {
            destAccount = null;
            fail('destination exists', `Destination ${dest} not funded`);
          }
          if (destAccount) {
            for (const op of paymentOps as Array<{ destination?: string; asset?: Asset }>) {
              if (op.destination !== dest || !op.asset || op.asset.isNative()) continue;
              const hasTrustline = (destAccount.balances ?? []).some(
                (b) =>
                  b.asset_code === op.asset!.getCode() && b.asset_issuer === op.asset!.getIssuer(),
              );
              if (hasTrustline)
                pass('destination trustline', `${dest} has ${formatAssetDisplay(op.asset)}`);
              else
                fail(
                  'destination trustline',
                  `Missing trustline for ${formatAssetDisplay(op.asset)} on ${dest}`,
                );
            }
          }
        }
        if (account) {
          const nativeBalance = parseFloat(
            (account.balances ?? []).find((b) => b.asset_type === 'native')?.balance ?? '0',
          );
          const feeXlm = parseFloat(fee) / 10000000;
          const required = nativeOutgoing + feeXlm + 1.0;
          if (nativeBalance >= required)
            pass('XLM balance sufficient', `${nativeBalance} >= ${required.toFixed(7)}`);
          else
            fail(
              'XLM balance sufficient',
              `balance ${nativeBalance} < required ${required.toFixed(7)} (fee+reserve+payment)`,
            );
        } else {
          fail('XLM balance sufficient', 'source account missing');
        }
        if (options.json) {
          console.log(JSON.stringify({ passed: allPassed, checks }, null, 2));
        } else {
          const table = new Table({
            head: ['Check', 'Status', 'Detail'],
            style: { head: ['cyan'] },
          });
          for (const c of checks) table.push([c.check, c.passed ? 'PASS' : 'FAIL', c.detail]);
          console.log(table.toString());
          console.log(allPassed ? 'All preflight checks passed.' : 'Preflight checks failed.');
        }
        if (!allPassed) process.exitCode = 1;
      } catch (error: unknown) {
        reportError(error, options.json);
      }
    },
  );

// ---------------- offer ----------------
const offerCommand = txCommand.command('offer').description('Manage classic Stellar DEX offers');

offerCommand
  .command('list')
  .description('List open offers for an account')
  .argument('<publicKey>', 'Account public key')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--json', 'Output as JSON')
  .action(
    async (publicKey: string, options: { network: string; json?: boolean }, command: Command) => {
      try {
        if (!StrKey.isValidEd25519PublicKey(publicKey)) {
          const msg = redactSecrets(`Invalid Stellar public key: "${publicKey}"`);
          if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
          else errorSafe(msg);
          process.exitCode = 1;
          return;
        }
        const netConfig = resolveNetwork(resolveTargetNetwork(options, command));
        const server = createHorizonServer(netConfig);
        const res: unknown = await withSpinner(
          'Fetching offers...',
          () => server.offers().forAccount(publicKey).call(),
          { json: options.json },
        );
        const records = Array.isArray(res)
          ? res
          : ((res as { records?: unknown[] })?.records ?? []);
        const mapped = (records as Array<Record<string, unknown>>).map((o) => ({
          id: o.id,
          selling: o.selling,
          buying: o.buying,
          amount: o.amount,
          price: o.price,
        }));
        if (options.json) {
          console.log(JSON.stringify(mapped, null, 2));
          return;
        }
        const table = new Table({
          head: ['Offer ID', 'Selling', 'Buying', 'Amount', 'Price'],
          style: { head: ['cyan'] },
        });
        for (const o of mapped) {
          const selling = o.selling as { asset_code?: string; asset_type?: string };
          const buying = o.buying as { asset_code?: string; asset_type?: string };
          table.push([
            String(o.id),
            selling?.asset_type === 'native' ? 'XLM' : String(selling?.asset_code),
            buying?.asset_type === 'native' ? 'XLM' : String(buying?.asset_code),
            String(o.amount),
            String(o.price),
          ]);
        }
        console.log(table.toString());
        if (mapped.length === 0) console.log('No open offers.');
      } catch (error: unknown) {
        reportError(error, options.json);
      }
    },
  );

interface OfferBuildOptions {
  network: string;
  source?: string;
  selling?: string;
  sell?: string;
  sellingAsset?: string;
  buying?: string;
  buy?: string;
  buyingAsset?: string;
  amount?: string;
  sellAmount?: string;
  buyAmount?: string;
  price?: string;
  offerId?: string;
  offer_id?: string;
  fee?: string;
  timeout?: string;
  memo?: string;
  json?: boolean;
}

function resolveOfferAssets(opts: OfferBuildOptions): { selling: Asset; buying: Asset } {
  const sellingInput = opts.selling ?? opts.sell ?? opts.sellingAsset;
  const buyingInput = opts.buying ?? opts.buy ?? opts.buyingAsset;
  if (!sellingInput || !buyingInput) throw new Error('--selling and --buying are required.');
  const selling = assetFromString(sellingInput);
  const buying = assetFromString(buyingInput);
  if (selling.getCode() === buying.getCode() && selling.getIssuer() === buying.getIssuer()) {
    throw new Error('Selling and buying assets must be different.');
  }
  return { selling, buying };
}

function parseOfferId(opts: OfferBuildOptions): number {
  const raw = opts.offerId ?? opts.offer_id ?? '0';
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error('offerId must be a non-negative number.');
  return n;
}

function buildOfferTx(
  source: string,
  sequence: string,
  netConfig: ReturnType<typeof resolveNetwork>,
  operation: xdr.Operation,
  fee: string,
  timeout: string,
  memo?: string,
): string {
  const tx = new TransactionBuilder(new Account(source, sequence), {
    fee,
    networkPassphrase: netConfig.networkPassphrase,
  })
    .addOperation(operation)
    .setTimeout(parseInt(timeout, 10) || 30);
  if (memo) tx.addMemo(Memo.text(memo));
  const built = tx.build();
  return built.toEnvelope().toXDR('base64');
}

offerCommand
  .command('sell')
  .description('Build a manageSellOffer transaction')
  .argument('[sourcePublicKey]', 'Source account public key')
  .option('--source <publicKey>', 'Source account public key')
  .option('--selling <asset>', 'Asset to sell')
  .option('--sell <asset>', 'Asset to sell (alias)')
  .option('--buying <asset>', 'Asset to buy')
  .option('--buy <asset>', 'Asset to buy (alias)')
  .option('--amount <amount>', 'Amount to sell')
  .option('--sell-amount <amount>', 'Amount to sell (alias)')
  .option('--price <price>', 'Price of 1 selling in buying')
  .option('--offer-id <id>', 'Offer ID (0 creates new)')
  .option('--offerId <id>', 'Offer ID (alias)')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--fee <stroops>', 'Transaction fee in stroops', '100')
  .option('--timeout <seconds>', 'Transaction timeout in seconds', '30')
  .option('--memo <text>', 'Attach a text memo')
  .option('--json', 'Output result as JSON')
  .action(async (sourceArg: string | undefined, options: OfferBuildOptions, command: Command) => {
    try {
      const source = options.source ?? sourceArg;
      if (!source || !StrKey.isValidEd25519PublicKey(source)) {
        const msg = 'A valid source public key is required (--source or positional).';
        if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
        else errorSafe(msg);
        process.exitCode = 1;
        return;
      }
      const netConfig = resolveNetwork(resolveTargetNetwork(options, command));
      const server = createHorizonServer(netConfig);
      const account = (await withSpinner(
        'Fetching source account...',
        () => server.accounts().accountId(source).call(),
        { json: options.json },
      )) as { sequence?: string };
      if (!account) throw new Error('Source account not found.');
      const { selling, buying } = resolveOfferAssets(options);
      const amount = options.amount ?? options.sellAmount;
      if (amount === undefined) throw new Error('--amount is required.');
      const price = options.price;
      if (!price || parseFloat(price) <= 0) throw new Error('Price must be a positive number.');
      const offerId = parseOfferId(options);
      const op = Operation.manageSellOffer({ selling, buying, amount, price, offerId });
      const xdrStr = buildOfferTx(
        source,
        String(account.sequence),
        netConfig,
        op,
        options.fee ?? '100',
        options.timeout ?? '30',
        options.memo,
      );
      outputXdr(xdrStr, options.json, { source, network: netConfig.name, offerId });
    } catch (error: unknown) {
      reportError(error, options.json);
    }
  });

offerCommand
  .command('buy')
  .description('Build a manageBuyOffer transaction')
  .argument('[sourcePublicKey]', 'Source account public key')
  .option('--source <publicKey>', 'Source account public key')
  .option('--selling <asset>', 'Asset to sell')
  .option('--sell <asset>', 'Asset to sell (alias)')
  .option('--buying <asset>', 'Asset to buy')
  .option('--buy <asset>', 'Asset to buy (alias)')
  .option('--amount <amount>', 'Amount to buy')
  .option('--buy-amount <amount>', 'Amount to buy (alias)')
  .option('--price <price>', 'Price of 1 buying in selling')
  .option('--offer-id <id>', 'Offer ID (0 creates new)')
  .option('--offerId <id>', 'Offer ID (alias)')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--fee <stroops>', 'Transaction fee in stroops', '100')
  .option('--timeout <seconds>', 'Transaction timeout in seconds', '30')
  .option('--memo <text>', 'Attach a text memo')
  .option('--json', 'Output result as JSON')
  .action(async (sourceArg: string | undefined, options: OfferBuildOptions, command: Command) => {
    try {
      const source = options.source ?? sourceArg;
      if (!source || !StrKey.isValidEd25519PublicKey(source)) {
        const msg = 'A valid source public key is required (--source or positional).';
        if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
        else errorSafe(msg);
        process.exitCode = 1;
        return;
      }
      const netConfig = resolveNetwork(resolveTargetNetwork(options, command));
      const server = createHorizonServer(netConfig);
      const account = (await withSpinner(
        'Fetching source account...',
        () => server.accounts().accountId(source).call(),
        { json: options.json },
      )) as { sequence?: string };
      if (!account) throw new Error('Source account not found.');
      const { selling, buying } = resolveOfferAssets(options);
      const buyAmount = options.buyAmount ?? options.amount;
      if (buyAmount === undefined) throw new Error('--amount (buy amount) is required.');
      if (parseFloat(buyAmount) < 0) throw new Error('Amount must be non-negative.');
      const price = options.price;
      if (!price || parseFloat(price) <= 0) throw new Error('Price must be a positive number.');
      const offerId = parseOfferId(options);
      const op = Operation.manageBuyOffer({ selling, buying, buyAmount, price, offerId });
      const xdrStr = buildOfferTx(
        source,
        String(account.sequence),
        netConfig,
        op,
        options.fee ?? '100',
        options.timeout ?? '30',
        options.memo,
      );
      outputXdr(xdrStr, options.json, { source, network: netConfig.name, offerId });
    } catch (error: unknown) {
      reportError(error, options.json);
    }
  });

offerCommand
  .command('cancel')
  .description('Cancel an existing offer')
  .argument('<offerId>', 'Offer ID to cancel')
  .argument('[sourcePublicKey]', 'Source account public key')
  .option('--source <publicKey>', 'Source account public key')
  .option('--selling <asset>', 'Asset being sold in the offer')
  .option('--sell <asset>', 'Asset being sold (alias)')
  .option('--buying <asset>', 'Asset being bought in the offer')
  .option('--buy <asset>', 'Asset being bought (alias)')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--fee <stroops>', 'Transaction fee in stroops', '100')
  .option('--timeout <seconds>', 'Transaction timeout in seconds', '30')
  .option('--memo <text>', 'Attach a text memo')
  .option('--json', 'Output result as JSON')
  .action(
    async (
      offerIdArg: string,
      sourceArg: string | undefined,
      options: OfferBuildOptions,
      command: Command,
    ) => {
      try {
        const source = options.source ?? sourceArg;
        if (!source || !StrKey.isValidEd25519PublicKey(source)) {
          const msg = 'A valid source public key is required (--source or positional).';
          if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
          else errorSafe(msg);
          process.exitCode = 1;
          return;
        }
        const netConfig = resolveNetwork(resolveTargetNetwork(options, command));
        const server = createHorizonServer(netConfig);
        const account = (await withSpinner(
          'Fetching source account...',
          () => server.accounts().accountId(source).call(),
          { json: options.json },
        )) as { sequence?: string };
        if (!account) throw new Error('Source account not found.');
        let selling: Asset;
        let buying: Asset;
        if (options.selling || options.sell || options.buying || options.buy) {
          const a = resolveOfferAssets(options);
          selling = a.selling;
          buying = a.buying;
        } else {
          const res: unknown = await server.offers().forAccount(source).call();
          const records = Array.isArray(res)
            ? res
            : ((res as { records?: unknown[] })?.records ?? []);
          const offer = (records as Array<Record<string, unknown>>).find(
            (o) => String(o.id) === String(offerIdArg),
          );
          if (!offer) throw new Error(`Offer ${offerIdArg} not found for account.`);
          const s = offer.selling as {
            asset_type?: string;
            asset_code?: string;
            asset_issuer?: string;
          };
          const b = offer.buying as {
            asset_type?: string;
            asset_code?: string;
            asset_issuer?: string;
          };
          selling =
            s.asset_type === 'native' ? Asset.native() : new Asset(s.asset_code!, s.asset_issuer!);
          buying =
            b.asset_type === 'native' ? Asset.native() : new Asset(b.asset_code!, b.asset_issuer!);
        }
        const op = Operation.manageSellOffer({
          selling,
          buying,
          amount: '0',
          price: '1',
          offerId: Number(offerIdArg),
        });
        const xdrStr = buildOfferTx(
          source,
          String(account.sequence),
          netConfig,
          op,
          options.fee ?? '100',
          options.timeout ?? '30',
          options.memo,
        );
        outputXdr(xdrStr, options.json, { source, network: netConfig.name, offerId: offerIdArg });
      } catch (error: unknown) {
        reportError(error, options.json);
      }
    },
  );

// ---------------- pool-deposit / pool-withdraw ----------------
interface PoolOptions {
  network: string;
  source?: string;
  assetA?: string;
  assetB?: string;
  asset_a?: string;
  asset_b?: string;
  maxA?: string;
  maxB?: string;
  max_a?: string;
  max_b?: string;
  shares?: string;
  minA?: string;
  minB?: string;
  min_a?: string;
  min_b?: string;
  minPrice?: string;
  maxPrice?: string;
  min_price?: string;
  max_price?: string;
  priceToleranceBps?: string;
  price_tolerance_bps?: string;
  fee?: string;
  timeout?: string;
  memo?: string;
  json?: boolean;
}

function resolvePoolAssets(opts: PoolOptions): { assetA: Asset; assetB: Asset } {
  const aInput = opts.assetA ?? opts.asset_a;
  const bInput = opts.assetB ?? opts.asset_b;
  if (!aInput || !bInput) throw new Error('--asset-a and --asset-b are required.');
  const a = assetFromString(aInput);
  const b = assetFromString(bInput);
  if (a.getCode() === b.getCode() && a.getIssuer() === b.getIssuer()) {
    throw new Error('Assets must be different.');
  }
  const sorted = [a, b].sort((x, y) => Asset.compare(x, y));
  return { assetA: sorted[0], assetB: sorted[1] };
}

async function fetchPoolReserves(server: ReturnType<typeof createHorizonServer>, poolId: string) {
  try {
    const rec = await (
      server.liquidityPools() as {
        liquidityPoolId: (id: string) => { call: () => Promise<unknown> };
      }
    )
      .liquidityPoolId(poolId)
      .call();
    return rec as { reserves?: Array<{ asset: string; amount: string }>; total_shares?: string };
  } catch {
    return undefined;
  }
}

function computePriceBounds(
  reserves: Array<{ asset: string; amount: string }> | undefined,
  assetA: Asset,
  assetB: Asset,
  bps: number,
) {
  let amountA = 0;
  let amountB = 0;
  for (const r of reserves ?? []) {
    const isA =
      r.asset === 'native'
        ? assetA.isNative()
        : r.asset === `${assetA.getCode()}:${assetA.getIssuer()}`;
    if (isA) amountA = parseFloat(r.amount);
    else amountB = parseFloat(r.amount);
  }
  if (amountA <= 0 || amountB <= 0) {
    return { minPrice: 0.5, maxPrice: 2.0 };
  }
  const base = amountB / amountA;
  const factor = bps / 10000;
  return { minPrice: base * (1 - factor), maxPrice: base * (1 + factor) };
}

function runPoolCommand(type: 'deposit' | 'withdraw') {
  return async (sourceArg: string | undefined, options: PoolOptions, command: Command) => {
    try {
      const source = options.source ?? sourceArg;
      if (!source || !StrKey.isValidEd25519PublicKey(source)) {
        const msg = 'A valid source public key is required (--source or positional).';
        if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
        else errorSafe(msg);
        process.exitCode = 1;
        return;
      }
      const netConfig = resolveNetwork(resolveTargetNetwork(options, command));
      const server = createHorizonServer(netConfig);
      const account = (await withSpinner(
        'Fetching source account...',
        () => server.accounts().accountId(source).call(),
        { json: options.json },
      )) as { sequence?: string };
      if (!account) throw new Error('Source account not found.');
      const { assetA, assetB } = resolvePoolAssets(options);
      const poolIdBytes = getLiquidityPoolId('constant_product', { assetA, assetB, fee: 30 });
      const poolId = Buffer.from(poolIdBytes).toString('hex');
      if (poolId.length !== 64) throw new Error('Invalid pool id length.');
      const bps =
        parseInt(options.priceToleranceBps ?? options.price_tolerance_bps ?? '100', 10) || 100;
      if (type === 'deposit') {
        const maxA = options.maxA ?? options.max_a;
        const maxB = options.maxB ?? options.max_b;
        if (!maxA || !maxB) throw new Error('--max-a and --max-b are required.');
        const explicitMin = options.minPrice ?? options.min_price;
        const explicitMax = options.maxPrice ?? options.max_price;
        let minP: number;
        let maxP: number;
        if (explicitMin !== undefined && explicitMax !== undefined) {
          minP = parseFloat(explicitMin);
          maxP = parseFloat(explicitMax);
        } else {
          const pool = await fetchPoolReserves(server, poolId);
          const bounds = computePriceBounds(pool?.reserves, assetA, assetB, bps);
          minP = bounds.minPrice;
          maxP = bounds.maxPrice;
        }
        const op = Operation.liquidityPoolDeposit({
          liquidityPoolId: poolId,
          maxAmountA: maxA,
          maxAmountB: maxB,
          minPrice: minP,
          maxPrice: maxP,
        });
        const xdrStr = buildOfferTx(
          source,
          String(account.sequence),
          netConfig,
          op,
          options.fee ?? '100',
          options.timeout ?? '30',
          options.memo,
        );
        outputXdr(xdrStr, options.json, {
          source,
          network: netConfig.name,
          poolId,
          assetA: formatAssetDisplay(assetA),
          assetB: formatAssetDisplay(assetB),
        });
      } else {
        const shares = options.shares;
        if (!shares) throw new Error('--shares is required.');
        const minA = options.minA ?? options.min_a;
        const minB = options.minB ?? options.min_b;
        if (!minA || !minB) throw new Error('--min-a and --min-b are required.');
        const op = Operation.liquidityPoolWithdraw({
          liquidityPoolId: poolId,
          amount: shares,
          minAmountA: minA,
          minAmountB: minB,
        });
        const xdrStr = buildOfferTx(
          source,
          String(account.sequence),
          netConfig,
          op,
          options.fee ?? '100',
          options.timeout ?? '30',
          options.memo,
        );
        outputXdr(xdrStr, options.json, {
          source,
          network: netConfig.name,
          poolId,
          assetA: formatAssetDisplay(assetA),
          assetB: formatAssetDisplay(assetB),
        });
      }
    } catch (error: unknown) {
      reportError(error, options.json);
    }
  };
}

txCommand
  .command('pool-deposit')
  .description('Build a liquidity pool deposit transaction')
  .argument('[sourcePublicKey]', 'Source account public key')
  .option('--source <publicKey>', 'Source account public key')
  .option('--asset-a <asset>', 'First asset')
  .option('--asset-b <asset>', 'Second asset')
  .option('--max-a <amount>', 'Maximum amount of asset A')
  .option('--max-b <amount>', 'Maximum amount of asset B')
  .option('--min-price <price>', 'Minimum price (depositA/depositB)')
  .option('--max-price <price>', 'Maximum price (depositA/depositB)')
  .option('--price-tolerance-bps <bps>', 'Price tolerance in basis points')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--fee <stroops>', 'Transaction fee in stroops', '100')
  .option('--timeout <seconds>', 'Transaction timeout in seconds', '30')
  .option('--memo <text>', 'Attach a text memo')
  .option('--json', 'Output result as JSON')
  .action(runPoolCommand('deposit'));

txCommand
  .command('pool-withdraw')
  .description('Build a liquidity pool withdraw transaction')
  .argument('[sourcePublicKey]', 'Source account public key')
  .option('--source <publicKey>', 'Source account public key')
  .option('--asset-a <asset>', 'First asset')
  .option('--asset-b <asset>', 'Second asset')
  .option('--shares <amount>', 'Amount of pool shares to withdraw')
  .option('--min-a <amount>', 'Minimum amount of asset A')
  .option('--min-b <amount>', 'Minimum amount of asset B')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--fee <stroops>', 'Transaction fee in stroops', '100')
  .option('--timeout <seconds>', 'Transaction timeout in seconds', '30')
  .option('--memo <text>', 'Attach a text memo')
  .option('--json', 'Output result as JSON')
  .action(runPoolCommand('withdraw'));

// ---------------- multisig-collect ----------------
txCommand
  .command('multisig-collect')
  .description('Merge partial signatures into a final envelope')
  .argument('<xdrOrFile...>', 'Base64 XDR or .xdr file paths')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--out <file>', 'Write merged XDR to a file')
  .option('--json', 'Output summary as JSON')
  .option('--verify-thresholds', 'Verify combined signer weight against Horizon thresholds')
  .action(
    async (
      inputs: string[],
      options: { network: string; out?: string; json?: boolean; verifyThresholds?: boolean },
      command: Command,
    ) => {
      try {
        const netConfig = resolveNetwork(resolveTargetNetwork(options, command));
        const passphrase = netConfig.networkPassphrase;
        const xdrs: string[] = [];
        for (const input of inputs) {
          xdrs.push(await readXdrInputSafe(input));
        }
        const txs = xdrs.map((x) => TransactionBuilder.fromXDR(x, passphrase) as ParsedTx);
        const hashes = txs.map(txHashHex);
        const uniqueHashes = new Set(hashes);
        if (uniqueHashes.size > 1) {
          throw new Error('Mismatched transaction hashes across envelopes.');
        }
        const seen = new Set<string>();
        const merged: xdr.DecoratedSignature[] = [];
        for (const tx of txs) {
          for (const sig of getSignatures(tx)) {
            const hintValue = (sig.hint as { value?: Uint8Array }).value ?? new Uint8Array();
            const key = Buffer.from(hintValue).toString('hex');
            if (seen.has(key)) continue;
            seen.add(key);
            merged.push(sig);
          }
        }
        const firstEnv = xdr.TransactionEnvelope.fromXDR(xdrs[0], 'base64');
        let mergedEnvXdr: string;
        if (firstEnv.type === 'envelopeTypeTxFeeBump') {
          mergedEnvXdr = xdr.TransactionEnvelope.envelopeTypeTxFeeBump(
            new xdr.FeeBumpTransactionEnvelope({ tx: firstEnv.feeBump.tx, signatures: merged }),
          ).toXDR('base64');
        } else if (firstEnv.type === 'envelopeTypeTxV0') {
          mergedEnvXdr = xdr.TransactionEnvelope.envelopeTypeTxV0(
            new xdr.TransactionV0Envelope({ tx: firstEnv.v0.tx, signatures: merged }),
          ).toXDR('base64');
        } else {
          mergedEnvXdr = xdr.TransactionEnvelope.envelopeTypeTx(
            new xdr.TransactionV1Envelope({ tx: firstEnv.v1.tx, signatures: merged }),
          ).toXDR('base64');
        }

        let thresholdInfo: Record<string, unknown> | undefined;
        let remainingWeightNeeded = 0;
        if (options.verifyThresholds) {
          const source = (txs[0] as Transaction).source;
          try {
            const server = createHorizonServer(netConfig);
            const acct = (await server.accounts().accountId(source).call()) as {
              thresholds?: {
                low_threshold?: number;
                med_threshold?: number;
                high_threshold?: number;
                master_weight?: number;
              };
              signers?: Array<{ key: string; weight: number; type?: string }>;
            };
            const thresholds = acct.thresholds ?? {};
            const required = Number(thresholds.med_threshold ?? 0);
            const signers = Array.isArray(acct.signers) ? [...acct.signers] : [];
            if (signers.length === 0 && StrKey.isValidEd25519PublicKey(source)) {
              signers.push({ key: source, weight: Number(thresholds.master_weight ?? 0) });
            }
            let collectedWeight = 0;
            for (const sig of merged) {
              const hintValue = (sig.hint as { value?: Uint8Array }).value ?? new Uint8Array();
              const hint = Buffer.from(hintValue);
              const signer = signers.find((s) => {
                try {
                  return Buffer.from(Keypair.fromPublicKey(s.key).signatureHint()).equals(hint);
                } catch {
                  return false;
                }
              });
              if (signer) collectedWeight += Number(signer.weight ?? 0);
            }
            remainingWeightNeeded = Math.max(0, required - collectedWeight);
            thresholdInfo = {
              thresholds,
              collected: merged.length,
              uniqueSignatures: merged.length,
              collectedWeight,
              requiredWeight: required,
              ready: collectedWeight >= required,
              remainingWeightNeeded,
            };
          } catch {
            thresholdInfo = {
              collected: merged.length,
              uniqueSignatures: merged.length,
              collectedWeight: 0,
              requiredWeight: 0,
              ready: false,
              remainingWeightNeeded: 0,
            };
            remainingWeightNeeded = 0;
          }
        }

        const summary = {
          transactionHash: hashes[0],
          signatures: merged.length,
          uniqueSignatures: merged.length,
          remainingWeightNeeded,
          ...(thresholdInfo ?? {}),
        };

        if (options.out) {
          await writeFile(options.out, `${mergedEnvXdr}\n`, 'utf8');
          logSafe(`Merged XDR written to ${options.out}`);
        }
        if (options.json) {
          console.log(
            JSON.stringify(
              { xdr: mergedEnvXdr, transactionXdr: mergedEnvXdr, ...summary },
              null,
              2,
            ),
          );
        } else if (!options.out) {
          console.log(mergedEnvXdr);
          console.log(`Collected ${merged.length} unique signature(s).`);
        }
      } catch (error: unknown) {
        reportError(error, options.json);
      }
    },
  );

async function readXdrInputSafe(input: string): Promise<string> {
  try {
    const text = await readFile(input, 'utf8');
    return text.trim();
  } catch {
    return input.trim();
  }
}
