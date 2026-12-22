import { Command } from 'commander';
import {
  Account,
  Asset,
  Keypair,
  Memo,
  Operation,
  StrKey,
  TransactionBuilder,
  xdr,
  AuthClawbackEnabledFlag,
  AuthImmutableFlag,
  AuthRequiredFlag,
  AuthRevocableFlag,
} from '@stellar/stellar-sdk';
import { resolveNetwork, createHorizonServer } from '../network.js';
import { withSpinner } from '../ui/spinner.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';
import { readConfig } from './config.js';
import { createResilientFetch, parseRetriesOption, parseTimeoutOption } from '../http/transport.js';
import Table from 'cli-table3';

function collectHeaderOption(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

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
  .option('--timeout <ms>', 'HTTP request timeout in milliseconds')
  .option('--retries <n>', 'Maximum retry attempts for transient failures')
  .option(
    '--header <header>',
    'Custom HTTP header "Name: Value" (repeatable)',
    collectHeaderOption,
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
      try {
        const netConfig = resolveNetwork(options.network);
        if (!netConfig.friendbotUrl) {
          console.error(
            `Friendbot funding is not available on "${netConfig.name}". Use testnet or futurenet.`,
          );
          process.exitCode = 1;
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

        const resilientFetch = createResilientFetch({
          timeoutMs:
            options.timeout !== undefined ? parseTimeoutOption(options.timeout) : undefined,
          retries: options.retries !== undefined ? parseRetriesOption(options.retries) : undefined,
          headers: options.header,
        });

        const response = await withSpinner(
          `Funding account on ${netConfig.name} via Friendbot...`,
          () => resilientFetch(`${netConfig.friendbotUrl}?addr=${encodeURIComponent(publicKey)}`),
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
          errorSafe('FAILED! Friendbot responded with an error:', redactSecrets(detail));
          process.exitCode = 1;
        }
      } catch (error: unknown) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        errorSafe('Error creating account:', message);
        process.exitCode = 1;
      }
    },
  );

interface HorizonAccountLike {
  sequence?: string | number;
  subentry_count?: number;
  num_sponsoring?: number;
  flags?: {
    auth_required?: boolean;
    auth_revocable?: boolean;
    auth_immutable?: boolean;
    auth_clawback_enabled?: boolean;
  };
  balances?: Array<{ asset_type?: string }>;
  data_attr?: Record<string, string>;
}

const FLAG_NAME_TO_BIT: Record<string, number> = {
  auth_required: AuthRequiredFlag,
  authrequired: AuthRequiredFlag,
  required: AuthRequiredFlag,
  auth_revocable: AuthRevocableFlag,
  authrevocable: AuthRevocableFlag,
  revocable: AuthRevocableFlag,
  auth_immutable: AuthImmutableFlag,
  authimmutable: AuthImmutableFlag,
  immutable: AuthImmutableFlag,
  auth_clawback_enabled: AuthClawbackEnabledFlag,
  authclawbackenabled: AuthClawbackEnabledFlag,
  clawback: AuthClawbackEnabledFlag,
  clawback_enabled: AuthClawbackEnabledFlag,
};

function parseFlagName(name: string): number | null {
  const key = name.trim().toLowerCase().replace(/[-\s]/g, '_');
  if (Object.hasOwn(FLAG_NAME_TO_BIT, key)) return FLAG_NAME_TO_BIT[key];
  const key2 = key.replace(/_/g, '');
  if (Object.hasOwn(FLAG_NAME_TO_BIT, key2)) return FLAG_NAME_TO_BIT[key2];
  return null;
}

