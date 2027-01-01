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
import { parseCliScValArg } from '../soroban/scval-parser.js';
import { SIMULATION_SOURCE_ACCOUNT, resolveNetwork, savedEndpoint } from '../network.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';

export type LedgerMutation = 'CREATED' | 'UPDATED' | 'DELETED';

export interface StateDiffChange {
  status: LedgerMutation;
  key: Record<string, unknown>;
  before: unknown | null;
  after: unknown | null;
}

export interface StateDiffReport {
  status: 'success' | 'restore' | 'error';
  source: 'simulation' | 'xdr';
  network?: string;
  contractId?: string;
  method?: string;
  minResourceFee?: string;
  restoreMinResourceFee?: string;
  error?: string;
  readOnly: Array<Record<string, unknown>>;
  readWrite: Array<Record<string, unknown>>;
  changes: Record<LedgerMutation, StateDiffChange[]>;
  noMutations: boolean | null;
}

function safeDecodeScVal(value: xdr.ScVal): unknown {
  try {
    return scValToNative(value);
  } catch {
    return value.toXDR('base64');
  }
}

function jsonSafe(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, item: unknown) => {
      if (typeof item === 'bigint') return item.toString();
      if (item instanceof Uint8Array) return Buffer.from(item).toString('hex');
      return item;
    },
    2,
  );
}

export function decodeLedgerKey(key: xdr.LedgerKey): Record<string, unknown> {
  if (key.type === 'contractData') {
    return {
      type: 'contractData',
      contractId: Address.fromScAddress(key.contractData.contract).toString(),
      contractKey: safeDecodeScVal(key.contractData.key),
      durability: key.contractData.durability.name,
    };
  }
  return { type: key.type, decoded: key.toJSON(), xdr: key.toXDR('base64') };
}

function decodeEntry(entry: xdr.LedgerEntry | null): unknown | null {
  if (!entry) return null;
  if (entry.data.type === 'contractData') {
    return {
      type: 'contractData',
      value: safeDecodeScVal(entry.data.contractData.val),
    };
  }
  return { type: entry.data.type, xdr: entry.toXDR('base64') };
}

function emptyChanges(): Record<LedgerMutation, StateDiffChange[]> {
  return { CREATED: [], UPDATED: [], DELETED: [] };
}

export function decodeStateChanges(
  stateChanges: readonly rpc.Api.LedgerEntryChange[] = [],
): Record<LedgerMutation, StateDiffChange[]> {
  const changes = emptyChanges();
  for (const change of stateChanges) {
    const status: LedgerMutation = !change.before
      ? 'CREATED'
      : !change.after
        ? 'DELETED'
        : 'UPDATED';
    changes[status].push({
      status,
      key: decodeLedgerKey(change.key),
      before: decodeEntry(change.before),
      after: decodeEntry(change.after),
    });
  }
  return changes;
}

function decodeFootprintKeys(keys: xdr.LedgerKey[]): Array<Record<string, unknown>> {
  return keys.map(decodeLedgerKey);
}

export function formatStateDiff(report: StateDiffReport): string {
  const lines = [`Contract state diff (${report.status})`];
  if (report.contractId && report.method) {
    lines.push(`Call: ${report.contractId}.${report.method} (${report.network ?? 'network'})`);
  }
  if (report.minResourceFee !== undefined) {
    lines.push(`Min resource fee: ${report.minResourceFee} stroops`);
  }
  if (report.restoreMinResourceFee !== undefined) {
    lines.push(`Restore min resource fee: ${report.restoreMinResourceFee} stroops`);
  }
  if (report.error) lines.push(`Error: ${report.error}`);
  lines.push(
    `Footprint: ${report.readOnly.length} read-only, ${report.readWrite.length} read-write key(s)`,
  );
  if (report.noMutations) lines.push('No ledger entries were mutated by this simulation.');
  if (report.noMutations === null) {
    lines.push('State changes were not provided by the RPC response.');
  }
  const table = new Table({
    head: ['Mutation', 'Ledger key', 'Before', 'After'],
    style: { head: ['cyan'] },
  });
  for (const status of ['CREATED', 'UPDATED', 'DELETED'] as const) {
    for (const change of report.changes[status]) {
      table.push([
        status,
        jsonSafe(change.key).replace(/\s+/g, ' '),
        jsonSafe(change.before).replace(/\s+/g, ' '),
        jsonSafe(change.after).replace(/\s+/g, ' '),
      ]);
    }
  }
  if (report.noMutations === false) lines.push(table.toString());
  lines.push('Read-only footprint keys:');
  lines.push(...report.readOnly.map((key) => `  ${jsonSafe(key).replace(/\s+/g, ' ')}`));
  lines.push('Read-write footprint keys:');
  lines.push(...report.readWrite.map((key) => `  ${jsonSafe(key).replace(/\s+/g, ' ')}`));
  return lines.join('\n');
}

