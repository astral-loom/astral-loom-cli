import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { scriptCommand } from './script.js';
import type { Workflow, WorkflowReport } from '../workflows/runner.js';

vi.mock('fs', () => ({
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
}));

vi.mock('../workflows/runner.js', () => ({
  parseWorkflowFile: vi.fn(),
  runWorkflow: vi.fn(),
}));

describe('script command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('errors when file missing', async () => {
    const fs = await import('fs');
    vi.mocked(fs.existsSync).mockReturnValue(false);
    await scriptCommand.parseAsync(['node', 'script', 'run', 'missing.json']);
    expect(errorSpy).toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('runs workflow and prints steps', async () => {
    const fs = await import('fs');
    const runner = await import('../workflows/runner.js');
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(runner.parseWorkflowFile).mockReturnValue({ steps: [] } as unknown as Workflow);
    vi.mocked(runner.runWorkflow).mockResolvedValue({
      success: true,
      steps: [{ id: 's1', type: 'tx.build', status: 'success', durationMs: 5 }],
      totalDurationMs: 10,
    } as unknown as WorkflowReport);
    await scriptCommand.parseAsync([
      'node',
      'script',
      'run',
      'wf.json',
      '--var',
      'a=1',
      '--continue-on-error',
    ]);
    expect(runner.runWorkflow).toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('s1: success'));
    expect(logSpy).toHaveBeenCalledWith('Overall: success');
  });

  it('outputs json when --json', async () => {
    const fs = await import('fs');
    const runner = await import('../workflows/runner.js');
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(runner.parseWorkflowFile).mockReturnValue({ steps: [] } as unknown as Workflow);
    vi.mocked(runner.runWorkflow).mockResolvedValue({
      success: true,
      steps: [],
      totalDurationMs: 0,
    } as unknown as WorkflowReport);
    await scriptCommand.parseAsync(['node', 'script', 'run', 'wf.json', '--json']);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('"success": true'));
  });

  it('sets exitCode on failure report', async () => {
    const fs = await import('fs');
    const runner = await import('../workflows/runner.js');
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(runner.parseWorkflowFile).mockReturnValue({ steps: [] } as unknown as Workflow);
    vi.mocked(runner.runWorkflow).mockResolvedValue({
      success: false,
      steps: [],
      totalDurationMs: 0,
    } as unknown as WorkflowReport);
    await scriptCommand.parseAsync(['node', 'script', 'run', 'wf.json']);
    expect(process.exitCode).toBe(1);
  });

  it('handles dry-run option', async () => {
    const fs = await import('fs');
    const runner = await import('../workflows/runner.js');
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(runner.parseWorkflowFile).mockReturnValue({ steps: [] } as unknown as Workflow);
    vi.mocked(runner.runWorkflow).mockResolvedValue({
      success: true,
      steps: [],
      totalDurationMs: 0,
    } as unknown as WorkflowReport);
    await scriptCommand.parseAsync(['node', 'script', 'run', 'wf.json', '--dry-run']);
    const opts = vi.mocked(runner.runWorkflow).mock.calls[0]?.[1];
    expect(opts?.dryRun).toBe(true);
  });

  it('catches errors and prints json when --json', async () => {
    const fs = await import('fs');
    const runner = await import('../workflows/runner.js');
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(runner.parseWorkflowFile).mockImplementation(() => {
      throw new Error('parse fail');
    });
    await scriptCommand.parseAsync(['node', 'script', 'run', 'wf.json', '--json']);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('"error": "parse fail"'));
    expect(process.exitCode).toBe(1);
  });

  it('catches errors and prints errorSafe otherwise', async () => {
    const fs = await import('fs');
    const runner = await import('../workflows/runner.js');
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(runner.parseWorkflowFile).mockImplementation(() => {
      throw new Error('parse fail2');
    });
    await scriptCommand.parseAsync(['node', 'script', 'run', 'wf.json']);
    expect(errorSpy).toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('parses --var with no equals sign ignored', async () => {
    const fs = await import('fs');
    const runner = await import('../workflows/runner.js');
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(runner.parseWorkflowFile).mockReturnValue({ steps: [] } as unknown as Workflow);
    vi.mocked(runner.runWorkflow).mockResolvedValue({
      success: true,
      steps: [],
      totalDurationMs: 0,
    } as unknown as WorkflowReport);
    await scriptCommand.parseAsync(['node', 'script', 'run', 'wf.json', '--var', 'noequals']);
    const opts = vi.mocked(runner.runWorkflow).mock.calls[0]?.[1];
    expect(opts?.vars).toEqual({});
  });
});
