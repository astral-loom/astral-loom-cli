import { Command } from 'commander';
import { FeeBumpTransaction, Transaction } from '@stellar/stellar-sdk';
import { CliNetworkConfig } from '../network.js';

export interface DryRunSimulationSummary {
  minResourceFee?: string;
  returnValue?: unknown;
}

export interface DryRunSummaryInput {
  network: CliNetworkConfig;
  tx: Transaction | FeeBumpTransaction;
  simulation?: DryRunSimulationSummary;
  json?: boolean;
}

export interface DryRunSummaryPayload {
  dryRun: true;
  network: string;
  networkPassphrase: string;
  type: 'transaction' | 'fee_bump';
  hash: string;
  source: string;
  feeSource?: string;
  sequence: string;
  fee: string;
  signatureCount: number;
  signed: boolean;
  operations: string[];
  xdr: string;
  simulation?: DryRunSimulationSummary;
}

export function addDryRunOption(command: Command): Command {
  return command.option(
    '--dry-run',
    'Validate and summarize the transaction offline without submitting to the network',
  );
}

export function addPrintXdrOption(command: Command): Command {
  return command.option('--print-xdr', 'Print the unsigned base64 transaction XDR envelope');
}

function serializeJson(value: unknown): string {
  return JSON.stringify(value, (_key, val) => (typeof val === 'bigint' ? val.toString() : val));
}

export function renderDryRunSummary({ network, tx, simulation, json }: DryRunSummaryInput): string {
  const isFeeBump = tx instanceof FeeBumpTransaction;
  const innerTx = isFeeBump ? tx.innerTransaction : tx;
  const operations = innerTx.operations.map((op) => op.type);
  const signatureCount = tx.signatures.length;

  const payload: DryRunSummaryPayload = {
    dryRun: true,
    network: network.name,
    networkPassphrase: network.networkPassphrase,
    type: isFeeBump ? 'fee_bump' : 'transaction',
    hash: Buffer.from(tx.hash()).toString('hex'),
    source: innerTx.source,
    ...(isFeeBump ? { feeSource: tx.feeSource } : {}),
    sequence: innerTx.sequence,
    fee: tx.fee,
    signatureCount,
    signed: signatureCount > 0,
    operations,
    xdr: tx.toXDR(),
    ...(simulation ? { simulation } : {}),
  };

  if (json) {
    return serializeJson(payload);
  }

  const lines = [
    '🧪 Dry Run Summary (not submitted to network)',
    `Network: ${payload.network}`,
    `Type: ${payload.type}`,
    `Hash: ${payload.hash}`,
    `Source: ${payload.source}`,
  ];

  if (payload.feeSource) {
    lines.push(`Fee Source: ${payload.feeSource}`);
  }

  lines.push(
    `Sequence: ${payload.sequence}`,
    `Fee: ${payload.fee} stroops`,
    `Signatures: ${payload.signatureCount} (${payload.signed ? 'signed' : 'unsigned'})`,
    `Operations (${payload.operations.length}): ${payload.operations.join(', ') || 'none'}`,
  );

  if (simulation?.minResourceFee !== undefined) {
    lines.push(`Min Resource Fee: ${simulation.minResourceFee} stroops`);
  }

  if (simulation?.returnValue !== undefined) {
    lines.push(`Return Value: ${serializeJson(simulation.returnValue)}`);
  }

  return lines.join('\n');
}
