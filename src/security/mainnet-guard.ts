import { createInterface } from 'node:readline/promises';
import { Networks } from '@stellar/stellar-sdk';
import { redactSecrets } from './redact.js';
import { errorSafe } from '../utils/logger.js';

/** Environment variable that pre-confirms Mainnet actions in non-interactive shells. */
export const MAINNET_CONFIRM_ENV = 'LOOM_CONFIRM_MAINNET';

export interface ConfirmMainnetActionOptions {
  action: string;
  details?: string;
  yes?: boolean;
  interactive?: boolean;
  env?: Readonly<Record<string, string | undefined>>;
  ask?: (question: string) => Promise<string>;
  write?: (line: string) => void;
}

/** True when the passphrase identifies Stellar Mainnet (`Networks.PUBLIC`). */
export function isMainnetPassphrase(passphrase: string): boolean {
  return passphrase === Networks.PUBLIC;
}

async function defaultAsk(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

function defaultWrite(line: string): void {
  errorSafe(line.trimEnd());
}

/**
 * Guard a state-mutating Mainnet action. Returns true immediately for `--yes`
 * or `LOOM_CONFIRM_MAINNET=true`, asks for a y/N confirmation on a TTY, and
 * refuses non-interactive runs without explicit confirmation.
 */
export async function confirmMainnetAction(options: ConfirmMainnetActionOptions): Promise<boolean> {
  const { action, details, yes = false, env = process.env } = options;
  const interactive = options.interactive ?? Boolean(process.stdin.isTTY);
  const ask = options.ask ?? defaultAsk;
  const write = options.write ?? defaultWrite;

  if (yes || (env[MAINNET_CONFIRM_ENV] ?? '').trim().toLowerCase() === 'true') {
    return true;
  }

  const summary = redactSecrets(details ? `${action} (${details})` : action);

  if (!interactive) {
    write(
      `❌ Refusing to ${summary} on mainnet without confirmation. ` +
        `Re-run with --yes or set ${MAINNET_CONFIRM_ENV}=true to confirm non-interactively.`,
    );
    return false;
  }

  const answer = await ask(
    `⚠️  You are about to ${summary} on MAINNET. Type y to continue [y/N]: `,
  );
  const normalized = answer.trim().toLowerCase();
  if (normalized === 'y' || normalized === 'yes') {
    return true;
  }
  write(`Mainnet ${action} cancelled.`);
  return false;
}
