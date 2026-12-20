# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- `loom local <status|config|fund <publicKey>>` helper for Stellar Quickstart standalone Docker environments, with endpoint validation that permits plain HTTP only for localhost/127.0.0.1 and saves a discovered `local` profile in `~/.loomrc.json` (closes #132).
- Secret-key redaction (`src/security/redact.ts`) for Stellar secret seeds, 12/24-word mnemonics, and bearer tokens, wired into CLI error paths and the sanitized logger (closes #133).
- Mainnet confirmation guard (`src/security/mainnet-guard.ts`) with interactive y/N prompt, `--yes`, and `LOOM_CONFIRM_MAINNET=true` for `loom submit` (closes #134).
- Secure text input helper (`src/io/input.ts`) and `--file`/`--xdr-file`/`--stdin`/`-` input support for `loom xdr decode` and `loom submit`, with trimming and 1 MiB size limits (closes #135).
- Smart error hint engine (`src/errors/hints.ts`) mapping Horizon result codes, Soroban simulation/restore failures, and HTTP 404/429/504 failures to plain explanations and concrete next-step `loom` commands. Wired into `loom submit`, `loom soroban-invoke`, and `loom balance`, which also gained `--json` output with hints embedded under a `hint` field (closes #160).
- `loom repl`: interactive session with a persistent network and RPC URL, `@aliases`, `$last`, the `.network`, `.rpc`, `.alias`, `.unalias`, `.vars`, `.clear`, `.help` and `.exit` dot-commands, and `~/.loom_history` that never stores lines with secret flags or secret seeds (closes #145).
- `scripts/bench-startup.ts` (`npm run bench:startup`) reporting p50/p95 cold-start latency for `loom --help` and `loom --version` (closes #143).
- `src/ui/table.ts` table renderer that fits `process.stdout.columns` (falling back to `COLUMNS`, then 80) and wraps long cells instead of truncating them, plus `src/__tests__/cross-platform.test.ts` covering CRLF/LF input, spaces in home paths, missing `HOME`/`USERPROFILE`, and 60 to 160 column terminals (closes #144).
- `src/io/atomic-write.ts` with `writeFileAtomic()` (temp file, `fsync`, rename, cleanup on error) and `checkFilePermissions()` (POSIX group/other bits warning, no-op on Windows) (closes #140).

### Changed
- Commands now register lightweight metadata and import their handlers (`src/handlers/*`) only when they run, so `loom --help` and `loom --version` (and every subcommand's `--help`, `contract trace` included) no longer load `@stellar/stellar-sdk` or `cli-table3`. `createProgram()` moved to `src/program.ts` and is still re-exported from `src/index.ts` (closes #143).
- `writeConfig()` writes `~/.loomrc.json` atomically, and `readConfig()` warns once if the file is readable by other users and accepts files saved with a BOM or CRLF line endings (closes #140).
- The home directory is resolved without throwing when `HOME`/`USERPROFILE` are missing (closes #144).

## [1.0.0] - 2026-12-06

### Added
- `loom account generate` offline keypair generator with `--reveal-secret` and `--json` flags (closes #3).
- `loom xdr decode --json` flag for compact single-line JSON output (closes #4).
- `loom balance <publicKey>` with `StrKey` validation, issuer column, liquidity pool support, and `testnet`/`mainnet`/`futurenet` support.
- `loom submit <xdr>` with Horizon & Stellar SDK v17 `result_codes` reporting and accurate network explorer links.
- `loom soroban-invoke <contractId> <method> [args...]` with typed ScVal argument prefixes (`address:`, `symbol:`, `u32:`, `i128:`, etc.), `--rpc-url`, `minResourceFee` reporting, `scValToNative` return decoding, and `isSimulationRestore` handling.
- `loom config <set|get|unset|list>` persisted to `~/.loomrc.json` with `0600` file permissions and network validation.
- Shared `src/network.ts` presets for `testnet`, `mainnet`, and `futurenet`, plus CI coverage gate (95% lines/statements/functions, 90% branches).

### Fixed
- Fixed TypeScript compilation errors in `soroban-invoke.ts` (removed SDK v17 `simResult.cost`) and `submit.ts` (unused `@ts-expect-error`).
- Fixed invalid mainnet Soroban RPC URL (`https://mainnet.sorobanrpc.com`) and replaced Circle's USDC issuer with the canonical zero simulation source account.
- Fixed config-resolved network logging in `soroban-invoke` and explorer URL generation in `submit`.
- Fixed missing `process.exitCode = 1` across error paths in all commands.
- Removed `node-fetch` in favor of Node's built-in `fetch`, fixed `npm run dev` via `tsx`, and aligned `engines.node` to `>=22.12.0`.

## [0.1.0] - 2026-08-31

### Added
- Initial release with `account create` and `xdr decode`.
