import { Keypair, Networks, StrKey, TransactionBuilder } from '@stellar/stellar-sdk';

export const SEP7_URI_LENGTH_WARNING = 2048;
export const SEP7_MESSAGE_MAX_LENGTH = 300;
const SEP7_SIGNING_SUFFIX = 'stellar.sep.7 - URI Scheme';

export interface Sep7TransactionSummary {
  type: 'transaction' | 'fee_bump';
  hash: string;
  source: string;
  sequence: string;
  fee: string;
  operationCount: number;
  operationTypes: string[];
}

export interface Sep7SignatureResult {
  present: boolean;
  verified: boolean | null;
  publicKey: string | null;
}

export interface Sep7Result {
  operation: 'tx' | 'pay';
  uri: string;
  parameters: Record<string, string>;
  transaction: Sep7TransactionSummary | null;
  signature: Sep7SignatureResult | null;
  warnings: string[];
}

export interface BuildSep7Options {
  callback?: string;
  msg?: string;
  networkPassphrase?: string;
  originDomain?: string;
  signingSecret?: string;
}

export interface ParseSep7Options {
  verifyPublicKey?: string;
}

type StellarTransaction = ReturnType<typeof TransactionBuilder.fromXdr>;

function fail(message: string): never {
  throw new Error(message);
}

function encodeQueryValue(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => '%' + character.charCodeAt(0).toString(16).toUpperCase(),
  );
}

function encodeQuery(entries: Array<[string, string]>): string {
  return entries.map(([key, value]) => key + '=' + encodeQueryValue(value)).join('&');
}

function validateMessage(message: string | undefined): void {
  if (message !== undefined && Array.from(message).length > SEP7_MESSAGE_MAX_LENGTH) {
    fail('SEP-0007 msg must not exceed 300 characters before URL encoding.');
  }
}

function validateCallback(callback: string | undefined): void {
  if (callback === undefined) return;
  if (!callback.startsWith('url:')) {
    fail('SEP-0007 callback must use the supported url: callback type.');
  }

  try {
    const target = new URL(callback.slice(4));
    if (
      (target.protocol !== 'https:' && target.protocol !== 'http:') ||
      target.username !== '' ||
      target.password !== ''
    ) {
      fail('SEP-0007 url callback must be an HTTP or HTTPS URL without embedded credentials.');
    }
  } catch (error: unknown) {
    if (error instanceof Error && error.message.startsWith('SEP-0007')) throw error;
    fail('SEP-0007 callback must contain a valid HTTP or HTTPS URL after url:.');
  }
}

export function validateSep7OriginDomain(domain: string): void {
  const normalized = domain.toLowerCase().replace(/\.$/, '');
  if (
    domain.trim() !== domain ||
    domain.length > 253 ||
    !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(
      normalized,
    )
  ) {
    fail('origin_domain must be a fully qualified domain name, without a scheme or path.');
  }
}

function validateCommonParameters(parameters: Record<string, string>): void {
  validateCallback(parameters.callback);
  validateMessage(parameters.msg);

  if (
    Object.hasOwn(parameters, 'network_passphrase') &&
    parameters.network_passphrase.trim() === ''
  ) {
    fail('network_passphrase must not be empty.');
  }

  if (parameters.origin_domain !== undefined) {
    validateSep7OriginDomain(parameters.origin_domain);
  }
}

function makeSignaturePayload(unsignedUri: string): Buffer {
  const prefix = Buffer.alloc(36);
  prefix[35] = 4;
  return Buffer.concat([prefix, Buffer.from(SEP7_SIGNING_SUFFIX + unsignedUri, 'utf8')]);
}

/** Sign an unsigned SEP-0007 URI request using the SEP-defined Ed25519 payload. */
export function signSep7UriRequest(unsignedUri: string, secretSeed: string): string {
  const keypair = Keypair.fromSecret(secretSeed);
  return Buffer.from(keypair.sign(makeSignaturePayload(unsignedUri))).toString('base64');
}

