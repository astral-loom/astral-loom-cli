import { Command } from 'commander';
import Table from 'cli-table3';
import { Horizon, Keypair, StrKey } from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { resolveNetwork, type CliNetworkConfig } from '../network.js';
import { withSpinner } from '../ui/spinner.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { errorSafe, logSafe } from '../utils/logger.js';

export const accountCommand = new Command('account').description('Manage Stellar accounts');

accountCommand
  .command('generate')
  .description('Generate a new Stellar Ed25519 keypair locally (offline)')
  .option('--reveal-secret', 'Print the secret key instead of masking it')
  .option('--json', 'Output keypair as JSON (implies revealing secret)')
  .action((options: { revealSecret?: boolean; json?: boolean }) => {
    const pair = Keypair.random();
    const publicKey = pair.publicKey();
    const secret = pair.secret();

    if (options.json) {
      console.log(JSON.stringify({ publicKey, secretKey: secret }, null, 2));
      return;
    }

    console.log(`Public Key: ${publicKey}`);
    if (options.revealSecret) {
      console.log(`Secret Key: ${secret}`);
      console.log(
        '⚠️  Anyone with this secret key controls the account. Never share it or commit it.',
      );
    } else {
      console.log('Secret Key: [hidden]  Pass --reveal-secret to print it.');
    }
  });

accountCommand
  .command('create')
  .description('Create and fund a new testnet or futurenet account via Friendbot')
  .option('-n, --network <network>', 'Network to fund on (testnet or futurenet)', 'testnet')
  .option('--reveal-secret', 'Print the secret key instead of masking it')
  .action(async (options: { network: string; revealSecret?: boolean }) => {
    try {
      const netConfig = resolveNetwork(options.network);
      if (!netConfig.friendbotUrl) {
        console.error(
          `Friendbot funding is not available on "${netConfig.name}". Use testnet or futurenet.`,
        );
        process.exitCode = 1;
        return;
      }

      console.log('Generating new keypair...');
      const pair = Keypair.random();
      const publicKey = pair.publicKey();
      const secret = pair.secret();

      console.log(`Public Key: ${publicKey}`);
      if (options.revealSecret) {
        console.log(`Secret Key: ${secret}`);
        console.log(
          '⚠️  Anyone with this secret key controls the account. Never share it or commit it.',
        );
      } else {
        console.log(
          'Secret Key: [hidden]  Pass --reveal-secret to print the secret key if you need to sign with this account.',
        );
      }
      console.log(`\nFunding account on ${netConfig.name} via Friendbot...`);

      const response = await withSpinner(
        `Funding account on ${netConfig.name} via Friendbot...`,
        () => fetch(`${netConfig.friendbotUrl}?addr=${encodeURIComponent(publicKey)}`),
      );

      if (response.ok) {
        console.log('SUCCESS! Account funded successfully.');
      } else {
        const rawBody = await response.text().catch(() => '');
        let detail = rawBody || response.statusText;
        try {
          const parsed = JSON.parse(rawBody) as { detail?: string };
          if (parsed?.detail) detail = parsed.detail;
        } catch {
          // Keep raw text if response is not JSON (e.g. HTML 502/503)
        }
        errorSafe('FAILED! Friendbot responded with an error:', redactSecrets(detail));
        process.exitCode = 1;
      }
    } catch (error: unknown) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      errorSafe('Error creating account:', message);
      process.exitCode = 1;
    }
  });

// ---------------------------------------------------------------------------
// Account inspection helpers
// ---------------------------------------------------------------------------

/** Current Stellar base reserve: 0.5 XLM in stroops. */
export const BASE_RESERVE_STROOPS = 5_000_000n;
const STROOPS_PER_XLM = 10_000_000n;

interface HorizonAccountBalance {
  asset_type: string;
  balance: string;
  selling_liabilities?: string;
}

interface HorizonAccountSigner {
  key: string;
  weight: number;
  type: string;
  sponsor?: string;
}

interface HorizonAccountLike {
  account_id: string;
  sequence: string;
  subentry_count: number;
  num_sponsoring: number;
  num_sponsored: number;
  thresholds?: {
    low_threshold?: number;
    med_threshold?: number;
    high_threshold?: number;
  };
  flags?: {
    auth_required?: boolean;
    auth_revocable?: boolean;
    auth_immutable?: boolean;
    auth_clawback_enabled?: boolean;
  };
  balances: HorizonAccountBalance[];
  signers?: HorizonAccountSigner[];
  data?: Record<string, string>;
}

