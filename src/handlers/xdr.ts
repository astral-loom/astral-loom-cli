import { xdr } from '@stellar/stellar-sdk';
import type { DecodeOptions } from '../commands/xdr.js';
import { InputError, readTextInput } from '../io/input.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe, logSafe } from '../utils/logger.js';

export async function runXdrDecode(
  xdrArg: string | undefined,
  options: DecodeOptions,
): Promise<void> {
  let xdrInput: string;
  try {
    if (options.file !== undefined && options.xdrFile !== undefined) {
      throw new InputError('Provide only one of --file or --xdr-file.');
    }
    xdrInput = await readTextInput({
      positional: xdrArg,
      filePath: options.file ?? options.xdrFile,
      stdin: options.stdin,
    });
  } catch (error: unknown) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    errorSafe('❌ Input error:', message);
    process.exitCode = 1;
    return;
  }

  try {
    const envelope = xdr.TransactionEnvelope.fromXDR(xdrInput, 'base64');
    const spacing = options.json ? undefined : 2;
    logSafe(
      JSON.stringify(
        envelope,
        (_key, value) => (typeof value === 'bigint' ? value.toString() : value),
        spacing,
      ),
    );
  } catch (error: unknown) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    errorSafe('Failed to decode XDR as TransactionEnvelope:', message);
    process.exitCode = 1;
  }
}
