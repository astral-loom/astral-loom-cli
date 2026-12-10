import { Command } from 'commander';
import { StrKey, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import Table from 'cli-table3';
import { readConfig } from './config.js';
import { resolveNetwork } from '../network.js';

export interface DecodedSorobanEvent {
  id: string;
  type: string;
  ledger: number;
  ledgerClosedAt: string;
  contractId: string;
  topics: unknown[];
  value: unknown;
  txHash: string;
}

export function formatBigIntSafe(value: unknown, pretty = false): string {
  return JSON.stringify(
    value,
    (_key, val: unknown) => (typeof val === 'bigint' ? val.toString() : val),
    pretty ? 2 : undefined,
  );
}

export function safeDecodeScVal(val: xdr.ScVal): unknown {
  try {
    const decoded: unknown = scValToNative(val);
    if (decoded === undefined && val.type !== 'scvVoid') {
      return val.toXDR('base64');
    }
    return decoded;
  } catch {
    return val.toXDR('base64');
  }
}

function parsePositiveInt(raw: string, label: string): number | null {
  if (!/^\d+$/.test(raw)) {
    console.error(`❌ Invalid ${label}: "${raw}". Expected a positive integer.`);
    process.exitCode = 1;
    return null;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    console.error(`❌ Invalid ${label}: "${raw}". Expected a positive integer.`);
    process.exitCode = 1;
    return null;
  }
  return parsed;
}

function truncateContractId(id: string): string {
  if (id.length <= 12) return id;
  return `${id.slice(0, 6)}...${id.slice(-4)}`;
}

export const sorobanEventsCommand = new Command('soroban-events')
  .description('Inspect Soroban smart contract events from RPC')
  .option('-c, --contract <contractId>', 'Filter by Soroban contract ID (C...)')
  .option(
    '-s, --start-ledger <number>',
    'Starting ledger sequence number (defaults to latest ledger - 100)',
  )
  .option('-l, --limit <number>', 'Maximum number of events to return', '20')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option('--json', 'Output raw decoded events as JSON')
  .action(
    async (
      options: {
        contract?: string;
        startLedger?: string;
        limit: string;
        network: string;
        rpcUrl?: string;
        json?: boolean;
      },
      command: Command,
    ) => {
      try {
        if (options.contract && !StrKey.isValidContract(options.contract)) {
          console.error(`❌ Invalid Soroban contract ID: "${options.contract}"`);
          process.exitCode = 1;
          return;
        }

        const limit = parsePositiveInt(options.limit, 'limit');
        if (limit === null) return;

        let startLedger: number | undefined;
        if (options.startLedger !== undefined) {
          const parsedLedger = parsePositiveInt(options.startLedger, 'start ledger');
          if (parsedLedger === null) return;
          startLedger = parsedLedger;
        }

        const savedConfig = readConfig();
        const isCliNetwork = command.getOptionValueSource('network') === 'cli';
        const targetNetwork = isCliNetwork
          ? options.network
          : savedConfig.network || options.network || 'testnet';
        const netConfig = resolveNetwork(targetNetwork);
        const rpcUrl = options.rpcUrl || savedConfig.rpcUrl || netConfig.rpcUrl;

        const server = new rpc.Server(rpcUrl);

        if (startLedger === undefined) {
          const latest = await server.getLatestLedger();
          startLedger = Math.max(1, latest.sequence - 100);
        }

        const filters: rpc.Api.EventFilter[] = options.contract
          ? [{ type: 'contract', contractIds: [options.contract] }]
          : [];

        const response = await server.getEvents({
          startLedger,
          filters,
          limit,
        });

        const decodedEvents: DecodedSorobanEvent[] = response.events.map((ev) => ({
          id: ev.id,
          type: ev.type,
          ledger: ev.ledger,
          ledgerClosedAt: ev.ledgerClosedAt,
          contractId: ev.contractId ? ev.contractId.contractId() : '',
          topics: ev.topic.map((t) => safeDecodeScVal(t)),
          value: safeDecodeScVal(ev.value),
          txHash: ev.txHash,
        }));

        if (options.json) {
          console.log(
            formatBigIntSafe(
              {
                network: netConfig.name,
                startLedger,
                latestLedger: response.latestLedger,
                events: decodedEvents,
              },
              true,
            ),
          );
          return;
        }

        console.log(
          `Soroban events on ${netConfig.name} (startLedger=${startLedger}, latestLedger=${response.latestLedger})\n`,
        );

        if (decodedEvents.length === 0) {
          console.log('No events found.');
          return;
        }

        const table = new Table({
          head: ['Ledger', 'Type', 'Contract', 'Topics', 'Value'],
          style: { head: ['cyan'] },
        });

        for (const ev of decodedEvents) {
          table.push([
            String(ev.ledger),
            ev.type,
            ev.contractId ? truncateContractId(ev.contractId) : '-',
            formatBigIntSafe(ev.topics),
            formatBigIntSafe(ev.value),
          ]);
        }

        console.log(table.toString());
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        console.error('❌ Error fetching Soroban events:', message);
        process.exitCode = 1;
      }
    },
  );
