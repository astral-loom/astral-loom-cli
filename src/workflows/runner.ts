import {
  Account,
  Asset,
  BASE_FEE,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { resolveNetwork } from '../network.js';

export type WorkflowStepType =
  'account.fund' | 'soroban.simulate' | 'tx.build' | 'xdr.validate' | 'assert';

export interface WorkflowStepDefinition {
  id: string;
  type: WorkflowStepType;
  params?: Record<string, unknown>;
}

export interface WorkflowDefinition {
  name?: string;
  network?: string;
  vars?: Record<string, string>;
  steps: WorkflowStepDefinition[];
}

export interface WorkflowStepResult {
  id: string;
  type: WorkflowStepType;
  status: 'passed' | 'failed' | 'dry-run';
  durationMs: number;
  outputs: Record<string, unknown>;
  error?: string;
}

export interface WorkflowExecutionReport {
  name: string;
  network: string;
  dryRun: boolean;
  success: boolean;
  totalDurationMs: number;
  steps: WorkflowStepResult[];
}

export interface WorkflowExecutors {
  fundAccount?: (account: string, network: string) => Promise<Record<string, unknown>>;
  simulateSoroban?: (
    params: Record<string, unknown>,
    network: string,
  ) => Promise<Record<string, unknown>>;
}

export interface RunWorkflowOptions {
  vars?: Record<string, string>;
  env?: NodeJS.ProcessEnv;
  dryRun?: boolean;
  continueOnError?: boolean;
  executors?: WorkflowExecutors;
}

const VALID_STEP_TYPES = new Set<WorkflowStepType>([
  'account.fund',
  'soroban.simulate',
  'tx.build',
  'xdr.validate',
  'assert',
]);

const TEMPLATE_PATTERN = /\$\{([^}]+)\}/g;

export function parseVarOptions(rawVars: string[] = []): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const entry of rawVars) {
    const eq = entry.indexOf('=');
    if (eq <= 0) {
      throw new Error(`Invalid --var "${entry}". Expected "key=value".`);
    }
    const key = entry.slice(0, eq).trim();
    const val = entry.slice(eq + 1);
    vars[key] = val;
  }
  return vars;
}

function collectReferences(value: unknown, refs: string[]): void {
  if (typeof value === 'string') {
    let match: RegExpExecArray | null;
    const regex = new RegExp(TEMPLATE_PATTERN.source, 'g');
    while ((match = regex.exec(value)) !== null) {
      refs.push(match[1].trim());
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectReferences(item, refs);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value as Record<string, unknown>)) {
      collectReferences(child, refs);
    }
  }
}

export function validateWorkflowDefinition(
  workflow: WorkflowDefinition,
  runtimeVars: Record<string, string> = {},
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!workflow || !Array.isArray(workflow.steps) || workflow.steps.length === 0) {
    throw new Error('Workflow must define a non-empty "steps" array.');
  }

  const allStepIds = new Set<string>();
  const stepDeps = new Map<string, string[]>();
  const stepIndex = new Map<string, number>();

  for (let i = 0; i < workflow.steps.length; i++) {
    const step = workflow.steps[i];
    if (!step.id || typeof step.id !== 'string') {
      throw new Error(`Step at index ${i} is missing a valid string "id".`);
    }
    if (allStepIds.has(step.id)) {
      throw new Error(`Duplicate step id "${step.id}".`);
    }
    if (!VALID_STEP_TYPES.has(step.type)) {
      throw new Error(`Unsupported step type "${String(step.type)}" on step "${step.id}".`);
    }
    allStepIds.add(step.id);
    stepIndex.set(step.id, i);
  }

  const combinedVars = { ...(workflow.vars ?? {}), ...runtimeVars };

  for (let i = 0; i < workflow.steps.length; i++) {
    const step = workflow.steps[i];
    const refs: string[] = [];
    collectReferences(step.params ?? {}, refs);
    const deps: string[] = [];

    for (const ref of refs) {
      const parts = ref.split('.');
      if (parts[0] === 'steps') {
        const targetStepId = parts[1];
        if (!targetStepId || !allStepIds.has(targetStepId) || parts.length < 3) {
          throw new Error(`Unresolved step reference "\${${ref}}" in step "${step.id}".`);
        }
        deps.push(targetStepId);
      } else if (parts[0] === 'env') {
        const envKey = parts[1];
        if (!envKey || env[envKey] === undefined) {
          throw new Error(`Unresolved env reference "\${${ref}}" in step "${step.id}".`);
        }
      } else if (parts[0] === 'vars') {
        const varKey = parts[1];
        if (!varKey || !Object.hasOwn(combinedVars, varKey)) {
          throw new Error(`Unresolved variable reference "\${${ref}}" in step "${step.id}".`);
        }
      } else {
        throw new Error(`Unknown reference namespace "\${${ref}}" in step "${step.id}".`);
      }
    }

    stepDeps.set(step.id, deps);
  }

  // Detect cycles via DFS before checking topological order
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const detectCycle = (id: string): void => {
    if (visiting.has(id)) {
      throw new Error(`Cyclic step dependency detected involving step "${id}".`);
    }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of stepDeps.get(id) ?? []) {
      detectCycle(dep);
    }
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of allStepIds) {
    detectCycle(id);
  }

  // Ensure every referenced step executes strictly earlier in the ordered list
  for (const [id, deps] of stepDeps.entries()) {
    const myIdx = stepIndex.get(id)!;
    for (const dep of deps) {
      if ((stepIndex.get(dep) ?? Infinity) >= myIdx) {
        throw new Error(`Step "${id}" references later step "${dep}" which has not executed yet.`);
      }
    }
  }
}

