import { Command } from 'commander';
import {
  Account,
  Address,
  Contract,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { readConfig } from './config.js';
import { SIMULATION_SOURCE_ACCOUNT, resolveNetwork } from '../network.js';
import { withSpinner } from '../ui/spinner.js';

function formatBigIntSafe(value: unknown): string {
  return JSON.stringify(value, (_key, val) => (typeof val === 'bigint' ? val.toString() : val), 2);
}

/**
 * Parses a CLI argument string into an `xdr.ScVal`.
 * Supports explicit type prefixes (`address:G...`, `symbol:foo`, `u32:42`, `i128:1000`,
 * `bool:true`, `string:hello`, `void`), automatic Stellar G/C address detection,
 * and JSON fallback.
 */
export function parseCliScValArg(argStr: string): xdr.ScVal {
  const prefixMatch = argStr.match(
    /^(address|symbol|string|bool|u32|i32|u64|i64|u128|i128|void):(.*)$/,
  );
  if (prefixMatch) {
    const [, type, rawValue] = prefixMatch;
    if (type === 'address') {
      return new Address(rawValue).toScVal();
    }
    if (type === 'void') {
      return xdr.ScVal.scvVoid();
    }
    if (type === 'bool') {
      return nativeToScVal(rawValue === 'true', { type: 'bool' });
    }
    if (type === 'u32' || type === 'i32') {
      return nativeToScVal(Number(rawValue), { type });
    }
    if (type === 'u64' || type === 'i64' || type === 'u128' || type === 'i128') {
      return nativeToScVal(BigInt(rawValue), { type });
    }
    if (type === 'symbol') {
      return nativeToScVal(rawValue, { type: 'symbol' });
    }
    return nativeToScVal(rawValue, { type: 'string' });
  }

  if (StrKey.isValidEd25519PublicKey(argStr) || StrKey.isValidContract(argStr)) {
    return new Address(argStr).toScVal();
  }

  try {
    const parsed: unknown = JSON.parse(argStr);
    if (
      typeof parsed === 'string' &&
      (StrKey.isValidEd25519PublicKey(parsed) || StrKey.isValidContract(parsed))
    ) {
      return new Address(parsed).toScVal();
    }
    return nativeToScVal(parsed);
  } catch {
    return nativeToScVal(argStr);
  }
}

export const sorobanInvokeCommand = new Command('soroban-invoke')
  .description('Simulate a Soroban smart contract invocation')
  .argument('<contractId>', 'Contract ID (C...)')
  .argument('<method>', 'Method name')
  .argument(
    '[args...]',
    'Arguments (JSON values or typed prefixes like address:G..., u32:1, i128:100)',
  )
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--rpc-url <url>', 'Custom Soroban RPC endpoint URL')
  .option(
    '-s, --source <address>',
    'Source account address used for simulation',
    SIMULATION_SOURCE_ACCOUNT,
  )
  .action(
    async (
      contractId: string,
      method: string,
      args: string[],
      options: { network: string; rpcUrl?: string; source: string },
      command: Command,
    ) => {
      try {
        if (!StrKey.isValidContract(contractId)) {
          console.error(`❌ Invalid Soroban contract ID: "${contractId}"`);
          process.exitCode = 1;
          return;
        }

        const savedConfig = readConfig();
        const isCliNetwork = command.getOptionValueSource('network') === 'cli';
        const targetNetwork = isCliNetwork
          ? options.network
          : savedConfig.network || options.network || 'testnet';
        const netConfig = resolveNetwork(targetNetwork);
        const rpcUrl = options.rpcUrl || savedConfig.rpcUrl || netConfig.rpcUrl;

        const server = new rpc.Server(rpcUrl);
        const contract = new Contract(contractId);
        const scValArgs = args.map((argStr) => parseCliScValArg(argStr));

        console.log(`Simulating ${method} on contract ${contractId} (${netConfig.name})...`);

        const account = new Account(options.source, '0');
        const tx = new TransactionBuilder(account, {
          fee: '100',
          networkPassphrase: netConfig.networkPassphrase,
        })
          .addOperation(contract.call(method, ...scValArgs))
          .setTimeout(30)
          .build();

        const simResult = await withSpinner(`Simulating ${method} on ${netConfig.name}...`, () =>
          server.simulateTransaction(tx),
        );

        if (rpc.Api.isSimulationError(simResult)) {
          console.error('❌ Simulation Error:', simResult.error);
          process.exitCode = 1;
          return;
        }

        if (rpc.Api.isSimulationRestore(simResult)) {
          console.error('⚠️  Simulation requires state restoration before invocation.');
          console.error(
            'Restore Min Resource Fee:',
            simResult.restorePreamble.minResourceFee,
            'stroops',
          );
          process.exitCode = 1;
          return;
        }

        if (rpc.Api.isSimulationSuccess(simResult)) {
          console.log('✅ Simulation Success!');
          console.log('Min Resource Fee:', `${simResult.minResourceFee} stroops`);
          if (simResult.result?.retval) {
            const decoded = scValToNative(simResult.result.retval);
            console.log('Return Value:', formatBigIntSafe(decoded));
          }
        } else {
          console.error('❌ Simulation failed or incomplete');
          process.exitCode = 1;
        }
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        console.error('❌ Error:', message);
        process.exitCode = 1;
      }
    },
  );
