/**
 * Cold-start benchmark for the built CLI.
 *
 * Spawns a fresh `node dist/index.js <args>` process for each run, so every
 * sample pays the full module-loading cost a user pays when they type
 * `loom --help`. Prints p50/p95 (and min/max) in milliseconds per scenario.
 *
 *   npm run build && npm run bench:startup
 *   npm run bench:startup -- --runs 20 --entry dist/index.js --json
 *
 * Exits 1 if the entry is missing or any invocation exits non-zero.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

export interface StartupStats {
  label: string;
  runs: number;
  p50: number;
  p95: number;
  min: number;
  max: number;
}

/** Nearest-rank percentile over an unsorted sample (p in 0..100). */
export function percentile(samples: number[], p: number): number {
  if (samples.length === 0) throw new Error('percentile of an empty sample');
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

function measure(entry: string, args: string[], runs: number): StartupStats {
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    const result = spawnSync(process.execPath, [entry, ...args], {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, VITEST: undefined },
    });
    const elapsed = performance.now() - start;
    if (result.status !== 0) {
      throw new Error(
        `"loom ${args.join(' ')}" exited ${result.status}: ${String(result.stderr).trim()}`,
      );
    }
    samples.push(elapsed);
  }
  const round = (n: number) => Math.round(n * 10) / 10;
  return {
    label: `loom ${args.join(' ')}`,
    runs,
    p50: round(percentile(samples, 50)),
    p95: round(percentile(samples, 95)),
    min: round(Math.min(...samples)),
    max: round(Math.max(...samples)),
  };
}

function main(argv: string[]): void {
  let runs = 10;
  let entry = 'dist/index.js';
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--runs') runs = Number(argv[++i]);
    else if (argv[i] === '--entry') entry = argv[++i];
    else if (argv[i] === '--json') json = true;
  }
  if (!Number.isInteger(runs) || runs < 1) throw new Error('--runs must be a positive integer');
  const entryPath = resolve(entry);
  if (!existsSync(entryPath)) {
    throw new Error(`${entry} not found. Run "npm run build" first.`);
  }

  // One untimed warm-up so the first sample does not include filesystem cache misses.
  spawnSync(process.execPath, [entryPath, '--version'], { stdio: 'ignore' });

  const results = [['--help'], ['--version']].map((args) => measure(entryPath, args, runs));

  if (json) {
    console.log(JSON.stringify(results, null, 2));
    return;
  }
  console.log(`Cold-start latency (${runs} runs each, node ${process.version})`);
  for (const r of results) {
    console.log(
      `  ${r.label.padEnd(16)} p50 ${r.p50.toFixed(1)} ms  p95 ${r.p95.toFixed(1)} ms  ` +
        `(min ${r.min.toFixed(1)}, max ${r.max.toFixed(1)})`,
    );
  }
}

try {
  main(process.argv.slice(2));
} catch (error: unknown) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
