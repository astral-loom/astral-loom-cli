/**
 * Command metadata only. Handlers live in `src/handlers/tx-build.ts` and are
 * imported when the command runs, so `loom --help` never loads the Stellar SDK.
 */
import { Command } from 'commander';
import type {
  ClaimableClaimOptions,
  ClaimableCreateOptions,
  PathPaymentOptions,
  TrustlineOptions,
} from '../handlers/tx-build.js';

// Placeholders must not end in "...": commander reads `<G...>` as a variadic option.
const NETWORK_HELP = 'Network to use (testnet, mainnet, futurenet)';

function collectRepeatable(value: string, previous: string[]): string[] {
  return [...previous, value];
}

export const pathPaymentCommand = new Command('path-payment')
  .description('Find a DEX route and build a path payment with slippage protection')
  .requiredOption('--mode <strict-send|strict-receive>', 'Which side of the payment is fixed')
  .requiredOption('--source <publicKey>', 'Account that sends the payment')
  .requiredOption('--destination <publicKey>', 'Account that receives the payment')
  .requiredOption('--send-asset <asset>', 'Asset to send (XLM or CODE:ISSUER)')
  .requiredOption('--dest-asset <asset>', 'Asset to deliver (XLM or CODE:ISSUER)')
  .requiredOption(
    '--amount <decimal>',
    'Amount to send (strict-send) or to deliver (strict-receive)',
  )
  .option('--slippage-bps <bps>', 'Slippage tolerance in basis points (0-5000)', '50')
  .option('-n, --network <network>', NETWORK_HELP, 'testnet')
  .option('--json', 'Output the route, bounds and XDR as JSON')
  .action(async (options: PathPaymentOptions, command: Command) => {
    const { runTxPathPayment } = await import('../handlers/tx-build.js');
    await runTxPathPayment(options, command);
  });

export const trustlineCommand = new Command('trustline')
  .description('Build a transaction that adds, updates or removes an asset trustline')
  .requiredOption('--action <add|update|remove>', 'What to do with the trustline')
  .requiredOption('--source <publicKey>', 'Account that holds the trustline')
  .requiredOption('--asset <CODE:ISSUER>', 'Issued asset to trust')
  .option('--limit <amount>', 'Trust limit (add: defaults to the maximum; update: required)')
  .option('--offline', 'Skip Horizon and its safety checks (requires --sequence)')
  .option('--sequence <number>', 'Current sequence number of the source account, for --offline')
  .option('-n, --network <network>', NETWORK_HELP, 'testnet')
  .option('--json', 'Output the summary and XDR as JSON')
  .action(async (options: TrustlineOptions, command: Command) => {
    const { runTxTrustline } = await import('../handlers/tx-build.js');
    await runTxTrustline(options, command);
  });

export const claimableCreateCommand = new Command('claimable-create')
  .description('Build a transaction that creates a claimable balance')
  .requiredOption('--source <publicKey>', 'Account that funds the claimable balance')
  .requiredOption('--asset <asset>', 'Asset to lock (XLM or CODE:ISSUER)')
  .requiredOption('--amount <decimal>', 'Amount to lock')
  .requiredOption(
    '--claimant <G...:predicate>',
    'Claimant and predicate (repeatable): unconditional, before-abs:<isoOrUnix>, before-rel:<seconds>, not(<pred>), and(<p1>,<p2>), or(<p1>,<p2>)',
    collectRepeatable,
    [],
  )
  .option('-n, --network <network>', NETWORK_HELP, 'testnet')
  .option('--json', 'Output the summary and XDR as JSON')
  .action(async (options: ClaimableCreateOptions, command: Command) => {
    const { runTxClaimableCreate } = await import('../handlers/tx-build.js');
    await runTxClaimableCreate(options, command);
  });

export const claimableClaimCommand = new Command('claimable-claim')
  .description('Build a transaction that claims a claimable balance')
  .requiredOption('--source <publicKey>', 'Account that claims the balance')
  .requiredOption('--balance-id <hex>', 'Claimable balance ID (72 hex characters)')
  .option('-n, --network <network>', NETWORK_HELP, 'testnet')
  .option('--json', 'Output the summary and XDR as JSON')
  .action(async (options: ClaimableClaimOptions, command: Command) => {
    const { runTxClaimableClaim } = await import('../handlers/tx-build.js');
    await runTxClaimableClaim(options, command);
  });
