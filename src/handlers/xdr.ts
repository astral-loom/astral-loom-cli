import { xdr } from '@stellar/stellar-sdk';

export function runXdrDecode(xdrString: string, options: { json?: boolean }): void {
  try {
    const envelope = xdr.TransactionEnvelope.fromXDR(xdrString, 'base64');
    const spacing = options.json ? undefined : 2;
    console.log(
      JSON.stringify(
        envelope,
        (_key, value) => (typeof value === 'bigint' ? value.toString() : value),
        spacing,
      ),
    );
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Failed to decode XDR as TransactionEnvelope:', message);
    process.exitCode = 1;
  }
}
