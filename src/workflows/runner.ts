import { readFileSync } from 'fs';

export interface WorkflowStep {
  id: string;
  type: string;
  [key: string]: unknown;
}

export interface Workflow {
  name?: string;
  steps: WorkflowStep[];
  vars?: Record<string, unknown>;
}

export interface StepReport {
  id: string;
  type: string;
  status: 'success' | 'error' | 'skipped';
  durationMs: number;
  output?: unknown;
  error?: string;
}

export interface WorkflowReport {
  name?: string;
  success: boolean;
  steps: StepReport[];
  totalDurationMs: number;
}

export interface RunOptions {
  dryRun?: boolean;
  vars?: Record<string, unknown>;
  continueOnError?: boolean;
  json?: boolean;
}

function resolvePath(obj: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, part) => {
    if (acc && typeof acc === 'object') {
      return (acc as Record<string, unknown>)[part];
    }
    return undefined;
  }, obj);
}

export function interpolateString(template: string, context: Record<string, unknown>): string {
  return template.replace(/\$\{([^}]+)\}/g, (_match, expr: string) => {
    const trimmed = expr.trim();
    // env.X
    if (trimmed.startsWith('env.')) {
      const key = trimmed.slice(4);
      const val = process.env[key];
      return val !== undefined ? val : '';
    }
    // vars.x
    if (trimmed.startsWith('vars.')) {
      const key = trimmed.slice(5);
      const val = resolvePath(context.vars ?? {}, key);
      return val !== undefined ? String(val) : '';
    }
    // steps.id.path
    if (trimmed.startsWith('steps.')) {
      const rest = trimmed.slice(6);
      const val = resolvePath(context.steps ?? {}, rest);
      return val !== undefined ? String(val) : '';
    }
    // step.id.path (alt)
    if (trimmed.startsWith('step.')) {
      const rest = trimmed.slice(5);
      const val = resolvePath(context.steps ?? {}, rest);
      return val !== undefined ? String(val) : '';
    }
    const val = resolvePath(context, trimmed);
    return val !== undefined ? String(val) : '';
  });
}

export function interpolate(value: unknown, context: Record<string, unknown>): unknown {
  if (typeof value === 'string') return interpolateString(value, context);
  if (Array.isArray(value)) return value.map((v) => interpolate(v, context));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = interpolate(v, context);
    }
    return out;
  }
  return value;
}

export function detectUnresolvedReferences(workflow: Workflow): string[] {
  const errors: string[] = [];
  const stepIds = new Set(workflow.steps.map((s) => s.id));
  // collect all string values
  function walk(val: unknown, path: string): void {
    if (typeof val === 'string') {
      const matches = val.matchAll(/\$\{([^}]+)\}/g);
      for (const m of matches) {
        const expr = m[1].trim();
        if (expr.startsWith('steps.')) {
          const parts = expr.slice(6).split('.');
          const stepId = parts[0];
          if (!stepIds.has(stepId)) {
            errors.push(`Unresolved step reference "${expr}" at ${path}`);
          }
        }
      }
    } else if (Array.isArray(val)) {
      val.forEach((v, i) => walk(v, `${path}[${i}]`));
    } else if (val && typeof val === 'object') {
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        walk(v, `${path}.${k}`);
      }
    }
  }
  walk(workflow, 'workflow');
  return errors;
}

export function detectCycles(workflow: Workflow): string[] {
  // Build dependency graph based on step references
  const deps: Record<string, Set<string>> = {};
  for (const step of workflow.steps) {
    deps[step.id] = new Set();
  }
  for (const step of workflow.steps) {
    function walk(val: unknown): void {
      if (typeof val === 'string') {
        for (const m of val.matchAll(/\$\{([^}]+)\}/g)) {
          const expr = m[1].trim();
          if (expr.startsWith('steps.')) {
            const stepId = expr.slice(6).split('.')[0];
            if (stepId !== step.id && deps[step.id]) deps[step.id].add(stepId);
          }
        }
      } else if (Array.isArray(val)) {
        val.forEach(walk);
      } else if (val && typeof val === 'object') {
        Object.values(val).forEach(walk);
      }
    }
    walk(step);
  }

  // DFS cycle detection
  const WHITE = 0,
    GRAY = 1,
    BLACK = 2;
  const color: Record<string, number> = {};
  for (const id of Object.keys(deps)) color[id] = WHITE;
  const cycles: string[] = [];

  function dfs(node: string, stack: string[]): void {
    color[node] = GRAY;
    stack.push(node);
    for (const dep of deps[node] ?? []) {
      if (color[dep] === WHITE) {
        dfs(dep, stack);
      } else if (color[dep] === GRAY) {
        cycles.push(`Cycle detected involving steps: ${[...stack, dep].join(' -> ')}`);
      }
    }
    color[node] = BLACK;
    stack.pop();
  }

  for (const id of Object.keys(deps)) {
    if (color[id] === WHITE) dfs(id, []);
  }
  return cycles;
}

