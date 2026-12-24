import { Command } from 'commander';
import { Horizon, StrKey } from '@stellar/stellar-sdk';
import Table from 'cli-table3';
import { readConfig } from './config.js';
import { parseToml, SEP0001_MAX_SIZE_BYTES, type TomlTable } from './stellar-toml.js';
import { resolveNetwork } from '../network.js';
import { getErrorHints, printErrorHints } from '../errors/hints.js';
import { redactSecrets, sanitizeError } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';
import { withSpinner } from '../ui/spinner.js';

export interface ParsedAssetSpec {
  code: string;
  issuer: string;
}

export interface TomlCurrencyMetadata {
  name?: string;
  description?: string;
  display_decimals?: number;
  conditions?: string;
  anchor_status?: string | boolean;
  is_asset_anchored?: boolean;
  anchor_asset_type?: string;
  anchor_asset_code?: string;
  status?: string;
}

export interface AssetInfoToml {
  url: string | null;
  fetched: boolean;
  matched: boolean;
  metadata: TomlCurrencyMetadata | null;
  warning?: string;
}

export function parseAssetSpec(input: string): ParsedAssetSpec {
  const trimmed = input.trim();
  const parts = trimmed.split(':');
  if (parts.length !== 2) {
    throw new Error(`Invalid asset "${input}". Expected "CODE:ISSUER" format.`);
  }

  const [code, issuer] = parts;
  if (!/^[A-Za-z0-9]{1,12}$/.test(code)) {
    throw new Error(
      `Invalid asset code "${code}". Asset codes must be 1-12 alphanumeric characters.`,
    );
  }
  if (!StrKey.isValidEd25519PublicKey(issuer)) {
    throw new Error(
      `Invalid asset issuer "${issuer}". Expected a valid Stellar Ed25519 public key.`,
    );
  }
  return { code, issuer };
}