function resolvePath(root: Record<string, unknown>, parts: string[]): unknown {
  let cursor: unknown = root;
  for (const key of parts) {
    if (cursor === null || cursor === undefined || typeof cursor !== 'object') {
      return undefined;
    }
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return cursor;
}

export function interpolateValue(
  value: unknown,
  context: {
    steps: Record<string, Record<string, unknown>>;
    vars: Record<string, string>;
    env: NodeJS.ProcessEnv;
  },
): unknown {
  if (typeof value === 'string') {
    const exactMatch = value.match(/^\$\{([^}]+)\}$/);
    if (exactMatch) {
      const resolved = resolveRef(exactMatch[1].trim(), context);
      return resolved;
    }
    return value.replace(TEMPLATE_PATTERN, (_m, rawRef: string) => {
      const resolved = resolveRef(rawRef.trim(), context);
      return String(resolved);
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateValue(item, context));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = interpolateValue(v, context);
    }
    return out;
  }
  return value;
}

function resolveRef(
  ref: string,
  context: {
    steps: Record<string, Record<string, unknown>>;
    vars: Record<string, string>;
    env: NodeJS.ProcessEnv;
  },
): unknown {
  const parts = ref.split('.');
  if (parts[0] === 'steps') {
    const val = resolvePath(context.steps, parts.slice(1));
    if (val === undefined) {
      throw new Error(`Unresolved step output "\${${ref}}".`);
    }
    return val;
  }
  if (parts[0] === 'vars') {
    const val = context.vars[parts[1]];
    if (val === undefined) {
      throw new Error(`Unresolved variable "\${${ref}}".`);
    }
    return val;
  }
  if (parts[0] === 'env') {
    const val = context.env[parts[1]];
    if (val === undefined) {
      throw new Error(`Unresolved environment variable "\${${ref}}".`);
    }
    return val;
  }
  throw new Error(`Unknown reference "\${${ref}}".`);
}

