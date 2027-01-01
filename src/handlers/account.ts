import type { Command } from 'commander';
import Table from 'cli-table3';
import {
  Account,
  Asset,
  AuthClawbackEnabledFlag,
  AuthImmutableFlag,
  AuthRequiredFlag,
  AuthRevocableFlag,
  Horizon,
  Keypair,
  Memo,
  Operation,
  StrKey,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { readConfig } from '../commands/config.js';
import { resolveAddressOrAlias } from '../config/aliases.js';
import { httpAllowed, resolveNetwork, type CliNetworkConfig } from '../network.js';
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
import { createResilientFetch, parseRetriesOption, parseTimeoutOption } from '../http/transport.js';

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
  timeout?: string;
  retries?: string;
  header?: string[];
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

    const resilientFetch = createResilientFetch({
      timeoutMs: options.timeout !== undefined ? parseTimeoutOption(options.timeout) : undefined,
      retries: options.retries !== undefined ? parseRetriesOption(options.retries) : 0,
      headers: options.header,
    });

    const response = await withSpinner(
      `Funding account on ${netConfig.name} via Friendbot...`,
      () => resilientFetch(`${netConfig.friendbotUrl}?addr=${encodeURIComponent(publicKey)}`),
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
  data_attr?: Record<string, string>;
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return String(error);
}

function connectHorizon(network: CliNetworkConfig): Horizon.Server {
  return httpAllowed(network.horizonUrl, network, false)
    ? new Horizon.Server(network.horizonUrl, { allowHttp: true })
    : new Horizon.Server(network.horizonUrl);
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
    const server = connectHorizon(netConfig);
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
    const server = connectHorizon(netConfig);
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

export interface AccountMergeOptions {
  network: string;
  fee: string;
  timeout: string;
  memo?: string;
  json?: boolean;
}

export interface AccountSponsorOptions {
  sponsor?: string;
  sponsored?: string;
  createAccount?: boolean;
  trustline?: string;
  startingBalance?: string;
  limit?: string;
  network: string;
  fee: string;
  timeout: string;
  memo?: string;
  json?: boolean;
}

export interface AccountFlagsOptions {
  set: string[];
  clear: string[];
  confirmImmutable?: boolean;
  network: string;
  fee: string;
  timeout: string;
  json?: boolean;
}

export interface AccountDataOptions {
  set: string[];
  delete: string[];
  base64?: boolean;
  network: string;
  fee: string;
  timeout: string;
  json?: boolean;
}

export interface AccountFlagReport {
  publicKey: string;
  network: string;
  flags: NonNullable<HorizonAccountLike['flags']>;
  bitmask: number;
}

export interface AccountDataEntry {
  key: string;
  base64: string;
  utf8: string | null;
}

const FLAG_NAME_TO_BIT: Record<string, number> = {
  auth_required: AuthRequiredFlag,
  authrequired: AuthRequiredFlag,
  required: AuthRequiredFlag,
  auth_revocable: AuthRevocableFlag,
  authrevocable: AuthRevocableFlag,
  revocable: AuthRevocableFlag,
  auth_immutable: AuthImmutableFlag,
  authimmutable: AuthImmutableFlag,
  immutable: AuthImmutableFlag,
  auth_clawback_enabled: AuthClawbackEnabledFlag,
  authclawbackenabled: AuthClawbackEnabledFlag,
  clawback: AuthClawbackEnabledFlag,
  clawback_enabled: AuthClawbackEnabledFlag,
};

export function parseAccountFlagName(name: string): number | null {
  const key = name.trim().toLowerCase().replace(/[-\s]/g, '_');
  if (Object.hasOwn(FLAG_NAME_TO_BIT, key)) return FLAG_NAME_TO_BIT[key];
  const key2 = key.replace(/_/g, '');
  if (Object.hasOwn(FLAG_NAME_TO_BIT, key2)) return FLAG_NAME_TO_BIT[key2];
  return null;
}

export function accountDataEntries(account: HorizonAccountLike): Record<string, string> {
  if (account.data && Object.keys(account.data).length > 0) return account.data;
  return account.data_attr ?? account.data ?? {};
}

export function decodeAccountDataEntries(entries: Record<string, string>): AccountDataEntry[] {
  return Object.entries(entries).map(([key, base64]) => {
    const buffer = Buffer.from(base64, 'base64');
    const utf8 = buffer.toString('utf8');
    return {
      key,
      base64,
      utf8: Buffer.from(utf8, 'utf8').equals(buffer) ? utf8 : null,
    };
  });
}

export function accountFlagBitmask(flags: NonNullable<HorizonAccountLike['flags']>): number {
  let bitmask = 0;
  if (flags.auth_required) bitmask |= AuthRequiredFlag;
  if (flags.auth_revocable) bitmask |= AuthRevocableFlag;
  if (flags.auth_immutable) bitmask |= AuthImmutableFlag;
  if (flags.auth_clawback_enabled) bitmask |= AuthClawbackEnabledFlag;
  return bitmask;
}

function failAccountCommand(message: string, json?: boolean, context?: string): void {
  if (json) {
    errorSafe(JSON.stringify({ error: message, hint: [] }));
  } else if (context) {
    errorSafe(context, message);
  } else {
    errorSafe(message);
  }
  process.exitCode = 1;
}

function outputAccountXdr(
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

function txTimeoutSeconds(value: string): number {
  return Number.parseInt(value, 10) || 30;
}

export async function runAccountMerge(
  source: string,
  destination: string,
  options: AccountMergeOptions,
  command: Command,
): Promise<void> {
  try {
    if (!StrKey.isValidEd25519PublicKey(source)) {
      failAccountCommand(redactSecrets(`Invalid Stellar public key: "${source}"`), options.json);
      return;
    }
    if (!StrKey.isValidEd25519PublicKey(destination)) {
      failAccountCommand(
        redactSecrets(`Invalid Stellar public key: "${destination}"`),
        options.json,
      );
      return;
    }
    if (source === destination) {
      failAccountCommand('Cannot merge an account into itself.', options.json);
      return;
    }

    const netConfig = resolveAccountNetwork(options, command);
    const server = connectHorizon(netConfig);

    let destAccount: HorizonAccountLike | null = null;
    try {
      destAccount = (await withSpinner(
        `Fetching destination account on ${netConfig.name}...`,
        () => server.accounts().accountId(destination).call(),
        { json: options.json },
      )) as unknown as HorizonAccountLike;
    } catch {
      destAccount = null;
    }

    let sourceAccount: HorizonAccountLike | null = null;
    try {
      sourceAccount = (await withSpinner(
        `Fetching source account on ${netConfig.name}...`,
        () => server.accounts().accountId(source).call(),
        { json: options.json },
      )) as unknown as HorizonAccountLike;
    } catch {
      sourceAccount = null;
    }

    let offers: unknown[] = [];
    try {
      const result: unknown = await server.offers().forAccount(source).call();
      offers = Array.isArray(result)
        ? result
        : ((result as { records?: unknown[] })?.records ?? []);
    } catch {
      offers = [];
    }

    const blockers: string[] = [];
    if (!destAccount) blockers.push('destination account does not exist');
    if (!sourceAccount) blockers.push('source account does not exist');
    if (sourceAccount) {
      if (typeof sourceAccount.subentry_count === 'number' && sourceAccount.subentry_count !== 0) {
        blockers.push(`subentry_count is ${sourceAccount.subentry_count} (must be 0)`);
      }
      if (typeof sourceAccount.num_sponsoring === 'number' && sourceAccount.num_sponsoring !== 0) {
        blockers.push(`active sponsorships: num_sponsoring=${sourceAccount.num_sponsoring}`);
      }
      if (sourceAccount.flags?.auth_immutable) {
        blockers.push('AUTH_IMMUTABLE flag is set');
      }
      const trustlines = (sourceAccount.balances ?? []).filter(
        (balance) => balance.asset_type !== 'native',
      );
      if (trustlines.length > 0) {
        blockers.push(`non-zero trustlines: ${trustlines.length}`);
      }
      const dataEntries = Object.keys(accountDataEntries(sourceAccount));
      if (dataEntries.length > 0) {
        blockers.push(`data entries: ${dataEntries.length}`);
      }
    }
    if (offers.length > 0) {
      blockers.push(`open offers: ${offers.length}`);
    }

    if (blockers.length > 0) {
      if (options.json) {
        errorSafe(JSON.stringify({ error: 'Preflight failed', blockers, hint: [] }));
      } else {
        errorSafe('Preflight blockers:');
        for (const blocker of blockers) errorSafe(`- ${blocker}`);
      }
      process.exitCode = 1;
      return;
    }

    const tx = new TransactionBuilder(new Account(source, String(sourceAccount!.sequence)), {
      fee: options.fee,
      networkPassphrase: netConfig.networkPassphrase,
    })
      .addOperation(Operation.accountMerge({ destination }))
      .setTimeout(txTimeoutSeconds(options.timeout));

    if (options.memo) {
      tx.addMemo(Memo.text(options.memo));
    }

    const built = tx.build();
    outputAccountXdr(built.toEnvelope().toXDR('base64'), options.json, {
      source,
      destination,
      network: netConfig.name,
    });
  } catch (error: unknown) {
    failAccountCommand(
      redactSecrets(errorMessageOf(error)),
      options.json,
      'Error merging account:',
    );
  }
}

export async function runAccountSponsor(
  options: AccountSponsorOptions,
  command: Command,
): Promise<void> {
  try {
    if (!options.sponsor || !options.sponsored) {
      failAccountCommand('Both --sponsor and --sponsored are required.', options.json);
      return;
    }
    if (!StrKey.isValidEd25519PublicKey(options.sponsor)) {
      failAccountCommand(
        redactSecrets(`Invalid sponsor public key: "${options.sponsor}"`),
        options.json,
      );
      return;
    }
    if (!StrKey.isValidEd25519PublicKey(options.sponsored)) {
      failAccountCommand(
        redactSecrets(`Invalid sponsored public key: "${options.sponsored}"`),
        options.json,
      );
      return;
    }
    if (options.sponsor === options.sponsored) {
      failAccountCommand('Sponsor and sponsored accounts must be different.', options.json);
      return;
    }
    if (!options.createAccount && !options.trustline) {
      failAccountCommand('Specify --create-account or --trustline <CODE:ISSUER>.', options.json);
      return;
    }

    const netConfig = resolveAccountNetwork(options, command);
    const server = connectHorizon(netConfig);

    let sponsorAccount: HorizonAccountLike | null = null;
    try {
      sponsorAccount = (await withSpinner(
        `Fetching sponsor account on ${netConfig.name}...`,
        () => server.accounts().accountId(options.sponsor!).call(),
        { json: options.json },
      )) as unknown as HorizonAccountLike;
    } catch {
      sponsorAccount = null;
    }
    if (!sponsorAccount) {
      failAccountCommand('Sponsor account does not exist on network.', options.json);
      return;
    }

    const ops: xdr.Operation[] = [];
    ops.push(
      Operation.beginSponsoringFutureReserves({
        sponsoredId: options.sponsored,
        source: options.sponsor,
      }),
    );

    const signers: string[] = [options.sponsor];
    if (options.createAccount) {
      ops.push(
        Operation.createAccount({
          destination: options.sponsored,
          startingBalance: options.startingBalance || '1',
          source: options.sponsor,
        }),
      );
    } else if (options.trustline) {
      const parts = options.trustline.split(':');
      if (parts.length !== 2) {
        failAccountCommand('Trustline must be in CODE:ISSUER format.', options.json);
        return;
      }
      const [code, issuer] = parts;
      if (!StrKey.isValidEd25519PublicKey(issuer)) {
        failAccountCommand(redactSecrets(`Invalid trustline issuer: "${issuer}"`), options.json);
        return;
      }
      const asset = new Asset(code, issuer);
      ops.push(
        Operation.changeTrust({
          asset,
          limit: options.limit,
          source: options.sponsored,
        }),
      );
      signers.push(options.sponsored);
    }

    ops.push(
      Operation.endSponsoringFutureReserves({
        source: options.sponsored,
      }),
    );

    const tx = new TransactionBuilder(
      new Account(options.sponsor, String(sponsorAccount.sequence)),
      { fee: options.fee, networkPassphrase: netConfig.networkPassphrase },
    );
    for (const op of ops) tx.addOperation(op);
    tx.setTimeout(txTimeoutSeconds(options.timeout));
    if (options.memo) tx.addMemo(Memo.text(options.memo));
    const built = tx.build();
    const xdrString = built.toEnvelope().toXDR('base64');

    if (!options.json) {
      console.log('Multi-signature required:');
      for (const signer of signers) console.log(`  - ${signer}`);
    }

    outputAccountXdr(xdrString, options.json, {
      sponsor: options.sponsor,
      sponsored: options.sponsored,
      signers,
      signingInstructions: signers,
      network: netConfig.name,
    });
  } catch (error: unknown) {
    failAccountCommand(
      redactSecrets(errorMessageOf(error)),
      options.json,
      'Error building sponsored transaction:',
    );
  }
}

export async function runAccountFlags(
  publicKey: string,
  options: AccountFlagsOptions,
  command: Command,
): Promise<void> {
  try {
    if (!StrKey.isValidEd25519PublicKey(publicKey)) {
      failAccountCommand(redactSecrets(`Invalid Stellar public key: "${publicKey}"`), options.json);
      return;
    }
    const netConfig = resolveAccountNetwork(options, command);
    const server = connectHorizon(netConfig);

    let account: HorizonAccountLike | null = null;
    try {
      account = (await withSpinner(
        `Fetching account on ${netConfig.name}...`,
        () => server.accounts().accountId(publicKey).call(),
        { json: options.json },
      )) as unknown as HorizonAccountLike;
    } catch {
      account = null;
    }
    if (!account) {
      failAccountCommand('Account does not exist on network.', options.json);
      return;
    }

    const currentFlags = account.flags ?? {};
    const bitmask = accountFlagBitmask(currentFlags);
    const hasMutation = options.set.length > 0 || options.clear.length > 0;

    if (!hasMutation) {
      if (options.json) {
        console.log(
          JSON.stringify(
            { publicKey, network: netConfig.name, flags: currentFlags, bitmask },
            null,
            2,
          ),
        );
      } else {
        console.log(`Account: ${publicKey}`);
        console.log(`Network: ${netConfig.name}`);
        console.log(`Flags bitmask: ${bitmask}`);
        console.log(`AUTH_REQUIRED: ${Boolean(currentFlags.auth_required)}`);
        console.log(`AUTH_REVOCABLE: ${Boolean(currentFlags.auth_revocable)}`);
        console.log(`AUTH_IMMUTABLE: ${Boolean(currentFlags.auth_immutable)}`);
        console.log(`AUTH_CLAWBACK_ENABLED: ${Boolean(currentFlags.auth_clawback_enabled)}`);
      }
      return;
    }

    let setBits = 0;
    for (const flag of options.set) {
      const bit = parseAccountFlagName(flag);
      if (bit === null) {
        failAccountCommand(`Unknown flag: ${flag}`, options.json);
        return;
      }
      setBits |= bit;
    }
    let clearBits = 0;
    for (const flag of options.clear) {
      const bit = parseAccountFlagName(flag);
      if (bit === null) {
        failAccountCommand(`Unknown flag: ${flag}`, options.json);
        return;
      }
      clearBits |= bit;
    }

    if (setBits & AuthImmutableFlag && !options.confirmImmutable) {
      failAccountCommand('Setting AUTH_IMMUTABLE requires --confirm-immutable.', options.json);
      return;
    }

    if (setBits & AuthClawbackEnabledFlag) {
      const revocableAlready =
        Boolean(currentFlags.auth_revocable) || (setBits & AuthRevocableFlag) !== 0;
      if (!revocableAlready) {
        failAccountCommand('Enabling AUTH_CLAWBACK_ENABLED requires AUTH_REVOCABLE.', options.json);
        return;
      }
    }

    const tx = new TransactionBuilder(new Account(publicKey, String(account.sequence)), {
      fee: options.fee,
      networkPassphrase: netConfig.networkPassphrase,
    })
      .addOperation(
        Operation.setOptions({
          setFlags: setBits || undefined,
          clearFlags: clearBits || undefined,
        }),
      )
      .setTimeout(txTimeoutSeconds(options.timeout));

    const built = tx.build();
    outputAccountXdr(built.toEnvelope().toXDR('base64'), options.json, {
      publicKey,
      network: netConfig.name,
      setFlags: setBits,
      clearFlags: clearBits,
      bitmask,
    });
  } catch (error: unknown) {
    failAccountCommand(
      redactSecrets(errorMessageOf(error)),
      options.json,
      'Error configuring flags:',
    );
  }
}

export async function runAccountData(
  publicKey: string,
  options: AccountDataOptions,
  command: Command,
): Promise<void> {
  try {
    if (!StrKey.isValidEd25519PublicKey(publicKey)) {
      failAccountCommand(redactSecrets(`Invalid Stellar public key: "${publicKey}"`), options.json);
      return;
    }
    const netConfig = resolveAccountNetwork(options, command);
    const server = connectHorizon(netConfig);

    let account: HorizonAccountLike | null = null;
    try {
      account = (await withSpinner(
        `Fetching account on ${netConfig.name}...`,
        () => server.accounts().accountId(publicKey).call(),
        { json: options.json },
      )) as unknown as HorizonAccountLike;
    } catch {
      account = null;
    }
    if (!account) {
      failAccountCommand('Account does not exist on network.', options.json);
      return;
    }

    const hasMutation = options.set.length > 0 || options.delete.length > 0;
    if (!hasMutation) {
      const decoded = decodeAccountDataEntries(accountDataEntries(account));
      if (options.json) {
        console.log(JSON.stringify({ publicKey, network: netConfig.name, data: decoded }, null, 2));
      } else {
        const table = new Table({
          head: ['Key', 'Base64', 'UTF-8'],
          style: { head: ['cyan'] },
        });
        for (const entry of decoded) {
          table.push([entry.key, entry.base64, entry.utf8 ?? '(binary)']);
        }
        console.log(table.toString());
      }
      return;
    }

    const ops: xdr.Operation[] = [];
    for (const entry of options.set) {
      const separator = entry.indexOf('=');
      if (separator === -1) {
        failAccountCommand(`Invalid --set entry "${entry}"; expected key=value.`, options.json);
        return;
      }
      const key = entry.slice(0, separator);
      const value = entry.slice(separator + 1);
      const keyBytes = Buffer.from(key, 'utf8');
      if (keyBytes.length === 0 || keyBytes.length > 64) {
        failAccountCommand(`Data key must be 1-64 bytes, got ${keyBytes.length}.`, options.json);
        return;
      }
      const valueBytes = options.base64 ? Buffer.from(value, 'base64') : Buffer.from(value, 'utf8');
      if (valueBytes.length > 64) {
        failAccountCommand(
          `Data value must be at most 64 bytes, got ${valueBytes.length}.`,
          options.json,
        );
        return;
      }
      ops.push(Operation.manageData({ name: key, value: valueBytes }));
    }

    for (const key of options.delete) {
      const keyBytes = Buffer.from(key, 'utf8');
      if (keyBytes.length === 0 || keyBytes.length > 64) {
        failAccountCommand(`Data key must be 1-64 bytes, got ${keyBytes.length}.`, options.json);
        return;
      }
      ops.push(Operation.manageData({ name: key, value: null }));
    }

    const tx = new TransactionBuilder(new Account(publicKey, String(account.sequence)), {
      fee: options.fee,
      networkPassphrase: netConfig.networkPassphrase,
    });
    for (const op of ops) tx.addOperation(op);
    tx.setTimeout(txTimeoutSeconds(options.timeout));
    const built = tx.build();
    outputAccountXdr(built.toEnvelope().toXDR('base64'), options.json, {
      publicKey,
      network: netConfig.name,
    });
  } catch (error: unknown) {
    failAccountCommand(redactSecrets(errorMessageOf(error)), options.json, 'Error managing data:');
  }
}
