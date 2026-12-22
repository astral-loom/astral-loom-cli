# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Concise command aliases: `acc` (`account`), `bal` (`balance`), `sub` (`submit`), `invoke` and `inv` (`soroban-invoke`), and `cfg` (`config`). Aliases share the full command's arguments, options, and saved config resolution, are listed under `Aliases:` in `loom --help` and in the README, and a test checks that no command name or alias collides anywhere in the `createProgram()` tree (closes #165).
- `loom balance <publicKey> --all-networks` queries testnet, mainnet, and futurenet in parallel with `Promise.allSettled()` and renders one `cli-table3` comparison with a `Network` column: balances for funded networks, `Not funded (404)` for unfunded ones, and the error for failed requests. `--json` prints `{ account, networks }` with a `funded`/`not_funded`/`error` status per network (`balance` schema and the schema set bumped to `1.1.0`, additive). Exits with code 1 only when every network request fails; `--all-networks` cannot be combined with `--network` (closes #167).
- Encrypted local keystore (`src/keystore/store.ts`) and `loom keys <add|generate|list|address|remove>` commands: scrypt key derivation with AES-256-GCM, random salt and IV, `0600` files in `~/.loom/keys`, alias names sanitised against path traversal, passphrase via `--password-env` or a hidden prompt, and `list`/`address` that never decrypt secret keys (closes #77).
- `loom xdr verify-sig <xdrString>` verifies every decorated envelope signature against repeatable `--signer` public keys, and with `--check-thresholds` fetches the source account signers and thresholds from Horizon to report cumulative signature weight against the low/med/high and highest operation thresholds. Detection covers valid, tampered, and unmatched signatures, table and `--json` output, and a non-zero exit code when verification fails (closes #71).
- `loom soroban-diff <sourceA> <sourceB>` command comparing exported Soroban specs of two contracts or local `.wasm` files, with `@testnet`/`@mainnet` target suffixes, grouped human output, deterministic `--json`, and `--exit-code` for CI gating. The structured diff engine lives in `src/soroban/spec-diff.ts` and covers functions, structs, unions, enums, error codes, and events (closes #61).
- `loom local <status|config|fund <publicKey>>` helper for Stellar Quickstart standalone Docker environments, with endpoint validation that permits plain HTTP only for localhost/127.0.0.1 and saves a discovered `local` profile in `~/.loomrc.json` (closes #132).
- Secret-key redaction (`src/security/redact.ts`) for Stellar secret seeds, 12/24-word mnemonics, and bearer tokens, wired into CLI error paths and the sanitized logger (closes #133).
- Mainnet confirmation guard (`src/security/mainnet-guard.ts`) with interactive y/N prompt, `--yes`, and `LOOM_CONFIRM_MAINNET=true` for `loom submit` (closes #134).
- Secure text input helper (`src/io/input.ts`) and `--file`/`--xdr-file`/`--stdin`/`-` input support for `loom xdr decode` and `loom submit`, with trimming and 1 MiB size limits (closes #135).
- Smart error hint engine (`src/errors/hints.ts`) mapping Horizon result codes, Soroban simulation/restore failures, and HTTP 404/429/504 failures to plain explanations and concrete next-step `loom` commands. Wired into `loom submit`, `loom soroban-invoke`, and `loom balance`, which also gained `--json` output with hints embedded under a `hint` field (closes #160).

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
