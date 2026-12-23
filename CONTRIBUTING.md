# Contributing to Astral Loom CLI

We welcome contributions to `astral-loom-cli`! Please follow these guidelines to help keep the CLI reliable and well-tested.

## Local Setup

1. **Clone the repository:**
   ```bash
   git clone https://github.com/astral-loom/astral-loom-cli.git
   cd astral-loom-cli
   ```

2. **Install dependencies (Node.js >= 22.12):**
   ```bash
   npm install
   ```

3. **Run all verification checks:**
   ```bash
   npm run lint
   npm run format:check
   npm run typecheck
   npm run test:coverage
   npm run build
   npm run test:e2e
   node dist/index.js --help
   ```

## Coding Conventions

- **TypeScript:** Strict TypeScript throughout `src/`.
- **Formatting & Linting:** Run `npm run format` and `npm run lint` before committing.
- **Exit Codes:** Use `CliError` and the constants in `src/exit-codes.ts` (or call `handleCommandError(err)`) so every failure sets the documented semantic exit code. See the exit code table in `README.md`.
- **Network Resolution:** Always resolve networks through `src/network.ts` (`resolveNetwork`) so `testnet`, `mainnet`, and `futurenet` behave consistently.
- **Coverage Gate:** CI enforces >= 95% statements/functions/lines and >= 90% branches via `vitest.config.mts`.

## Adding Commands

Commands are split in two so that `loom --help` stays fast:

- `src/commands/<name>.ts` holds only the `commander` metadata (name, arguments, options, description). It may import `commander` and SDK-free helpers such as `src/network.ts`, nothing heavier.
- `src/handlers/<name>.ts` holds the code that runs, and is where `@stellar/stellar-sdk`, `cli-table3` and other heavy modules are imported. The command's action loads it with `await import('../handlers/<name>.js')`.

Register the command in `createProgram()` inside `src/program.ts`, and add unit tests in `src/commands/__tests__/<name>.test.ts`. `src/__tests__/lazy-loading.test.ts` fails if `--help` starts loading the SDK or `cli-table3` again.

Use the shared helpers rather than raw `fs`/`os` calls: `writeFileAtomic()` and `checkFilePermissions()` (`src/io/atomic-write.ts`) for files holding config or keys, `readTextFile()` (`src/io/text.ts`) for user-supplied text files, `homeFile()` (`src/io/paths.ts`) for paths under the home directory, and `renderTable()` (`src/ui/table.ts`) for tables.

## Startup Benchmark

```bash
npm run build
npm run bench:startup            # p50/p95 of 10 cold starts each for --help and --version
npm run bench:startup -- --runs 20 --json
```