function collectOption(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

function resolveTargetNetwork(options: { network: string }, command: Command): string {
  const savedConfig = readConfig();
  const isCli = command.getOptionValueSource('network') === 'cli';
  return isCli ? options.network : savedConfig.network || options.network || 'testnet';
}

function outputXdr(
  xdrString: string,
  json: boolean | undefined,
  extra: Record<string, unknown> = {},
): void {
  if (json) {
    console.log(
      JSON.stringify(
        { xdr: xdrString, transactionXdr: xdrString, unsignedXdr: xdrString, ...extra },
        null,
        2,
      ),
    );
  } else {
    console.log(xdrString);
  }
}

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
    async (
      source: string,
      destination: string,
      options: { network: string; fee: string; timeout: string; memo?: string; json?: boolean },
      command: Command,
    ) => {
      try {
        if (!StrKey.isValidEd25519PublicKey(source)) {
          const msg = redactSecrets(`Invalid Stellar public key: "${source}"`);
          if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
          else errorSafe(msg);
          process.exitCode = 1;
          return;
        }
        if (!StrKey.isValidEd25519PublicKey(destination)) {
          const msg = redactSecrets(`Invalid Stellar public key: "${destination}"`);
          if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
          else errorSafe(msg);
          process.exitCode = 1;
          return;
        }
        if (source === destination) {
          const msg = 'Cannot merge an account into itself.';
          if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
          else errorSafe(msg);
          process.exitCode = 1;
          return;
        }

        const netConfig = resolveNetwork(resolveTargetNetwork(options, command));
        const server = createHorizonServer(netConfig);

        let destAccount: HorizonAccountLike | null = null;
        try {
          destAccount = await withSpinner(
            `Fetching destination account on ${netConfig.name}...`,
            () => server.accounts().accountId(destination).call(),
            { json: options.json },
          );
        } catch {
          destAccount = null;
        }

        let sourceAccount: HorizonAccountLike | null = null;
        try {
          sourceAccount = await withSpinner(
            `Fetching source account on ${netConfig.name}...`,
            () => server.accounts().accountId(source).call(),
            { json: options.json },
          );
        } catch {
          sourceAccount = null;
        }

        let offers: unknown[] = [];
        try {
          const res: unknown = await server.offers().forAccount(source).call();
          offers = Array.isArray(res) ? res : ((res as { records?: unknown[] })?.records ?? []);
        } catch {
          offers = [];
        }

        const blockers: string[] = [];
        if (!destAccount) blockers.push('destination account does not exist');
        if (!sourceAccount) blockers.push('source account does not exist');
        if (sourceAccount) {
          if (
            typeof sourceAccount.subentry_count === 'number' &&
            sourceAccount.subentry_count !== 0
          ) {
            blockers.push(`subentry_count is ${sourceAccount.subentry_count} (must be 0)`);
          }
          if (
            typeof sourceAccount.num_sponsoring === 'number' &&
            sourceAccount.num_sponsoring !== 0
          ) {
            blockers.push(`active sponsorships: num_sponsoring=${sourceAccount.num_sponsoring}`);
          }
          if (sourceAccount.flags?.auth_immutable) {
            blockers.push('AUTH_IMMUTABLE flag is set');
          }
          const trustlines = (sourceAccount.balances || []).filter(
            (b: { asset_type?: string }) => b.asset_type !== 'native',
          );
          if (trustlines.length > 0) {
            blockers.push(`non-zero trustlines: ${trustlines.length}`);
          }
          const dataEntries = Object.keys(sourceAccount.data_attr || {});
          if (dataEntries.length > 0) {
            blockers.push(`data entries: ${dataEntries.length}`);
          }
        }
        if (offers.length > 0) {
          blockers.push(`open offers: ${offers.length}`);
        }

        if (blockers.length > 0) {
          if (options.json) {
            errorSafe(JSON.stringify({ error: 'Preflight failed', blockers, hint: [] }));
          } else {
            errorSafe('Preflight blockers:');
            for (const b of blockers) errorSafe(`- ${b}`);
          }
          process.exitCode = 1;
          return;
        }

        const tx = new TransactionBuilder(new Account(source, String(sourceAccount!.sequence)), {
          fee: options.fee,
          networkPassphrase: netConfig.networkPassphrase,
        })
          .addOperation(Operation.accountMerge({ destination }))
          .setTimeout(parseInt(options.timeout, 10) || 30);

        if (options.memo) {
          tx.addMemo(Memo.text(options.memo));
        }

        const built = tx.build();
        const xdrString = built.toEnvelope().toXDR('base64');
        outputXdr(xdrString, options.json, { source, destination, network: netConfig.name });
      } catch (error: unknown) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        if (options.json) errorSafe(JSON.stringify({ error: message, hint: [] }));
        else errorSafe('Error merging account:', message);
        process.exitCode = 1;
      }
    },
  );