export interface AccountInspectionReport {
  account: string;
  network: string;
  sequence: string;
  subentryCount: number;
  numSponsoring: number;
  numSponsored: number;
  baseReserveStroops: string;
  minimumReserveStroops: string;
  minimumReserveXlm: string;
  sellingLiabilitiesStroops: string;
  sellingLiabilitiesXlm: string;
  spendableStroops: string;
  spendableXlm: string;
  flags: {
    authRequired: boolean;
    authRevocable: boolean;
    authImmutable: boolean;
    authClawbackEnabled: boolean;
  };
  thresholds: {
    masterWeight: number;
    low: number;
    med: number;
    high: number;
  };
  signers: Array<{ key: string; weight: number; type: string; sponsor?: string }>;
  dataEntryCount: number;
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return String(error);
}

function isNotFoundError(error: unknown): boolean {
  const candidate = error as {
    response?: { status?: number };
    status?: number;
    message?: string;
  };
  if (candidate?.response?.status === 404 || candidate?.status === 404) return true;
  const message = candidate?.message ?? '';
  return /account not found|not found|404/i.test(message);
}

function resolveAccountNetwork(options: { network: string }, command: Command): CliNetworkConfig {
  const isCliOption = command.getOptionValueSource('network') === 'cli';
  const targetNetwork = isCliOption
    ? options.network
    : readConfig().network || options.network || 'testnet';
  return resolveNetwork(targetNetwork);
}

/** Parse a decimal XLM amount from Horizon into integer stroops. */
export function parseStroopsFromDecimal(value: string): bigint {
  const trimmed = value.trim();
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) return 0n;
  const sign = match[1] === '-' ? -1n : 1n;
  const whole = BigInt(match[2]);
  const fraction = (match[3] ?? '').padEnd(7, '0').slice(0, 7);
  return sign * (whole * STROOPS_PER_XLM + BigInt(fraction || '0'));
}

/** Render integer stroops as an exact XLM decimal string (7 places). */
export function formatStroopsAsXlm(stroops: bigint): string {
  const negative = stroops < 0n;
  const magnitude = negative ? -stroops : stroops;
  const whole = magnitude / STROOPS_PER_XLM;
  const fraction = (magnitude % STROOPS_PER_XLM).toString().padStart(7, '0');
  return `${negative ? '-' : ''}${whole}.${fraction}`;
}

function nativeBalanceParts(account: HorizonAccountLike): {
  balance: bigint;
  sellingLiabilities: bigint;
} {
  const native = account.balances.find((balance) => balance.asset_type === 'native');
  return {
    balance: parseStroopsFromDecimal(native?.balance ?? '0'),
    sellingLiabilities: parseStroopsFromDecimal(native?.selling_liabilities ?? '0'),
  };
}

/** Build the deterministic inspection report for a Horizon account. */
export function buildAccountInspectionReport(
  account: HorizonAccountLike,
  network: string,
  publicKey: string,
): AccountInspectionReport {
  const { balance, sellingLiabilities } = nativeBalanceParts(account);
  const reserveMultiplier =
    2n +
    BigInt(account.subentry_count) +
    BigInt(account.num_sponsoring) -
    BigInt(account.num_sponsored);
  const minimumReserve = reserveMultiplier * BASE_RESERVE_STROOPS;
  const spendable = balance - minimumReserve - sellingLiabilities;

  const signers = [...(account.signers ?? [])]
    .map((signer) => ({
      key: signer.key,
      weight: signer.weight,
      type: signer.type,
      ...(signer.sponsor !== undefined ? { sponsor: signer.sponsor } : {}),
    }))
    .sort((left, right) => right.weight - left.weight || left.key.localeCompare(right.key));

  const masterWeight = signers.find((signer) => signer.key === publicKey)?.weight ?? 0;

  return {
    account: account.account_id,
    network,
    sequence: account.sequence,
    subentryCount: account.subentry_count,
    numSponsoring: account.num_sponsoring,
    numSponsored: account.num_sponsored,
    baseReserveStroops: BASE_RESERVE_STROOPS.toString(),
    minimumReserveStroops: minimumReserve.toString(),
    minimumReserveXlm: formatStroopsAsXlm(minimumReserve),
    sellingLiabilitiesStroops: sellingLiabilities.toString(),
    sellingLiabilitiesXlm: formatStroopsAsXlm(sellingLiabilities),
    spendableStroops: spendable.toString(),
    spendableXlm: formatStroopsAsXlm(spendable),
    flags: {
      authRequired: account.flags?.auth_required ?? false,
      authRevocable: account.flags?.auth_revocable ?? false,
      authImmutable: account.flags?.auth_immutable ?? false,
      authClawbackEnabled: account.flags?.auth_clawback_enabled ?? false,
    },
    thresholds: {
      masterWeight,
      low: account.thresholds?.low_threshold ?? 0,
      med: account.thresholds?.med_threshold ?? 0,
      high: account.thresholds?.high_threshold ?? 0,
    },
    signers,
    dataEntryCount: Object.keys(account.data ?? {}).length,
  };
}

