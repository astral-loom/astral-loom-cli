/**
 * Command metadata only. Handlers live in `src/handlers/account.ts` and are
 * imported when the command runs, so `loom --help` never loads the Stellar SDK.
 */
import { Command } from 'commander';
import type {
  AccountDataOptions,
  AccountFlagsOptions,
  AccountMergeOptions,
  AccountSponsorOptions,
  MultisigOptions,
} from '../handlers/account.js';
import type { MuxedOptions } from '../handlers/account-muxed.js';
import type { VanityOptions } from '../handlers/account-vanity.js';

export const accountCommand = new Command('account')
  .alias('acc')
  .description('Manage Stellar accounts');

accountCommand
  .command('generate')
  .description('Generate a new Stellar Ed25519 keypair locally (offline)')
  .option('--reveal-secret', 'Print the secret key instead of masking it')
  .option('--json', 'Output keypair as JSON (implies revealing secret)')
  .action(async (options: { revealSecret?: boolean; json?: boolean }) => {
    const { runAccountGenerate } = await import('../handlers/account.js');
    runAccountGenerate(options);
  });

accountCommand
  .command('create')
  .description('Create and fund a new testnet or futurenet account via Friendbot')
  .option('-n, --network <network>', 'Network to fund on (testnet or futurenet)', 'testnet')
  .option('--reveal-secret', 'Print the secret key instead of masking it')
  .option('--timeout <ms>', 'HTTP request timeout in milliseconds')
  .option('--retries <n>', 'Maximum retry attempts for transient failures')
  .option(
    '--header <header>',
    'Custom HTTP header "Name: Value" (repeatable)',
    collectRepeatable,
    [],
  )
  .action(
    async (options: {
      network: string;
      revealSecret?: boolean;
      timeout?: string;
      retries?: string;
      header?: string[];
    }) => {
      const { runAccountCreate } = await import('../handlers/account.js');
      await runAccountCreate(options);
    },
  );

accountCommand
  .command('vanity')
  .description('Search offline for a keypair whose public key has a chosen prefix or suffix')
  .option('--prefix <chars>', 'Public key prefix, including the leading G (e.g. GAST)')
  .option('--suffix <chars>', 'Public key suffix (e.g. LOOM)')
  .option('--threads <n>', 'Worker threads (default: CPU count - 1)')
  .option('--max-attempts <n>', 'Stop after this many keys (default: unlimited)')
  .option('--reveal-secret', 'Print the secret key instead of masking it')
  .option('--json', 'Output the keypair as JSON (implies revealing secret)')
  .action(async (options: VanityOptions) => {
    const { runAccountVanity } = await import('../handlers/account-vanity.js');
    await runAccountVanity(options);
  });

function collectRepeatable(value: string, previous: string[]): string[] {
  return [...previous, value];
}

accountCommand
  .command('multisig-setup')
  .description('Build and audit an atomic multi-sig setOptions transaction with lockout detection')
  .argument('<sourcePublicKey>', 'Public key (G...) of the account to configure')
  .option(
    '--add-signer <G...:weight>',
    'Add or update a signer (repeatable)',
    collectRepeatable,
    [],
  )
  .option('--remove-signer <G...>', 'Remove a signer (repeatable)', collectRepeatable, [])
  .option('--master-weight <0-255>', 'New master key weight')
  .option('--low <0-255>', 'New low threshold')
  .option('--med <0-255>', 'New medium threshold')
  .option('--high <0-255>', 'New high threshold')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--dry-run', 'Build the unsigned transaction only; never sign')
  .option('--allow-lockout', 'Proceed even if total signer weight is below the high threshold')
  .option('--source <secretOrAlias>', 'Source account secret (S...) used to sign')
  .option('--secret <seed>', 'Alias for --source <secret>')
  .option('--json', 'Output the transaction and signer comparison as JSON')
  .action(async (sourcePublicKey: string, options: MultisigOptions, command: Command) => {
    const { runAccountMultisigSetup } = await import('../handlers/account.js');
    await runAccountMultisigSetup(sourcePublicKey, options, command);
  });

accountCommand
  .command('resolve <addressOrAlias>')
  .description('Resolve an @alias or pass through a Stellar address')
  .option('-n, --network <network>', 'Network scope for alias lookup', 'testnet')
  .option('--json', 'Output result as JSON')
  .action(async (addressOrAlias: string, options: { network: string; json?: boolean }) => {
    const { runAccountResolve } = await import('../handlers/account.js');
    runAccountResolve(addressOrAlias, options);
  });