accountCommand
  .command('sponsor')
  .description('Build a sandwiched reserve-sponsorship transaction')
  .option('--sponsor <publicKey>', 'Sponsor account public key (G...) (required)')
  .option('--sponsored <publicKey>', 'Sponsored account public key (G...) (required)')
  .option('--create-account', 'Sponsor creation of the sponsored account')
  .option('--trustline <asset>', 'Sponsor a trustline (CODE:ISSUER)')
  .option('--starting-balance <amount>', 'Starting balance for create-account', '1')
  .option('--limit <amount>', 'Trustline limit', '922337203685.4775807')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--fee <stroops>', 'Transaction fee in stroops', '100')
  .option('--timeout <seconds>', 'Transaction timeout in seconds', '30')
  .option('--memo <text>', 'Attach a text memo (max 28 bytes)')
  .option('--json', 'Output result as JSON')
  .action(
    async (
      options: {
        sponsor?: string;
        sponsored?: string;
        createAccount?: boolean;
        trustline?: string;
        startingBalance?: string;
        limit?: string;
        network: string;
        fee: string;
        timeout: string;
        memo?: string;
        json?: boolean;
      },
      command: Command,
    ) => {
      try {
        if (!options.sponsor || !options.sponsored) {
          const msg = 'Both --sponsor and --sponsored are required.';
          if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
          else errorSafe(msg);
          process.exitCode = 1;
          return;
        }
        if (!StrKey.isValidEd25519PublicKey(options.sponsor)) {
          const msg = redactSecrets(`Invalid sponsor public key: "${options.sponsor}"`);
          if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
          else errorSafe(msg);
          process.exitCode = 1;
          return;
        }
        if (!StrKey.isValidEd25519PublicKey(options.sponsored)) {
          const msg = redactSecrets(`Invalid sponsored public key: "${options.sponsored}"`);
          if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
          else errorSafe(msg);
          process.exitCode = 1;
          return;
        }
        if (options.sponsor === options.sponsored) {
          const msg = 'Sponsor and sponsored accounts must be different.';
          if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
          else errorSafe(msg);
          process.exitCode = 1;
          return;
        }
        if (!options.createAccount && !options.trustline) {
          const msg = 'Specify --create-account or --trustline <CODE:ISSUER>.';
          if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
          else errorSafe(msg);
          process.exitCode = 1;
          return;
        }

        const netConfig = resolveNetwork(resolveTargetNetwork(options, command));
        const server = createHorizonServer(netConfig);

        let sponsorAccount: HorizonAccountLike | null = null;
        try {
          sponsorAccount = await withSpinner(
            `Fetching sponsor account on ${netConfig.name}...`,
            () => server.accounts().accountId(options.sponsor!).call(),
            { json: options.json },
          );
        } catch {
          sponsorAccount = null;
        }
        if (!sponsorAccount) {
          const msg = 'Sponsor account does not exist on network.';
          if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
          else errorSafe(msg);
          process.exitCode = 1;
          return;
        }

        const ops: xdr.Operation[] = [];
        ops.push(
          Operation.beginSponsoringFutureReserves({
            sponsoredId: options.sponsored,
            source: options.sponsor,
          }),
        );

        const signers: string[] = [options.sponsor];
        if (options.createAccount) {
          ops.push(
            Operation.createAccount({
              destination: options.sponsored,
              startingBalance: options.startingBalance || '1',
              source: options.sponsor,
            }),
          );
        } else if (options.trustline) {
          const parts = options.trustline.split(':');
          if (parts.length !== 2) {
            const msg = 'Trustline must be in CODE:ISSUER format.';
            if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
            else errorSafe(msg);
            process.exitCode = 1;
            return;
          }
          const [code, issuer] = parts;
          if (!StrKey.isValidEd25519PublicKey(issuer)) {
            const msg = redactSecrets(`Invalid trustline issuer: "${issuer}"`);
            if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
            else errorSafe(msg);
            process.exitCode = 1;
            return;
          }
          const asset = new Asset(code, issuer);
          ops.push(
            Operation.changeTrust({
              asset,
              limit: options.limit,
              source: options.sponsored,
            }),
          );
          if (!signers.includes(options.sponsored)) signers.push(options.sponsored);
        }

        ops.push(
          Operation.endSponsoringFutureReserves({
            source: options.sponsored,
          }),
        );

        const tx = new TransactionBuilder(
          new Account(options.sponsor, String(sponsorAccount!.sequence)),
          { fee: options.fee, networkPassphrase: netConfig.networkPassphrase },
        );
        for (const op of ops) tx.addOperation(op);
        tx.setTimeout(parseInt(options.timeout, 10) || 30);
        if (options.memo) tx.addMemo(Memo.text(options.memo));
        const built = tx.build();
        const xdrString = built.toEnvelope().toXDR('base64');

        const instructionLines = ['Multi-signature required:', ...signers.map((s) => `  - ${s}`)];
        if (!options.json) {
          instructionLines.forEach((l) => console.log(l));
        }

        outputXdr(xdrString, options.json, {
          sponsor: options.sponsor,
          sponsored: options.sponsored,
          signers,
          signingInstructions: signers,
          network: netConfig.name,
        });
      } catch (error: unknown) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        if (options.json) errorSafe(JSON.stringify({ error: message, hint: [] }));
        else errorSafe('Error building sponsored transaction:', message);
        process.exitCode = 1;
      }
    },
  );

