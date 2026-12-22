/**
 * Smart error hints: map Horizon result codes, Soroban simulation/restore
 * failures, and HTTP failures to a plain explanation plus concrete next
 * steps, most of them `loom` commands the user can run right away.
 *
 * The original error is never replaced. Commands print the raw result codes
 * or message first, then these hints underneath (or under a `hint` field in
 * `--json` mode).
 */

export interface ErrorHint {
  /** Original failure code, kept so the raw value stays visible. */
  code: string;
  explanation: string;
  nextSteps: string[];
}

interface HintText {
  explanation: string;
  nextSteps: string[];
}

const HINTS: Record<string, HintText> = {
  // Transaction level Horizon result codes.
  tx_bad_seq: {
    explanation:
      'The transaction sequence number does not match the source account. Another transaction landed first, or the envelope was built from a stale account snapshot.',
    nextSteps: [
      'Check the account and its current sequence with `loom balance <sourcePublicKey>`',
      'Rebuild and re-sign the transaction with the fresh sequence number, then run `loom submit <newXdr>`',
    ],
  },
  tx_insufficient_fee: {
    explanation:
      'The fee offered is below what the network currently requires, usually because surge pricing is in effect.',
    nextSteps: [
      'Rebuild the transaction with a higher fee (try 10x the base fee during surge pricing)',
      'Resubmit with `loom submit <newXdr>`',
    ],
  },
  tx_insufficient_balance: {
    explanation:
      'The source account cannot cover the fee plus its minimum reserve, so the network rejected the transaction before running any operation.',
    nextSteps: [
      'Check what the account actually holds with `loom balance <sourcePublicKey>`',
      'Fund the account or lower the fee, then rebuild and run `loom submit <newXdr>`',
    ],
  },
  tx_no_source_account: {
    explanation:
      'The transaction source account does not exist on this network. It was never funded, or the envelope was built for a different network.',
    nextSteps: [
      'Confirm the network you meant with `loom config list`',
      'On testnet or futurenet, create and fund an account with `loom account create`',
      'Verify the account exists with `loom balance <sourcePublicKey>`',
    ],
  },
  tx_bad_auth: {
    explanation:
      'A required signature is missing or invalid for the source account or one of the operations.',
    nextSteps: [
      'Check the signers and thresholds on the account with `loom balance <sourcePublicKey>`',
      'Re-sign the envelope with every required signer, then run `loom submit <newXdr>`',
    ],
  },
  tx_bad_auth_extra: {
    explanation:
      'The envelope carries a signature that is not needed by any operation, which the network rejects.',
    nextSteps: [
      'Rebuild the envelope and sign it only with the required signers',
      'Resubmit with `loom submit <newXdr>`',
    ],
  },
  tx_too_early: {
    explanation:
      'The transaction time bounds start in the future, so the network will not accept it yet.',
    nextSteps: [
      'Wait until the minTime in the envelope, or rebuild it with time bounds starting now',
      'Resubmit with `loom submit <xdr>`',
    ],
  },
  tx_too_late: {
    explanation: 'The transaction time bounds have already expired, so the envelope is stale.',
    nextSteps: [
      'Rebuild and re-sign the transaction with fresh time bounds',
      'Resubmit promptly with `loom submit <newXdr>`',
    ],
  },
  tx_missing_operation: {
    explanation:
      'The transaction contains no operations, so there is nothing for the network to do.',
    nextSteps: [
      'Add at least one operation when building the transaction',
      'Inspect the envelope first with `loom xdr decode <xdr>`',
    ],
  },
  tx_internal_error: {
    explanation:
      'Horizon hit an internal error while processing the transaction. This is a server-side problem, not a problem with your envelope.',
    nextSteps: [
      'Wait a few seconds and retry with `loom submit <xdr>`',
      'If it keeps failing, check the network status or switch network with `loom config set network testnet`',
    ],
  },

  // Operation level Horizon result codes.
  op_underfunded: {
    explanation:
      'The source account does not hold enough of the asset being sent, once the minimum reserve is kept back.',
    nextSteps: [
      'Check the spendable balance with `loom balance <sourcePublicKey>`',
      'Send a smaller amount or fund the account, then rebuild and run `loom submit <newXdr>`',
    ],
  },
  op_low_reserve: {
    explanation:
      'The operation would push the account below its minimum XLM reserve. Every trustline, offer, and signer raises that reserve.',
    nextSteps: [
      'Check balances and trustlines with `loom balance <sourcePublicKey>`',
      'Add XLM to the account or remove unused trustlines, then retry',
    ],
  },
  op_no_trust: {
    explanation:
      'The destination account has no trustline for this asset, so it cannot receive it yet.',
    nextSteps: [
      'Ask the destination to add a trustline for the asset and issuer first',
      'Verify their trustlines with `loom balance <destinationPublicKey>`',
      'Then resubmit with `loom submit <xdr>`',
    ],
  },
  op_src_no_trust: {
    explanation:
      'The source account has no trustline for the asset it is trying to send, so it cannot hold or send it.',
    nextSteps: [
      'Check the source trustlines with `loom balance <sourcePublicKey>`',
      'Add a trustline for the asset and issuer, fund it, then retry',
    ],
  },
  op_no_destination: {
    explanation:
      'The destination account does not exist on this network. Payments cannot create an account, only a create-account operation with at least the minimum reserve can.',
    nextSteps: [
      'Double-check the destination address and network with `loom config list`',
      'On testnet, fund a fresh account with `loom account create`',
      'Or rebuild using a create-account operation funded with at least 1 XLM',
    ],
  },
  op_line_full: {
    explanation:
      'The destination trustline limit would be exceeded by this payment, so the asset cannot be received in full.',
    nextSteps: [
      'Check the destination limit with `loom balance <destinationPublicKey>`',
      'Send a smaller amount, or ask the destination to raise their trustline limit',
    ],
  },
  op_no_issuer: {
    explanation:
      'The asset issuer account does not exist on this network, so the asset itself is not valid here.',
    nextSteps: [
      'Check the asset code and issuer pair, a common cause is using a mainnet issuer on testnet',
      'Confirm the network with `loom config list` and rebuild with the right issuer',
    ],
  },
  op_bad_auth: {
    explanation:
      'The operation source account did not provide a valid signature for this operation.',
    nextSteps: [
      'Sign the envelope with the operation source account key as well',
      'Resubmit with `loom submit <newXdr>`',
    ],
  },
  op_not_authorized: {
    explanation:
      'The issuer has not authorized this account to hold or transact the asset. Some assets require issuer approval per trustline.',
    nextSteps: [
      'Ask the issuer to authorize the trustline for this account',
      'Check the trustline state with `loom balance <publicKey>`',
    ],
  },
  op_src_not_authorized: {
    explanation:
      'The source account is not authorized by the issuer to send this asset, or its trustline is frozen.',
    nextSteps: [
      'Ask the issuer to authorize or unfreeze the source trustline',
      'Check the trustline state with `loom balance <sourcePublicKey>`',
    ],
  },
  op_already_exists: {
    explanation:
      'The account being created already exists on this network, so a create-account operation cannot run again.',
    nextSteps: [
      'Check the existing account with `loom balance <publicKey>`',
      'Use a payment instead if you only meant to fund it',
    ],
  },
  op_malformed: {
    explanation:
      'The operation itself is malformed, for example a negative amount, an invalid asset, or a bad destination format.',
    nextSteps: [
      'Inspect the envelope with `loom xdr decode <xdr>` and check each operation field',
      'Rebuild the transaction with corrected values, then run `loom submit <newXdr>`',
    ],
  },

  // Soroban simulation and restore failures.
  RESTORE_REQUIRED: {
    explanation:
      'The contract state this call touches is archived. Archived entries must be restored before the invocation can run.',
    nextSteps: [
      'Submit a restore-footprint transaction for the archived entries first, using the restore preamble fee from the simulation',
      'Then re-run `loom soroban-invoke <contractId> <method> [args...]` to confirm it simulates cleanly',
    ],
  },
  soroban_contract_error: {
    explanation:
      'The contract itself returned an error code. That is application logic rejecting the call, for example a failed check inside the contract, not a network problem.',
    nextSteps: [
      'Check the contract error codes in its source or docs to see what the number means',
      'Adjust the arguments and retry with `loom soroban-invoke <contractId> <method> [args...]`',
    ],
  },
  soroban_auth_error: {
    explanation:
      'Authorization failed during simulation. The call needs a signature or auth entry that was not provided, or the source account cannot authorize it.',
    nextSteps: [
      'Pass the right source account with `loom soroban-invoke <contractId> <method> --source <publicKey>`',
      'Check which addresses the contract requires auth from for this method',
    ],
  },
  soroban_budget_exceeded: {
    explanation:
      'The simulation ran over its resource budget, usually CPU instructions or memory. The call is too heavy as written, or it loops over too much state.',
    nextSteps: [
      'Reduce the work per call, for example smaller batches or fewer storage reads',
      'Retry the smaller call with `loom soroban-invoke <contractId> <method> [args...]`',
    ],
  },
  soroban_storage_error: {
    explanation:
      'Simulation hit a storage problem, such as reading an entry that does not exist or has expired.',
    nextSteps: [
      'Check the contract id and network are right with `loom config list`',
      'If the entry is archived, restore it first, then re-run `loom soroban-invoke <contractId> <method> [args...]`',
    ],
  },
  soroban_wasm_error: {
    explanation:
      'The contract Wasm trapped or failed to load during simulation. The deployed code may be broken, or the contract id points at something that is not a contract.',
    nextSteps: [
      'Verify the contract id and network with `loom config list`',
      'Try a known read-only method with `loom soroban-invoke <contractId> <method>` to see if the contract responds at all',
    ],
  },
  simulation_failed: {
    explanation:
      'The Soroban RPC could not simulate this invocation. The raw simulation error above has the specific cause.',
    nextSteps: [
      'Check the contract id, method name, and argument types, then retry `loom soroban-invoke <contractId> <method> [args...]`',
      'If the RPC itself looks unhealthy, try another endpoint with `--rpc-url <url>`',
    ],
  },

  // HTTP level failures from Horizon or the Soroban RPC.
  http_404: {
    explanation:
      'The server returned 404 Not Found. The account or resource does not exist on this network, or the network selection is wrong.',
    nextSteps: [
      'Confirm the network with `loom config list`',
      'Check the account with `loom balance <publicKey> --network testnet`',
      'On testnet or futurenet, create and fund an account with `loom account create`',
    ],
  },
  http_429: {
    explanation:
      'The server returned 429 Too Many Requests. You are being rate limited by Horizon or the RPC provider.',
    nextSteps: [
      'Wait a few seconds, then retry, for example `loom balance <publicKey>` or `loom submit <xdr>`',
      'If it persists, slow down request frequency or use your own endpoint, for Soroban via `loom soroban-invoke <contractId> <method> --rpc-url <url>`',
    ],
  },
  http_504: {
    explanation:
      'The server returned 504 Gateway Timeout. Horizon or the RPC did not answer in time, which usually means it is overloaded.',
    nextSteps: [
      'Retry the same command, for example `loom submit <xdr>`, timeouts like this are often transient',
      'For submissions, check whether the transaction landed before resubmitting, to avoid a duplicate',
    ],
  },
};

