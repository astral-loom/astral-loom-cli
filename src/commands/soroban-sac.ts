import { Command } from 'commander';
import { Asset, Keypair, Operation, TransactionBuilder, rpc, xdr } from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { resolveNetwork, type CliNetworkConfig } from '../network.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';
import { parseCliAsset } from '../utils/asset.js';
import { withSpinner } from '../ui/spinner.js';

interface SacCommonOptions {
  asset?: string;
  network: string;
  json?: boolean;
}

interface SacDeployOptions extends SacCommonOptions {
  source?: string;
  rpcUrl?: string;
}

/** Canonical `native` / `CODE:ISSUER` label used in outputs. */
export function formatSacAsset(asset: Asset): string {
  return asset.isNative() ? 'native' : `${asset.getCode()}:${asset.getIssuer()}`;
}

/**
 * Deterministic Stellar Asset Contract id for `asset` on a network. Pure and
 * offline: the id is derived from the asset and the network passphrase only.
 */
export function computeSacId(asset: Asset, networkPassphrase: string): string {
  return asset.contractId(networkPassphrase);
}

function fail(message: string, options: { json: boolean; hint?: unknown[] }): void {
  const safe = redactSecrets(message);
  if (options.json) {
    errorSafe(JSON.stringify({ error: safe, hint: options.hint ?? [] }));
  } else {
    errorSafe(`❌ ${safe}`);
  }
  process.exitCode = 1;
}

function resolveNetworkOption(options: SacCommonOptions, command: Command): CliNetworkConfig {
  const isCliNetwork = command.getOptionValueSource('network') === 'cli';
  const targetNetwork = isCliNetwork
    ? options.network
    : readConfig().network || options.network || 'testnet';
  return resolveNetwork(targetNetwork);
}

function parseAssetOption(options: SacCommonOptions): Asset {
  if (!options.asset) {
    throw new Error('Missing --asset. Use "native" or "CODE:ISSUER".');
  }
  return parseCliAsset(options.asset);
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 404;
}

/**
 * True when the SAC instance entry already exists on-chain. A 404 from the RPC
 * means "not deployed"; any other failure is surfaced rather than guessed at,
 * so a flaky node can never make us submit a duplicate deploy.
 */
export async function isSacDeployed(
  server: Pick<rpc.Server, 'getContractData'>,
  contractId: string,
): Promise<boolean> {
  try {
    await server.getContractData(
      contractId,
      xdr.ScVal.scvLedgerKeyContractInstance(),
      rpc.Durability.Persistent,
    );
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

const sacIdCommand = new Command('id')
  .description('Compute the deterministic Stellar Asset Contract (SAC) id for an asset (offline)')
  .option('--asset <asset>', 'Asset to wrap: "native" or CODE:ISSUER')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--json', 'Output result as JSON')
  .action((options: SacCommonOptions, command: Command) => {
    const json = Boolean(options.json);
    try {
      const asset = parseAssetOption(options);
      const netConfig = resolveNetworkOption(options, command);
      const contractId = computeSacId(asset, netConfig.networkPassphrase);
      const label = formatSacAsset(asset);
      if (json) {
        console.log(
          JSON.stringify({
            asset: label,
            network: netConfig.name,
            networkPassphrase: netConfig.networkPassphrase,
            contractId,
          }),
        );
      } else {
        console.log(contractId);
      }
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error), { json });
    }
  });

