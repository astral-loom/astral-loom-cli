import { Command } from 'commander';
import { Keypair, StrKey, WebAuth } from '@stellar/stellar-sdk';
import Table from 'cli-table3';
import { readConfig } from './config.js';
import { parseToml, SEP0001_MAX_SIZE_BYTES, type TomlTable } from './stellar-toml.js';
import { resolveNetwork } from '../network.js';
import { errorSafe } from '../utils/logger.js';
import { decryptSecret, getKeyEntry, resolveKeystoreDir } from '../keystore/store.js';
import { promptHidden } from './keys.js';

export interface Sep10CommandDeps {
  env?: NodeJS.ProcessEnv;
  keystoreDir?: string;
  prompt?: (label: string) => Promise<string>;
  fetch?: typeof globalThis.fetch;
}

export interface Sep10Claims {
  sub?: string;
  iss?: string;
  iat?: number;
  exp?: number;
  [key: string]: unknown;
}

export interface Sep10Result {
  domain: string;
  account: string;
  web_auth_endpoint: string;
  signing_key: string;
  token: string;
  claims: Sep10Claims;
  network: string;
}

export function normalizeSep10Domain(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) throw new Error('SEP-10 domain cannot be empty.');
  try {
    const url = trimmed.includes('://') ? new URL(trimmed) : new URL(`https://${trimmed}`);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error('unsupported protocol');
    }
    if (
      url.protocol !== 'https:' &&
      url.hostname !== 'localhost' &&
      url.hostname !== '127.0.0.1' &&
      url.hostname !== '[::1]'
    ) {
      throw new Error('domain must use HTTPS unless it is local');
    }
    url.pathname = '';
    url.search = '';
    url.hash = '';
    return url.host;
  } catch (error: unknown) {
    if (error instanceof Error && error.message.includes('HTTPS')) throw error;
    throw new Error(`Invalid SEP-10 domain "${input}".`, {
      cause: error,
    });
  }
}

export function buildSep10TomlUrl(domain: string): string {
  const host = normalizeSep10Domain(domain);
  const protocol = host.startsWith('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https';
  return `${protocol}://${host}/.well-known/stellar.toml`;
}

export function decodeJwtClaims(token: string): Sep10Claims {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('Invalid JWT: expected three base64url sections.');
  try {
    const payload = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString(
      'utf8',
    );
    const parsed = JSON.parse(payload) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid JWT payload.');
    }
    const claims = parsed as Sep10Claims;
    if (typeof claims.sub !== 'string') throw new Error('Invalid JWT: missing string claim "sub".');
    if (typeof claims.iss !== 'string') throw new Error('Invalid JWT: missing string claim "iss".');
    if (typeof claims.iat !== 'number')
      throw new Error('Invalid JWT: missing numeric claim "iat".');
    if (typeof claims.exp !== 'number')
      throw new Error('Invalid JWT: missing numeric claim "exp".');
    return claims;
  } catch (error: unknown) {
    if (error instanceof Error && error.message.startsWith('Invalid JWT')) throw error;
    throw new Error('Invalid JWT payload encoding.', {
      cause: error,
    });
  }
}

export function discoverSep10Config(parsed: TomlTable): {
  webAuthEndpoint: string;
  signingKey: string;
} {
  const webAuthEndpoint =
    typeof parsed.WEB_AUTH_ENDPOINT === 'string' ? parsed.WEB_AUTH_ENDPOINT.trim() : '';
  const signingKey = typeof parsed.SIGNING_KEY === 'string' ? parsed.SIGNING_KEY.trim() : '';
  if (!webAuthEndpoint) throw new Error('stellar.toml does not define WEB_AUTH_ENDPOINT.');
  if (!StrKey.isValidEd25519PublicKey(signingKey)) {
    throw new Error('stellar.toml does not define a valid SEP-10 SIGNING_KEY.');
  }

  try {
    const url = new URL(webAuthEndpoint);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error('unsupported protocol');
    }
  } catch {
    throw new Error(`Invalid WEB_AUTH_ENDPOINT "${webAuthEndpoint}".`);
  }
  return { webAuthEndpoint, signingKey };
}

export function parseChallengeResponse(content: string, contentType: string): string {
  if (contentType.includes('json')) {
    const parsed = JSON.parse(content) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Challenge response must be a JSON object.');
    }
    const record = parsed as Record<string, unknown>;
    const transaction =
      typeof record.transaction === 'string'
        ? record.transaction
        : typeof record.challenge_transaction === 'string'
          ? record.challenge_transaction
          : undefined;
    if (!transaction) throw new Error('Challenge response does not contain a transaction.');
    return transaction;
  }
  if (!content.trim()) throw new Error('Challenge response was empty.');
  return content.trim();
}

