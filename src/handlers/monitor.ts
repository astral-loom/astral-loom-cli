import type { Command } from 'commander';
import { Horizon, StrKey } from '@stellar/stellar-sdk';
import { readConfig } from '../commands/config.js';
import { resolveAddressOrAlias } from '../config/aliases.js';
import { resolveNetwork, savedEndpoint, httpAllowed } from '../network.js';
import { formatOutput, resolveOutputFormat, type OutputFormat } from '../formatters/index.js';
import { redactSecrets } from '../security/redact.js';
import { validateEndpointUrl } from '../security/url-guard.js';
import { CliError, ExitCode, errorMessage, handleCommandError } from '../exit-codes.js';
import { errorSafe } from '../utils/logger.js';
import { parseCliAsset } from '../utils/asset.js';
import {
  DEFAULT_BASE_RESERVE_STROOPS,
  evaluateThresholds,
  parseAmountToStroops,
  type AccountSnapshot,
  type MonitorResult,
  type Thresholds,
} from '../monitor/evaluate.js';

export interface MonitorAddressOptions {
  minXlm?: string;
  minSpendableXlm?: string;
  asset?: string;
  minAsset?: string;
  network: string;
  horizonUrl?: string;
  allowHttp?: boolean;
  json?: boolean;
  format?: string;
  watch?: boolean;
  interval?: string;
}

export const MIN_WATCH_INTERVAL_MS = 1000;

interface MonitorPlan {
  thresholds: Thresholds;
  asset?: { code: string; issuer: string };
}

/** Validates the threshold options up front, before any network call. */
export function buildPlan(options: MonitorAddressOptions): MonitorPlan {
  const thresholds: Thresholds = {};
  if (options.minXlm !== undefined) {
    thresholds.minXlm = parseAmountToStroops(options.minXlm, '--min-xlm');
  }
  if (options.minSpendableXlm !== undefined) {
    thresholds.minSpendableXlm = parseAmountToStroops(
      options.minSpendableXlm,
      '--min-spendable-xlm',
    );
  }
  if ((options.asset === undefined) !== (options.minAsset === undefined)) {
    throw new CliError('--asset and --min-asset must be used together', ExitCode.VALIDATION_ERROR);
  }
  let asset: MonitorPlan['asset'];
  if (options.asset !== undefined && options.minAsset !== undefined) {
    const parsed = parseCliAsset(options.asset);
    if (parsed.isNative()) {
      throw new CliError(
        '--asset must be an issued asset (CODE:ISSUER); use --min-xlm for XLM',
        ExitCode.VALIDATION_ERROR,
      );
    }
    asset = { code: parsed.getCode(), issuer: parsed.getIssuer() as string };
    thresholds.minAsset = parseAmountToStroops(options.minAsset, '--min-asset');
  }
  return { thresholds, asset };
}

function parseInterval(value: string | undefined): number {
  const interval = Number(value);
  if (!Number.isInteger(interval) || interval < MIN_WATCH_INTERVAL_MS) {
    throw new CliError(
      `--interval must be a whole number of milliseconds, at least ${MIN_WATCH_INTERVAL_MS}`,
      ExitCode.VALIDATION_ERROR,
    );
  }
  return interval;
}

type BalanceLine = {
  asset_type: string;
  balance: string;
  selling_liabilities?: string;
  asset_code?: string;
  asset_issuer?: string;
};

export async function fetchSnapshot(
  server: Horizon.Server,
  accountId: string,
  asset: MonitorPlan['asset'],
): Promise<AccountSnapshot> {
  const [account, ledgers] = await Promise.all([
    server.accounts().accountId(accountId).call(),
    server.ledgers().order('desc').limit(1).call(),
  ]);
  const balances = account.balances as BalanceLine[];
  const native = balances.find((line) => line.asset_type === 'native');
  const issued = asset
    ? balances.find((line) => line.asset_code === asset.code && line.asset_issuer === asset.issuer)
    : undefined;
  const reported = (ledgers.records[0] as { base_reserve_in_stroops?: number } | undefined)
    ?.base_reserve_in_stroops;

  return {
    balance: parseAmountToStroops(native?.balance ?? '0', 'balance'),
    sellingLiabilities: parseAmountToStroops(
      native?.selling_liabilities ?? '0',
      'selling_liabilities',
    ),
    subentryCount: account.subentry_count,
    numSponsoring: account.num_sponsoring ?? 0,
    numSponsored: account.num_sponsored ?? 0,
    baseReserve: reported ? BigInt(reported) : DEFAULT_BASE_RESERVE_STROOPS,
    ...(asset
      ? { assetBalance: parseAmountToStroops(issued?.balance ?? '0', 'asset balance') }
      : {}),
  };
}