/** Every failure code the engine knows, exported for tests and docs. */
export const KNOWN_HINT_CODES = Object.keys(HINTS);

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  const record = asRecord(error);
  return typeof record?.message === 'string' ? record.message : '';
}

function extractResultCodes(error: unknown): { transaction?: string; operations: string[] } {
  const record = asRecord(error);
  if (!record) return { operations: [] };

  let codes: unknown;
  if (typeof record.getResultCodes === 'function') {
    try {
      codes = (record.getResultCodes as () => unknown)();
    } catch {
      codes = undefined;
    }
  }
  const response = asRecord(record.response);
  const data = asRecord(response?.data);
  const extras = asRecord(data?.extras) ?? asRecord(record.extras);
  codes ??= extras?.result_codes ?? record.result_codes;

  const codesRecord = asRecord(codes);
  if (!codesRecord) return { operations: [] };
  const operations = Array.isArray(codesRecord.operations)
    ? codesRecord.operations.filter((op): op is string => typeof op === 'string')
    : [];
  return {
    transaction: typeof codesRecord.transaction === 'string' ? codesRecord.transaction : undefined,
    operations,
  };
}

export function extractHttpStatus(error: unknown): number | null {
  const record = asRecord(error);
  if (!record) return null;
  const response = asRecord(record.response);
  const data = asRecord(response?.data);
  for (const candidate of [response?.status, record.status, data?.status]) {
    if (typeof candidate === 'number') return candidate;
  }
  return null;
}