export function buildTomlUrl(homeDomain: string): string | null {
  const trimmed = homeDomain.trim();
  if (!trimmed) return null;

  try {
    const url = trimmed.includes('://') ? new URL(trimmed) : new URL(`https://${trimmed}`);
    if (url.protocol !== 'https:') return null;
    url.pathname = '/.well-known/stellar.toml';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

export function findTomlCurrency(
  parsed: TomlTable,
  code: string,
  issuer: string,
): TomlCurrencyMetadata | null {
  const currencies = parsed.CURRENCIES;
  if (!Array.isArray(currencies)) return null;

  for (const candidate of currencies) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    const currency = candidate as TomlTable;
    if (currency.code !== code || currency.issuer !== issuer) continue;
    return {
      name: typeof currency.name === 'string' ? currency.name : undefined,
      description:
        typeof currency.desc === 'string'
          ? currency.desc
          : typeof currency.description === 'string'
            ? currency.description
            : undefined,
      display_decimals:
        typeof currency.display_decimals === 'number' ? currency.display_decimals : undefined,
      conditions: typeof currency.conditions === 'string' ? currency.conditions : undefined,
      anchor_status:
        typeof currency.is_asset_anchored === 'boolean'
          ? currency.is_asset_anchored
          : typeof currency.status === 'string'
            ? currency.status
            : undefined,
      is_asset_anchored:
        typeof currency.is_asset_anchored === 'boolean' ? currency.is_asset_anchored : undefined,
      anchor_asset_type:
        typeof currency.anchor_asset_type === 'string' ? currency.anchor_asset_type : undefined,
      anchor_asset_code:
        typeof currency.anchor_asset_code === 'string' ? currency.anchor_asset_code : undefined,
      status: typeof currency.status === 'string' ? currency.status : undefined,
    };
  }
  return null;
}

export function renderAssetInfo(
  result: Record<string, unknown>,
  json: boolean,
  homeDomain: string | null,
  toml: AssetInfoToml,
): void {
  if (json) {
    console.log(JSON.stringify(result));
    return;
  }

  const asset = result.asset as Record<string, unknown>;
  const accounts = asset.accounts as Record<string, unknown> | undefined;
  const balances = asset.balances as Record<string, unknown> | undefined;
  const flags = asset.flags as Record<string, unknown> | undefined;
  const table = new Table({
    head: ['Field', 'Value'],
    style: { head: ['cyan'] },
  });
  table.push(
    ['Asset', `${String(asset.asset_code)}:${String(asset.asset_issuer)}`],
    ['Asset type', String(asset.asset_type ?? '-')],
    ['Holders', String(accounts?.authorized ?? '-')],
    ['Supply', String(balances?.authorized ?? '-')],
    ['Flags', JSON.stringify(flags ?? {})],
    ['Home domain', homeDomain ?? '-'],
  );

  if (toml.metadata) {
    table.push(
      ['TOML name', toml.metadata.name ?? '-'],
      ['TOML description', toml.metadata.description ?? '-'],
      ['Display decimals', String(toml.metadata.display_decimals ?? '-')],
      ['Conditions', toml.metadata.conditions ?? '-'],
      ['Anchor status', String(toml.metadata.anchor_status ?? '-')],
    );
  } else if (toml.warning) {
    table.push(['TOML', toml.warning]);
  } else if (!toml.fetched) {
    table.push(['TOML', 'Not fetched']);
  } else {
    table.push(['TOML', 'No matching CURRENCIES entry']);
  }
  console.log(table.toString());
}

export const assetCommand = new Command('asset').description('Inspect Stellar assets');

assetCommand
  .command('info')
  .description('Combine Horizon asset metrics with SEP-0001 stellar.toml metadata')
  .argument('<CODE:ISSUER>', 'Issued asset in CODE:ISSUER format')
  .option('-n, --network <network>', 'Network to use (testnet, mainnet, futurenet)', 'testnet')
  .option('--no-toml', 'Do not fetch stellar.toml metadata')
  .option('--json', 'Output result as JSON')
  .action(
    async (
      assetSpec: string,
      options: { network: string; toml?: boolean; json?: boolean },
      command: Command,
    ) => {
      try {
        const parsedAsset = parseAssetSpec(assetSpec);
        const isCliOption = command.getOptionValueSource('network') === 'cli';
        const targetNetwork = isCliOption
          ? options.network
          : readConfig().network || options.network || 'testnet';
        const netConfig = resolveNetwork(targetNetwork);
        const server = new Horizon.Server(netConfig.horizonUrl);

        const page = await withSpinner(
          `Fetching asset info on ${netConfig.name}...`,
          () => server.assets().forCode(parsedAsset.code).forIssuer(parsedAsset.issuer).call(),
          { json: options.json },
        );
        const assetRecord = page.records.find(
          (record) =>
            record.asset_code === parsedAsset.code && record.asset_issuer === parsedAsset.issuer,
        );
        if (!assetRecord) {
          throw new Error(
            `Asset ${parsedAsset.code}:${parsedAsset.issuer} was not found on ${netConfig.name}.`,
          );
        }

        let homeDomain: string | null = null;
        try {
          const account = await server.accounts().accountId(parsedAsset.issuer).call();
          homeDomain =
            typeof account.home_domain === 'string' && account.home_domain.trim()
              ? account.home_domain.trim()
              : null;
        } catch (error: unknown) {
          if (!options.json) {
            const message = error instanceof Error ? error.message : String(error);
            console.error(`Warning: could not fetch issuer account: ${redactSecrets(message)}`);
          }
        }

        const toml: AssetInfoToml = {
          url: null,
          fetched: false,
          matched: false,
          metadata: null,
        };

        if (options.toml === false) {
          toml.warning = 'TOML fetch disabled by --no-toml';
        } else if (!homeDomain) {
          toml.warning = 'Issuer account has no home_domain';
        } else {
          const url = buildTomlUrl(homeDomain);
          toml.url = url;
          if (!url) {
            toml.warning = `Insecure or invalid home_domain blocked: ${homeDomain}`;
          } else {
            try {
              const response = await fetch(url);
              if (!response.ok) {
                toml.warning = `TOML fetch returned HTTP ${response.status}`;
              } else {
                const content = await response.text();
                if (Buffer.byteLength(content, 'utf8') > SEP0001_MAX_SIZE_BYTES) {
                  toml.warning = 'TOML exceeds the SEP-0001 100KB limit';
                } else {
                  toml.fetched = true;
                  const parsed = parseToml(content);
                  const metadata = findTomlCurrency(parsed, parsedAsset.code, parsedAsset.issuer);
                  toml.matched = metadata !== null;
                  toml.metadata = metadata;
                  if (!metadata) toml.warning = 'No matching CURRENCIES entry found';
                }
              }
            } catch (error: unknown) {
              const message = error instanceof Error ? error.message : String(error);
              toml.warning = `Could not fetch stellar.toml: ${redactSecrets(message)}`;
            }
          }
        }

        const result: Record<string, unknown> = {
          network: netConfig.name,
          code: parsedAsset.code,
          issuer: parsedAsset.issuer,
          asset_code: parsedAsset.code,
          asset_issuer: parsedAsset.issuer,
          home_domain: homeDomain,
          asset: assetRecord,
          horizon: { asset: assetRecord, home_domain: homeDomain },
          toml,
        };
        renderAssetInfo(result, options.json === true, homeDomain, toml);
      } catch (error: unknown) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        if (options.json) {
          errorSafe(JSON.stringify(sanitizeError({ error: message, hint: getErrorHints(error) })));
        } else {
          errorSafe('Error fetching asset info:', message);
          printErrorHints(error);
        }
        process.exitCode = 1;
      }
    },
  );