accountCommand
  .command('flags')
  .description('Inspect or configure account authorization flags')
  .argument('<publicKey>', 'Account public key')
  .option('--set <flag...>', 'Flags to set', collectOption, [])
  .option('--clear <flag...>', 'Flags to clear', collectOption, [])
  .option('--confirm-immutable', 'Confirm setting AUTH_IMMUTABLE')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--fee <stroops>', 'Transaction fee in stroops', '100')
  .option('--timeout <seconds>', 'Transaction timeout in seconds', '30')
  .option('--json', 'Output result as JSON')
  .action(
    async (
      publicKey: string,
      options: {
        set: string[];
        clear: string[];
        confirmImmutable?: boolean;
        network: string;
        fee: string;
        timeout: string;
        json?: boolean;
      },
      command: Command,
    ) => {
      try {
        if (!StrKey.isValidEd25519PublicKey(publicKey)) {
          const msg = redactSecrets(`Invalid Stellar public key: "${publicKey}"`);
          if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
          else errorSafe(msg);
          process.exitCode = 1;
          return;
        }
        const netConfig = resolveNetwork(resolveTargetNetwork(options, command));
        const server = createHorizonServer(netConfig);

        let account: HorizonAccountLike | null = null;
        try {
          account = await withSpinner(
            `Fetching account on ${netConfig.name}...`,
            () => server.accounts().accountId(publicKey).call(),
            { json: options.json },
          );
        } catch {
          account = null;
        }
        if (!account) {
          const msg = 'Account does not exist on network.';
          if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
          else errorSafe(msg);
          process.exitCode = 1;
          return;
        }

        const currentFlags = account.flags || {};
        let bitmask = 0;
        if (currentFlags.auth_required) bitmask |= AuthRequiredFlag;
        if (currentFlags.auth_revocable) bitmask |= AuthRevocableFlag;
        if (currentFlags.auth_immutable) bitmask |= AuthImmutableFlag;
        if (currentFlags.auth_clawback_enabled) bitmask |= AuthClawbackEnabledFlag;

        const hasMutation =
          (options.set && options.set.length > 0) || (options.clear && options.clear.length > 0);

        if (!hasMutation) {
          if (options.json) {
            console.log(
              JSON.stringify(
                { publicKey, network: netConfig.name, flags: currentFlags, bitmask },
                null,
                2,
              ),
            );
          } else {
            console.log(`Account: ${publicKey}`);
            console.log(`Network: ${netConfig.name}`);
            console.log(`Flags bitmask: ${bitmask}`);
            console.log(`AUTH_REQUIRED: ${Boolean(currentFlags.auth_required)}`);
            console.log(`AUTH_REVOCABLE: ${Boolean(currentFlags.auth_revocable)}`);
            console.log(`AUTH_IMMUTABLE: ${Boolean(currentFlags.auth_immutable)}`);
            console.log(`AUTH_CLAWBACK_ENABLED: ${Boolean(currentFlags.auth_clawback_enabled)}`);
          }
          return;
        }

        let setBits = 0;
        for (const f of options.set) {
          const bit = parseFlagName(f);
          if (bit === null) {
            const msg = `Unknown flag: ${f}`;
            if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
            else errorSafe(msg);
            process.exitCode = 1;
            return;
          }
          setBits |= bit;
        }
        let clearBits = 0;
        for (const f of options.clear) {
          const bit = parseFlagName(f);
          if (bit === null) {
            const msg = `Unknown flag: ${f}`;
            if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
            else errorSafe(msg);
            process.exitCode = 1;
            return;
          }
          clearBits |= bit;
        }

        if (setBits & AuthImmutableFlag) {
          if (!options.confirmImmutable) {
            const msg = 'Setting AUTH_IMMUTABLE requires --confirm-immutable.';
            if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
            else errorSafe(msg);
            process.exitCode = 1;
            return;
          }
        }

        if (setBits & AuthClawbackEnabledFlag) {
          const revocableAlready =
            Boolean(currentFlags.auth_revocable) || (setBits & AuthRevocableFlag) !== 0;
          if (!revocableAlready) {
            const msg = 'Enabling AUTH_CLAWBACK_ENABLED requires AUTH_REVOCABLE.';
            if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
            else errorSafe(msg);
            process.exitCode = 1;
            return;
          }
        }

        const tx = new TransactionBuilder(new Account(publicKey, String(account!.sequence)), {
          fee: options.fee,
          networkPassphrase: netConfig.networkPassphrase,
        })
          .addOperation(
            Operation.setOptions({
              setFlags: setBits || undefined,
              clearFlags: clearBits || undefined,
            }),
          )
          .setTimeout(parseInt(options.timeout, 10) || 30);

        const built = tx.build();
        const xdrString = built.toEnvelope().toXDR('base64');
        outputXdr(xdrString, options.json, {
          publicKey,
          network: netConfig.name,
          setFlags: setBits,
          clearFlags: clearBits,
          bitmask,
        });
      } catch (error: unknown) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        if (options.json) errorSafe(JSON.stringify({ error: message, hint: [] }));
        else errorSafe('Error configuring flags:', message);
        process.exitCode = 1;
      }
    },
  );