function renderAccountInspection(report: AccountInspectionReport): void {
  console.log('Account Overview');
  console.log(`  Account: ${report.account}`);
  console.log(`  Network: ${report.network}`);
  console.log(`  Sequence: ${report.sequence}`);
  console.log(`  Subentries: ${report.subentryCount}`);
  console.log(`  Sponsoring: ${report.numSponsoring}, Sponsored: ${report.numSponsored}`);
  console.log(`  Minimum reserve: ${report.minimumReserveXlm} XLM`);
  console.log(`  Selling liabilities: ${report.sellingLiabilitiesXlm} XLM`);
  console.log(`  Spendable XLM: ${report.spendableXlm} XLM`);

  console.log('\nFlags');
  console.log(`  Auth required: ${report.flags.authRequired}`);
  console.log(`  Auth revocable: ${report.flags.authRevocable}`);
  console.log(`  Auth immutable: ${report.flags.authImmutable}`);
  console.log(`  Auth clawback enabled: ${report.flags.authClawbackEnabled}`);

  console.log('\nThresholds');
  console.log(`  Master weight: ${report.thresholds.masterWeight}`);
  console.log(`  Low: ${report.thresholds.low}`);
  console.log(`  Medium: ${report.thresholds.med}`);
  console.log(`  High: ${report.thresholds.high}`);

  console.log('\nSigners (sorted by weight)');
  const signerTable = new Table({
    head: ['Key', 'Weight', 'Type'],
    style: { head: ['cyan'] },
  });
  for (const signer of report.signers) {
    signerTable.push([signer.key, String(signer.weight), signer.type]);
  }
  console.log(signerTable.toString());

  console.log(`\nData Entry count: ${report.dataEntryCount}`);
}

accountCommand
  .command('inspect')
  .description(
    'Inspect a Stellar account: sequence, reserve math, thresholds, flags, signers, and data entries',
  )
  .argument('<publicKey>', 'Public key (G...) of the account to inspect')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--json', 'Output the inspection report as JSON')
  .action(
    async (publicKey: string, options: { network: string; json?: boolean }, command: Command) => {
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

      let networkLabel = options.network;
      try {
        const netConfig = resolveAccountNetwork(options, command);
        networkLabel = netConfig.name;
        const server = new Horizon.Server(netConfig.horizonUrl);
        const account = (await withSpinner(
          `Fetching account ${publicKey} on ${netConfig.name}...`,
          () => server.accounts().accountId(publicKey).call(),
          { json: options.json },
        )) as unknown as HorizonAccountLike;

        const report = buildAccountInspectionReport(account, netConfig.name, publicKey);
        if (options.json) {
          logSafe(JSON.stringify(report));
          return;
        }
        renderAccountInspection(report);
      } catch (error: unknown) {
        const message = redactSecrets(errorMessageOf(error));
        if (isNotFoundError(error)) {
          const notFoundMessage = `Account ${publicKey} is not funded on ${networkLabel} (404). Fund it with \`loom account create\` or Friendbot, then inspect it again.`;
          if (options.json) {
            errorSafe(JSON.stringify({ error: notFoundMessage, hint: getErrorHints(error) }));
          } else {
            errorSafe(notFoundMessage);
            printErrorHints(error);
          }
        } else if (options.json) {
          errorSafe(JSON.stringify(sanitizeError({ error: message, hint: getErrorHints(error) })));
        } else {
          errorSafe('Error inspecting account:', message);
          printErrorHints(error);
        }
        process.exitCode = 1;
      }
    },
  );
