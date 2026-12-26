/**
 * Command metadata only. Handlers live in `src/handlers/account.ts` and are
 * imported when the command runs, so `loom --help` never loads the Stellar SDK.
 */
import { Command } from 'commander';
import type { MultisigOptions } from '../handlers/account.js';
import type { VanityOptions } from '../handlers/account-vanity.js';

export const accountCommand = new Command('account').description('Manage Stellar accounts');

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
  .action(async (options: { network: string; revealSecret?: boolean }) => {
    const { runAccountCreate } = await import('../handlers/account.js');
    await runAccountCreate(options);
  });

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
