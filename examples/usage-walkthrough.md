# Astral Loom CLI — Usage Walkthrough

This walkthrough demonstrates common workflows with the `loom` CLI on Stellar Testnet.

## 1. Set Default Network

```bash
$ loom config set network testnet
Set network = testnet

$ loom config list
network = testnet
```

## 2. Generate or Create & Fund an Account

Generate a keypair offline:

```bash
$ loom account generate --reveal-secret
Public Key: GEXAMPLEPUBLICKEY...
Secret Key: <SECRET_KEY_REDACTED>
⚠️  Anyone with this secret key controls the account. Never share it or commit it.
```

Create and fund a new Testnet account via Friendbot:

```bash
$ loom account create --reveal-secret
Generating new keypair...
Public Key: GEXAMPLEPUBLICKEY...
Secret Key: <SECRET_KEY_REDACTED>
⚠️  Anyone with this secret key controls the account. Never share it or commit it.

Funding account on testnet via Friendbot...
SUCCESS! Account funded successfully.
```

## 3. Check Account Balances

```bash
$ loom balance GEXAMPLEPUBLICKEY... --network testnet
Querying testnet for account: GEXAMPLEPUBLICKEY...

┌───────┬────────┬───────────────┬───────────┐
│ Asset │ Issuer │ Balance       │ Limit     │
├───────┼────────┼───────────────┼───────────┤
│ XLM   │ Native │ 10000.0000000 │ Unlimited │
└───────┴────────┴───────────────┴───────────┘
```

## 4. Decode a Transaction XDR Envelope

```bash
$ loom xdr decode AAAAAgAAA... --json
{"tx":{"tx":{"source_account":"G...","fee":100,"seq_num":"1",...}}}
```

## 5. Simulate a Soroban Contract Call

```bash
$ loom soroban-invoke CEXAMPLECONTRACTID... balance address:GEXAMPLEPUBLICKEY... --network testnet
Simulating balance on contract CEXAMPLECONTRACTID... (testnet)...
✅ Simulation Success!
Min Resource Fee: 14820 stroops
Return Value: "1000000000"
```

## 6. Submit a Signed Transaction

```bash
$ loom submit AAAAAgAAA... --network testnet
Submitting transaction to testnet...

✅ Transaction submitted successfully!

Hash: 8e4f...
Ledger: 512345
Explorer: https://stellar.expert/explorer/testnet/tx/8e4f...
```
