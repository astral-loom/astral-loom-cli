import { Command } from 'commander';
import {
  Account,
  Address,
  Keypair,
  Operation,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { parseCliScValArg } from '../soroban/scval-parser.js';
import { resolveAddressOrAlias } from '../config/aliases.js';
import { SIMULATION_SOURCE_ACCOUNT, resolveNetwork, savedEndpoint } from '../network.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';
import { withSpinner } from '../ui/spinner.js';

export type TtlDurability = 'instance' | 'persistent' | 'code';

export const VALID_DURABILITIES: readonly TtlDurability[] = ['instance', 'persistent', 'code'];

export function validateExtendTo(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid --extend-to "${raw}". Must be a positive integer.`);
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid --extend-to "${raw}". Must be a positive integer.`);
  }
  return value;
}

export function validateDurability(raw: string): TtlDurability {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'instance' || normalized === 'persistent' || normalized === 'code') {
    return normalized;
  }
  throw new Error(
    `Invalid --durability "${raw}". Supported values: ${VALID_DURABILITIES.join(', ')}.`,
  );
}

export function buildInstanceLedgerKey(contractId: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

export function buildPersistentLedgerKey(
  contractId: string,
  keySpec: string,
  network?: string,
): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key: parseCliScValArg(keySpec, network),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

export function buildContractCodeLedgerKey(wasmHash: Buffer): xdr.LedgerKey {
  return xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: wasmHash }));
}

export function extractWasmHashFromEntry(entry: xdr.LedgerEntryData): Buffer | undefined {
  if (entry.type !== 'contractData') return undefined;
  const val = entry.contractData.val;
  if (val.type !== 'scvContractInstance') return undefined;
  const executable = val.instance.executable;
  if (executable.type !== 'contractExecutableWasm') return undefined;
  return Buffer.from(executable.wasmHash.toXDR());
}

export interface ExtendTtlOptions {
  contract: string;
  extendTo: string;
  durability: string;
  key?: string;
  network: string;
  rpcUrl?: string;
  source?: string;
  secret?: string;
  dryRun?: boolean;
  json?: boolean;
}

export interface ExtendTtlResult {
  contractId: string;
  durability: TtlDurability;
  network: string;
  extendTo: number;
  previousLiveUntilLedgerSeq: number | null;
  targetLedgerSeq: number;
  feePaid: string;
  dryRun: boolean;
  hash?: string;
  status?: string;
}