/** Verify an SEP-0007 URI request after its signature parameter has been removed. */
export function verifySep7UriRequest(
  unsignedUri: string,
  signatureBase64: string,
  publicKey: string,
): boolean {
  const signature = Buffer.from(signatureBase64, 'base64');
  if (signature.length !== 64 || signature.toString('base64') !== signatureBase64) {
    fail('SEP-0007 signature must be a canonical base64-encoded 64-byte Ed25519 signature.');
  }
  if (!StrKey.isValidEd25519PublicKey(publicKey)) {
    fail('SEP-0007 verification key must be a valid Ed25519 G... public key.');
  }
  return Keypair.fromPublicKey(publicKey).verify(makeSignaturePayload(unsignedUri), signature);
}

function summarizeTransaction(transaction: StellarTransaction): Sep7TransactionSummary {
  const isFeeBump = 'innerTransaction' in transaction;
  const inner = isFeeBump ? transaction.innerTransaction : transaction;
  return {
    type: isFeeBump ? 'fee_bump' : 'transaction',
    hash: Buffer.from(transaction.hash()).toString('hex'),
    source: inner.source,
    sequence: inner.sequence,
    fee: transaction.fee,
    operationCount: transaction.operations.length,
    operationTypes: transaction.operations.map((operation) => operation.type),
  };
}

function validateTxParameters(parameters: Record<string, string>): Sep7TransactionSummary {
  const xdr = parameters.xdr;
  if (!xdr) fail('SEP-0007 tx URI is missing its required xdr parameter.');
  if (parameters.pubkey !== undefined && !isValidPaymentAddress(parameters.pubkey)) {
    fail('SEP-0007 pubkey must be a valid Stellar G... or M... public key.');
  }

  try {
    return summarizeTransaction(
      TransactionBuilder.fromXdr(xdr, parameters.network_passphrase || Networks.PUBLIC),
    );
  } catch (error: unknown) {
    fail('Invalid embedded TransactionEnvelope XDR: ' + errorMessage(error));
  }
}

function isValidPaymentAddress(address: string): boolean {
  return StrKey.isValidEd25519PublicKey(address) || StrKey.isValidMed25519PublicKey(address);
}

function isCanonicalBase64(value: string): boolean {
  if (value.length === 0 || value.length % 4 !== 0) return false;
  return Buffer.from(value, 'base64').toString('base64') === value;
}

function validatePayParameters(parameters: Record<string, string>): void {
  const destination = parameters.destination;
  if (!destination) fail('SEP-0007 pay URI is missing its required destination parameter.');
  if (!isValidPaymentAddress(destination)) {
    fail('SEP-0007 destination must be a valid Stellar G... or M... public key.');
  }

  if (
    parameters.amount !== undefined &&
    !/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,7})?$/.test(parameters.amount)
  ) {
    fail('SEP-0007 amount must be a non-negative decimal with at most 7 fractional digits.');
  }

  const assetCode = parameters.asset_code;
  const assetIssuer = parameters.asset_issuer;
  if ((assetCode === undefined) !== (assetIssuer === undefined)) {
    fail('SEP-0007 asset_code and asset_issuer must be provided together.');
  }
  if (assetCode !== undefined && assetIssuer !== undefined) {
    if (!/^[a-zA-Z0-9]{1,12}$/.test(assetCode)) {
      fail('SEP-0007 asset_code must contain 1 to 12 alphanumeric characters.');
    }
    if (!StrKey.isValidEd25519PublicKey(assetIssuer)) {
      fail('SEP-0007 asset_issuer must be a valid Stellar G... public key.');
    }
  }

  const memo = parameters.memo;
  const memoType = parameters.memo_type;
  if ((memo === undefined) !== (memoType === undefined)) {
    fail('SEP-0007 memo and memo_type must be provided together.');
  }
  if (memo !== undefined && memoType !== undefined) {
    switch (memoType) {
      case 'MEMO_TEXT':
        if (Buffer.byteLength(memo, 'utf8') > 28) {
          fail('SEP-0007 MEMO_TEXT memo must not exceed 28 UTF-8 bytes.');
        }
        break;
      case 'MEMO_ID':
        if (!/^[0-9]{1,20}$/.test(memo) || BigInt(memo) > (1n << 64n) - 1n) {
          fail('SEP-0007 MEMO_ID memo must be an unsigned 64-bit decimal integer.');
        }
        break;
      case 'MEMO_HASH':
      case 'MEMO_RETURN':
        if (!isCanonicalBase64(memo) || Buffer.from(memo, 'base64').length !== 32) {
          fail('SEP-0007 ' + memoType + ' memo must be a base64-encoded 32-byte value.');
        }
        break;
      default:
        fail('Unsupported SEP-0007 memo_type: ' + memoType);
    }
  }
}

