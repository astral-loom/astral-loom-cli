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
- **Coverage Gate:** CI enforces >= 95% statements/functions/lines and >= 90% branches via `vitest.config.ts`.

## Adding Commands

Create a new command module in `src/commands/<name>.ts`, add unit tests in `src/commands/__tests__/<name>.test.ts`, and register it in `createProgram()` inside `src/index.ts`. Reuse shared response builders from `src/testing/fixtures.ts` instead of duplicating large `@stellar/stellar-sdk` mocks.

## End-to-End Tests

`npm run test:e2e` builds `dist/index.js` and runs `src/__tests__/e2e-subprocess.test.ts`. The test spawns the built CLI as a real subprocess against offline mock Horizon and Soroban RPC servers from `src/testing/mock-servers.ts`, using a temporary `HOME` directory. It runs identically on Windows and Linux with no external network access.

To capture a sanitized Testnet response for a new fixture, use the optional recorder (it redacts headers, keys, bearer tokens, and Stellar secret seeds before writing):

```bash
npm run record-fixture -- --url https://horizon-testnet.stellar.org/fee_stats --out fixtures/fee-stats.json
npm run record-fixture -- --rpc-url https://soroban-testnet.stellar.org --out fixtures/rpc-health.json
```
