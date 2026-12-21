import { Command } from 'commander';
import {
  Account,
  Contract,
  StrKey,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { parseCliScValArg } from './soroban-invoke.js';
import { SIMULATION_SOURCE_ACCOUNT, resolveNetwork } from '../network.js';
import { redactSecrets } from '../security/redact.js';
import { validateEndpointUrl } from '../security/url-guard.js';
import { errorSafe } from '../utils/logger.js';

export interface TraceEventNode {
  kind: 'event' | 'error';
  eventType: string;
  contractId?: string;
  inSuccessfulContractCall: boolean;
  topics: unknown[];
  data: unknown;
}

export interface TraceCallFrame {
  contractId: string;
  method: string;
  args: unknown[];
  returnValue?: unknown;
  hasReturn: boolean;
  failed: boolean;
  error?: string;
  inSuccessfulContractCall: boolean;
  events: TraceEventNode[];
  children: TraceCallFrame[];
}

export interface TraceResult {
  source: 'simulation' | 'transaction';
  network: string;
  status: 'success' | 'error';
  txHash?: string;
  error?: string;
  frames: TraceCallFrame[];
  rootEvents: TraceEventNode[];
}

/**
 * JSON serializer that safely converts BigInt and Buffer/Uint8Array values.
 */
export function formatJsonSafe(value: unknown, indent = 2): string {
  return redactSecrets(
    JSON.stringify(
      value,
      (_key, val: unknown) => {
        if (typeof val === 'bigint') {
          return val.toString();
        }
        if (val instanceof Uint8Array || Buffer.isBuffer(val)) {
          return Buffer.from(val).toString('hex');
        }
        return val;
      },
      indent,
    ),
  );
}

function formatInlineValue(value: unknown): string {
  if (value === undefined) {
    return 'void';
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return `0x${Buffer.from(value).toString('hex')}`;
  }
  return formatJsonSafe(value, 0);
}

/**
 * Safely decodes an `xdr.ScVal` via `scValToNative()`, falling back to a readable
 * string representation if decoding throws (e.g. for ScError or unsupported variants).
 */
export function safeDecodeScVal(val: xdr.ScVal): unknown {
  try {
    return scValToNative(val);
  } catch {
    return val.toXDR('base64');
  }
}

function decodeContractIdFromTopic(topicVal: unknown, fallback?: string): string {
  if (typeof topicVal === 'string') {
    return topicVal;
  }
  if (topicVal instanceof Uint8Array && topicVal.length === 32) {
    return StrKey.encodeContract(Buffer.from(topicVal));
  }
  return fallback ?? 'unknown';
}

function normalizeDiagnosticEvent(raw: xdr.DiagnosticEvent | string): xdr.DiagnosticEvent {
  if (typeof raw === 'string') {
    return xdr.DiagnosticEvent.fromXDR(raw, 'base64');
  }
  return raw;
}

/**
 * Extracts `xdr.DiagnosticEvent[]` from a `TransactionMeta` (v3 or v4).
 */
export function extractDiagnosticEventsFromMeta(
  metaInput: xdr.TransactionMeta | string | undefined,
): xdr.DiagnosticEvent[] {
  if (!metaInput) {
    return [];
  }
  const meta =
    typeof metaInput === 'string' ? xdr.TransactionMeta.fromXDR(metaInput, 'base64') : metaInput;

  if (meta.type === 'v3') {
    const sorobanMeta = meta.v3.sorobanMeta;
    return sorobanMeta ? sorobanMeta.diagnosticEvents : [];
  }
  if (meta.type === 'v4') {
    return meta.v4.diagnosticEvents;
  }
  return [];
}

/**
 * Reconstructs a nested cross-contract call hierarchy from Soroban diagnostic events.
 */
export function buildTraceTree(
  rawEvents: Array<xdr.DiagnosticEvent | string>,
  overallFailed = false,
): { frames: TraceCallFrame[]; rootEvents: TraceEventNode[] } {
  const frames: TraceCallFrame[] = [];
  const rootEvents: TraceEventNode[] = [];
  const stack: TraceCallFrame[] = [];

  for (const raw of rawEvents) {
    const diagEvent = normalizeDiagnosticEvent(raw);
    const inSuccessfulContractCall = diagEvent.inSuccessfulContractCall;
    const contractEvent = diagEvent.event;
    const eventType = contractEvent.type.name;
    const rawContractId = contractEvent.contractId?.value;
    const eventContractId =
      rawContractId && rawContractId.length === 32
        ? StrKey.encodeContract(Buffer.from(rawContractId))
        : undefined;

    if (contractEvent.body.type !== 'v0') {
      continue;
    }
    const bodyV0 = contractEvent.body.v0;
    const topics = bodyV0.topics.map((t: xdr.ScVal) => safeDecodeScVal(t));
    const data = safeDecodeScVal(bodyV0.data);

    const firstTopic = topics[0];

    if (eventType === 'diagnostic' && firstTopic === 'fn_call') {
      const contractId = decodeContractIdFromTopic(topics[1], eventContractId);
      const method = typeof topics[2] === 'string' ? topics[2] : String(topics[2] ?? 'unknown');
      const args = Array.isArray(data) ? data : data === undefined ? [] : [data];

      const frame: TraceCallFrame = {
        contractId,
        method,
        args,
        hasReturn: false,
        failed: !inSuccessfulContractCall,
        inSuccessfulContractCall,
        events: [],
        children: [],
      };

      const parent = stack[stack.length - 1];
      if (parent) {
        parent.children.push(frame);
      } else {
        frames.push(frame);
      }
      stack.push(frame);
      continue;
    }

    if (eventType === 'diagnostic' && firstTopic === 'fn_return') {
      const current = stack.pop();
      if (current) {
        current.returnValue = data;
        current.hasReturn = true;
        if (!inSuccessfulContractCall) {
          current.failed = true;
        }
      } else {
        rootEvents.push({
          kind: 'event',
          eventType,
          contractId: eventContractId,
          inSuccessfulContractCall,
          topics,
          data,
        });
      }
      continue;
    }

    const isErrorEvent = eventType === 'diagnostic' && firstTopic === 'error';
    const node: TraceEventNode = {
      kind: isErrorEvent ? 'error' : 'event',
      eventType,
      contractId: eventContractId,
      inSuccessfulContractCall,
      topics,
      data,
    };

    const current = stack[stack.length - 1];
    if (current) {
      current.events.push(node);
      if (isErrorEvent) {
        current.failed = true;
        const errTopic = topics[1] !== undefined ? formatInlineValue(topics[1]) : 'HostError';
        const errData = data !== undefined ? `: ${formatInlineValue(data)}` : '';
        current.error = `${errTopic}${errData}`;
      }
    } else {
      rootEvents.push(node);
    }
  }

  // Any frames left open on the stack never returned (unwound/panicked).
  if (overallFailed) {
    for (const unreturned of stack) {
      unreturned.failed = true;
    }
  }

  return { frames, rootEvents };
}

function renderEventNode(node: TraceEventNode, indent: string, lines: string[]): void {
  const topicsStr = node.topics.map((t) => formatInlineValue(t)).join(', ');
  const dataStr = formatInlineValue(node.data);
  if (node.kind === 'error') {
    lines.push(`${indent}❌ [ERROR] (${topicsStr}) => ${dataStr}`);
  } else {
    const tag = node.eventType.toUpperCase();
    const contractSuffix = node.contractId ? ` [${node.contractId}]` : '';
    lines.push(`${indent}• [${tag}]${contractSuffix} (${topicsStr}) => ${dataStr}`);
  }
}

function renderFrame(frame: TraceCallFrame, depth: number, lines: string[]): void {
  const indent = '  '.repeat(depth);
  const childIndent = '  '.repeat(depth + 1);
  const argsStr = frame.args.map((a) => formatInlineValue(a)).join(', ');
  const marker = frame.failed ? '❌ [ERROR]' : '▸';
  lines.push(`${indent}${marker} ${frame.contractId}.${frame.method}(${argsStr})`);

  for (const ev of frame.events) {
    renderEventNode(ev, childIndent, lines);
  }

  for (const child of frame.children) {
    renderFrame(child, depth + 1, lines);
  }

  if (frame.hasReturn) {
    lines.push(`${childIndent}↩ ${formatInlineValue(frame.returnValue)}`);
  } else if (frame.failed) {
    const reason = frame.error ? ` (${frame.error})` : '';
    lines.push(`${childIndent}💥 Frame aborted without return${reason}`);
  }
}

/**
 * Formats a `TraceResult` as a human-readable indented call tree.
 */
export function formatTraceTree(trace: TraceResult): string {
  const lines: string[] = [];
  const statusIcon = trace.status === 'success' ? '✅' : '❌';
  const headerTarget =
    trace.source === 'transaction' ? `transaction ${trace.txHash}` : 'simulation';
  lines.push(`${statusIcon} Trace for ${headerTarget} (${trace.network})`);

  if (trace.error) {
    lines.push(`❌ Error: ${trace.error}`);
  }

  if (trace.frames.length === 0 && trace.rootEvents.length === 0) {
    lines.push('No diagnostic or contract events found.');
    return lines.join('\n');
  }

  for (const frame of trace.frames) {
    renderFrame(frame, 0, lines);
  }

  for (const ev of trace.rootEvents) {
    renderEventNode(ev, '', lines);
  }

  return lines.join('\n');
}

export const contractCommand = new Command('contract').description(
  'Inspect and trace Soroban smart contracts',
);

contractCommand
  .command('trace')
  .description('Visualize Soroban diagnostic events and nested cross-contract call trees')
  .argument('[contractId]', 'Contract ID (C...) for live simulation')
  .argument('[method]', 'Method name for live simulation')
  .argument(
    '[args...]',
    'Arguments (JSON values or typed prefixes like address:G..., u32:1, i128:100)',
  )
  .option('--tx-hash <hash>', 'Confirmed transaction hash to trace instead of live simulation')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option('--allow-http', 'Allow http://localhost endpoints for local development')
  .option(
    '-s, --source <address>',
    'Source account address used for live simulation',
    SIMULATION_SOURCE_ACCOUNT,
  )
  .option('--json', 'Export the structured call tree as JSON')
  .action(
    async (
      contractId: string | undefined,
      method: string | undefined,
      args: string[],
      options: {
        txHash?: string;
        network: string;
        rpcUrl?: string;
        allowHttp?: boolean;
        source: string;
        json?: boolean;
      },
      command: Command,
    ) => {
      try {
        if (options.txHash && contractId) {
          console.error('❌ Specify either --tx-hash <hash> or <contractId> <method>, not both.');
          process.exitCode = 1;
          return;
        }

        if (!options.txHash && (!contractId || !method)) {
          console.error('❌ Provide either --tx-hash <hash> or <contractId> <method> [args...].');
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
        validateEndpointUrl(rpcUrl, { allowHttpLocalhost: options.allowHttp === true });
        const server = new rpc.Server(rpcUrl, {
          allowHttp: options.allowHttp === true && rpcUrl.startsWith('http://'),
        });

        let trace: TraceResult;

        if (options.txHash) {
          const txResponse = await server.getTransaction(options.txHash);
          if (txResponse.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
            console.error(`❌ Transaction not found: ${options.txHash}`);
            process.exitCode = 1;
            return;
          }

          const failed = txResponse.status === rpc.Api.GetTransactionStatus.FAILED;
          const diagEvents = extractDiagnosticEventsFromMeta(txResponse.resultMetaXdr);
          const { frames, rootEvents } = buildTraceTree(diagEvents, failed);

          trace = {
            source: 'transaction',
            network: netConfig.name,
            status: failed ? 'error' : 'success',
            txHash: options.txHash,
            error: failed ? 'Transaction failed on-chain' : undefined,
            frames,
            rootEvents,
          };
        } else {
          if (!StrKey.isValidContract(contractId!)) {
            console.error(`❌ Invalid Soroban contract ID: "${contractId}"`);
            process.exitCode = 1;
            return;
          }

          const contract = new Contract(contractId!);
          const scValArgs = args.map((argStr) => parseCliScValArg(argStr));
          const account = new Account(options.source, '0');
          const tx = new TransactionBuilder(account, {
            fee: '100',
            networkPassphrase: netConfig.networkPassphrase,
          })
            .addOperation(contract.call(method!, ...scValArgs))
            .setTimeout(30)
            .build();

          const simResult = await server.simulateTransaction(tx);
          const isError = rpc.Api.isSimulationError(simResult);
          const diagEvents = simResult.events ?? [];
          const { frames, rootEvents } = buildTraceTree(diagEvents, isError);

          trace = {
            source: 'simulation',
            network: netConfig.name,
            status: isError ? 'error' : 'success',
            error: isError ? redactSecrets(simResult.error) : undefined,
            frames,
            rootEvents,
          };
        }

        if (options.json) {
          console.log(formatJsonSafe(trace));
        } else {
          console.log(formatTraceTree(trace));
        }

        if (trace.status === 'error') {
          process.exitCode = 1;
        }
      } catch (error: unknown) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        errorSafe('❌ Error:', message);
        process.exitCode = 1;
      }
    },
  );