function validateSignatureParameters(
  uri: string,
  rawQuery: string,
  parameters: Record<string, string>,
  verifyPublicKey?: string,
): Sep7SignatureResult | null {
  const hasDomain = parameters.origin_domain !== undefined;
  const hasSignature = parameters.signature !== undefined;

  if (hasDomain !== hasSignature) {
    fail('SEP-0007 origin_domain and signature must be supplied together.');
  }
  if (verifyPublicKey !== undefined && !hasSignature) {
    fail('--verify-key requires a URI containing an SEP-0007 signature parameter.');
  }
  if (!hasSignature) return null;

  const segments = rawQuery.split('&');
  const last = segments[segments.length - 1] ?? '';
  if (!last.startsWith('signature=')) {
    fail('SEP-0007 signature must be the final URI query parameter.');
  }
  if (segments.filter((segment) => segment.startsWith('signature=')).length !== 1) {
    fail('SEP-0007 URI must contain exactly one signature parameter.');
  }

  const signature = parameters.signature;
  if (signature === undefined) fail('SEP-0007 signature parameter is missing.');
  if (!isCanonicalBase64(signature) || Buffer.from(signature, 'base64').length !== 64) {
    fail('SEP-0007 signature must be a canonical base64-encoded 64-byte Ed25519 signature.');
  }
  if (verifyPublicKey === undefined) {
    return { present: true, verified: null, publicKey: null };
  }

  const signatureSeparator = uri.lastIndexOf('&signature=');
  if (signatureSeparator < 0) {
    fail('SEP-0007 signed URI must contain at least one parameter before signature.');
  }
  const unsignedUri = uri.slice(0, signatureSeparator);
  if (!verifySep7UriRequest(unsignedUri, signature, verifyPublicKey)) {
    fail('SEP-0007 URI signature verification failed.');
  }
  return { present: true, verified: true, publicKey: verifyPublicKey };
}

function addLengthWarning(uri: string): string[] {
  if (uri.length <= SEP7_URI_LENGTH_WARNING) return [];
  return [
    'SEP-0007 URI is ' +
      uri.length +
      ' characters long. Long deep links may be truncated by some browsers, apps, or QR-code workflows.',
  ];
}

