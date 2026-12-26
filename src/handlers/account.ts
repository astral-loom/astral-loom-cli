import type { Command } from 'commander';
import Table from 'cli-table3';
import {
  Account,
  Horizon,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import { readConfig } from '../commands/config.js';
import { resolveAddressOrAlias } from '../config/aliases.js';
import { resolveNetwork, type CliNetworkConfig } from '../network.js';
import { withSpinner } from '../ui/spinner.js';
import { InputError } from '../io/input.js';
import {
  CliError,
  ExitCode,
  errorMessage,
  exitCodeForHttpStatus,
  handleCommandError,
} from '../exit-codes.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { errorSafe, logSafe } from '../utils/logger.js';

export function runAccountGenerate(options: { revealSecret?: boolean; json?: boolean }): void {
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
}

export async function runAccountCreate(options: {
  network: string;
  revealSecret?: boolean;
}): Promise<void> {
  try {
    const netConfig = resolveNetwork(options.network);
    if (!netConfig.friendbotUrl) {
      const message = `Friendbot funding is not available on "${netConfig.name}". Use testnet or futurenet.`;
      errorSafe(message);
      handleCommandError(new CliError(message, ExitCode.VALIDATION_ERROR));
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
      const safeDetail = redactSecrets(detail);
      errorSafe('FAILED! Friendbot responded with an error:', safeDetail);
      handleCommandError(
        new CliError(`Friendbot error: ${safeDetail}`, exitCodeForHttpStatus(response.status)),
      );
    }
  } catch (error: unknown) {
    const message = redactSecrets(errorMessage(error));
    errorSafe('Error creating account:', message);
    handleCommandError(error);
  }
}

// ---------------------------------------------------------------------------
// Shared account helpers
// ---------------------------------------------------------------------------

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
  balances: Array<{ asset_type: string; balance: string; selling_liabilities?: string }>;
  signers?: HorizonAccountSigner[];
  data?: Record<string, string>;
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return String(error);
}

function resolveAccountNetwork(options: { network: string }, command: Command): CliNetworkConfig {
  const isCliOption = command.getOptionValueSource('network') === 'cli';
  const targetNetwork = isCliOption
    ? options.network
    : readConfig().network || options.network || 'testnet';
  return resolveNetwork(targetNetwork);
}

// ---------------------------------------------------------------------------
// account inspect
// ---------------------------------------------------------------------------

/** Current Stellar base reserve: 0.5 XLM in stroops. */
export const BASE_RESERVE_STROOPS = 5_000_000n;
const STROOPS_PER_XLM = 10_000_000n;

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

export async function runAccountInspect(
  publicKey: string,
  options: { network: string; json?: boolean },
  command: Command,
): Promise<void> {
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
}

// ---------------------------------------------------------------------------
// multisig-setup
// ---------------------------------------------------------------------------

export interface MultisigOptions {
  addSigner?: string[];
  removeSigner?: string[];
  masterWeight?: string;
  low?: string;
  med?: string;
  high?: string;
  network: string;
  dryRun?: boolean;
  json?: boolean;
  allowLockout?: boolean;
  source?: string;
  secret?: string;
}

export interface SignerComparisonRow {
  key: string;
  beforeWeight: number;
  afterWeight: number;
  change: 'added' | 'removed' | 'updated' | 'unchanged';
}

function parseBoundedInteger(value: string, label: string): number {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new InputError(`${label} must be an integer between 0 and 255.`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 255) {
    throw new InputError(`${label} must be an integer between 0 and 255.`);
  }
  return parsed;
}

function parseAddSignerOption(raw: string): { key: string; weight: number } {
  const separator = raw.lastIndexOf(':');
  if (separator <= 0 || separator === raw.length - 1) {
    throw new InputError(`Invalid --add-signer "${raw}". Use <G...:weight>.`);
  }
  const key = raw.slice(0, separator).trim();
  const weightRaw = raw.slice(separator + 1).trim();
  if (!StrKey.isValidEd25519PublicKey(key)) {
    throw new InputError(`Invalid signer public key: "${key}".`);
  }
  return { key, weight: parseBoundedInteger(weightRaw, 'Signer weight') };
}

function parseRemoveSignerOption(raw: string): string {
  const key = raw.trim();
  if (!StrKey.isValidEd25519PublicKey(key)) {
    throw new InputError(`Invalid signer public key: "${key}".`);
  }
  return key;
}

function resolveMultisigSigner(options: MultisigOptions): Keypair | undefined {
  if (options.dryRun) return undefined;
  if (options.source !== undefined && options.secret !== undefined) {
    throw new InputError('Provide only one of --source or --secret.');
  }
  const candidate = (
    options.source ??
    options.secret ??
    process.env.LOOM_SECRET_KEY ??
    readConfig().source
  )?.trim();
  if (!candidate) return undefined;
  try {
    return Keypair.fromSecret(candidate);
  } catch {
    throw new InputError('Invalid source secret key. Provide a valid Stellar secret seed (S...).');
  }
}