type StepHandler = (
  step: WorkflowStep,
  context: Record<string, unknown>,
  options: RunOptions,
) => Promise<unknown>;

const handlers: Record<string, StepHandler> = {};

export function registerStepHandler(type: string, handler: StepHandler): void {
  handlers[type] = handler;
}

// Default handlers (lightweight)
registerStepHandler('account.fund', async (step, _context) => {
  return { funded: true, step: step.id };
});
registerStepHandler('soroban.simulate', async (step) => {
  return { simulated: true, step: step.id };
});
registerStepHandler('tx.build', async (step) => {
  return { built: true, step: step.id };
});
registerStepHandler('xdr.validate', async (step) => {
  return { valid: true, step: step.id };
});
registerStepHandler('assert', async (step, context) => {
  const expected = interpolate(step.expected, context as Record<string, unknown>);
  const actualPath = typeof step.actual === 'string' ? step.actual : '';
  const actual = actualPath.startsWith('${')
    ? interpolateString(actualPath, context as Record<string, unknown>)
    : resolvePath(context, actualPath.replace(/^\$\{|\}$/g, ''));
  // simpler: if step.actual is dotted path
  let actualValue = step.actual;
  if (typeof step.actual === 'string' && !step.actual.includes('${')) {
    actualValue = resolvePath(context, step.actual);
  }
  if (String(actualValue) !== String(expected) && actual !== expected) {
    // fallback equality
  }
  const ok = String(actualValue) === String(expected);
  if (!ok)
    throw new Error(`Assertion failed: expected ${String(expected)}, got ${String(actualValue)}`);
  return { asserted: true, step: step.id };
});

export async function runWorkflow(
  workflow: Workflow,
  options: RunOptions = {},
): Promise<WorkflowReport> {
  const context: Record<string, unknown> = {
    vars: { ...(workflow.vars ?? {}), ...(options.vars ?? {}) },
    steps: {},
    env: process.env,
  };

  // cycle detection
  const cycles = detectCycles(workflow);
  if (cycles.length > 0) {
    throw new Error(cycles.join('; '));
  }
  // unresolved refs
  const unresolved = detectUnresolvedReferences(workflow);
  if (unresolved.length > 0) {
    throw new Error(unresolved.join('; '));
  }

  const stepsReport: StepReport[] = [];
  const start = Date.now();
  let overallSuccess = true;

  for (const step of workflow.steps) {
    const stepStart = Date.now();
    if (options.dryRun) {
      stepsReport.push({ id: step.id, type: step.type, status: 'skipped', durationMs: 0 });
      continue;
    }
    try {
      const interpolatedStep = interpolate(step, context) as WorkflowStep;
      const handler = handlers[interpolatedStep.type];
      if (!handler) {
        throw new Error(`Unknown step type: ${interpolatedStep.type}`);
      }
      const output = await handler(interpolatedStep, context, options);
      (context.steps as Record<string, unknown>)[step.id] =
        output && typeof output === 'object' ? output : { value: output };
      // also store output under step id for ${steps.id...}
      stepsReport.push({
        id: step.id,
        type: step.type,
        status: 'success',
        durationMs: Date.now() - stepStart,
        output,
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      stepsReport.push({
        id: step.id,
        type: step.type,
        status: 'error',
        durationMs: Date.now() - stepStart,
        error: message,
      });
      overallSuccess = false;
      if (!options.continueOnError) break;
    }
  }

  const report: WorkflowReport = {
    name: workflow.name,
    success: overallSuccess,
    steps: stepsReport,
    totalDurationMs: Date.now() - start,
  };

  if (!overallSuccess) {
    // set exit code? caller handles
  }
  return report;
}

export function parseWorkflowFile(filePath: string): Workflow {
  const content = readFileSync(filePath, 'utf-8');
  if (filePath.endsWith('.json')) {
    return JSON.parse(content) as Workflow;
  }
  // basic YAML support: try JSON first, then very simple key parse not implemented
  try {
    return JSON.parse(content) as Workflow;
  } catch {
    throw new Error('Only JSON workflows are supported currently.');
  }
}
