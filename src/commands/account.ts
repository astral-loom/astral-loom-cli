import { Command } from 'commander';
import { Keypair } from '@stellar/stellar-sdk';
import { resolveNetwork } from '../network.js';
import { withSpinner } from '../ui/spinner.js';
import {
  CliError,
  ExitCode,
  errorMessage,
  exitCodeForHttpStatus,
  handleCommandError,
} from '../exit-codes.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';

export const accountCommand = new Command('account').description('Manage Stellar accounts');

accountCommand
  .command('generate')
  .description('Generate a new Stellar Ed25519 keypair locally (offline)')
  .option('--reveal-secret', 'Print the secret key instead of masking it')
  .option('--json', 'Output keypair as JSON (implies revealing secret)')
  .action((options: { revealSecret?: boolean; json?: boolean }) => {
    const pair = Keypair.random();
    const publicKey = pair.publicKey();
    const secret = pair.secret();

    if (options.json) {
      console.log(JSON.stringify({ publicKey, secretKey: secret }, null, 2));
      return;
    }

    console.log(`Public Key: ${publicKey}`);
    if (options.revealSecret) {
      console.log(`Secret Key: ${secret}`);
      console.log(
        '⚠️  Anyone with this secret key controls the account. Never share it or commit it.',
      );
    } else {
      console.log('Secret Key: [hidden]  Pass --reveal-secret to print it.');
    }
  });

accountCommand
  .command('create')
  .description('Create and fund a new testnet or futurenet account via Friendbot')
  .option('-n, --network <network>', 'Network to fund on (testnet or futurenet)', 'testnet')
  .option('--reveal-secret', 'Print the secret key instead of masking it')
  .action(async (options: { network: string; revealSecret?: boolean }) => {
    try {
      const netConfig = resolveNetwork(options.network);
      if (!netConfig.friendbotUrl) {
        const message = `Friendbot funding is not available on "${netConfig.name}". Use testnet or futurenet.`;
        errorSafe(message);
        handleCommandError(new CliError(message, ExitCode.VALIDATION_ERROR));
        return;
      }

      console.log('Generating new keypair...');
      const pair = Keypair.random();
      const publicKey = pair.publicKey();
      const secret = pair.secret();

      console.log(`Public Key: ${publicKey}`);
      if (options.revealSecret) {
        console.log(`Secret Key: ${secret}`);
        console.log(
          '⚠️  Anyone with this secret key controls the account. Never share it or commit it.',
        );
      } else {
        console.log(
          'Secret Key: [hidden]  Pass --reveal-secret to print the secret key if you need to sign with this account.',
        );
      }
      console.log(`\nFunding account on ${netConfig.name} via Friendbot...`);

      const response = await withSpinner(
        `Funding account on ${netConfig.name} via Friendbot...`,
        () => fetch(`${netConfig.friendbotUrl}?addr=${encodeURIComponent(publicKey)}`),
      );

      if (response.ok) {
        console.log('SUCCESS! Account funded successfully.');
      } else {
        const rawBody = await response.text().catch(() => '');
        let detail = rawBody || response.statusText;
        try {
          const parsed = JSON.parse(rawBody) as { detail?: string };
          if (parsed?.detail) detail = parsed.detail;
        } catch {
          // Keep raw text if response is not JSON (e.g. HTML 502/503)
        }
        const safeDetail = redactSecrets(detail);
        errorSafe('FAILED! Friendbot responded with an error:', safeDetail);
        handleCommandError(
          new CliError(`Friendbot error: ${safeDetail}`, exitCodeForHttpStatus(response.status)),
        );
      }
    } catch (error: unknown) {
      const message = redactSecrets(errorMessage(error));
      errorSafe('Error creating account:', message);
      handleCommandError(error);
    }
  });