const MESSAGE_PATTERNS: Array<{ code: string; pattern: RegExp }> = [
  { code: 'RESTORE_REQUIRED', pattern: /restore_required|state restoration|archived/i },
  { code: 'soroban_budget_exceeded', pattern: /budget|resource limit|exceeded.*limit/i },
  { code: 'soroban_contract_error', pattern: /Error\(Contract,\s*#?\d+\)/ },
  { code: 'soroban_auth_error', pattern: /Error\(Auth,/ },
  { code: 'soroban_storage_error', pattern: /Error\(Storage,/ },
  { code: 'soroban_wasm_error', pattern: /Error\(WasmVm,|wasm.*trap/i },
  { code: 'simulation_failed', pattern: /simulation (failed|error)|simulate.*fail/i },
];

/**
 * Work out hints for an unknown thrown value, a Horizon result_codes object,
 * a Soroban simulation error string, or an HTTP failure. Unknown failures
 * return an empty list so callers keep printing the raw error only.
 */
export function getErrorHints(error: unknown): ErrorHint[] {
  const codes: string[] = [];
  const { transaction, operations } = extractResultCodes(error);
  if (transaction && transaction !== 'tx_success' && transaction !== 'tx_failed') {
    codes.push(transaction);
  }
  for (const op of operations) {
    if (op !== 'op_success') codes.push(op);
  }

  const status = extractHttpStatus(error);
  if (status !== null) codes.push(`http_${status}`);

  const message = errorMessage(error);
  for (const { code, pattern } of MESSAGE_PATTERNS) {
    if (pattern.test(message)) codes.push(code);
  }
  // A bare result code passed as a string, e.g. a simulation error detail.
  if (HINTS[message]) codes.push(message);

  const seen = new Set<string>();
  const hints: ErrorHint[] = [];
  for (const code of codes) {
    const text = HINTS[code];
    if (!text || seen.has(code)) continue;
    seen.add(code);
    hints.push({ code, explanation: text.explanation, nextSteps: [...text.nextSteps] });
  }
  return hints;
}

/** Render hints as plain terminal lines, raw code first. */
export function renderErrorHints(hints: ErrorHint[]): string[] {
  const lines: string[] = [];
  for (const hint of hints) {
    lines.push(`💡 Hint (${hint.code}): ${hint.explanation}`);
    for (const step of hint.nextSteps) {
      lines.push(`   Next: ${step}`);
    }
  }
  return lines;
}

/** Print hints for an error to stderr and return them for reuse. */
export function printErrorHints(error: unknown): ErrorHint[] {
  const hints = getErrorHints(error);
  for (const line of renderErrorHints(hints)) {
    console.error(line);
  }
  return hints;
}
