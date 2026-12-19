/**
 * Command metadata only. Handlers live in `src/handlers/account.ts` and are
 * imported when the command runs, so `loom --help` never loads the Stellar SDK.
 */
import { Command } from 'commander';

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
