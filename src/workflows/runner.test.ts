import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  interpolateString,
  interpolate,
  detectUnresolvedReferences,
  detectCycles,
  registerStepHandler,
  runWorkflow,
  parseWorkflowFile,
  type Workflow,
} from './runner.js';

describe('workflow runner', () => {
  const origEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...origEnv };
  });

  describe('interpolateString', () => {
    it('resolves env vars', () => {
      process.env.TEST_LOOM_VAR = 'hello';
      expect(interpolateString('x-${env.TEST_LOOM_VAR}', {})).toBe('x-hello');
      expect(interpolateString('${env.MISSING_VAR_XYZ}', {})).toBe('');
    });

    it('resolves vars', () => {
      const ctx = { vars: { a: '1', nested: { b: '2' } } };
      expect(interpolateString('${vars.a}', ctx)).toBe('1');
      expect(interpolateString('${vars.nested.b}', ctx)).toBe('2');
      expect(interpolateString('${vars.missing}', ctx)).toBe('');
    });

    it('resolves steps and step aliases', () => {
      const ctx = { steps: { s1: { out: 'ok' } } };
      expect(interpolateString('${steps.s1.out}', ctx)).toBe('ok');
      expect(interpolateString('${step.s1.out}', ctx)).toBe('ok');
      expect(interpolateString('${steps.s1.missing}', ctx)).toBe('');
    });

    it('resolves direct context paths', () => {
      const ctx = { foo: 'bar', nested: { x: 'y' } };
      expect(interpolateString('${foo}', ctx)).toBe('bar');
      expect(interpolateString('${nested.x}', ctx)).toBe('y');
      expect(interpolateString('${nope}', ctx)).toBe('');
    });

    it('handles non-object traversal safely', () => {
      expect(interpolateString('${a.b.c}', { a: 'str' })).toBe('');
      expect(interpolateString('${a.b}', { a: null })).toBe('');
    });
  });

  describe('interpolate', () => {
    it('handles strings, arrays, objects, and primitives', () => {
      const ctx = { vars: { v: 'X' } };
      expect(interpolate('${vars.v}', ctx)).toBe('X');
      expect(interpolate(['${vars.v}', 1], ctx)).toEqual(['X', 1]);
      expect(interpolate({ a: '${vars.v}', b: 2 }, ctx)).toEqual({ a: 'X', b: 2 });
      expect(interpolate(5, ctx)).toBe(5);
      expect(interpolate(null, ctx)).toBeNull();
    });
  });

  describe('detectUnresolvedReferences', () => {
    it('finds missing step references in nested structures', () => {
      const wf: Workflow = {
        steps: [
          {
            id: 'a',
            type: 'assert',
            nested: { arr: ['${steps.missing.out}'] },
          },
        ],
      };
      const errs = detectUnresolvedReferences(wf);
      expect(errs.length).toBe(1);
      expect(errs[0]).toContain('steps.missing');
    });

    it('returns empty for valid references', () => {
      const wf: Workflow = {
        steps: [
          { id: 'a', type: 'tx.build' },
          { id: 'b', type: 'assert', value: '${steps.a.built}' },
        ],
      };
      expect(detectUnresolvedReferences(wf)).toEqual([]);
    });

    it('ignores non-step expressions and non-string values', () => {
      const wf: Workflow = {
        steps: [{ id: 'a', type: 'assert', n: 5, v: '${vars.x}', e: '${env.Y}' }],
      };
      expect(detectUnresolvedReferences(wf)).toEqual([]);
    });
  });

  describe('detectCycles', () => {
    it('detects a cycle', () => {
      const wf: Workflow = {
        steps: [
          { id: 'a', type: 'assert', x: '${steps.b.v}' },
          { id: 'b', type: 'assert', x: '${steps.a.v}' },
        ],
      };
      const cycles = detectCycles(wf);
      expect(cycles.length).toBeGreaterThan(0);
      expect(cycles[0]).toContain('Cycle detected');
    });

    it('returns empty for acyclic graph', () => {
      const wf: Workflow = {
        steps: [
          { id: 'a', type: 'tx.build' },
          { id: 'b', type: 'assert', x: '${steps.a.built}' },
        ],
      };
      expect(detectCycles(wf)).toEqual([]);
    });

    it('handles nested arrays and objects in step values', () => {
      const wf: Workflow = {
        steps: [
          { id: 'a', type: 'assert', arr: ['${steps.b.v}'], obj: { k: '${steps.b.v}' } },
          { id: 'b', type: 'assert', x: '${steps.a.v}' },
        ],
      };
      expect(detectCycles(wf).length).toBeGreaterThan(0);
    });

    it('ignores self references and non-step expressions', () => {
      const wf: Workflow = {
        steps: [{ id: 'a', type: 'assert', x: '${steps.a.v}', y: '${vars.z}', n: 1 }],
      };
      expect(detectCycles(wf)).toEqual([]);
    });
  });

  describe('runWorkflow', () => {
    it('runs default handlers successfully', async () => {
      const wf: Workflow = {
        name: 'demo',
        vars: { a: '1' },
        steps: [
          { id: 's1', type: 'account.fund' },
          { id: 's2', type: 'soroban.simulate' },
          { id: 's3', type: 'tx.build' },
          { id: 's4', type: 'xdr.validate' },
        ],
      };
      const report = await runWorkflow(wf, { vars: { b: '2' } });
      expect(report.success).toBe(true);
      expect(report.name).toBe('demo');
      expect(report.steps).toHaveLength(4);
      expect(report.steps.every((s) => s.status === 'success')).toBe(true);
      expect(report.totalDurationMs).toBeGreaterThanOrEqual(0);
    });

    it('supports dry-run', async () => {
      const wf: Workflow = { steps: [{ id: 's1', type: 'tx.build' }] };
      const report = await runWorkflow(wf, { dryRun: true });
      expect(report.success).toBe(true);
      expect(report.steps[0].status).toBe('skipped');
    });

    it('stops on error by default', async () => {
      const wf: Workflow = {
        steps: [
          { id: 's1', type: 'unknown.type' },
          { id: 's2', type: 'tx.build' },
        ],
      };
      const report = await runWorkflow(wf);
      expect(report.success).toBe(false);
      expect(report.steps).toHaveLength(1);
      expect(report.steps[0].status).toBe('error');
      expect(report.steps[0].error).toContain('Unknown step type');
    });

    it('continues on error when requested', async () => {
      const wf: Workflow = {
        steps: [
          { id: 's1', type: 'unknown.type' },
          { id: 's2', type: 'tx.build' },
        ],
      };
      const report = await runWorkflow(wf, { continueOnError: true });
      expect(report.success).toBe(false);
      expect(report.steps).toHaveLength(2);
      expect(report.steps[1].status).toBe('success');
    });

    it('throws on cycles and unresolved refs', async () => {
      const cyc: Workflow = {
        steps: [
          { id: 'a', type: 'assert', x: '${steps.b.v}' },
          { id: 'b', type: 'assert', x: '${steps.a.v}' },
        ],
      };
      await expect(runWorkflow(cyc)).rejects.toThrow(/Cycle detected/);

      const unres: Workflow = {
        steps: [{ id: 'a', type: 'assert', x: '${steps.nope.v}' }],
      };
      await expect(runWorkflow(unres)).rejects.toThrow(/Unresolved step reference/);
    });

    it('handles non-Error thrown values', async () => {
      registerStepHandler('test.throw-string', async () => {
        throw 'boom';
      });
      const wf: Workflow = { steps: [{ id: 's1', type: 'test.throw-string' }] };
      const report = await runWorkflow(wf);
      expect(report.success).toBe(false);
      expect(report.steps[0].error).toBe('boom');
    });

    it('stores primitive outputs wrapped as value', async () => {
      registerStepHandler('test.primitive', async () => 42);
      const wf: Workflow = {
        steps: [
          { id: 's1', type: 'test.primitive' },
          { id: 's2', type: 'assert', actual: '${steps.s1.value}', expected: '42' },
        ],
      };
      const report = await runWorkflow(wf);
      expect(report.success).toBe(true);
    });

    it('assert handler passes and fails', async () => {
      const okWf: Workflow = {
        steps: [
          { id: 's1', type: 'tx.build' },
          { id: 's2', type: 'assert', actual: '${steps.s1.built}', expected: 'true' },
        ],
      };
      const okReport = await runWorkflow(okWf);
      expect(okReport.success).toBe(true);

      const failWf: Workflow = {
        steps: [
          { id: 's1', type: 'tx.build' },
          { id: 's2', type: 'assert', actual: '${steps.s1.built}', expected: 'false' },
        ],
      };
      const failReport = await runWorkflow(failWf);
      expect(failReport.success).toBe(false);
      expect(failReport.steps[1].error).toContain('Assertion failed');
    });

    it('assert handler resolves dotted paths and interpolated actuals', async () => {
      const dotted: Workflow = {
        steps: [
          { id: 's1', type: 'tx.build' },
          { id: 's2', type: 'assert', actual: 'steps.s1.built', expected: 'true' },
        ],
      };
      expect((await runWorkflow(dotted)).success).toBe(true);

      const interp: Workflow = {
        steps: [
          { id: 's1', type: 'tx.build' },
          { id: 's2', type: 'assert', actual: '${steps.s1.built}', expected: 'true' },
        ],
      };
      expect((await runWorkflow(interp)).success).toBe(true);
    });

    it('assert handler handles non-string actual', async () => {
      const wf: Workflow = {
        steps: [{ id: 's1', type: 'assert', actual: 5, expected: '5' }],
      };
      expect((await runWorkflow(wf)).success).toBe(true);
    });
  });

  describe('parseWorkflowFile', () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'loom-wf-'));
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it('parses .json files', () => {
      const p = join(dir, 'wf.json');
      writeFileSync(p, JSON.stringify({ name: 'x', steps: [] }));
      expect(parseWorkflowFile(p)).toEqual({ name: 'x', steps: [] });
    });

    it('parses non-.json files containing JSON', () => {
      const p = join(dir, 'wf.txt');
      writeFileSync(p, JSON.stringify({ steps: [] }));
      expect(parseWorkflowFile(p)).toEqual({ steps: [] });
    });

    it('throws for non-JSON content', () => {
      const p = join(dir, 'wf.yaml');
      writeFileSync(p, 'name: x\nsteps: []\n');
      expect(() => parseWorkflowFile(p)).toThrow(/Only JSON workflows/);
    });
  });
});
