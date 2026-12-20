import { Command } from 'commander';
import {
  Account,
  Address,
  Contract,
  StrKey,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import Table from 'cli-table3';
import { readConfig } from './config.js';
import { SIMULATION_SOURCE_ACCOUNT, resolveNetwork } from '../network.js';
import { formatAssetDisplay, parseCliAsset } from '../utils/asset.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';

export interface SacTarget {
  contractId: string;
  asset?: string;
}

export interface SacMethodResult {
  ok: boolean;
  value?: unknown;
  error?: string;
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

    if (rpc.Api.isSimulationError(simResult)) {
      return { ok: false, error: simResult.error };
    }

    if (rpc.Api.isSimulationRestore(simResult)) {
      return { ok: false, error: 'RESTORE_REQUIRED' };
    }

    if (rpc.Api.isSimulationSuccess(simResult)) {
      const decoded = simResult.result?.retval ? scValToNative(simResult.result.retval) : null;
      return { ok: true, value: decoded };
    }

    return { ok: false, error: 'Simulation failed or incomplete' };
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
        const rpcUrl = options.rpcUrl || savedConfig.rpcUrl || netConfig.rpcUrl;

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
