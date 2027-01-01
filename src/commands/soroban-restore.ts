import { Command } from 'commander';
import {
  Account,
  Contract,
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
import { validateEndpointUrl } from '../security/url-guard.js';
import { errorSafe } from '../utils/logger.js';
import { withSpinner } from '../ui/spinner.js';

const DEFAULT_FEE = '100';
const DEFAULT_POLL_ATTEMPTS = 30;
const DEFAULT_POLL_INTERVAL_MS = 1_000;

export interface SorobanRestoreOptions {
  contract?: string;
  method?: string;
  args?: string[];
  ledgerKey?: string[];
  network: string;
  rpcUrl?: string;
  allowHttp?: boolean;
  source?: string;
  secret?: string;
  dryRun?: boolean;
  json?: boolean;
}

export interface SorobanRestoreResult {
  network: string;
  source: string;
  ledgerKeys: number;
  restoreRequired: boolean;
  estimatedFee: string | null;
  dryRun: boolean;
  hash?: string;
  status?: string;
}

function parseLedgerKeys(values: string[] | undefined): xdr.LedgerKey[] {
  return (values ?? []).map((value) => {
    try {
      return xdr.LedgerKey.fromXDR(value, 'base64');
    } catch (error) {
      throw new Error(
        `Invalid --ledger-key value: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  });
}

function pollTransactionResult(
  server: rpc.Server,
  hash: string,
  maxAttempts = DEFAULT_POLL_ATTEMPTS,
  intervalMs = DEFAULT_POLL_INTERVAL_MS,
): Promise<rpc.Api.GetTransactionResponse> {
  return (async () => {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const response = await server.getTransaction(hash);
      if (response.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) return response;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    throw new Error(
      `Transaction ${hash} was not confirmed within ${maxAttempts} polling attempts.`,
    );
  })();
}

function buildTransaction(
  sourceAccount: Account,
  networkPassphrase: string,
  operation: ReturnType<typeof Operation.restoreFootprint>,
  transactionData: xdr.SorobanTransactionData,
  fee: string,
) {
  return new TransactionBuilder(sourceAccount, { fee, networkPassphrase })
    .addOperation(operation)
    .setSorobanData(transactionData)
    .setTimeout(30)
    .build();
}

function buildInvocation(
  source: string,
  contractId: string,
  method: string,
  args: string[],
  networkPassphrase: string,
  network: string,
) {
  const scArgs = args.map((value) => parseCliScValArg(value, network));
  return new TransactionBuilder(new Account(source, '0'), {
    fee: DEFAULT_FEE,
    networkPassphrase,
  })
    .addOperation(new Contract(contractId).call(method, ...scArgs))
    .setTimeout(30)
    .build();
}

async function simulateRestore(
  server: rpc.Server,
  source: string,
  networkPassphrase: string,
  explicitKeys: xdr.LedgerKey[],
  invocation: ReturnType<typeof buildInvocation> | undefined,
): Promise<{
  transactionData: xdr.SorobanTransactionData;
  minResourceFee: string;
  invocationHadRestore: boolean;
}> {
  if (invocation) {
    const simulation = await server.simulateTransaction(invocation);
    if (rpc.Api.isSimulationError(simulation))
      throw new Error(`Simulation failed: ${simulation.error}`);
    if (!rpc.Api.isSimulationRestore(simulation)) {
      return {
        transactionData: simulation.transactionData.build(),
        minResourceFee: simulation.minResourceFee,
        invocationHadRestore: false,
      };
    }
    return {
      transactionData: simulation.restorePreamble.transactionData.build(),
      minResourceFee: simulation.restorePreamble.minResourceFee,
      invocationHadRestore: true,
    };
  }

  const sourceAccount = new Account(source, '0');
  const data = new SorobanDataBuilder().setReadWrite(explicitKeys).build();
  const restore = buildTransaction(
    sourceAccount,
    networkPassphrase,
    Operation.restoreFootprint({}),
    data,
    DEFAULT_FEE,
  );
  const simulation = await server.simulateTransaction(restore);
  if (rpc.Api.isSimulationError(simulation))
    throw new Error(`Simulation failed: ${simulation.error}`);
  const transactionData = rpc.Api.isSimulationRestore(simulation)
    ? simulation.restorePreamble.transactionData.build()
    : simulation.transactionData.build();
  const minResourceFee = rpc.Api.isSimulationRestore(simulation)
    ? simulation.restorePreamble.minResourceFee
    : simulation.minResourceFee;
  return { transactionData, minResourceFee, invocationHadRestore: true };
}

export async function runSorobanRestore(
  options: SorobanRestoreOptions,
  targetNetwork: string,
): Promise<SorobanRestoreResult> {
  const netConfig = resolveNetwork(targetNetwork);
  const savedConfig = readConfig();
  const rpcUrl =
    options.rpcUrl || savedEndpoint(savedConfig, netConfig, 'rpcUrl') || netConfig.rpcUrl;
  validateEndpointUrl(rpcUrl, { allowHttpLocalhost: options.allowHttp === true });

  const explicitKeys = parseLedgerKeys(options.ledgerKey);
  const hasInvocation = options.contract !== undefined || options.method !== undefined;
  if (hasInvocation && (!options.contract || !options.method)) {
    throw new Error('--contract and --method must be provided together.');
  }
  if (hasInvocation && explicitKeys.length > 0) {
    throw new Error('Choose either --contract/--method or --ledger-key, not both.');
  }
  if (!hasInvocation && explicitKeys.length === 0) {
    throw new Error('Provide --contract and --method, or at least one --ledger-key.');
  }

  const contractId = options.contract
    ? resolveAddressOrAlias(options.contract, netConfig.name)
    : undefined;
  if (contractId && !StrKey.isValidContract(contractId)) {
    throw new Error(`Invalid Soroban contract ID: "${contractId}"`);
  }

  const secret = options.secret || process.env.LOOM_SECRET_KEY;
  if (!options.dryRun && !secret) {
    throw new Error(
      'A signing secret is required unless --dry-run is set. Pass --secret <S...> or set LOOM_SECRET_KEY.',
    );
  }
  const signer = secret ? Keypair.fromSecret(secret) : undefined;
  const source = options.source
    ? resolveAddressOrAlias(options.source, netConfig.name)
    : signer?.publicKey() || SIMULATION_SOURCE_ACCOUNT;
  if (!StrKey.isValidEd25519PublicKey(source))
    throw new Error(`Invalid source account: "${source}"`);

  const server = new rpc.Server(rpcUrl, {
    allowHttp: options.allowHttp === true && rpcUrl.startsWith('http://'),
  });
  const invocation = contractId
    ? buildInvocation(
        source,
        contractId,
        options.method!,
        options.args ?? [],
        netConfig.networkPassphrase,
        netConfig.name,
      )
    : undefined;
  const simulation = await simulateRestore(
    server,
    source,
    netConfig.networkPassphrase,
    explicitKeys,
    invocation,
  );

  if (!simulation.invocationHadRestore) {
    return {
      network: netConfig.name,
      source,
      ledgerKeys: 0,
      restoreRequired: false,
      estimatedFee: simulation.minResourceFee,
      dryRun: true,
    };
  }

  const sourceAccount = options.dryRun ? new Account(source, '0') : await server.getAccount(source);
  const transaction = buildTransaction(
    sourceAccount,
    netConfig.networkPassphrase,
    Operation.restoreFootprint({}),
    simulation.transactionData,
    simulation.minResourceFee,
  );

  if (options.dryRun) {
    return {
      network: netConfig.name,
      source,
      ledgerKeys: simulation.transactionData.resources.footprint.readWrite.length,
      restoreRequired: true,
      estimatedFee: simulation.minResourceFee,
      dryRun: true,
    };
  }

  transaction.sign(signer!);
  const submitted = await server.sendTransaction(transaction);
  if (submitted.status === 'ERROR') {
    throw new Error(`Transaction submission failed with status ${submitted.status}.`);
  }
  const confirmed = await pollTransactionResult(server, submitted.hash);
  if (confirmed.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`Transaction ${submitted.hash} failed with status ${confirmed.status}.`);
  }
  return {
    network: netConfig.name,
    source,
    ledgerKeys: simulation.transactionData.resources.footprint.readWrite.length,
    restoreRequired: true,
    estimatedFee: simulation.minResourceFee,
    dryRun: false,
    hash: submitted.hash,
    status: confirmed.status,
  };
}

export const sorobanRestoreCommand = new Command('restore')
  .description('Restore archived Soroban contract ledger entries')
  .option('--contract <contractId>', 'Contract ID (C...) or @alias')
  .option('--method <name>', 'Contract method to simulate before restoring')
  .argument('[args...]', 'Invocation arguments (JSON values or typed prefixes)')
  .option(
    '--ledger-key <base64...>',
    'Explicit base64 XDR ledger key (repeatable)',
    (value, previous: string[] = []) => [...previous, value],
  )
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option('--allow-http', 'Allow http://localhost endpoints for local development')
  .option('-s, --source <address>', 'Source account public key or @alias')
  .option('--secret <secretKey>', 'Signing secret key (or set LOOM_SECRET_KEY)')
  .option('--dry-run', 'Print the restore footprint summary and estimated fee without submitting')
  .option('--json', 'Output result as JSON')
  .action(async (args: string[], options: SorobanRestoreOptions, command: Command) => {
    try {
      const savedConfig = readConfig();
      const targetNetwork =
        command.getOptionValueSource('network') === 'cli'
          ? options.network
          : savedConfig.network || options.network || 'testnet';
      const result = await withSpinner(
        options.dryRun ? 'Simulating Soroban restore...' : 'Restoring Soroban footprint...',
        () => runSorobanRestore({ ...options, args }, targetNetwork),
        { json: options.json },
      );
      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
      } else if (!result.restoreRequired) {
        console.log('Simulation succeeded; no restoration is required.');
      } else {
        console.log(
          `Restored ${result.ledgerKeys} ledger entr${result.ledgerKeys === 1 ? 'y' : 'ies'}.`,
        );
        console.log(`Estimated fee: ${result.estimatedFee} stroops`);
        if (result.dryRun) console.log('Mode:        dry-run (not submitted)');
        else console.log(`Tx Hash:     ${result.hash}\nStatus:      ${result.status}`);
      }
    } catch (error: unknown) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      if (options.json)
        errorSafe(JSON.stringify(sanitizeError({ error: message, hint: getErrorHints(error) })));
      else {
        errorSafe('Error restoring Soroban footprint:', message);
        printErrorHints(error);
      }
      process.exitCode = 1;
    }
  });