const sacDeployCommand = new Command('deploy')
  .description('Deploy the Stellar Asset Contract wrapper for an asset if it does not exist yet')
  .option('--asset <asset>', 'Asset to wrap: "native" or CODE:ISSUER')
  .option('--source <secretOrAlias>', 'Source account secret (S...) used to sign the deploy')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option('--json', 'Output result as JSON')
  .action(async (options: SacDeployOptions, command: Command) => {
    const json = Boolean(options.json);
    try {
      const asset = parseAssetOption(options);
      const savedConfig = readConfig();
      const netConfig = resolveNetworkOption(options, command);
      const rpcUrl = options.rpcUrl || savedConfig.rpcUrl || netConfig.rpcUrl;
      const contractId = computeSacId(asset, netConfig.networkPassphrase);
      const label = formatSacAsset(asset);

      const server = new rpc.Server(rpcUrl, {
        allowHttp: new URL(rpcUrl).hostname === 'localhost',
      });

      // Check first, so an already-wrapped asset never costs a transaction.
      const deployed = await withSpinner(
        `Checking whether ${label} is already deployed on ${netConfig.name}...`,
        () => isSacDeployed(server, contractId),
        { json },
      );
      if (deployed) {
        if (json) {
          console.log(
            JSON.stringify({
              status: 'already-deployed',
              asset: label,
              contractId,
              network: netConfig.name,
            }),
          );
        } else {
          console.log(`✅ ${label} is already deployed on ${netConfig.name}.`);
          console.log(`   Contract: ${contractId}`);
        }
        return;
      }

      const sourceInput = options.source || process.env.LOOM_SECRET_KEY || savedConfig.source;
      if (!sourceInput) {
        fail('Missing source secret. Pass --source <secret> or set LOOM_SECRET_KEY.', { json });
        return;
      }
      let keypair: Keypair;
      try {
        keypair = Keypair.fromSecret(sourceInput.trim());
      } catch {
        fail('Invalid source secret key. Provide a valid Stellar secret seed (S...).', { json });
        return;
      }

      const sourceAccount = await server.getAccount(keypair.publicKey());
      const builtTx = new TransactionBuilder(sourceAccount, {
        fee: '100',
        networkPassphrase: netConfig.networkPassphrase,
      })
        .addOperation(Operation.createStellarAssetContract({ asset }))
        .setTimeout(30)
        .build();

      const simResult = await withSpinner(
        `Simulating SAC deploy on ${netConfig.name}...`,
        () => server.simulateTransaction(builtTx),
        { json },
      );
      if (rpc.Api.isSimulationError(simResult)) {
        fail(`Simulation failed: ${simResult.error}`, { json });
        return;
      }
      if (!rpc.Api.isSimulationSuccess(simResult)) {
        fail('Simulation did not return a result that can be submitted.', { json });
        return;
      }

      const preparedTx = rpc.assembleTransaction(builtTx, simResult).build();
      preparedTx.sign(keypair);

      const sendResponse = await withSpinner(
        `Submitting SAC deploy on ${netConfig.name}...`,
        () => server.sendTransaction(preparedTx),
        { json },
      );
      if (sendResponse.status === 'ERROR') {
        fail(`Transaction submission failed for hash ${sendResponse.hash}.`, {
          json,
          hint: getErrorHints(sendResponse),
        });
        if (!json) printErrorHints(sendResponse);
        return;
      }

      const txResult = await withSpinner(
        `Waiting for ${sendResponse.hash} on ${netConfig.name}...`,
        () => server.pollTransaction(sendResponse.hash, { attempts: 30 }),
        { json },
      );
      if (txResult.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
        fail(`Transaction ${sendResponse.hash} did not succeed (status ${txResult.status}).`, {
          json,
        });
        return;
      }

      if (json) {
        console.log(
          JSON.stringify({
            status: 'deployed',
            asset: label,
            contractId,
            network: netConfig.name,
            hash: sendResponse.hash,
            ledger: txResult.ledger ?? null,
          }),
        );
      } else {
        console.log(`✅ Deployed the ${label} SAC on ${netConfig.name}.`);
        console.log(`   Contract: ${contractId}`);
        console.log(`   Transaction: ${sendResponse.hash}`);
      }
    } catch (error: unknown) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      if (json) {
        errorSafe(JSON.stringify(sanitizeError({ error: message, hint: getErrorHints(error) })));
      } else {
        errorSafe('❌ Error:', message);
        printErrorHints(error);
      }
      process.exitCode = 1;
    }
  });

/** Attached to the existing `loom soroban` group in `src/program.ts`. */
export const sorobanSacCommand = new Command('sac')
  .description('Compute and deploy Stellar Asset Contract (SAC) wrappers for classic assets')
  .addCommand(sacIdCommand)
  .addCommand(sacDeployCommand);