export function parseTokenResponse(content: string): string {
  const parsed = JSON.parse(content) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Web authentication response must be a JSON object.');
  }
  const token = (parsed as Record<string, unknown>).token;
  if (typeof token !== 'string' || !token) {
    throw new Error('Web authentication response does not contain a token.');
  }
  return token;
}

function localEndpointOnly(url: string): void {
  const parsed = new URL(url);
  if (
    parsed.protocol !== 'https:' &&
    parsed.hostname !== 'localhost' &&
    parsed.hostname !== '127.0.0.1' &&
    parsed.hostname !== '[::1]'
  ) {
    throw new Error(`Refusing insecure non-HTTPS URL "${url}".`);
  }
}

export function createSep10Command(deps: Sep10CommandDeps = {}): Command {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const prompt = deps.prompt ?? ((label: string) => promptHidden(label));
  const keystoreDir = (): string => deps.keystoreDir ?? resolveKeystoreDir(env);

  const sep10 = new Command('sep10').description('Run SEP-10 Stellar Web Authentication flows');

  sep10
    .command('auth')
    .description('Authenticate to a Stellar anchor and obtain a JWT')
    .argument('<domain>', 'Anchor home domain')
    .requiredOption('--account <account>', 'Stellar account public key')
    .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
    .option('--secret-env <envVar>', 'Read the signing secret from this environment variable')
    .option('--key-alias <alias>', 'Read and decrypt a signing key from the local keystore')
    .option('--keystore <alias>', 'Alias for --key-alias')
    .option('--key <alias>', 'Alias for --key-alias')
    .option(
      '--password-env <envVar>',
      'Read the keystore passphrase from this environment variable',
    )
    .option('--web-auth-endpoint <url>', 'Override WEB_AUTH_ENDPOINT')
    .option('--signing-key <signingKey>', 'Override the anchor signing key')
    .option('--token-only', 'Print only the raw JWT')
    .option('--json', 'Output authentication result as JSON')
    .action(
      async (
        domain: string,
        options: {
          account: string;
          network: string;
          secretEnv?: string;
          keyAlias?: string;
          keystore?: string;
          key?: string;
          passwordEnv?: string;
          webAuthEndpoint?: string;
          signingKey?: string;
          tokenOnly?: boolean;
          json?: boolean;
        },
        command: Command,
      ) => {
        try {
          if (!StrKey.isValidEd25519PublicKey(options.account)) {
            throw new Error(
              `Invalid Stellar account "${options.account}". Expected a valid Ed25519 public key.`,
            );
          }

          const isCliOption = command.getOptionValueSource('network') === 'cli';
          const targetNetwork = isCliOption
            ? options.network
            : readConfig().network || options.network || 'testnet';
          const netConfig = resolveNetwork(targetNetwork);

          const normalizedDomain = normalizeSep10Domain(domain);
          const tomlUrl = buildSep10TomlUrl(normalizedDomain);
          localEndpointOnly(tomlUrl);
          let toml: TomlTable = {};
          try {
            const response = await fetchImpl(tomlUrl);
            if (!response.ok) {
              throw new Error(`HTTP ${response.status} fetching ${tomlUrl}`);
            }
            const content = await response.text();
            if (Buffer.byteLength(content, 'utf8') > SEP0001_MAX_SIZE_BYTES) {
              throw new Error('stellar.toml exceeds the SEP-0001 100KB limit');
            }
            toml = parseToml(content);
          } catch (error: unknown) {
            if (!options.webAuthEndpoint && !options.signingKey) throw error;
          }

          let discovered: { webAuthEndpoint: string; signingKey: string } | undefined;
          try {
            discovered = discoverSep10Config(toml);
          } catch (error: unknown) {
            if (!options.webAuthEndpoint && !options.signingKey) throw error;
          }
          const webAuthEndpoint = options.webAuthEndpoint ?? discovered?.webAuthEndpoint;
          let signingKey = options.signingKey ?? discovered?.signingKey;

          if (!webAuthEndpoint) {
            throw new Error('stellar.toml does not define WEB_AUTH_ENDPOINT.');
          }

          if (options.signingKey) {
            if (!StrKey.isValidEd25519PublicKey(options.signingKey)) {
              throw new Error(`Invalid signing key "${options.signingKey}".`);
            }
            signingKey = options.signingKey;
          }
          if (!signingKey) {
            throw new Error('stellar.toml does not define a valid SEP-10 SIGNING_KEY.');
          }
          localEndpointOnly(webAuthEndpoint);

          if (!options.secretEnv && !options.keyAlias && !options.keystore && !options.key) {
            throw new Error(
              'Provide --secret-env <ENV> or a keystore alias via --key-alias <alias>.',
            );
          }

          let secret: string;
          if (options.secretEnv) {
            secret = env[options.secretEnv]?.trim() ?? '';
            if (!secret) {
              throw new Error(`Environment variable ${options.secretEnv} is not set or is empty.`);
            }
          } else {
            const alias = options.keyAlias ?? options.keystore ?? options.key;
            if (!alias) throw new Error('No keystore key alias was provided.');
            getKeyEntry(alias, keystoreDir());
            const passphrase =
              options.passwordEnv !== undefined
                ? (env[options.passwordEnv]?.trim() ?? '')
                : await prompt('Keystore passphrase: ');
            if (!passphrase) throw new Error('A non-empty keystore passphrase is required.');
            secret = decryptSecret(alias, passphrase, keystoreDir());
          }

          let keypair: Keypair;
          try {
            keypair = Keypair.fromSecret(secret);
          } catch {
            throw new Error('Signing secret is not a valid Stellar secret seed (S...).');
          }

          const challengeUrl = new URL(webAuthEndpoint);
          challengeUrl.searchParams.set('account', options.account);
          const challengeResponse = await fetchImpl(challengeUrl);
          if (!challengeResponse.ok) {
            throw new Error(
              `HTTP ${challengeResponse.status} requesting SEP-10 challenge from ${challengeUrl}`,
            );
          }
          const challengeXdr = parseChallengeResponse(
            await challengeResponse.text(),
            challengeResponse.headers.get('content-type') ?? '',
          );

          const webAuthDomain = normalizedDomain.includes(':')
            ? normalizedDomain.split(':')[0]
            : normalizedDomain;
          const challenge = WebAuth.readChallengeTx(
            challengeXdr,
            signingKey,
            netConfig.networkPassphrase,
            normalizedDomain,
            webAuthDomain,
          );
          if (challenge.clientAccountID !== options.account) {
            throw new Error(
              `Challenge client account mismatch: expected ${options.account}, found ${challenge.clientAccountID}.`,
            );
          }

          challenge.tx.sign(keypair);
          const signedChallenge = challenge.tx.toEnvelope().toXDR('base64');
          WebAuth.verifyChallengeTxSigners(
            signedChallenge,
            signingKey,
            netConfig.networkPassphrase,
            [keypair.publicKey()],
            normalizedDomain,
            webAuthDomain,
          );

          const tokenResponse = await fetchImpl(webAuthEndpoint, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ transaction: signedChallenge }).toString(),
          });
          if (!tokenResponse.ok) {
            throw new Error(
              `HTTP ${tokenResponse.status} submitting signed SEP-10 challenge to ${webAuthEndpoint}`,
            );
          }
          const token = parseTokenResponse(await tokenResponse.text());
          const claims = decodeJwtClaims(token);
          const result: Sep10Result = {
            domain: normalizedDomain,
            account: options.account,
            web_auth_endpoint: webAuthEndpoint,
            signing_key: signingKey,
            token,
            claims,
            network: netConfig.name,
          };

          if (options.tokenOnly) {
            console.log(token);
          } else if (options.json) {
            console.log(JSON.stringify(result));
          } else {
            const table = new Table({
              head: ['Field', 'Value'],
              style: { head: ['cyan'] },
            });
            table.push(
              ['Token', token],
              ['sub', String(claims.sub ?? '-')],
              ['iss', String(claims.iss ?? '-')],
              ['iat', String(claims.iat ?? '-')],
              ['exp', String(claims.exp ?? '-')],
            );
            console.log(table.toString());
          }
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error);
          if (options.json) {
            errorSafe(JSON.stringify({ error: message }));
          } else if (options.tokenOnly) {
            errorSafe(message);
          } else {
            errorSafe(`SEP-10 authentication failed: ${message}`);
          }
          process.exitCode = 1;
        }
      },
    );

  return sep10;
}

export const sep10Command = createSep10Command();