accountCommand
  .command('data')
  .description('Inspect, set, or delete account ManageData entries')
  .argument('<publicKey>', 'Account public key')
  .option('--set <entry...>', 'Set data entry as key=value', collectOption, [])
  .option('--delete <key...>', 'Delete data entry by key', collectOption, [])
  .option('--base64', 'Treat --set values as base64')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--fee <stroops>', 'Transaction fee in stroops', '100')
  .option('--timeout <seconds>', 'Transaction timeout in seconds', '30')
  .option('--json', 'Output result as JSON')
  .action(
    async (
      publicKey: string,
      options: {
        set: string[];
        delete: string[];
        base64?: boolean;
        network: string;
        fee: string;
        timeout: string;
        json?: boolean;
      },
      command: Command,
    ) => {
      try {
        if (!StrKey.isValidEd25519PublicKey(publicKey)) {
          const msg = redactSecrets(`Invalid Stellar public key: "${publicKey}"`);
          if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
          else errorSafe(msg);
          process.exitCode = 1;
          return;
        }
        const netConfig = resolveNetwork(resolveTargetNetwork(options, command));
        const server = createHorizonServer(netConfig);

        let account: HorizonAccountLike | null = null;
        try {
          account = await withSpinner(
            `Fetching account on ${netConfig.name}...`,
            () => server.accounts().accountId(publicKey).call(),
            { json: options.json },
          );
        } catch {
          account = null;
        }
        if (!account) {
          const msg = 'Account does not exist on network.';
          if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
          else errorSafe(msg);
          process.exitCode = 1;
          return;
        }

        const hasMutation =
          (options.set && options.set.length > 0) || (options.delete && options.delete.length > 0);

        if (!hasMutation) {
          const entries = Object.entries(account.data_attr || {}) as [string, string][];
          const decoded = entries.map(([key, b64]) => {
            let utf8: string | null = null;
            try {
              const buf = Buffer.from(b64, 'base64');
              const str = buf.toString('utf8');
              if (Buffer.from(str, 'utf8').equals(buf)) utf8 = str;
            } catch {
              utf8 = null;
            }
            return { key, base64: b64, utf8 };
          });
          if (options.json) {
            console.log(
              JSON.stringify({ publicKey, network: netConfig.name, data: decoded }, null, 2),
            );
          } else {
            const table = new Table({
              head: ['Key', 'Base64', 'UTF-8'],
              style: { head: ['cyan'] },
            });
            for (const e of decoded) {
              table.push([e.key, e.base64, e.utf8 ?? '(binary)']);
            }
            console.log(table.toString());
          }
          return;
        }

        const ops: xdr.Operation[] = [];
        if (options.set) {
          for (const entry of options.set) {
            const eq = entry.indexOf('=');
            if (eq === -1) {
              const msg = `Invalid --set entry "${entry}"; expected key=value.`;
              if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
              else errorSafe(msg);
              process.exitCode = 1;
              return;
            }
            const key = entry.slice(0, eq);
            const value = entry.slice(eq + 1);
            const keyBytes = Buffer.from(key, 'utf8');
            if (keyBytes.length === 0 || keyBytes.length > 64) {
              const msg = `Data key must be 1-64 bytes, got ${keyBytes.length}.`;
              if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
              else errorSafe(msg);
              process.exitCode = 1;
              return;
            }
            let valueBytes: Buffer;
            if (options.base64) {
              valueBytes = Buffer.from(value, 'base64');
            } else {
              valueBytes = Buffer.from(value, 'utf8');
            }
            if (valueBytes.length > 64) {
              const msg = `Data value must be at most 64 bytes, got ${valueBytes.length}.`;
              if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
              else errorSafe(msg);
              process.exitCode = 1;
              return;
            }
            ops.push(
              Operation.manageData({
                name: key,
                value: valueBytes,
              }),
            );
          }
        }
        if (options.delete) {
          for (const key of options.delete) {
            const keyBytes = Buffer.from(key, 'utf8');
            if (keyBytes.length === 0 || keyBytes.length > 64) {
              const msg = `Data key must be 1-64 bytes, got ${keyBytes.length}.`;
              if (options.json) errorSafe(JSON.stringify({ error: msg, hint: [] }));
              else errorSafe(msg);
              process.exitCode = 1;
              return;
            }
            ops.push(
              Operation.manageData({
                name: key,
                value: null,
              }),
            );
          }
        }

        const tx = new TransactionBuilder(new Account(publicKey, String(account.sequence)), {
          fee: options.fee,
          networkPassphrase: netConfig.networkPassphrase,
        });
        for (const op of ops) tx.addOperation(op);
        tx.setTimeout(parseInt(options.timeout, 10) || 30);
        const built = tx.build();
        const xdrString = built.toEnvelope().toXDR('base64');
        outputXdr(xdrString, options.json, { publicKey, network: netConfig.name });
      } catch (error: unknown) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        if (options.json) errorSafe(JSON.stringify({ error: message, hint: [] }));
        else errorSafe('Error managing data:', message);
        process.exitCode = 1;
      }
    },
  );
