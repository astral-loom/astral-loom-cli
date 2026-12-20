import { redactSecrets, sanitizeError } from '../security/redact.js';

function sanitizeArg(arg: unknown): unknown {
  if (typeof arg === 'string') return redactSecrets(arg);
  if (arg instanceof Error || (typeof arg === 'object' && arg !== null)) return sanitizeError(arg);
  return arg;
}

/** console.log wrapper that redacts secrets from strings and objects. */
export function logSafe(...args: unknown[]): void {
  console.log(...args.map(sanitizeArg));
}

/** console.error wrapper that redacts secrets from strings and objects. */
export function errorSafe(...args: unknown[]): void {
  console.error(...args.map(sanitizeArg));
}