async function executeStep(
  step: WorkflowStepDefinition,
  params: Record<string, unknown>,
  networkName: string,
  options: RunWorkflowOptions,
): Promise<Record<string, unknown>> {
  const net = resolveNetwork(networkName);

  if (step.type === 'account.fund') {
    const account =
      typeof params.account === 'string' && params.account.length > 0
        ? params.account
        : Keypair.random().publicKey();
    if (!StrKey.isValidEd25519PublicKey(account)) {
      throw new Error(`Invalid Stellar public key for account.fund: "${account}"`);
    }
    if (options.dryRun) {
      return { account, funded: false, dryRun: true };
    }
    if (options.executors?.fundAccount) {
      return options.executors.fundAccount(account, net.name);
    }
    if (!net.friendbotUrl) {
      throw new Error(`Friendbot is not available on network "${net.name}".`);
    }
    const res = await fetch(`${net.friendbotUrl}?addr=${encodeURIComponent(account)}`);
    if (!res.ok) {
      throw new Error(`Friendbot failed with HTTP ${res.status}`);
    }
    return { account, funded: true, network: net.name };
  }

  if (step.type === 'soroban.simulate') {
    const contractId = String(params.contractId ?? '');
    const method = String(params.method ?? '');
    if (!StrKey.isValidContract(contractId)) {
      throw new Error(`Invalid Soroban contractId: "${contractId}"`);
    }
    if (!method) {
      throw new Error('soroban.simulate requires a non-empty "method" parameter.');
    }
    if (options.dryRun) {
      return { contractId, method, simulated: false, dryRun: true };
    }
    if (options.executors?.simulateSoroban) {
      return options.executors.simulateSoroban(params, net.name);
    }
    throw new Error('No Soroban simulation executor configured for offline workflow run.');
  }

  if (step.type === 'tx.build') {
    const source = String(params.source ?? Keypair.random().publicKey());
    const destination = String(params.destination ?? Keypair.random().publicKey());
    const amount = String(params.amount ?? '10');
    const sequence = String(params.sequence ?? '100');

    if (!StrKey.isValidEd25519PublicKey(source) || !StrKey.isValidEd25519PublicKey(destination)) {
      throw new Error('tx.build requires valid Stellar G... source and destination public keys.');
    }

    const tx = new TransactionBuilder(new Account(source, sequence), {
      fee: BASE_FEE,
      networkPassphrase: net.networkPassphrase,
    })
      .addOperation(
        Operation.payment({
          destination,
          asset: Asset.native(),
          amount,
        }),
      )
      .setTimeout(300)
      .build();

    return {
      xdr: tx.toXDR(),
      hash: Buffer.from(tx.hash()).toString('hex'),
      source,
      destination,
      amount,
    };
  }

  if (step.type === 'xdr.validate') {
    const rawXdr = String(params.xdr ?? '');
    if (!rawXdr) {
      throw new Error('xdr.validate requires a non-empty "xdr" parameter.');
    }
    const envelope = xdr.TransactionEnvelope.fromXDR(rawXdr, 'base64') as unknown as {
      arm?: () => string;
    };
    const envelopeType = typeof envelope.arm === 'function' ? envelope.arm() : 'v1';
    return {
      valid: true,
      envelopeType,
    };
  }

  // assert step
  const actual = params.actual;
  if (Object.hasOwn(params, 'equals') && actual !== params.equals) {
    throw new Error(
      `Assertion failed: expected ${JSON.stringify(actual)} to equal ${JSON.stringify(params.equals)}`,
    );
  }
  if (Object.hasOwn(params, 'notEquals') && actual === params.notEquals) {
    throw new Error(
      `Assertion failed: expected ${JSON.stringify(actual)} not to equal ${JSON.stringify(params.notEquals)}`,
    );
  }
  if (Object.hasOwn(params, 'contains')) {
    const haystack = String(actual ?? '');
    const needle = String(params.contains);
    if (!haystack.includes(needle)) {
      throw new Error(`Assertion failed: expected "${haystack}" to contain "${needle}"`);
    }
  }
  return { asserted: true, actual };
}

export async function runWorkflow(
  workflow: WorkflowDefinition,
  options: RunWorkflowOptions = {},
): Promise<WorkflowExecutionReport> {
  const env = options.env ?? process.env;
  const runtimeVars = options.vars ?? {};
  validateWorkflowDefinition(workflow, runtimeVars, env);

  const vars = { ...(workflow.vars ?? {}), ...runtimeVars };
  const network = workflow.network ?? 'testnet';
  const stepOutputs: Record<string, Record<string, unknown>> = {};
  const results: WorkflowStepResult[] = [];
  const workflowStart = Date.now();
  let success = true;

  for (const step of workflow.steps) {
    const started = Date.now();
    try {
      const resolvedParams = interpolateValue(step.params ?? {}, {
        steps: stepOutputs,
        vars,
        env,
      }) as Record<string, unknown>;

      const outputs = await executeStep(step, resolvedParams, network, options);
      stepOutputs[step.id] = outputs;
      results.push({
        id: step.id,
        type: step.type,
        status: options.dryRun ? 'dry-run' : 'passed',
        durationMs: Date.now() - started,
        outputs,
      });
    } catch (error: unknown) {
      success = false;
      const message = error instanceof Error ? error.message : String(error);
      results.push({
        id: step.id,
        type: step.type,
        status: 'failed',
        durationMs: Date.now() - started,
        outputs: {},
        error: message,
      });
      if (!options.continueOnError) {
        break;
      }
    }
  }

  return {
    name: workflow.name ?? 'unnamed-workflow',
    network,
    dryRun: Boolean(options.dryRun),
    success,
    totalDurationMs: Date.now() - workflowStart,
    steps: results,
  };
}
