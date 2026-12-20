import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import {
  interpolateValue,
  parseVarOptions,
  runWorkflow,
  validateWorkflowDefinition,
  type WorkflowDefinition,
} from '../runner.js';
import { scriptCommand } from '../../commands/script.js';

const SRC_KEY = Keypair.random().publicKey();
const DST_KEY = Keypair.random().publicKey();
const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 9));

describe('Declarative multi-step workflow runner and loom script run (#127)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'loom-script-test-'));
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('parses --var options and detects cyclic, forward, and unresolved references before step 1', () => {
    expect(parseVarOptions(['AMOUNT=25', 'NOTE=hello=world'])).toEqual({
      AMOUNT: '25',
      NOTE: 'hello=world',
    });
    expect(() => parseVarOptions(['INVALID'])).toThrow(/Invalid --var/);

    expect(() => validateWorkflowDefinition({ steps: [] })).toThrow(/non-empty "steps"/);
    expect(() =>
      validateWorkflowDefinition({
        steps: [
          { id: 'dup', type: 'assert' },
          { id: 'dup', type: 'assert' },
        ],
      }),
    ).toThrow(/Duplicate step id/);

    expect(() =>
      validateWorkflowDefinition({
        steps: [{ id: 's1', type: 'bogus' as never }],
      }),
    ).toThrow(/Unsupported step type/);

    // Cyclic dependency between step A and step B
    expect(() =>
      validateWorkflowDefinition({
        steps: [
          { id: 'a', type: 'assert', params: { actual: '${steps.b.val}' } },
          { id: 'b', type: 'assert', params: { actual: '${steps.a.val}' } },
        ],
      }),
    ).toThrow(/Cyclic step dependency/);

    // Forward reference to later step
    expect(() =>
      validateWorkflowDefinition({
        steps: [
          { id: 'first', type: 'assert', params: { actual: '${steps.second.val}' } },
          { id: 'second', type: 'assert', params: { actual: 'ok' } },
        ],
      }),
    ).toThrow(/references later step "second"/);

    // Unresolved step, env, var, and unknown namespace
    expect(() =>
      validateWorkflowDefinition({
        steps: [{ id: 's1', type: 'assert', params: { actual: '${steps.ghost.x}' } }],
      }),
    ).toThrow(/Unresolved step reference/);

    expect(() =>
      validateWorkflowDefinition(
        { steps: [{ id: 's1', type: 'assert', params: { actual: '${env.MISSING_VAR}' } }] },
        {},
        {},
      ),
    ).toThrow(/Unresolved env reference/);

    expect(() =>
      validateWorkflowDefinition({
        steps: [{ id: 's1', type: 'assert', params: { actual: '${vars.NOPE}' } }],
      }),
    ).toThrow(/Unresolved variable reference/);

    expect(() =>
      validateWorkflowDefinition({
        steps: [{ id: 's1', type: 'assert', params: { actual: '${other.foo}' } }],
      }),
    ).toThrow(/Unknown reference namespace/);
  });

  it('executes multi-step workflows chaining outputs across account.fund, soroban.simulate, tx.build, xdr.validate, and assert', async () => {
    const workflow: WorkflowDefinition = {
      name: 'full-pipeline',
      network: 'testnet',
      vars: { AMOUNT: '15' },
      steps: [
        { id: 'fund', type: 'account.fund', params: { account: SRC_KEY } },
        {
          id: 'sim',
          type: 'soroban.simulate',
          params: { contractId: CONTRACT_ID, method: 'hello', caller: '${steps.fund.account}' },
        },
        {
          id: 'build',
          type: 'tx.build',
          params: {
            source: '${steps.fund.account}',
            destination: DST_KEY,
            amount: '${vars.AMOUNT}',
            sequence: '42',
          },
        },
        {
          id: 'validate',
          type: 'xdr.validate',
          params: { xdr: '${steps.build.xdr}' },
        },
        {
          id: 'check',
          type: 'assert',
          params: {
            actual: '${steps.validate.valid}',
            equals: true,
            notEquals: false,
          },
        },
        {
          id: 'checkEnv',
          type: 'assert',
          params: {
            actual: 'net=${env.NETWORK}:${steps.sim.retval}',
            contains: 'testnet:world',
          },
        },
      ],
    };

    const report = await runWorkflow(workflow, {
      env: { NETWORK: 'testnet' },
      vars: { AMOUNT: '20' },
      executors: {
        fundAccount: async (account, network) => ({ account, funded: true, network }),
        simulateSoroban: async () => ({ retval: 'world' }),
      },
    });

    expect(report.success).toBe(true);
    expect(report.steps).toHaveLength(6);
    expect(report.steps.every((s) => s.status === 'passed')).toBe(true);
    expect(report.steps[2].outputs.amount).toBe('20');
    expect(report.steps[3].outputs.valid).toBe(true);
    expect(report.steps[3].outputs.envelopeType).toBe('v1');

    // Dry-run mode skips network executors cleanly
    const dryReport = await runWorkflow(workflow, {
      env: { NETWORK: 'testnet' },
      dryRun: true,
    });
    // In dry-run, steps.sim.retval is not returned by stub -> checkEnv fails cleanly unless dry-run avoids referencing missing field
    expect(dryReport.dryRun).toBe(true);
    expect(dryReport.steps[0].status).toBe('dry-run');
    expect(dryReport.steps[1].status).toBe('dry-run');
  });

  it('stops on first failure by default and continues when --continue-on-error is enabled', async () => {
    const failingWorkflow: WorkflowDefinition = {
      name: 'failing-flow',
      steps: [
        { id: 'fail1', type: 'assert', params: { actual: 'a', equals: 'b' } },
        { id: 'pass2', type: 'assert', params: { actual: 'ok', equals: 'ok' } },
      ],
    };

    const stopReport = await runWorkflow(failingWorkflow);
    expect(stopReport.success).toBe(false);
    expect(stopReport.steps).toHaveLength(1);
    expect(stopReport.steps[0].status).toBe('failed');

    const contReport = await runWorkflow(failingWorkflow, { continueOnError: true });
    expect(contReport.success).toBe(false);
    expect(contReport.steps).toHaveLength(2);
    expect(contReport.steps[0].status).toBe('failed');
    expect(contReport.steps[1].status).toBe('passed');

    // Interpolation helper handles arrays and nested objects
    expect(
      interpolateValue([{ msg: 'hi ${vars.NAME}' }, 42], {
        steps: {},
        vars: { NAME: 'loom' },
        env: {},
      }),
    ).toEqual([{ msg: 'hi loom' }, 42]);
  });

  it('executes loom script run via CLI in text, --json, --dry-run, and failure modes', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const wfPath = join(tempDir, 'workflow.json');
    writeFileSync(
      wfPath,
      JSON.stringify({
        name: 'cli-workflow',
        network: 'testnet',
        vars: { AMT: '5' },
        steps: [
          {
            id: 'build',
            type: 'tx.build',
            params: { source: SRC_KEY, destination: DST_KEY, amount: '${vars.AMT}' },
          },
          { id: 'verify', type: 'xdr.validate', params: { xdr: '${steps.build.xdr}' } },
          { id: 'ok', type: 'assert', params: { actual: '${steps.verify.valid}', equals: true } },
        ],
      }),
    );

    await scriptCommand.parseAsync(['node', 'script', 'run', wfPath, '--var', 'AMT=9']);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Result: SUCCESS'));
    expect(process.exitCode).toBeUndefined();

    logSpy.mockClear();
    await scriptCommand.parseAsync(['node', 'script', 'run', wfPath, '--dry-run', '--json']);
    const jsonReport = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(jsonReport).toMatchObject({ name: 'cli-workflow', success: true, dryRun: true });
    expect(jsonReport.steps).toHaveLength(3);

    // Failing workflow sets exitCode = 1
    const badPath = join(tempDir, 'bad-wf.json');
    writeFileSync(
      badPath,
      JSON.stringify({
        name: 'bad-wf',
        steps: [{ id: 'f', type: 'assert', params: { actual: 'x', contains: 'z' } }],
      }),
    );
    await scriptCommand.parseAsync(['node', 'script', 'run', badPath]);
    expect(process.exitCode).toBe(1);

    // Missing file sets exitCode = 1 in both text and --json modes
    process.exitCode = undefined;
    await scriptCommand.parseAsync(['node', 'script', 'run', join(tempDir, 'missing.json')]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Workflow error:'));
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    errorSpy.mockClear();
    await scriptCommand.parseAsync([
      'node',
      'script',
      'run',
      join(tempDir, 'missing.json'),
      '--json',
    ]);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0]))).toMatchObject({ success: false });
    expect(process.exitCode).toBe(1);
  });
});
