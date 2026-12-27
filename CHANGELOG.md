# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Concise command aliases: `acc` (`account`), `bal` (`balance`), `sub` (`submit`), `invoke` and `inv` (`soroban-invoke`), and `cfg` (`config`). Aliases share the full command's arguments, options, and saved config resolution, are listed under `Aliases:` in `loom --help` and in the README, and a test checks that no command name or alias collides anywhere in the `createProgram()` tree (closes #165).
- `loom balance <publicKey> --all-networks` queries testnet, mainnet, and futurenet in parallel with `Promise.allSettled()` and renders one `cli-table3` comparison with a `Network` column: balances for funded networks, `Not funded (404)` for unfunded ones, and the error for failed requests. `--json` prints `{ account, networks }` with a `funded`/`not_funded`/`error` status per network (`balance` schema and the schema set bumped to `1.1.0`, additive). Exits with code 1 only when every network request fails; `--all-networks` cannot be combined with `--network` (closes #167).
- `loom monitor address <publicKey>` checks an account against `--min-xlm`, `--min-spendable-xlm` (balance minus minimum reserve and selling liabilities) and `--asset CODE:ISSUER --min-asset` thresholds using exact `BigInt` stroop arithmetic, prints a table, `--json`, csv or ndjson, exits `1` on any breach so it works in cron and CI, and supports `--watch --interval <ms>` with a clean `SIGINT` shutdown (closes #157).
- A project-local `.loomrc.json` is now found by walking up from the working directory (stopping at the git root). Settings resolve as CLI flags > `LOOM_NETWORK` / `LOOM_RPC_URL` / `LOOM_HORIZON_URL` > project file > `~/.loomrc.json` > defaults, every network-dependent command picks this up through `readConfig()`, and a malformed project file prints a warning instead of failing silently. `loom config list --sources` and `loom config where` show each setting's effective value and source (`cli`, `env`, `project`, `global`, `default`); `config set` / `unset` still only touch the global file (closes #120).
- A shared output engine in `src/formatters` renders `table`, `json`, `compact-json`, `csv` (RFC 4180) and `ndjson` with BigInt-safe serialization and deterministic key order, plus a shared `--format` option helper. `soroban invoke` and the contract-trace/xdr JSON helpers now use its serializer with unchanged output (closes #129).
- `loom keys import-mnemonic <name>` derives Stellar Ed25519 keys from 12/24-word BIP-39 mnemonics along SEP-0005 (`m/44'/148'/<index>'`) with checksum validation, `--index`, `--mnemonic-env`, `--passphrase-env`, `--password-env`, `--dry-run` public-key previews, encrypted keystore storage, and no secret output (closes #78).
- `loom keys generate-hd` generates offline 12/24-word BIP-39 mnemonics from `crypto.randomBytes()` entropy, previews SEP-0005 accounts `m/44'/148'/0'` onward with `--words`, `--accounts`, masks the phrase unless `--reveal-mnemonic` or `--json`, and emits deterministic JSON for fixtures (closes #79).
- `loom keys rotate-password [name|--all]` re-encrypts stored keyfiles with a new passphrase and freshly generated salt/IV, verifying the temporary `0600` file decrypts before atomically renaming it into place, rolling back on failure, and supporting `--old-password-env`, `--new-password-env` and `--json` (closes #80).
- `loom keys sign-message` and `loom keys verify-message` implement SEP-0053 (`SHA-256("Stellar Signed Message:\n" + message)`) with Ed25519 signing and verification, UTF-8 and raw `--file` payloads, `--json` output, `StrKey` public key validation, strict base64 signature decoding, and exit code 1 for invalid signatures (closes #81).
- `loom account vanity [--prefix <chars>] [--suffix <chars>]` searches offline for a matching keypair on `worker_threads`, with `--threads`, `--max-attempts`, `--reveal-secret` and `--json`. Impossible patterns are rejected before any worker starts, and all workers stop on the first match or Ctrl+C (closes #88).
- `loom tx path-payment` finds the best Horizon route for a `strict-send` or `strict-receive` payment, applies `--slippage-bps` with BigInt arithmetic, and prints the hops, rate, bound and unsigned XDR (closes #93).
- `loom tx trustline --action <add|update|remove>` builds `changeTrust` envelopes and refuses changes the network would reject, such as removing a trustline that still has a balance or liabilities. `--offline --sequence <n>` skips Horizon (closes #94).
- `loom tx claimable-create` and `loom tx claimable-claim`, with a claim predicate DSL (`src/xdr/predicates.ts`) for nested `not`/`and`/`or` and absolute or relative times (closes #95).
- `loom self-check` reports the CLI, `@stellar/stellar-sdk` and Node.js versions next to the target Horizon `current_protocol_version` and Soroban RPC `getVersionInfo()`. It exits 1 when the SDK or Node.js is outside what the CLI is built against, when a node runs a protocol newer than the SDK can decode (Protocol 30 for SDK `^17.4.0`), or when a node is unreachable, unless `--offline` is given. It supports `-n/--network`, `--rpc-url`, `--horizon-url`, `~/.loomrc.json` and `--json` (closes #169).
- `loom soroban-invoke --interactive` reads the contract's `contractspecv0` spec, lists the methods when `<method>` is omitted, prompts for each argument with its Soroban type, re-asks after an answer that does not fit the type, and prints the equivalent non-interactive command before simulating. It refuses a non-TTY at once with exit code 1. `<method>` is now optional on the command line, and still required without `--interactive` (closes #168).
- `loom soroban-storage --contract <contractId> [--durability instance|persistent|temporary] [--key <scVal>]` reads a single Soroban contract storage entry through RPC `getLedgerEntries`. Instance durability uses the ledger-instance key and decodes the executable and every instance storage map entry; persistent and temporary entries take a typed `--key` parsed like `soroban-invoke` arguments. Output shows the BigInt-safe decoded value, `liveUntilLedgerSeq`, ledgers remaining relative to the latest ledger, and entry byte size, with `--json` and `--raw-xdr` modes. Missing or expired entries print a clear explanation and exit 1. Network and RPC resolution follow `-n`/`--network`, `--rpc-url`, and `~/.loomrc.json` (closes #53).
- Encrypted local keystore (`src/keystore/store.ts`) and `loom keys <add|generate|list|address|remove>` commands: scrypt key derivation with AES-256-GCM, random salt and IV, `0600` files in `~/.loom/keys`, alias names sanitised against path traversal, passphrase via `--password-env` or a hidden prompt, and `list`/`address` that never decrypt secret keys (closes #77).
- `loom xdr fee-bump <innerXdr>` wraps a signed transaction envelope in a `FeeBumpTransaction` paid by `--fee-source`, with `--max-fee` as the per-operation fee in stroops (rejected below the inner per-operation fee or the 100-stroop minimum), network passphrase from `-n/--network` or `~/.loomrc.json`, optional signing from `--sign-env <ENV_VAR>` (must be the fee source's seed), and `--json`. Double-wrapping an existing fee bump and unsigned inner transactions are rejected. It prints the base64 envelope plus inner and outer hashes (closes #72).
- `loom xdr verify-sig <xdrString>` verifies every decorated envelope signature against repeatable `--signer` public keys, and with `--check-thresholds` fetches the source account signers and thresholds from Horizon to report cumulative signature weight against the low/med/high and highest operation thresholds. Detection covers valid, tampered, and unmatched signatures, table and `--json` output, and a non-zero exit code when verification fails (closes #71).
- `loom soroban-verify-wasm <contractId> --wasm <path>` verifies that a deployed contract runs the exact bytecode of a local `.wasm` file. It resolves the on-chain `wasmHash` from the contract instance ledger entry (including external executable references), compares SHA-256 digests, and on mismatch downloads the on-chain bytecode to report byte sizes and the exported-spec delta (`--no-fetch-bytecode` skips that). Stellar Asset Contracts are reported as unverifiable with an explanation. `--json` returns `{ verified, contractId, localHash, onChainHash, localBytes, onChainBytes }` plus `network`, `executable`, `specDiff` and `reason`; exit code is 0 on an exact match and 1 otherwise (closes #60).
- `loom soroban-diff <sourceA> <sourceB>` command comparing exported Soroban specs of two contracts or local `.wasm` files, with `@testnet`/`@mainnet` target suffixes, grouped human output, deterministic `--json`, and `--exit-code` for CI gating. The structured diff engine lives in `src/soroban/spec-diff.ts` and covers functions, structs, unions, enums, error codes, and events (closes #61).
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