accountCommand
  .command('inspect')
  .description(
    'Inspect a Stellar account: sequence, reserve math, thresholds, flags, signers, and data entries',
  )
  .argument('<publicKey>', 'Public key (G...) of the account to inspect')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--json', 'Output the inspection report as JSON')
  .action(
    async (publicKey: string, options: { network: string; json?: boolean }, command: Command) => {
      const { runAccountInspect } = await import('../handlers/account.js');
      await runAccountInspect(publicKey, options, command);
    },
  );

const muxedCommand = accountCommand
  .command('muxed')
  .description('Encode and decode SEP-0023 muxed accounts (M...) offline');

muxedCommand
  .command('encode')
  .description('Combine a public key and a numeric id into an M... address')
  .argument('<publicKey>', 'Base account public key (G...)')
  .argument('<id>', 'Unsigned 64-bit integer id (0 to 18446744073709551615)')
  .option('--json', 'Output result as JSON')
  .action(async (publicKey: string, id: string, options: MuxedOptions) => {
    const { runMuxedEncode } = await import('../handlers/account-muxed.js');
    runMuxedEncode(publicKey, id, options);
  });

muxedCommand
  .command('decode')
  .description('Show the base account and id inside an M... address')
  .argument('<muxedAddress>', 'Muxed account address (M...)')
  .option('--json', 'Output result as JSON')
  .action(async (muxedAddress: string, options: MuxedOptions) => {
    const { runMuxedDecode } = await import('../handlers/account-muxed.js');
    runMuxedDecode(muxedAddress, options);
  });

accountCommand
  .command('merge')
  .description('Merge a Stellar source account into a destination account after preflight checks')
  .argument('<sourcePublicKey>', 'Source account public key to merge')
  .argument('<destinationPublicKey>', 'Destination account public key to merge into')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--fee <stroops>', 'Transaction fee in stroops', '100')
  .option('--timeout <seconds>', 'Transaction timeout in seconds', '30')
  .option('--memo <text>', 'Attach a text memo (max 28 bytes)')
  .option('--json', 'Output result as JSON')
  .action(
    async (source: string, destination: string, options: AccountMergeOptions, command: Command) => {
      const { runAccountMerge } = await import('../handlers/account.js');
      await runAccountMerge(source, destination, options, command);
    },
  );

accountCommand
  .command('sponsor')
  .description('Build a sandwiched reserve-sponsorship transaction')
  .option('--sponsor <publicKey>', 'Sponsor account public key (G...)')
  .option('--sponsored <publicKey>', 'Sponsored account public key (G...)')
  .option('--create-account', 'Sponsor creation of the sponsored account')
  .option('--trustline <asset>', 'Sponsor a trustline (CODE:ISSUER)')
  .option('--starting-balance <amount>', 'Starting balance for create-account', '1')
  .option('--limit <amount>', 'Trustline limit', '922337203685.4775807')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--fee <stroops>', 'Transaction fee in stroops', '100')
  .option('--timeout <seconds>', 'Transaction timeout in seconds', '30')
  .option('--memo <text>', 'Attach a text memo (max 28 bytes)')
  .option('--json', 'Output result as JSON')
  .action(async (options: AccountSponsorOptions, command: Command) => {
    const { runAccountSponsor } = await import('../handlers/account.js');
    await runAccountSponsor(options, command);
  });

accountCommand
  .command('flags')
  .description('Inspect or configure account authorization flags')
  .argument('<publicKey>', 'Account public key')
  .option('--set <flag...>', 'Flags to set', collectRepeatable, [])
  .option('--clear <flag...>', 'Flags to clear', collectRepeatable, [])
  .option('--confirm-immutable', 'Confirm setting AUTH_IMMUTABLE')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--fee <stroops>', 'Transaction fee in stroops', '100')
  .option('--timeout <seconds>', 'Transaction timeout in seconds', '30')
  .option('--json', 'Output result as JSON')
  .action(async (publicKey: string, options: AccountFlagsOptions, command: Command) => {
    const { runAccountFlags } = await import('../handlers/account.js');
    await runAccountFlags(publicKey, options, command);
  });

accountCommand
  .command('data')
  .description('Inspect, set, or delete account ManageData entries')
  .argument('<publicKey>', 'Account public key')
  .option('--set <entry...>', 'Set data entry as key=value', collectRepeatable, [])
  .option('--delete <key...>', 'Delete data entry by key', collectRepeatable, [])
  .option('--base64', 'Treat --set values as base64')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--fee <stroops>', 'Transaction fee in stroops', '100')
  .option('--timeout <seconds>', 'Transaction timeout in seconds', '30')
  .option('--json', 'Output result as JSON')
  .action(async (publicKey: string, options: AccountDataOptions, command: Command) => {
    const { runAccountData } = await import('../handlers/account.js');
    await runAccountData(publicKey, options, command);
  });
