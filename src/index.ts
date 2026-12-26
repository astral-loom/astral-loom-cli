#!/usr/bin/env node
import { createProgram } from './program.js';

export { createProgram };

if (process.env.VITEST !== 'true') {
  // parseAsync: command actions lazily import their handlers, so they are all async.
  void createProgram().parseAsync(process.argv);
}
