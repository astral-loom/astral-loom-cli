/**
 * Command metadata only. The handlers live in `src/handlers/airgap.ts` and are
 * imported when a command runs, so `loom --help` never loads the Stellar SDK (#143).
 */
import { Command } from 'commander';

export const airgapCommand = new Command('airgap').description(
  'Air-gapped offline signing bundles (export, inspect, sign, import)',
);

export const airgapExportCommand = airgapCommand
  .command('export')
  .description('Export an unsigned transaction envelope as a checksummed signing bundle')
  .argument('[xdr]', 'Base64 encoded unsigned transaction XDR (or - to read from stdin)')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--passphrase <passphrase>', 'Custom network passphrase (overrides --network)')
  .option('--file <path>', 'Read unsigned transaction XDR from a file')
  .option('--xdr-file <path>', 'Alias for --file <path>')
  .option('--stdin', 'Read unsigned transaction XDR from stdin')
  .option('--out <path>', 'Write the bundle to a file instead of stdout')
  .action(async (...args: unknown[]) => {
    const { runAirgapExport } = await import('../handlers/airgap.js');
    await (runAirgapExport as (...a: unknown[]) => Promise<void>)(...args);
  });

export const airgapInspectCommand = airgapCommand
  .command('inspect')
  .description('Verify a bundle offline and show what would be signed')
  .argument('[bundle]', 'Path to a bundle file (or - to read from stdin)')
  .option('--file <path>', 'Read the bundle from a file')
  .option('--stdin', 'Read the bundle from stdin')
  .option('--json', 'Output the verified bundle details as JSON')
  .action(async (...args: unknown[]) => {
    const { runAirgapInspect } = await import('../handlers/airgap.js');
    await (runAirgapInspect as (...a: unknown[]) => Promise<void>)(...args);
  });

export const airgapSignCommand = airgapCommand
  .command('sign')
  .description('Verify a bundle offline, show its summary, and sign it with an offline key')
  .argument('[bundle]', 'Path to a bundle file (or - to read from stdin)')
  .option('--file <path>', 'Read the bundle from a file')
  .option('--stdin', 'Read the bundle from stdin')
  .option('--secret <seed>', 'Secret seed (S...); visible in shell history, prefer --secret-file')
  .option('--secret-file <path>', 'Read the secret seed from a file')
  .option('--out <path>', 'Write the signed bundle to a file instead of stdout')
  .action(async (...args: unknown[]) => {
    const { runAirgapSign } = await import('../handlers/airgap.js');
    await (runAirgapSign as (...a: unknown[]) => Promise<void>)(...args);
  });

export const airgapImportCommand = airgapCommand
  .command('import')
  .description('Verify a signed bundle and print the ready XDR, or submit it with --submit')
  .argument('[bundle]', 'Path to a bundle file (or - to read from stdin)')
  .option('--file <path>', 'Read the bundle from a file')
  .option('--stdin', 'Read the bundle from stdin')
  .option('--out <path>', 'Write the signed XDR to a file instead of stdout')
  .option('--submit', 'Submit the signed transaction to Horizon after verification')
  .option('--horizon-url <url>', 'Horizon URL for --submit (defaults to the bundle network)')
  .option('--yes', 'Confirm state-mutating actions on mainnet')
  .option('--json', 'Output the import result as JSON')
  .action(async (...args: unknown[]) => {
    const { runAirgapImport } = await import('../handlers/airgap.js');
    await (runAirgapImport as (...a: unknown[]) => Promise<void>)(...args);
  });
