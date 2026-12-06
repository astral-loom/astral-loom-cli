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
   node dist/index.js --help
   ```

## Coding Conventions

- **TypeScript:** Strict TypeScript throughout `src/`.
- **Formatting & Linting:** Run `npm run format` and `npm run lint` before committing.
- **Exit Codes:** Every CLI failure path must set `process.exitCode = 1` so shell scripts and CI jobs detect failures.
- **Network Resolution:** Always resolve networks through `src/network.ts` (`resolveNetwork`) so `testnet`, `mainnet`, and `futurenet` behave consistently.
- **Coverage Gate:** CI enforces >= 95% statements/functions/lines and >= 90% branches via `vitest.config.ts`.

## Adding Commands

Create a new command module in `src/commands/<name>.ts`, add unit tests in `src/commands/__tests__/<name>.test.ts`, and register it in `createProgram()` inside `src/index.ts`.
