<div align="center">
  <h1>⚡ Astral Loom CLI</h1>
  <p><strong>A command-line toolkit for Stellar accounts, Horizon queries, XDR decoding, and Soroban contract simulations.</strong></p>

[![npm version](https://img.shields.io/npm/v/astral-loom-cli.svg)](https://www.npmjs.com/package/astral-loom-cli)
[![CI](https://github.com/astral-loom/astral-loom-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/astral-loom/astral-loom-cli/actions/workflows/ci.yml)
[![CodeQL](https://github.com/astral-loom/astral-loom-cli/actions/workflows/codeql.yml/badge.svg)](https://github.com/astral-loom/astral-loom-cli/actions/workflows/codeql.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Telegram](https://img.shields.io/badge/Telegram-Join%20Chat-2CA5E0?logo=telegram&logoColor=white)](https://t.me/+G91vPNmPa-diM2U8)

🌐 Website: https://astral-loom-site.vercel.app
</div>

---

## 📖 Overview

`astral-loom-cli` (`loom`) is a Node.js TypeScript CLI built on `@stellar/stellar-sdk` v17 for Stellar and Soroban developers. Every command supports proper non-zero exit codes on errors for reliable shell scripting and CI/CD pipelines.

### 🏗️ Commands

| Command                                                                                                                                                                                                                 | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `loom account generate [--reveal-secret] [--json]`                                                                                                                                                                      | Generate a Stellar Ed25519 keypair offline.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `loom account create [-n testnet\|futurenet] [--reveal-secret]` | Generate and fund a Testnet or Futurenet account via Friendbot. |
| `loom account inspect <publicKey> [-n testnet\|mainnet\|futurenet] [--json]` | Inspect sequence, exact reserve and spendable XLM, flags, thresholds, sorted signers, and data entry count. Rejects unfunded accounts with a clear 404 message. |
| `loom account multisig-setup <sourcePublicKey> [--add-signer <G...:weight>] [--remove-signer <G...>] [--master-weight <0-255>] [--low <0-255>] [--med <0-255>] [--high <0-255>] [--dry-run] [--allow-lockout] [--json]` | Build one atomic multi-op `setOptions` transaction XDR, detect signer-weight lockouts, and print a before/after signer comparison table.                                                                                                                                                                                                                                                                                                                                                          |
| `loom account vanity [--prefix <chars>] [--suffix <chars>] [--threads <n>] [--max-attempts <n>] [--reveal-secret] [--json]` | Search offline, on several threads, for a keypair whose public key has a chosen prefix or suffix. |
| `loom balance <publicKey> [-n testnet\|mainnet\|futurenet] [--json]`                                                                                                                                                    | Inspect native XLM, issued assets (with issuer), and liquidity pool balances. Failures print a smart error hint with next steps.                                                                                                                                                                                                                                                                                                                                                                  |
| `loom balance <publicKey> --all-networks [--json]` | Query testnet, mainnet, and futurenet in parallel and compare them in one table with a `Network` column: balances where the account is funded, `Not funded (404)` where it isn't, and the error where a request failed. Exits with code 1 only when every network request fails. |
| `loom xdr decode [xdrString\|-] [--file <path>] [--json]`                                                                                                                                                               | Decode a base64 `TransactionEnvelope` XDR string from an argument, `--file`/`--xdr-file`, or stdin (`-`/`--stdin`).                                                                                                                                                                                                                                                                                                                                                                               |
| `loom xdr stream [--type <type>] [--continue-on-error] [--select <fieldPath>]`                                                                                                                                          | Decode one base64 XDR value per stdin line as compact NDJSON, incrementally and without buffering the full stream.                                                                                                                                                                                                                                                                                                                                                                                |
| `loom xdr verify-sig <xdrString> [--signer <G...>] [--check-thresholds] [-n testnet\|mainnet\|futurenet] [--json]`                                                                                                      | Verify which public keys signed an envelope against repeatable `--signer` keys, and with `--check-thresholds` fetch the source account signers and thresholds from Horizon to test cumulative weights.                                                                                                                                                                                                                                                                                            |
| `loom submit [xdrString\|-] [--file <path>] [-n testnet\|mainnet\|futurenet] [--yes] [--json]`                                                                                                                          | Submit a signed transaction envelope from an argument, file, or stdin. Mainnet submissions require interactive confirmation, `--yes`, or `LOOM_CONFIRM_MAINNET=true`. Horizon result codes come with a smart error hint and concrete next steps.                                                                                                                                                                                                                                                  |
| `loom tx path-payment --mode <strict-send\|strict-receive> --source <publicKey> --destination <publicKey> --send-asset <asset> --dest-asset <asset> --amount <decimal> [--slippage-bps <bps>] [-n testnet\|mainnet\|futurenet] [--json]` | Find the best DEX route on Horizon and build a path payment XDR with a slippage bound. |
| `loom tx trustline --action <add\|update\|remove> --source <publicKey> --asset <CODE:ISSUER> [--limit <amount>] [--offline --sequence <n>] [-n testnet\|mainnet\|futurenet] [--json]` | Build a `changeTrust` XDR after checking that the network would accept it. |
| `loom tx claimable-create --source <publicKey> --asset <asset> --amount <decimal> --claimant <G...:predicate> [-n testnet\|mainnet\|futurenet] [--json]` | Build a claimable balance XDR. Predicates: `unconditional`, `before-abs:<isoOrUnix>`, `before-rel:<seconds>`, `not(p)`, `and(p,q)`, `or(p,q)`. |
| `loom tx claimable-claim --source <publicKey> --balance-id <hex> [-n testnet\|mainnet\|futurenet] [--json]` | Build an XDR that claims a claimable balance. |
| `loom soroban-tx-status <txHash> [--watch] [--poll-interval <ms>] [--max-attempts <n>] [-n testnet\|mainnet\|futurenet] [--rpc-url <url>] [--json]`                                                                     | Poll and decode a Soroban RPC transaction receipt: status, decoded return value, diagnostic and contract events, and ledger footprint changes.                                                                                                                                                                                                                                                                                                                                                    |
| `loom soroban-storage --contract <contractId> [--durability instance\|persistent\|temporary] [--key <scVal>] [-n testnet\|mainnet\|futurenet] [--rpc-url <url>] [--raw-xdr] [--json]`                                   | Read one contract storage entry: instance storage (executable plus decoded storage map) or a persistent/temporary key given as a typed ScVal. Shows the decoded value, `liveUntilLedgerSeq`, ledgers remaining, and entry size; exits 1 when the entry is missing or expired.                                                                                                                                                                                                                     |
| `loom soroban-invoke <contractId> <method> [args...] [--json]`                                                                                                                                                          | Simulate a Soroban contract call with typed arguments (`address:`, `symbol:`, `u32:`, `i128:`, etc.), `minResourceFee`, and decoded return values. Simulation and restore failures come with a smart error hint.                                                                                                                                                                                                                                                                                  |
| `loom soroban-invoke <contractId> [method] --interactive`                                                                                                                                                               | Read the contract's `contractspecv0` spec, pick the method from a list when it is omitted, and enter each argument at a prompt that shows its Soroban type. Answers are checked against the type and re-asked when they do not fit. Before simulating, prints the equivalent non-interactive command for reuse. Needs a terminal: it fails at once with exit code 1 when stdin or stderr is not a TTY. Prompts go to stderr, so `--json` output on stdout stays clean.                            |
| `loom contract state-diff <contractId> <method> [args...] [--json]`                                                                                                                                                     | Preview read-only/read-write ledger keys and created, updated, or deleted entries before signing a Soroban transaction. Accepts `--xdr <txXdr>` to simulate an existing transaction envelope.                                                                                                                                                                                                                                                                                                     |
| `loom soroban-diff <sourceA> <sourceB> [--json] [--exit-code]`                                                                                                                                                          | Compare the exported specs of two Soroban contracts or local `.wasm` files. Each target is a contract ID (optional `@testnet`/`@mainnet` suffix) or a `.wasm` path, so contract-to-contract, file-to-file, and contract-to-file pairs work across networks. Grouped human diff by default, deterministic `--json` for review bots, and `--exit-code` exits 1 when differences exist.                                                                                                              |
| `loom soroban-ledger-entries <keyXdr...> [--from-tx <txXdr>] [--json]` | Fetch and decode arbitrary base64 `LedgerKey` XDR entries from Soroban RPC. Accepts one or more keys or a Soroban transaction envelope via `--from-tx`, batches requests within the 200-key RPC limit, decodes `LedgerEntryData` to BigInt-safe JSON, and highlights missing or soon-to-expire entries with `lastModifiedLedgerSeq` and `liveUntilLedgerSeq`. |
| `loom soroban-verify-wasm <contractId> --wasm <path> [--json]`                                                                                                                                                          | Verify that a deployed contract runs the exact bytecode of a local `.wasm` file by comparing SHA-256 against the on-chain `wasmHash`. On mismatch it reports byte sizes and the exported-spec delta; Stellar Asset Contracts are explained as having no Wasm. Exits 0 on an exact match and 1 otherwise, so it works as a CI verification step.                                                                                                                                                   |
| `loom contract footprint-analyze <contractId> <method> [args...] [--json]` or `--xdr <assembledXdr>`                                                                                                                    | Audit a Soroban invocation footprint from a live simulation or offline XDR (assembled envelope, `SorobanTransactionData`, or `LedgerFootprint`): read-only/read-write ledger-key counts and serialized bytes by type (ContractCode, ContractData instance/persistent/temporary, Account, Trustline), oversized/redundant key flags, and threshold warnings as counts approach resource ceilings (overridable via `--max-read-entries`, `--max-write-entries`, `--max-key-bytes`, `--warn-ratio`). |
| `loom contract-batch --file <calls.json> [--concurrency <n>] [--json]`                                                                                                                                                  | Simulate multiple read-only contract calls concurrently with ordered, per-call results.                                                                                                                                                                                                                                                                                                                                                                                                           |
| `loom local status [--json]`                                                                                                                                                                                            | Detect a local Stellar Quickstart Docker node (`http://localhost:8000`) and its Soroban RPC endpoints.                                                                                                                                                                                                                                                                                                                                                                                            |
| `loom local config [--json]`                                                                                                                                                                                            | Detect the local node and save its `local` profile (`local.horizonUrl`, `local.rpcUrl`, `local.networkPassphrase`) to `~/.loomrc.json`.                                                                                                                                                                                                                                                                                                                                                           |
| `loom local fund <publicKey> [--json]`                                                                                                                                                                                  | Fund an account through the local Quickstart Friendbot endpoint.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `loom airgap <export\|inspect\|sign\|import>`                                                                                                                                                                           | Air-gapped offline signing: export an unsigned envelope as a versioned, SHA-256-checksummed JSON bundle, inspect/sign it offline (zero network calls, summary regenerated from the XDR, multi-signer round-trips), then import to print the ready signed XDR or `--submit` it.                                                                                                                                                                                                                    |
| `loom self-check [-n testnet\|mainnet\|futurenet] [--rpc-url <url>] [--horizon-url <url>] [--offline] [--json]`                                                                                                         | Report the CLI, `@stellar/stellar-sdk` and Node.js versions, the Horizon root `current_protocol_version`, and Soroban RPC `getVersionInfo()` (protocol, build, commit, captive core). Fails with exit code 1 when Node.js or the SDK do not match what the CLI is built against, when a node runs a protocol newer than the SDK can decode, or when a node is unreachable; `--offline` checks the local versions only. Reads `network`, `rpcUrl` and `horizonUrl` from `~/.loomrc.json`.          |
| `loom config <set\|get\|unset\|list>`                                                                                                                                                                                   | Persist defaults (`network`, `rpcUrl`) in `~/.loomrc.json` (`0600` permissions, written atomically).                                                                                                                                                                                                                                                                                                                                                                                              |
| `loom config profile <add\|use\|list\|show\|remove> [name]` | Save named networks (Horizon and RPC URLs, network passphrase) in `~/.loomrc.json` and use them anywhere with `-n <name>`. |
| `loom keys <add\|generate\|generate-hd\|import-mnemonic\|list\|address\|remove\|rotate-password\|sign-message\|verify-message> [name] [message]` | Encrypted local keystore in `~/.loom/keys` (scrypt + AES-256-GCM, `0600` files). `add`/`generate` take a passphrase via `--password-env <ENV_VAR>` or a hidden prompt (`add` also accepts `--secret-env <ENV_VAR>`) and never store plaintext; `list`/`address` never decrypt and support `--json`. `generate-hd` creates offline 12/24-word BIP-39 mnemonics with `--words`, `--accounts` SEP-0005 previews, masked output unless `--reveal-mnemonic`/`--json`, and deterministic JSON. `import-mnemonic` validates 12/24-word BIP-39 mnemonics and derives a key along SEP-0005 (`m/44'/148'/<index>'`) using `--index`, `--mnemonic-env`, `--passphrase-env`, `--password-env`, hidden prompts, and `--dry-run` public-key previews without saving. `rotate-password [name|--all]` re-encrypts keys with `--old-password-env`/`--new-password-env` or hidden prompts, fresh salt/IV, `0600` temp files, verification before atomic rename and rollback on failure; supports `--json`. `sign-message`/`verify-message` implement SEP-0053 message signing with `--key`, `--password-env`, `--file`, `--json`, and exit code 1 on invalid signatures. |
| `loom repl [-n network] [--rpc-url url] [--no-history]`                                                                                                                                                                 | Interactive session that keeps the network, RPC URL, `@aliases` and `$last` between commands.                                                                                                                                                                                                                                                                                                                                                                                                     |

All CLI error paths redact Stellar secret seeds, 12/24-word mnemonics, and bearer tokens before writing to stderr or JSON error output.

### 🔢 Exit Codes

Every command exits with a stable, semantic code so scripts and CI pipelines can branch on the failure type.

| Code | Constant | Meaning |
|---|---|---|
| `0` | `OK` | Command completed successfully. |
| `1` | `GENERAL_ERROR` | Unclassified runtime error, including a rejected transaction without a more specific code. |
| `2` | `VALIDATION_ERROR` | Invalid CLI input, arguments, configuration, URL, contract ID, public key, or XDR. |
| `3` | `NETWORK_ERROR` | Horizon, Soroban RPC, Friendbot, or transport failure. |
| `4` | `SIMULATION_ERROR` | Soroban simulation failed or returned an incomplete result. |
| `5` | `RESTORE_REQUIRED` | Simulation requires archived contract state to be restored first. |
| `6` | `AUTH_ERROR` | Transaction or simulation authorization failed. |
| `7` | `TIMEOUT_ERROR` | Request or RPC operation timed out. |

### 🔒 Custom Endpoint Safety

Custom `--rpc-url`, `--horizon-url`, and saved `rpcUrl` / `horizonUrl` values are validated before use. HTTPS is required by default. Dangerous schemes (`file:`, `javascript:`, `data:`), cloud metadata and link-local addresses (`169.254.169.254`, `fd00:ec2::254`), and private network ranges are blocked. For local development only, `http://localhost`, `http://127.0.0.1`, and `http://[::1]` are allowed when you pass `--allow-http`.

### ⌨️ Command Aliases

Short aliases for the most used commands. An alias takes the same arguments and options and reads the same saved config as the full command, so `loom bal G... --json` is the same as `loom balance G... --json`. `loom --help` lists them under `Aliases:`.

| Alias | Command |
|---|---|
| `loom acc` | `loom account` |
| `loom bal` | `loom balance` |
| `loom sub` | `loom submit` |
| `loom invoke`, `loom inv` | `loom soroban-invoke` |
| `loom cfg` | `loom config` |

### 🌍 Ecosystem Architecture

Astral Loom is a modular suite of three independently installable tools built on `@stellar/stellar-sdk`:

```mermaid
flowchart TD
    Stellar[Stellar Network]
    Horizon[Horizon API]
    Soroban[Soroban RPC]

    Stellar --- Horizon
    Stellar --- Soroban

    SDK(("@stellar/stellar-sdk"))
    Horizon --> SDK
    Soroban --> SDK

    subgraph Astral Loom Ecosystem
        Kit[astral-loom-kit<br/>TypeScript SDK]
        CLI[astral-loom-cli<br/>Developer CLI]
        Widgets[astral-loom-widgets<br/>React UI Components]
    end

    SDK --> Kit
    SDK --> CLI
    SDK --> Widgets

    classDef official fill:#e3f2fd,stroke:#1565c0,stroke-width:2px,color:#000
    classDef loom fill:#f3e5f5,stroke:#7b1fa2,stroke-width:2px,color:#000

    class SDK official
    class Kit,CLI,Widgets loom
```

---

## 🚀 Quick Start

### 1. Installation (Node.js >= 22.12)

Install globally via npm:

```bash
npm install -g astral-loom-cli
```

Or build and link locally from source:

```bash
git clone https://github.com/astral-loom/astral-loom-cli.git
cd astral-loom-cli
npm install
npm run build
npm link
```

### 2. Common Workflows

```bash
# Configure default network (testnet, mainnet, or futurenet)
loom config set network testnet
loom config list

# Save a local or private network, then use it by name
loom config profile add local --allow-http \
  --horizon-url http://localhost:8000 --rpc-url http://localhost:8000/rpc \
  --network-passphrase "Standalone Network ; February 2017"
loom balance G... -n local

# Generate a keypair offline or create & fund a testnet account
loom account generate --reveal-secret
loom account create --reveal-secret

# Check account balances and trustlines
loom balance G... --network testnet

# Find which networks an account is funded on
loom balance G... --all-networks

# Decode one base64 XDR envelope per line from a pipeline
cat envelopes.ndjson | loom xdr stream --type TransactionEnvelope
cat envelopes.ndjson | loom xdr stream --continue-on-error --select tx.tx.fee

# Decode a base64 TransactionEnvelope XDR (use --json for jq piping)
loom xdr decode <base64Xdr>
loom xdr decode <base64Xdr> --json | jq '.tx.tx.fee'

# Verify envelope signatures offline or against live account thresholds
loom xdr verify-sig <signedXdr> --signer G... --signer G...
loom xdr verify-sig <signedXdr> --check-thresholds --network testnet

# Submit a signed transaction envelope
loom submit <signedXdr> --network testnet

# Simulate a Soroban contract call with typed args and custom RPC URL
loom soroban-invoke C... balance address:G... --network testnet
loom soroban-invoke C... transfer address:G_FROM... address:G_TO... i128:1000000 --rpc-url https://soroban-testnet.stellar.org

# Preview the footprint and ledger mutations of an invocation
loom contract state-diff C... set_limit address:G... i128:5000000 --json
loom contract state-diff --xdr <assembledTransactionXdr> --network testnet

# Run read-only contract simulations from calls.json (concurrency defaults to 5)
loom contract-batch --file calls.json --concurrency 8 --json --network testnet
```

The batch manifest is a JSON array. Each call has a contract ID, method, and
optional native JSON arguments and ID:

```json
[
  { "id": "alice", "contractId": "C...", "method": "balance", "args": ["G..."] },
  { "id": "bob", "contractId": "C...", "method": "balance", "args": ["G..."] }
]
```

Each result has `success`, `restore`, or `error` status. Any non-success result
sets exit code 1 unless `--allow-partial` is passed.

### 3. Interactive REPL

`loom repl` runs commands without retyping `loom` or `--network`. The session network
and RPC URL are added to every command that accepts `--network` / `--rpc-url` (an
explicit flag on the line still wins), and `$last` holds the last transaction hash,
account or contract ID, or base64 XDR a command printed. After `submit`, for example,
`contract trace --tx-hash $last` traces the transaction you just sent.

```text
$ loom repl --network testnet
loom(testnet)> account generate
Public Key: GBRP...OX2H
loom(testnet)> .alias me $last
loom(testnet)> balance @me
loom(testnet)> .network futurenet
loom(futurenet)> .vars
loom(futurenet)> .exit
```

| Dot-command                                 | Effect                                                          |
| ------------------------------------------- | --------------------------------------------------------------- |
| `.network [name]`                           | Show or set the session network.                                |
| `.rpc [url\|none]`                          | Show, set or clear the session Soroban RPC URL.                 |
| `.alias <name> <value>` / `.unalias <name>` | Define or remove `@name`, usable as a whole argument.           |
| `.vars`                                     | Show network, RPC URL, aliases and `$last`.                     |
| `.clear`                                    | Reset the session to how it started.                            |
| `.help` / `.exit`                           | Show help / leave (Ctrl+D also leaves; Ctrl+C clears the line). |

A failing command prints its error and the session carries on. History is kept in
`~/.loom_history` (`0600`); lines with secret flags (`--reveal-secret`, `--secret*`,
`--seed`, `--private-key`) or anything that looks like a secret seed (`S...`) are
never written. Pass `--no-history` to disable it.

---

## 💡 Examples & Cookbook

- **Production Cookbook**: See [docs/COOKBOOK.md](docs/COOKBOOK.md) for end-to-end recipes covering GitHub Actions CI smoke tests, `jq` / PowerShell `--json` piping, custom RPC configuration, Soroban typed arguments (`parseCliScValArg`), multi-sig coordination, and exit-code handling.
- **Usage Walkthrough**: See [examples/usage-walkthrough.md](examples/usage-walkthrough.md) for a step-by-step terminal walkthrough.

---

## 🤝 Community & Maintainers

Please read our [Code of Conduct](CODE_OF_CONDUCT.md) and [Security Policy](SECURITY.md).

- **Telegram**: [Join our Telegram group](https://t.me/+G91vPNmPa-diM2U8)
- **Maintainers**: [@Temmy2026](https://github.com/Temmy2026), [@Olasunkanmi975](https://github.com/Olasunkanmi975)

## 🛠️ Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, coverage gates, and PR guidelines.

[![Contributors](https://contrib.rocks/image?repo=astral-loom/astral-loom-cli&v=2)](https://github.com/astral-loom/astral-loom-cli/graphs/contributors)