async function pollTransactionResult(
  server: rpc.Server,
  hash: string,
  maxAttempts = 20,
  intervalMs = 500,
): Promise<rpc.Api.GetTransactionResponse> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const res = await server.getTransaction(hash);
    if (res.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) {
      return res;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Transaction ${hash} was not confirmed within ${maxAttempts} polling attempts.`);
}

export async function runExtendTtl(
  options: ExtendTtlOptions,
  targetNetwork: string,
): Promise<ExtendTtlResult> {
  const netConfig = resolveNetwork(targetNetwork);
  const savedConfig = readConfig();
  const rpcUrl =
    options.rpcUrl || savedEndpoint(savedConfig, netConfig, 'rpcUrl') || netConfig.rpcUrl;

  const contractId = resolveAddressOrAlias(options.contract, netConfig.name);
  if (!StrKey.isValidContract(contractId)) {
    throw new Error(`Invalid Soroban contract ID: "${contractId}"`);
  }

  const extendTo = validateExtendTo(options.extendTo);
  const durability = validateDurability(options.durability);

  if (durability === 'persistent' && !options.key) {
    throw new Error('--key <scValSpec> is required when --durability is "persistent".');
  }

  const server = new rpc.Server(rpcUrl);

  let ledgerKey: xdr.LedgerKey;
  if (durability === 'instance') {
    ledgerKey = buildInstanceLedgerKey(contractId);
  } else if (durability === 'persistent') {
    ledgerKey = buildPersistentLedgerKey(contractId, options.key!, netConfig.name);
  } else {
    const instanceKey = buildInstanceLedgerKey(contractId);
    const instanceEntries = await server.getLedgerEntries(instanceKey);
    const first = instanceEntries.entries?.[0];
    if (!first) {
      throw new Error(`Contract instance entry not found on-chain for ${contractId}.`);
    }
    const wasmHash = extractWasmHashFromEntry(first.val);
    if (!wasmHash) {
      throw new Error(`Contract ${contractId} does not reference a WASM executable.`);
    }
    ledgerKey = buildContractCodeLedgerKey(wasmHash);
  }

  const entryResp = await server.getLedgerEntries(ledgerKey);
  const latestLedger = entryResp.latestLedger;
  const previousLiveUntilLedgerSeq = entryResp.entries?.[0]?.liveUntilLedgerSeq ?? null;
  const targetLedgerSeq = latestLedger + extendTo;

  const secret = options.secret || process.env.LOOM_SECRET_KEY;
  if (!options.dryRun && !secret) {
    throw new Error(
      'A signing secret is required unless --dry-run is set. Pass --secret <S...> or set LOOM_SECRET_KEY.',
    );
  }

  const signer = secret ? Keypair.fromSecret(secret) : undefined;
  const sourceAddress = options.source
    ? resolveAddressOrAlias(options.source, netConfig.name)
    : signer
      ? signer.publicKey()
      : SIMULATION_SOURCE_ACCOUNT;

  const sourceAccount = options.dryRun
    ? new Account(sourceAddress, '0')
    : await server.getAccount(sourceAddress);

  const sorobanData = new SorobanDataBuilder().setReadOnly([ledgerKey]).build();
  const tx = new TransactionBuilder(sourceAccount, {
    fee: '100',
    networkPassphrase: netConfig.networkPassphrase,
  })
    .addOperation(Operation.extendFootprintTtl({ extendTo }))
    .setSorobanData(sorobanData)
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`Simulation failed: ${sim.error}`);
  }

  const assembled = rpc.assembleTransaction(tx, sim).build();
  const feePaid = assembled.fee;

  if (options.dryRun) {
    return {
      contractId,
      durability,
      network: netConfig.name,
      extendTo,
      previousLiveUntilLedgerSeq,
      targetLedgerSeq,
      feePaid,
      dryRun: true,
    };
  }

  assembled.sign(signer!);
  const sendRes = await server.sendTransaction(assembled);
  if (sendRes.status === 'ERROR') {
    throw new Error(`Transaction submission failed with status ${sendRes.status}.`);
  }

  const pollRes = await pollTransactionResult(server, sendRes.hash);
  if (pollRes.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`Transaction ${sendRes.hash} failed with status ${pollRes.status}.`);
  }

  return {
    contractId,
    durability,
    network: netConfig.name,
    extendTo,
    previousLiveUntilLedgerSeq,
    targetLedgerSeq,
    feePaid,
    dryRun: false,
    hash: sendRes.hash,
    status: pollRes.status,
  };
}

export const sorobanExtendTtlCommand = new Command('extend-ttl')
  .description('Extend the TTL of Soroban contract code, instance, or persistent storage entries')
  .requiredOption('--contract <contractId>', 'Contract ID (C...) or @alias')
  .requiredOption('--extend-to <ledgers>', 'Number of ledgers to extend TTL to (positive integer)')
  .option(
    '--durability <mode>',
    'Storage entry type to extend (instance, persistent, code)',
    'instance',
  )
  .option('--key <scValSpec>', 'Storage key spec (required when --durability is persistent)')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option('-s, --source <address>', 'Source account public key or @alias')
  .option('--secret <secretKey>', 'Signing secret key (or set LOOM_SECRET_KEY)')
  .option('--dry-run', 'Simulate the TTL extension without signing or submitting')
  .option('--json', 'Output result as JSON')
  .action(async (options: ExtendTtlOptions, command: Command) => {
    try {
      const savedConfig = readConfig();
      const isCliNetwork = command.getOptionValueSource('network') === 'cli';
      const targetNetwork = isCliNetwork
        ? options.network
        : savedConfig.network || options.network || 'testnet';

      const result = await withSpinner(
        options.dryRun ? 'Simulating extendFootprintTtl...' : 'Extending Soroban contract TTL...',
        () => runExtendTtl(options, targetNetwork),
        { json: options.json },
      );

      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }

      console.log(`Contract:    ${result.contractId}`);
      console.log(`Durability:  ${result.durability}`);
      console.log(`Network:     ${result.network}`);
      console.log(
        `Prev TTL:    ${result.previousLiveUntilLedgerSeq !== null ? result.previousLiveUntilLedgerSeq : 'unknown'}`,
      );
      console.log(`Target TTL:  ${result.targetLedgerSeq} (+${result.extendTo} ledgers)`);
      console.log(`Fee:         ${result.feePaid} stroops`);
      if (result.dryRun) {
        console.log('Mode:        dry-run (not submitted)');
      } else {
        console.log(`Tx Hash:     ${result.hash}`);
        console.log(`Status:      ${result.status}`);
      }
    } catch (error: unknown) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      if (options.json) {
        errorSafe(JSON.stringify(sanitizeError({ error: message, hint: getErrorHints(error) })));
      } else {
        errorSafe('Error extending TTL:', message);
        printErrorHints(error);
      }
      process.exitCode = 1;
    }
  });

export const sorobanCommand = new Command('soroban')
  .description('Soroban smart contract lifecycle utilities')
  .addCommand(sorobanExtendTtlCommand);