function buildMultisigOperations(
  sourcePublicKey: string,
  addSigners: Map<string, number>,
  removeSigners: Set<string>,
  masterWeight: number | undefined,
  low: number | undefined,
  med: number | undefined,
  high: number | undefined,
): ReturnType<typeof Operation.setOptions>[] {
  const operations: ReturnType<typeof Operation.setOptions>[] = [];
  const thresholdOptions: {
    masterWeight?: number;
    lowThreshold?: number;
    medThreshold?: number;
    highThreshold?: number;
  } = {};
  if (masterWeight !== undefined) thresholdOptions.masterWeight = masterWeight;
  if (low !== undefined) thresholdOptions.lowThreshold = low;
  if (med !== undefined) thresholdOptions.medThreshold = med;
  if (high !== undefined) thresholdOptions.highThreshold = high;
  if (Object.keys(thresholdOptions).length > 0) {
    operations.push(Operation.setOptions(thresholdOptions));
  }
  for (const [key, weight] of addSigners) {
    if (key === sourcePublicKey) continue;
    operations.push(Operation.setOptions({ signer: { ed25519PublicKey: key, weight } }));
  }
  for (const key of removeSigners) {
    if (key === sourcePublicKey) continue;
    operations.push(Operation.setOptions({ signer: { ed25519PublicKey: key, weight: 0 } }));
  }
  return operations;
}

