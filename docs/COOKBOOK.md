# Astral Loom CLI — Production Cookbook

End-to-end recipes for running `astral-loom-cli` (`loom`) in CI/CD pipelines, Soroban scripting workflows, multi-sig operations, and custom RPC environments.

For a quick introductory walkthrough, see [examples/usage-walkthrough.md](../examples/usage-walkthrough.md).

## Contents

1. [GitHub Actions Testnet Smoke Testing](#1-github-actions-testnet-smoke-testing)
2. [Piping `--json` Output Through `jq` & PowerShell](#2-piping---json-output-through-jq--powershell)
3. [Custom RPC Endpoint Configuration & Troubleshooting](#3-custom-rpc-endpoint-configuration--troubleshooting)
4. [Soroban Typed Argument Reference (`parseCliScValArg`)](#4-soroban-typed-argument-reference-parsecliscvalarg)
5. [Multi-Sig Coordination Workflow](#5-multi-sig-coordination-workflow)
6. [Exit-Code Handling in Bash & PowerShell](#6-exit-code-handling-in-bash--powershell)

---

## 1. GitHub Actions Testnet Smoke Testing

Use `loom` in GitHub Actions to verify that a deployed Testnet contract simulates cleanly and that a funded Testnet account has the expected balance.

```yaml
# .github/workflows/testnet-smoke.yml
name: Stellar Testnet Smoke Test

on:
  workflow_dispatch:
  schedule:
    - cron: '0 6 * * *'

jobs:
  smoke-test:
    runs-on: ubuntu-latest
    env:
      CONTRACT_ID: ${{ vars.TESTNET_CONTRACT_ID }}
      TEST_ACCOUNT: ${{ vars.TESTNET_ACCOUNT_PUBLIC_KEY }}
    steps:
      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '22'

      - name: Install astral-loom-cli
        run: npm install -g astral-loom-cli

      - name: Configure Testnet default
        run: |
          loom config set network testnet
          loom config list

      - name: Verify Testnet account balance
        run: |
          XLM_BALANCE=$(loom balance "$TEST_ACCOUNT" --network testnet --json | jq -r '.balances[] | select(.asset_type == "native") | .balance')
          echo "Native XLM balance: $XLM_BALANCE"
          test -n "$XLM_BALANCE"

      - name: Simulate Soroban contract read call
        run: |
          SIM_OUT=$(loom soroban-invoke "$CONTRACT_ID" balance "address:$TEST_ACCOUNT" --network testnet --json)
          echo "$SIM_OUT" | jq '{network, minResourceFee, returnValue}'
          FEE=$(echo "$SIM_OUT" | jq -r '.minResourceFee')
          test -n "$FEE"
```

> **Security tip:** Never pass `--reveal-secret` in CI logs unless you explicitly mask the output with `::add-mask::`. Prefer public keys (`G...`) for read-only `balance` and `soroban-invoke` checks.

---

## 2. Piping `--json` Output Through `jq` & PowerShell

Commands that support `--json` write structured JSON to **stdout** on success and structured error JSON (`{ "error": "...", "hint": [...] }`) to **stderr** on failure.

### Account Generation

**Bash (`jq`)**
```bash
KEYPAIR=$(loom account generate --json)
PUB_KEY=$(echo "$KEYPAIR" | jq -r '.publicKey')
echo "Generated public key: $PUB_KEY"
```

**PowerShell (`ConvertFrom-Json`)**
```powershell
$keypair = loom account generate --json | ConvertFrom-Json
Write-Host "Generated public key: $($keypair.publicKey)"
```

### Account Balances

**Bash (`jq`)**
```bash
# Extract native XLM balance
loom balance GEXAMPLEPUBLICKEY... --network testnet --json \
  | jq -r '.balances[] | select(.asset_type == "native") | .balance'

# List all non-native trustlines as "CODE: BALANCE"
loom balance GEXAMPLEPUBLICKEY... --network testnet --json \
  | jq -r '.balances[] | select(.asset_type != "native") | "\(.asset_code): \(.balance)"'
```

**PowerShell (`ConvertFrom-Json`)**
```powershell
$res = loom balance GEXAMPLEPUBLICKEY... --network testnet --json | ConvertFrom-Json
$native = $res.balances | Where-Object { $_.asset_type -eq 'native' }
Write-Host "Native XLM: $($native.balance)"
```

### XDR Decoding

**Bash (`jq`)**
```bash
# Inspect transaction fee and operation count
loom xdr decode "$TX_XDR" --json \
  | jq '{fee: .tx.tx.fee, operations: (.tx.tx.operations | length)}'
```

**PowerShell (`ConvertFrom-Json`)**
```powershell
$decoded = loom xdr decode $env:TX_XDR --json | ConvertFrom-Json
[PSCustomObject]@{
  Fee        = $decoded.tx.tx.fee
  Operations = $decoded.tx.tx.operations.Count
}
```

### Soroban Simulation & Trace

**Bash (`jq`)**
```bash
# Extract minResourceFee and decoded return value
loom soroban-invoke CEXAMPLECONTRACTID... balance address:GEXAMPLEPUBLICKEY... --network testnet --json \
  | jq '{minResourceFee, returnValue}'

# Export a structured cross-contract call tree
loom contract trace CEXAMPLECONTRACTID... balance address:GEXAMPLEPUBLICKEY... --network testnet --json \
  | jq '.frames[] | {contractId, method, returnValue}'
```

**PowerShell (`ConvertFrom-Json`)**
```powershell
$sim = loom soroban-invoke CEXAMPLECONTRACTID... balance address:GEXAMPLEPUBLICKEY... --network testnet --json | ConvertFrom-Json
Write-Host "Min Resource Fee: $($sim.minResourceFee) stroops"
Write-Host "Return Value: $($sim.returnValue)"
```

### Transaction Submission

**Bash (`jq`)**
```bash
TX_HASH=$(loom submit "$SIGNED_XDR" --network testnet --json | jq -r '.hash')
echo "Submitted hash: $TX_HASH"
```

**PowerShell (`ConvertFrom-Json`)**
```powershell
$submitted = loom submit $env:SIGNED_XDR --network testnet --json | ConvertFrom-Json
Write-Host "Submitted hash: $($submitted.hash) (Explorer: $($submitted.explorer))"
```

---

## 3. Custom RPC Endpoint Configuration & Troubleshooting

`loom` stores persistent defaults in `~/.loomrc.json` (created with `0600` permissions on POSIX systems).

### Resolution Precedence

- **Network (`-n, --network`):**
  1. Explicit CLI flag (`--network <network>`)
  2. Saved `network` in `~/.loomrc.json`
  3. Default: `testnet`
- **Soroban RPC URL (`--rpc-url`):**
  1. Explicit CLI flag (`--rpc-url <url>`)
  2. Saved `rpcUrl` in `~/.loomrc.json`
  3. Built-in default for the resolved network:
     - `testnet`: `https://soroban-testnet.stellar.org`
     - `mainnet`: `https://mainnet.sorobanrpc.com`
     - `futurenet`: `https://rpc-futurenet.stellar.org`

### Configuring a Persistent Custom RPC Endpoint

**Bash**
```bash
# Persist a custom RPC endpoint (e.g., local Quickstart or private provider)
loom config set network testnet
loom config set rpcUrl https://my-custom-soroban-rpc.example.com
loom config get rpcUrl
loom config list

# Override for a single command without modifying ~/.loomrc.json
loom soroban-invoke CEXAMPLECONTRACTID... hello symbol:world --rpc-url http://localhost:8000/soroban/rpc

# Remove custom RPC override to fall back to network defaults
loom config unset rpcUrl
```

**PowerShell**
```powershell
# Persist a custom RPC endpoint
loom config set network testnet
loom config set rpcUrl https://my-custom-soroban-rpc.example.com
loom config get rpcUrl
loom config list

# Override for a single command
loom soroban-invoke CEXAMPLECONTRACTID... hello symbol:world --rpc-url http://localhost:8000/soroban/rpc

# Remove custom RPC override
loom config unset rpcUrl
```

### Troubleshooting Common RPC & Simulation Issues

| Symptom | Cause | Next Step |
|---|---|---|
| `Invalid Soroban contract ID` | Contract ID does not start with `C` or fails StrKey checksum. | Verify the contract ID and ensure you are not passing a `G...` account key. |
| `RESTORE_REQUIRED` | Contract instance or ledger entry is archived on Soroban. | Inspect `restoreMinResourceFee` in `--json` stderr output and submit a `RestoreFootprint` transaction before invoking. |
| Network passphrase mismatch | `--rpc-url` points to a different network than `--network`. | Pass matching `--network` (e.g., `--network mainnet` with a Mainnet RPC URL) or update `loom config set network <name>`. |
| Connection refused / timeout | Custom RPC endpoint is unreachable or rate-limited. | Run `loom config get rpcUrl` to confirm the active URL, then test with `--rpc-url https://soroban-testnet.stellar.org`. |

---

## 4. Soroban Typed Argument Reference (`parseCliScValArg`)

Both `loom soroban-invoke` and `loom contract trace` convert positional `[args...]` into `xdr.ScVal` using `parseCliScValArg`.

### Parsing Order

1. **Explicit type prefix** (`<type>:<value>`) — always takes precedence.
2. **Automatic Stellar address detection** — bare `G...` (Ed25519 public key) or `C...` (Contract ID) strings validated via `StrKey` are encoded as `ScVal` `Address`.
3. **JSON fallback** — valid JSON literals (`42`, `true`, `["a","b"]`, `{"k":"v"}`) are parsed with `JSON.parse` and converted via `nativeToScVal`.
4. **Raw string fallback** — any other value is passed directly to `nativeToScVal(argStr)`.

### Supported Explicit Type Prefixes

| Prefix | Example | Resulting `ScVal` Type | Notes |
|---|---|---|---|
| `address:` | `address:G...` or `address:C...` | `scvAddress` | Account (`G...`) or contract (`C...`) address |
| `symbol:` | `symbol:transfer` | `scvSymbol` | Soroban symbol (short identifier) |
| `string:` | `string:hello` | `scvString` | UTF-8 string |
| `bool:` | `bool:true` / `bool:false` | `scvBool` | Strict match on `true` (`false` for anything else) |
| `u32:` | `u32:42` | `scvU32` | Unsigned 32-bit integer (`Number`) |
| `i32:` | `i32:-7` | `scvI32` | Signed 32-bit integer (`Number`) |
| `u64:` | `u64:1000000` | `scvU64` | Unsigned 64-bit integer (`BigInt`) |
| `i64:` | `i64:-1000000` | `scvI64` | Signed 64-bit integer (`BigInt`) |
| `u128:` | `u128:340282366920938463463374607431768211455` | `scvU128` | Unsigned 128-bit integer (`BigInt`) |
| `i128:` | `i128:10000000` | `scvI128` | Signed 128-bit integer (`BigInt`, common for token amounts) |
| `void:` | `void:` | `scvVoid` | Unit / void value (empty value after colon) |
| `u256:` | `u256:115792089237316195423570985008687907853269984665640564039457584007913129639935` | `scvU256` | Unsigned 256-bit integer (`BigInt`) |
| `i256:` | `i256:-1` | `scvI256` | Signed 256-bit integer (`BigInt`) |
| `bytes:` | `bytes:0xdeadbeef` / `bytes:3q2+7w==` | `scvBytes` | `0x` or bare even-length hex, or base64 (`base64:` forces base64). Also used for `BytesN<N>` |
| `vec:` | `vec:["address:G...","i128:500"]` | `scvVec` | JSON array; string elements may carry a typed prefix |
| `map:` | `map:{"symbol:limit":"i128:5000"}` | `scvMap` | JSON object; keys and values may carry typed prefixes, plain keys are strings. Keys are sorted as the host requires; duplicates are rejected |
| `struct:` | `struct:{"owner":"address:G...","amount":"i128:5"}` | `scvMap` (symbol keys) | Contract struct: field names become `Symbol` keys, sorted |
| `option:` | `option:none` / `option:u32:5` | `scvVoid` / inner value | `Option<T>`: `none` encodes as void, otherwise the typed inner value |

Integer prefixes are range-checked: negative values for unsigned types and values above or below a type's limits are rejected with a descriptive error. Inside `vec:`/`map:`/`struct:` JSON, untyped strings stay strings (bare `G...`/`C...` become addresses), whole numbers become `u64`/`i64`, `true`/`false` become `bool`, `null` becomes void, and nested arrays and objects become `vec` and `map`. Use a typed string such as `"i128:..."` for anything larger than a JavaScript safe integer.

### Shell Quoting Examples

**Bash**
```bash
# Token transfer simulation with explicit types
loom soroban-invoke CEXAMPLECONTRACTID... transfer \
  address:GFROM... \
  address:GTO... \
  i128:10000000 \
  --network testnet

# String with spaces and JSON array fallback
loom soroban-invoke CEXAMPLECONTRACTID... register \
  'string:Astral Loom Treasury' \
  '["signer1","signer2"]' \
  u32:2 \
  --network testnet
```

**PowerShell**
```powershell
# Token transfer simulation with explicit types
loom soroban-invoke CEXAMPLECONTRACTID... transfer `
  address:GFROM... `
  address:GTO... `
  i128:10000000 `
  --network testnet

# String with spaces and JSON array fallback (escape inner double quotes for native commands)
loom soroban-invoke CEXAMPLECONTRACTID... register `
  'string:Astral Loom Treasury' `
  '[\"signer1\",\"signer2\"]' `
  u32:2 `
  --network testnet
```

---

## 5. Multi-Sig Coordination Workflow

When coordinating a multi-signature Stellar transaction across multiple operators, use `loom` to generate signer keys offline, inspect and verify the XDR envelope before and after signing, and submit the final envelope.

### Step 1: Generate Signer Keypairs Offline

**Bash**
```bash
# Generate signer keys locally (never commit or share secret keys)
loom account generate --reveal-secret
```

**PowerShell**
```powershell
loom account generate --reveal-secret
```

### Step 2: Inspect the Unsigned / Partially-Signed Envelope

Before signing, each co-signer should decode the XDR envelope to verify the source account, fee, sequence number, and operations.

**Bash**
```bash
# Inspect envelope fields and current signature count
loom xdr decode "$PARTIAL_XDR" --json | jq '{
  fee: .tx.tx.fee,
  seqNum: .tx.tx.seq_num,
  opCount: (.tx.tx.operations | length),
  signatures: (.tx.signatures | length)
}'
```

**PowerShell**
```powershell
$envObj = loom xdr decode $env:PARTIAL_XDR --json | ConvertFrom-Json
[PSCustomObject]@{
  Fee        = $envObj.tx.tx.fee
  SeqNum     = $envObj.tx.tx.seq_num
  OpCount    = $envObj.tx.tx.operations.Count
  Signatures = $envObj.tx.signatures.Count
}
```

### Step 3: Verify Threshold & Submit the Fully Signed Envelope

Once the required signers have appended their signatures (e.g., via `@stellar/stellar-sdk` or hardware wallets), verify the signature count and submit:

**Bash**
```bash
SIG_COUNT=$(loom xdr decode "$FINAL_SIGNED_XDR" --json | jq '.tx.signatures | length')
if [ "$SIG_COUNT" -lt 2 ]; then
  echo "Expected at least 2 signatures, found $SIG_COUNT" >&2
  exit 1
fi

loom submit "$FINAL_SIGNED_XDR" --network testnet --json | jq '{hash, ledger, explorer}'
```

**PowerShell**
```powershell
$sigCount = (loom xdr decode $env:FINAL_SIGNED_XDR --json | ConvertFrom-Json).tx.signatures.Count
if ($sigCount -lt 2) {
  Write-Error "Expected at least 2 signatures, found $sigCount"
  exit 1
}

loom submit $env:FINAL_SIGNED_XDR --network testnet --json | ConvertFrom-Json
```

> **Tip:** If submission fails with `tx_bad_auth` or `tx_bad_auth_extra`, `loom submit --json` returns the Horizon `resultCodes` and actionable `hint` entries on `stderr`.

---

## 6. Exit-Code Handling in Bash & PowerShell

Every `loom` command sets a non-zero exit code (`1`) on validation, network, RPC, or Horizon failures, and `0` on success.

### POSIX Bash

```bash
#!/usr/bin/env bash
set -euo pipefail

# Capture stdout and stderr separately when scripting with --json
ERR_FILE=$(mktemp)
trap 'rm -f "$ERR_FILE"' EXIT

if RESULT=$(loom balance GEXAMPLEPUBLICKEY... --network testnet --json 2>"$ERR_FILE"); then
  echo "Success:"
  echo "$RESULT" | jq '.balances'
else
  EXIT_CODE=$?
  echo "loom failed with exit code $EXIT_CODE" >&2
  jq '.' "$ERR_FILE" >&2 || cat "$ERR_FILE" >&2
  exit "$EXIT_CODE"
fi
```

### Windows PowerShell

```powershell
$errFile = [System.IO.Path]::GetTempFileName()
try {
  $stdout = loom balance GEXAMPLEPUBLICKEY... --network testnet --json 2> $errFile
  if ($LASTEXITCODE -ne 0) {
    $errText = Get-Content -Raw $errFile
    Write-Error "loom failed with exit code $LASTEXITCODE`: $errText"
    exit $LASTEXITCODE
  }

  $data = $stdout | ConvertFrom-Json
  $data.balances | Format-Table asset_type, asset_code, balance
}
finally {
  Remove-Item -Force -ErrorAction SilentlyContinue $errFile
}
```
