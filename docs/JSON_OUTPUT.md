# JSON Output Contracts

Commands that support `--json` emit versioned, machine-readable JSON. The
schemas in [`schemas/`](../schemas) are the source of truth for those shapes.
Downstream scripts and agents can validate their parsers against the same
schemas used by the test suite.

## Schema version metadata

The current metadata is exported from [`schemas/manifest.json`](../schemas/manifest.json)
and from the [`src/schemas.ts`](../src/schemas.ts) module:

- `jsonSchemaDraft`: `https://json-schema.org/draft/2020-12/schema`
- `schemaVersion`: `1.1.0`
- `contractVersion`: `1.0`
- Stability of every schema: `stable`

| Command | Schema | `$id` |
| --- | --- | --- |
| `loom account generate --json` | [`schemas/account-generate.schema.json`](../schemas/account-generate.schema.json) | `https://astral-loom.dev/schemas/account-generate.schema.json` |
| `loom xdr decode --json` | [`schemas/xdr-decode.schema.json`](../schemas/xdr-decode.schema.json) | `https://astral-loom.dev/schemas/xdr-decode.schema.json` |
| `loom soroban-invoke --json` | [`schemas/soroban-invoke.schema.json`](../schemas/soroban-invoke.schema.json) | `https://astral-loom.dev/schemas/soroban-invoke.schema.json` |
| `loom balance --json` | [`schemas/balance.schema.json`](../schemas/balance.schema.json) | `https://astral-loom.dev/schemas/balance.schema.json` |
| `loom submit --json` | [`schemas/submit.schema.json`](../schemas/submit.schema.json) | `https://astral-loom.dev/schemas/submit.schema.json` |

## Output shapes

- `account-generate`: `{ publicKey, secretKey }`. Both strings are Stellar
  StrKey values. `secretKey` is a signing credential.
- `xdr-decode`: canonical SEP-0051 JSON value for the selected `--type`
  (`TransactionEnvelope`, `ScVal`, `LedgerKey`, `Memo`, or `Asset`).
- `soroban-invoke`:
  - Success: `{ contractId, method, network, minResourceFee, returnValue }`.
    `minResourceFee` is a decimal string. `returnValue` is the decoded native
    value, with large integers serialized as decimal strings, or `null`.
  - `--print-xdr`: `{ contractId, method, network, xdr }`.
  - Errors write `{ error, hint }` to stderr. A restore-required error adds
    `restoreMinResourceFee`.
- `balance`:
  - Success: `{ account, network, balances }`. `balances` keeps the Horizon
    balance fields (`balance`, `asset_type`, and optional asset, limit, and
    authorization fields).
  - `--all-networks`: `{ account, networks }`, with one entry per network in
    the order `testnet`, `mainnet`, `futurenet`. Each entry is
    `{ network, status: "funded", balances }`,
    `{ network, status: "not_funded" }` (Horizon answered 404), or
    `{ network, status: "error", error, hint }`. The comparison is written to
    stdout even when a network fails; the exit code is 1 only when every
    network has `status: "error"`. Added in schema version `1.1.0`.
  - Errors write `{ error, hint }` to stderr.
- `submit`:
  - Success: `{ hash, ledger, explorer }`. `ledger` is an integer or `null`.
  - Errors write `{ error, resultCodes?, hint }` to stderr. `resultCodes` is a
    Horizon or SDK result-code object, or `null`.
- Every `hint` entry is `{ code, explanation, nextSteps }`, where `nextSteps`
  is a string array.

## Stability guarantees

Within contract version `1.x`:

- Required fields are never removed, renamed, or changed to an incompatible
  type.
- Field names and casing stay exactly as shown in the schemas.
- Existing optional fields keep their types.
- New optional fields may be added in a minor schema version. Consumers that
  use strict validation can then adopt the new schema version.
- Error payloads on stderr keep the same `{ error, hint }` contract. Error
  text and hint lists can change as diagnostics improve.
- A breaking change to any shape requires a new major contract version and a
  new major schema version. The change is called out in `CHANGELOG.md` and in
  the pull request that introduces it.

Schema files are self-contained JSON Schema Draft 2020-12 documents. Each file
carries `x-schema-version`, and `schemas/manifest.json` records the schema set,
contract version, and draft for the release.

## Validation

Automated tests in `src/__tests__/json-schemas.test.ts` run the real `--json`
command actions and validate their stdout and stderr JSON against these
schemas with a small in-test validator. The suite adds no runtime
dependencies, and it fails when a required field is dropped, renamed, or
retyped.

The schema files are published with the package (`schemas/` in `package.json`
`files`). Add new `--json` commands by adding:

1. A schema in `schemas/` using Draft 2020-12 and `x-schema-version`.
2. An entry in `schemas/manifest.json` and `src/schemas.ts`.
3. Contract tests that invoke the command and validate its output.
4. A row in the metadata table above.
