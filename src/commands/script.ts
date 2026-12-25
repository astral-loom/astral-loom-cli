import { Command } from 'commander';
import { existsSync } from 'fs';
import { parseWorkflowFile, runWorkflow } from '../workflows/runner.js';
import { errorSafe } from '../utils/logger.js';

export const scriptCommand = new Command('script').description(
  'Run declarative multi-step workflows',
);

scriptCommand
  .command('run <file>')
  .description('Run a JSON workflow file')
  .option('--dry-run', 'Validate and plan without executing')
  .option('--var <vars...>', 'Variables as key=value')
  .option('--continue-on-error', 'Continue executing remaining steps on failure')
  .option('--json', 'Output execution report as JSON')
  .action(
    async (
      file: string,
      options: { dryRun?: boolean; var?: string[]; continueOnError?: boolean; json?: boolean },
    ) => {
      try {
        if (!existsSync(file)) {
          errorSafe(`Workflow file not found: ${file}`);
          process.exitCode = 1;
          return;
        }
        const workflow = parseWorkflowFile(file);
        const vars: Record<string, unknown> = {};
        for (const v of options.var ?? []) {
          const idx = v.indexOf('=');
          if (idx !== -1) vars[v.slice(0, idx)] = v.slice(idx + 1);
        }
        const report = await runWorkflow(workflow, {
          dryRun: options.dryRun,
          vars,
          continueOnError: options.continueOnError,
          json: options.json,
        });
        if (options.json) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          for (const step of report.steps) {
            console.log(
              `${step.id}: ${step.status} (${step.durationMs}ms)${step.error ? ' - ' + step.error : ''}`,
            );
          }
          console.log(`Overall: ${report.success ? 'success' : 'failure'}`);
        }
        if (!report.success) process.exitCode = 1;
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        if (options.json) {
          console.log(JSON.stringify({ success: false, error: message }, null, 2));
        } else {
          errorSafe(message);
        }
        process.exitCode = 1;
      }
    },
  );