function renderResult(
  account: string,
  network: string,
  result: MonitorResult,
  format: OutputFormat,
  checkedAt: string,
): string {
  if (format === 'json' || format === 'compact-json') {
    return formatOutput({ account, network, checkedAt, ...result }, format);
  }
  const rows = result.alerts.map((alert) => ({
    account,
    network,
    check: alert.check,
    status: alert.breached ? 'ALERT' : 'ok',
    actual: alert.actual,
    threshold: alert.threshold,
  }));
  if (rows.length === 0) {
    return formatOutput(
      [{ account, network, check: 'none', status: 'ok', actual: result.spendable, threshold: '' }],
      format,
    );
  }
  return formatOutput(rows, format);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      signal.removeEventListener('abort', done);
      clearTimeout(timer);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

export async function runMonitorAddress(
  publicKey: string,
  options: MonitorAddressOptions,
  command: Command,
): Promise<void> {
  try {
    const savedConfig = readConfig();
    const isCliOption = command.getOptionValueSource('network') === 'cli';
    const targetNetwork = isCliOption
      ? options.network
      : savedConfig.network || options.network || 'testnet';
    const netConfig = resolveNetwork(targetNetwork);

    const accountId = resolveAddressOrAlias(publicKey, netConfig.name);
    if (!StrKey.isValidEd25519PublicKey(accountId)) {
      throw new CliError(
        redactSecrets(`Invalid Stellar public key: "${accountId}"`),
        ExitCode.VALIDATION_ERROR,
      );
    }
    const plan = buildPlan(options);
    const format = resolveOutputFormat(options, 'table');
    const interval = options.watch ? parseInterval(options.interval) : 0;

    const horizonUrl =
      options.horizonUrl ||
      savedEndpoint(savedConfig, netConfig, 'horizonUrl') ||
      netConfig.horizonUrl;
    const allowHttp = httpAllowed(horizonUrl, netConfig, options.allowHttp);
    validateEndpointUrl(horizonUrl, { allowHttpLocalhost: allowHttp });
    const server = new Horizon.Server(horizonUrl, {
      allowHttp: allowHttp && horizonUrl.startsWith('http://'),
    });

    const check = async (): Promise<boolean> => {
      const snapshot = await fetchSnapshot(server, accountId, plan.asset);
      const result = evaluateThresholds(snapshot, plan.thresholds);
      console.log(
        renderResult(accountId, netConfig.name, result, format, new Date().toISOString()),
      );
      return result.healthy;
    };

    if (!options.watch) {
      process.exitCode = (await check()) ? ExitCode.OK : ExitCode.GENERAL_ERROR;
      return;
    }

    // Watch mode: stop cleanly on Ctrl+C and exit with the last check's status.
    const controller = new AbortController();
    const stop = (): void => controller.abort();
    process.once('SIGINT', stop);
    let healthy = true;
    try {
      while (!controller.signal.aborted) {
        healthy = await check();
        await sleep(interval, controller.signal);
      }
    } finally {
      process.removeListener('SIGINT', stop);
    }
    process.exitCode = healthy ? ExitCode.OK : ExitCode.GENERAL_ERROR;
  } catch (error: unknown) {
    const message = redactSecrets(errorMessage(error));
    if (options.json) {
      errorSafe(JSON.stringify({ error: message }));
    } else {
      errorSafe('❌ Error:', message);
    }
    handleCommandError(error);
  }
}