export async function runAccountMultisigSetup(
  sourcePublicKey: string,
  options: MultisigOptions,
  command: Command,
): Promise<void> {
  try {
    if (!StrKey.isValidEd25519PublicKey(sourcePublicKey)) {
      throw new InputError(`Invalid Stellar public key: "${sourcePublicKey}"`);
    }

    const addSigners = new Map<string, number>();
    for (const raw of options.addSigner ?? []) {
      const parsed = parseAddSignerOption(raw);
      addSigners.set(parsed.key, parsed.weight);
    }
    const removeSigners = new Set<string>();
    for (const raw of options.removeSigner ?? []) {
      removeSigners.add(parseRemoveSignerOption(raw));
    }
    for (const key of addSigners.keys()) {
      if (removeSigners.has(key)) {
        throw new InputError(`Cannot both add and remove signer ${key}.`);
      }
    }

    let masterWeight =
      options.masterWeight !== undefined
        ? parseBoundedInteger(options.masterWeight, '--master-weight')
        : undefined;
    const low = options.low !== undefined ? parseBoundedInteger(options.low, '--low') : undefined;
    const med = options.med !== undefined ? parseBoundedInteger(options.med, '--med') : undefined;
    const high =
      options.high !== undefined ? parseBoundedInteger(options.high, '--high') : undefined;

    if (
      addSigners.size === 0 &&
      removeSigners.size === 0 &&
      masterWeight === undefined &&
      low === undefined &&
      med === undefined &&
      high === undefined
    ) {
      throw new InputError(
        'Provide at least one of --add-signer, --remove-signer, --master-weight, --low, --med, or --high.',
      );
    }

    if (addSigners.has(sourcePublicKey)) {
      masterWeight = addSigners.get(sourcePublicKey);
      addSigners.delete(sourcePublicKey);
    }
    if (removeSigners.has(sourcePublicKey)) {
      masterWeight = 0;
      removeSigners.delete(sourcePublicKey);
    }

    const signer = resolveMultisigSigner(options);
    const netConfig = resolveAccountNetwork(options, command);
    const server = new Horizon.Server(netConfig.horizonUrl);
    const account = (await withSpinner(
      `Fetching signers for ${sourcePublicKey} on ${netConfig.name}...`,
      () => server.accounts().accountId(sourcePublicKey).call(),
      { json: options.json },
    )) as unknown as HorizonAccountLike;

    const beforeMap = new Map<string, number>();
    for (const signer of account.signers ?? []) {
      beforeMap.set(signer.key, signer.weight);
    }
    const afterMap = new Map(beforeMap);
    for (const key of removeSigners) afterMap.delete(key);
    for (const [key, weight] of addSigners) afterMap.set(key, weight);
    if (masterWeight !== undefined) afterMap.set(sourcePublicKey, masterWeight);

    const thresholdsBefore = {
      masterWeight: beforeMap.get(sourcePublicKey) ?? 0,
      low: account.thresholds?.low_threshold ?? 0,
      med: account.thresholds?.med_threshold ?? 0,
      high: account.thresholds?.high_threshold ?? 0,
    };
    const thresholdsAfter = {
      masterWeight: afterMap.get(sourcePublicKey) ?? 0,
      low: low ?? thresholdsBefore.low,
      med: med ?? thresholdsBefore.med,
      high: high ?? thresholdsBefore.high,
    };

    const totalSignerWeight = [...afterMap.values()].reduce((sum, weight) => sum + weight, 0);
    const lockoutDetected = totalSignerWeight < thresholdsAfter.high;
    if (lockoutDetected && !options.allowLockout) {
      const message = `Lockout warning: resulting total signer weight (${totalSignerWeight}) is below the new high threshold (${thresholdsAfter.high}). This configuration would permanently lock the account. Re-run with --allow-lockout to proceed anyway.`;
      if (options.json) {
        errorSafe(JSON.stringify({ error: message, hint: [] }));
      } else {
        errorSafe(message);
      }
      process.exitCode = 1;
      return;
    }

    const allKeys = new Set([...beforeMap.keys(), ...afterMap.keys()]);
    const changes: SignerComparisonRow[] = [...allKeys]
      .map((key) => {
        const beforeWeight = beforeMap.get(key) ?? 0;
        const afterWeight = afterMap.get(key) ?? 0;
        const change: SignerComparisonRow['change'] =
          beforeWeight === 0 && afterWeight > 0
            ? 'added'
            : beforeWeight > 0 && afterWeight === 0
              ? 'removed'
              : beforeWeight !== afterWeight
                ? 'updated'
                : 'unchanged';
        return { key, beforeWeight, afterWeight, change };
      })
      .sort(
        (left, right) => right.afterWeight - left.afterWeight || left.key.localeCompare(right.key),
      );

    const operations = buildMultisigOperations(
      sourcePublicKey,
      addSigners,
      removeSigners,
      masterWeight,
      low,
      med,
      high,
    );

    const sourceAccount = new Account(sourcePublicKey, account.sequence);
    const builder = new TransactionBuilder(sourceAccount, {
      fee: '100',
      networkPassphrase: netConfig.networkPassphrase,
    });
    for (const operation of operations) builder.addOperation(operation);
    const transaction = builder.setTimeout(180).build();
    if (signer !== undefined) transaction.sign(signer);
    const xdr = transaction.toXDR();
    const signed = signer !== undefined;

    if (options.json) {
      logSafe(
        JSON.stringify({
          source: sourcePublicKey,
          network: netConfig.name,
          xdr,
          transactionXdr: xdr,
          signed,
          dryRun: Boolean(options.dryRun),
          lockout: {
            detected: lockoutDetected,
            allowed: Boolean(options.allowLockout),
            totalSignerWeight,
            highThreshold: thresholdsAfter.high,
          },
          thresholds: { before: thresholdsBefore, after: thresholdsAfter },
          signers: {
            before: [...beforeMap.entries()].map(([key, weight]) => ({ key, weight })),
            after: [...afterMap.entries()].map(([key, weight]) => ({ key, weight })),
            changes,
          },
        }),
      );
      return;
    }

    console.log(`Multisig setup for ${sourcePublicKey} on ${netConfig.name}\n`);
    console.log('Thresholds (before -> after)');
    console.log(
      `  master weight: ${thresholdsBefore.masterWeight} -> ${thresholdsAfter.masterWeight}`,
    );
    console.log(`  low: ${thresholdsBefore.low} -> ${thresholdsAfter.low}`);
    console.log(`  med: ${thresholdsBefore.med} -> ${thresholdsAfter.med}`);
    console.log(`  high: ${thresholdsBefore.high} -> ${thresholdsAfter.high}`);

    console.log('\nSigners (before -> after)');
    const table = new Table({
      head: ['Signer', 'Before', 'After', 'Change'],
      style: { head: ['cyan'] },
    });
    for (const row of changes) {
      table.push([row.key, String(row.beforeWeight), String(row.afterWeight), row.change]);
    }
    console.log(table.toString());

    if (lockoutDetected) {
      console.log(
        `\n⚠️  Lockout warning: total signer weight ${totalSignerWeight} is below the high threshold ${thresholdsAfter.high} (allowed by --allow-lockout).`,
      );
    }
    console.log(`\nTransaction XDR (${signed ? 'signed' : 'unsigned'}):`);
    console.log(xdr);
  } catch (error: unknown) {
    const message = redactSecrets(errorMessageOf(error));
    if (options.json) {
      errorSafe(JSON.stringify(sanitizeError({ error: message, hint: getErrorHints(error) })));
    } else {
      errorSafe('Error building multisig setup:', message);
      printErrorHints(error);
    }
    process.exitCode = 1;
  }
}

export function runAccountResolve(
  addressOrAlias: string,
  options: { network: string; json?: boolean },
): void {
  try {
    const resolved = resolveAddressOrAlias(addressOrAlias, options.network);
    if (options.json) {
      console.log(JSON.stringify({ input: addressOrAlias, address: resolved }));
      return;
    }
    console.log(resolved);
  } catch (error: unknown) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    if (options.json) {
      errorSafe(JSON.stringify({ error: message }));
    } else {
      errorSafe(message);
    }
    process.exitCode = 1;
  }
}
