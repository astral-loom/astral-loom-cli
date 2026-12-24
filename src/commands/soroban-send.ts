import { Command } from 'commander';
import {
  Contract,
  Keypair,
  StrKey,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { resolveNetwork } from '../network.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';
import { withSpinner } from '../ui/spinner.js';
import { parseCliScValArg } from '../soroban/scval-parser.js';

function formatBigIntSafe(value: unknown): string {
  return JSON.stringify(value, (_key, val) => (typeof val === 'bigint' ? val.toString() : val), 2);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const sorobanSendCommand = new Command('soroban-send')
  .description('Simulate, assemble, sign, submit, and poll a Soroban smart contract invocation')
  .argument('<contractId>', 'Contract ID (C...)')
  .argument('<method>', 'Method name')
  .argument(
    '[args...]',
    'Arguments (JSON values or typed prefixes like address:G..., u32:1, i128:100)',
  )
  .requiredOption('-s, --secret <secret>', 'Source account secret key (S...)')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option('--fee <stroops>', 'Base fee in stroops', '100')
  .option('--timeout <seconds>', 'Transaction timeout in seconds', '30')
  .option('--poll-interval <ms>', 'Polling interval in milliseconds', '1000')
  .option('--max-attempts <n>', 'Maximum polling attempts', '30')
  .option('--dry-run', 'Simulate only; do not sign or submit')
  .option('--json', 'Output result as JSON, with error hints under a hint field')
  .action(
    async (
      contractId: string,
      method: string,
      args: string[],
      options: {
        secret: string;
        network: string;
        rpcUrl?: string;
        fee: string;
        timeout: string;
        pollInterval: string;
        maxAttempts: string;
        dryRun?: boolean;
        json?: boolean;
      },
    ) => {
      const usageError = (text: string) => {
        const message = redactSecrets(`❌ ${text}`);
        if (options.json) {
          errorSafe(JSON.stringify({ error: message, hint: [] }));
        } else {
          errorSafe(message);
        }
        process.exitCode = 1;
      };

      try {
        if (!StrKey.isValidContract(contractId)) {
          usageError(`Invalid Soroban contract ID: "${contractId}"`);
          return;
        }

        const keypair = Keypair.fromSecret(options.secret);
        const resolved = resolveNetwork(options.network);
        const rpcUrl = options.rpcUrl ?? resolved.rpcUrl;
        if (!rpcUrl) {
          usageError(`No Soroban RPC URL configured for network "${resolved.name}".`);
          return;
        }

        const scArgs: xdr.ScVal[] = args.map((arg) => parseCliScValArg(arg));
        const server = new rpc.Server(rpcUrl);
        const sourceAccount = await withSpinner(
          'Fetching source account...',
          () => server.getAccount(keypair.publicKey()),
          { quiet: Boolean(options.json) },
        );

        const contract = new Contract(contractId);
        const tx = new TransactionBuilder(sourceAccount, {
          fee: options.fee,
          networkPassphrase: resolved.networkPassphrase,
        })
          .addOperation(contract.call(method, ...scArgs))
          .setTimeout(Number(options.timeout))
          .build();

        const sim = await withSpinner(
          `Simulating ${method}...`,
          () => server.simulateTransaction(tx),
          { quiet: Boolean(options.json) },
        );

        if (rpc.Api.isSimulationRestore(sim)) {
          const msg = 'Simulation requires state restore before submission.';
          if (options.json) {
            errorSafe(
              JSON.stringify({ error: msg, restorePreamble: sim.restorePreamble, hint: [] }),
            );
          } else {
            errorSafe(`❌ ${msg}`);
          }
          process.exitCode = 1;
          return;
        }

        if (rpc.Api.isSimulationError(sim)) {
          const msg = redactSecrets(sim.error);
          if (options.json) {
            errorSafe(JSON.stringify({ error: msg, hint: [] }));
          } else {
            errorSafe(`❌ Simulation failed: ${msg}`);
          }
          process.exitCode = 1;
          return;
        }

        if (options.dryRun) {
          const simResult = sim.result ? scValToNative(sim.result.retval) : null;
          if (options.json) {
            console.log(formatBigIntSafe({ dryRun: true, result: simResult }));
          } else {
            console.log(`Dry run succeeded. Simulated result: ${formatBigIntSafe(simResult)}`);
          }
          return;
        }

        const assembled = rpc.assembleTransaction(tx, sim).build();
        assembled.sign(keypair);

        const sendRes = await withSpinner(
          'Submitting transaction...',
          () => server.sendTransaction(assembled),
          { quiet: Boolean(options.json) },
        );

        if (sendRes.status === 'ERROR') {
          const msg = 'Transaction submission rejected by RPC.';
          if (options.json) {
            errorSafe(JSON.stringify({ error: msg, hash: sendRes.hash, hint: [] }));
          } else {
            errorSafe(`❌ ${msg}`);
          }
          process.exitCode = 1;
          return;
        }

        const pollIntervalMs = Number(options.pollInterval);
        const maxAttempts = Number(options.maxAttempts);
        let txRes = await server.getTransaction(sendRes.hash);
        let attempts = 1;

        while (txRes.status === 'NOT_FOUND' && attempts < maxAttempts) {
          await sleep(pollIntervalMs);
          txRes = await server.getTransaction(sendRes.hash);
          attempts += 1;
        }

        if (txRes.status !== 'SUCCESS') {
          const diag = txRes.status === 'FAILED' ? txRes.resultXdr : undefined;
          if (options.json) {
            errorSafe(
              formatBigIntSafe({
                error: `Transaction ${txRes.status}`,
                hash: sendRes.hash,
                status: txRes.status,
                diagnosticEvents: diag ? [String(diag)] : [],
                hint: [],
              }),
            );
          } else {
            errorSafe(`❌ Transaction ${txRes.status} (${sendRes.hash})`);
          }
          process.exitCode = 1;
          return;
        }

        const decoded = txRes.returnValue ? scValToNative(txRes.returnValue) : null;
        const ledger = txRes.ledger;
        const feeCharged = sim.minResourceFee;

        if (options.json) {
          console.log(
            formatBigIntSafe({
              hash: sendRes.hash,
              status: txRes.status,
              ledger,
              feeCharged,
              result: decoded,
            }),
          );
        } else {
          console.log(`Transaction hash: ${sendRes.hash}`);
          console.log(`Confirmed ledger: ${ledger}`);
          console.log(`Fee charged: ${feeCharged}`);
          console.log(`Return value: ${formatBigIntSafe(decoded)}`);
        }
      } catch (err) {
        const message = sanitizeError(err);
        const hints = getErrorHints(err);
        if (options.json) {
          errorSafe(JSON.stringify({ error: message, hint: hints }));
        } else {
          errorSafe(`❌ Execution failed: ${message}`);
          printErrorHints(hints);
        }
        process.exitCode = 1;
      }
    },
  );
