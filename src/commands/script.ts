import { Command } from 'commander';
import { readFileSync } from 'fs';
import { parseVarOptions, runWorkflow, type WorkflowDefinition } from '../workflows/runner.js';
import { errorSafe } from '../utils/logger.js';

function collectVars(value: string, previous: string[]): string[] {
  return [...previous, value];
}

export const scriptCommand = new Command('script').description(
  'Run declarative multi-step Stellar and Soroban workflows',
);

scriptCommand
  .command('run <file>')
  .description('Execute a declarative JSON workflow script')
  .option('--dry-run', 'Validate and simulate step execution without submitting network calls')
  .option(
    '--var <key=value>',
    'Override or provide a workflow variable, repeatable',
    collectVars,
    [],
  )
  .option('--continue-on-error', 'Continue executing remaining steps when a step fails')
  .option('--json', 'Output execution report with per-step timings as JSON')
  .action(
    async (
      filePath: string,
      options: {
        dryRun?: boolean;
        var: string[];
        continueOnError?: boolean;
        json?: boolean;
      },
    ) => {
      try {
        const raw = readFileSync(filePath, 'utf-8');
        const workflow = JSON.parse(raw) as WorkflowDefinition;
        const vars = parseVarOptions(options.var);

        const report = await runWorkflow(workflow, {
          vars,
          dryRun: options.dryRun,
          continueOnError: options.continueOnError,
        });

        if (options.json) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(
            `Workflow "${report.name}" (${report.network})${report.dryRun ? ' [dry-run]' : ''}:`,
          );
          for (const step of report.steps) {
            const suffix = step.error ? ` — ${step.error}` : '';
            console.log(
              `  [${step.status}] ${step.id} (${step.type}, ${step.durationMs}ms)${suffix}`,
            );
          }
          console.log(
            `Result: ${report.success ? 'SUCCESS' : 'FAILED'} (${report.totalDurationMs}ms)`,
          );
        }

        if (!report.success) {
          process.exitCode = 1;
        }
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        if (options.json) {
          errorSafe(JSON.stringify({ success: false, error: message }));
        } else {
          errorSafe(`Workflow error: ${message}`);
        }
        process.exitCode = 1;
      }
    },
  );
