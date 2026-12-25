/**
 * Command metadata only. Handlers live in `src/handlers/tx-payment.ts` and are
 * imported when the command runs, so `loom --help` never loads the Stellar SDK.
 */
import { Command } from 'commander';
import type { BatchPaymentOptions, BuildPaymentOptions } from '../handlers/tx-payment.js';

const NETWORK_HELP = 'Network to use (testnet, mainnet, futurenet)';

export const buildPaymentCommand = new Command('build-payment')
  .description('Build an unsigned payment (or create-account) transaction')
  .requiredOption('--source <publicKey>', 'Account that sends the payment (G...)')
  .requiredOption('--destination <address>', 'Recipient account (G...) or muxed account (M...)')
  .requiredOption('--amount <decimal>', 'Amount to send (up to 7 decimal places)')
  .option('--asset <asset>', 'Asset to send (XLM or CODE:ISSUER)', 'XLM')
  .option(
    '--sequence <number>',
    'Current sequence number of the source account; skips Horizon (offline)',
  )
  .option('--fee <stroops>', 'Base fee per operation in stroops (default 100)')
  .option('--timeout <seconds>', 'Transaction validity window in seconds (default 180)')
  .option('--memo-text <text>', 'Text memo (up to 28 bytes)')
  .option('--memo-id <id>', 'ID memo (unsigned 64-bit integer)')
  .option('--memo-hash <hex>', 'Hash memo (32 bytes as 64 hex characters)')
  .option('--memo-return <hex>', 'Return-hash memo (32 bytes as 64 hex characters)')
  .option(
    '--auto-create',
    'Build createAccount instead when the destination is unfunded and the asset is XLM',
  )
  .option('-n, --network <network>', NETWORK_HELP, 'testnet')
  .option('--json', 'Output the summary and XDR as JSON')
  .action(async (options: BuildPaymentOptions, command: Command) => {
    const { runTxBuildPayment } = await import('../handlers/tx-payment.js');
    await runTxBuildPayment(options, command);
  });

export const batchPaymentCommand = new Command('batch-payment')
  .description(
    'Build payment transactions for a CSV/JSON payout manifest, chunked by operation limit',
  )
  .requiredOption('--source <publicKey>', 'Account that funds the payouts (G...)')
  .requiredOption(
    '--file <path>',
    'Manifest: .csv with destination,amount[,asset] rows, or .json array of {destination, amount, asset}',
  )
  .option('--chunk-size <n>', 'Payments per transaction (1-100)', '100')
  .option(
    '--sequence <number>',
    'Current sequence number of the source account; skips Horizon (offline)',
  )
  .option('--fee <stroops>', 'Base fee per operation in stroops (default 100)')
  .option('--timeout <seconds>', 'Transaction validity window in seconds (default 180)')
  .option('--dry-run', 'Validate and print the chunk plan without building envelopes')
  .option('--out-dir <dir>', 'Write numbered XDR envelopes and manifest.json to this directory')
  .option('-n, --network <network>', NETWORK_HELP, 'testnet')
  .option('--json', 'Output the plan or built envelopes as JSON')
  .action(async (options: BatchPaymentOptions, command: Command) => {
    const { runTxBatchPayment } = await import('../handlers/tx-payment.js');
    await runTxBatchPayment(options, command);
  });