function reportFromSimulation(
  response: rpc.Api.SimulateTransactionResponse,
  source: 'simulation' | 'xdr',
  network: string,
  contractId?: string,
  method?: string,
): StateDiffReport {
  if (rpc.Api.isSimulationError(response)) {
    return {
      status: 'error',
      source,
      network,
      contractId,
      method,
      error: redactSecrets(response.error),
      readOnly: [],
      readWrite: [],
      changes: emptyChanges(),
      noMutations: null,
    };
  }
  const restoreMinResourceFee = rpc.Api.isSimulationRestore(response)
    ? response.restorePreamble.minResourceFee
    : undefined;
  const status = restoreMinResourceFee !== undefined ? 'restore' : 'success';
  const footprint = response.transactionData.build().resources.footprint;
  const changes = decodeStateChanges(response.stateChanges);
  return {
    status,
    source,
    network,
    contractId,
    method,
    minResourceFee: response.minResourceFee,
    ...(restoreMinResourceFee !== undefined ? { restoreMinResourceFee } : {}),
    readOnly: decodeFootprintKeys(footprint.readOnly),
    readWrite: decodeFootprintKeys(footprint.readWrite),
    changes,
    noMutations:
      response.stateChanges === undefined
        ? null
        : Object.values(changes).every((items) => items.length === 0),
  };
}

export const contractStateDiffCommand = new Command('state-diff')
  .description('Preview Soroban ledger footprint and storage changes from simulation')
  .argument('[contractId]', 'Contract ID (C...) for live simulation')
  .argument('[method]', 'Method name for live simulation')
  .argument('[args...]', 'Arguments (JSON values or typed prefixes like address:G..., u32:1)')
  .option('--xdr <txXdr>', 'Simulate an existing transaction envelope from base64 XDR')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option(
    '-s, --source <address>',
    'Source account address used for a call simulation',
    SIMULATION_SOURCE_ACCOUNT,
  )
  .option('--json', 'Output footprint and state changes as JSON')
  .action(
    async (
      contractId: string | undefined,
      method: string | undefined,
      args: string[],
      options: {
        xdr?: string;
        network: string;
        rpcUrl?: string;
        source: string;
        json?: boolean;
      },
      command: Command,
    ) => {
      try {
        if (
          options.xdr ? contractId !== undefined || method !== undefined : !contractId || !method
        ) {
          throw new Error('Provide either --xdr <txXdr> or <contractId> <method> [args...].');
        }
        if (!options.xdr && !StrKey.isValidContract(contractId!)) {
          throw new Error(`Invalid Soroban contract ID: "${contractId}"`);
        }
        const savedConfig = readConfig();
        const targetNetwork =
          command.getOptionValueSource('network') === 'cli'
            ? options.network
            : savedConfig.network || options.network || 'testnet';
        const network = resolveNetwork(targetNetwork);
        const server = new rpc.Server(
          options.rpcUrl || savedEndpoint(savedConfig, network, 'rpcUrl') || network.rpcUrl,
        );
        let tx: ReturnType<typeof TransactionBuilder.fromXDR>;
        let source: 'simulation' | 'xdr';
        if (options.xdr) {
          tx = TransactionBuilder.fromXDR(options.xdr, network.networkPassphrase);
          source = 'xdr';
        } else {
          const operation = new Contract(contractId!).call(
            method!,
            ...args.map((arg) => parseCliScValArg(arg)),
          );
          tx = new TransactionBuilder(new Account(options.source, '0'), {
            fee: '100',
            networkPassphrase: network.networkPassphrase,
          })
            .addOperation(operation)
            .setTimeout(30)
            .build();
          source = 'simulation';
        }
        const response = await server.simulateTransaction(tx);
        const report = reportFromSimulation(response, source, network.name, contractId, method);
        if (options.json) {
          console.log(jsonSafe(report));
        } else {
          console.log(formatStateDiff(report));
        }
        if (report.status !== 'success') process.exitCode = 1;
      } catch (error: unknown) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        if (options.json) {
          errorSafe(jsonSafe({ status: 'error', error: message }));
        } else {
          errorSafe('Contract state diff failed:', message);
        }
        process.exitCode = 1;
      }
    },
  );