/** Create a SEP-0007 web+stellar:tx URI from a base64 TransactionEnvelope. */
export function buildSep7TransactionUri(
  xdrInput: string,
  options: BuildSep7Options = {},
): Sep7Result {
  const xdr = xdrInput.trim();
  if (!xdr) fail('A base64 TransactionEnvelope XDR is required.');
  validateCallback(options.callback);
  validateMessage(options.msg);
  if (options.networkPassphrase !== undefined && options.networkPassphrase.trim() === '') {
    fail('network_passphrase must not be empty.');
  }
  if (options.originDomain !== undefined) validateSep7OriginDomain(options.originDomain);
  if ((options.originDomain === undefined) !== (options.signingSecret === undefined)) {
    fail(
      'Signed SEP-0007 URIs require both --origin-domain and a signing key (file or LOOM_SEP7_SIGNING_SECRET).',
    );
  }

  let transaction: StellarTransaction;
  try {
    transaction = TransactionBuilder.fromXdr(xdr, options.networkPassphrase || Networks.PUBLIC);
  } catch (error: unknown) {
    fail('Invalid TransactionEnvelope XDR: ' + errorMessage(error));
  }

  const entries: Array<[string, string]> = [['xdr', xdr]];
  if (options.callback !== undefined) entries.push(['callback', options.callback]);
  if (options.msg !== undefined) entries.push(['msg', options.msg]);
  if (options.networkPassphrase !== undefined && options.networkPassphrase !== Networks.PUBLIC) {
    entries.push(['network_passphrase', options.networkPassphrase]);
  }
  if (options.originDomain !== undefined) entries.push(['origin_domain', options.originDomain]);

  const unsignedUri = 'web+stellar:tx?' + encodeQuery(entries);
  let uri = unsignedUri;
  let signature: Sep7SignatureResult | null = null;
  let signatureBase64: string | undefined;

  if (options.signingSecret !== undefined) {
    signatureBase64 = signSep7UriRequest(unsignedUri, options.signingSecret);
    uri += '&signature=' + encodeQueryValue(signatureBase64);
    signature = {
      present: true,
      verified: true,
      publicKey: Keypair.fromSecret(options.signingSecret).publicKey(),
    };
  }

  const parameters = Object.fromEntries(entries);
  if (signatureBase64 !== undefined) parameters.signature = signatureBase64;

  return {
    operation: 'tx',
    uri,
    parameters,
    transaction: summarizeTransaction(transaction),
    signature,
    warnings: addLengthWarning(uri),
  };
}

/** Parse and validate a SEP-0007 pay or tx URI, optionally verifying its Ed25519 signature. */
export function parseSep7Uri(uri: string, options: ParseSep7Options = {}): Sep7Result {
  if (uri.trim() !== uri || uri.length === 0) {
    fail('SEP-0007 URI must be a non-empty string without surrounding whitespace.');
  }
  if (uri.includes('#')) fail('SEP-0007 URI fragments are not supported.');

  const queryStart = uri.indexOf('?');
  const operationPart = uri.slice(0, queryStart < 0 ? uri.length : queryStart);
  if (operationPart !== 'web+stellar:tx' && operationPart !== 'web+stellar:pay') {
    fail('Invalid SEP-0007 URI scheme or operation. Expected web+stellar:tx or web+stellar:pay.');
  }
  if (queryStart < 0) fail('SEP-0007 URI must include a query string.');

  const rawQuery = uri.slice(queryStart + 1);
  if (!rawQuery || /%(?![0-9a-fA-F]{2})/.test(rawQuery)) {
    fail('SEP-0007 URI contains an empty or malformed query string.');
  }

  const searchParams = new URLSearchParams(rawQuery);
  const parameters: Record<string, string> = {};
  for (const [key, value] of searchParams.entries()) {
    if (Object.hasOwn(parameters, key)) {
      fail('SEP-0007 URI contains a duplicate query parameter: ' + key);
    }
    parameters[key] = value;
  }

  validateCommonParameters(parameters);
  const operation = operationPart.endsWith(':tx') ? 'tx' : 'pay';
  let transaction: Sep7TransactionSummary | null = null;
  if (operation === 'tx') transaction = validateTxParameters(parameters);
  else validatePayParameters(parameters);

  const signature = validateSignatureParameters(uri, rawQuery, parameters, options.verifyPublicKey);
  const warnings = addLengthWarning(uri);
  if (signature !== null && signature.verified === null) {
    warnings.push(
      'URI signature is present but has not been verified; supply --verify-key to check it.',
    );
  }

  return { operation, uri, parameters, transaction, signature, warnings };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
