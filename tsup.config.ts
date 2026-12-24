import { defineConfig } from 'tsup';

export default defineConfig({
  // The vanity worker is loaded by path at run time, so it needs its own output file.
  entry: ['src/index.ts', 'src/workers/vanity-worker.ts'],
  format: ['cjs'],
  dts: false,
  splitting: false,
  sourcemap: true,
  clean: true,
});
