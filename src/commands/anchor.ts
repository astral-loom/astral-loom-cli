import { Command } from 'commander';
import Table from 'cli-table3';

export type SepName = 'SEP-6' | 'SEP-24' | 'SEP-31' | 'SEP-38';

export interface SepEndpointResult {
  sep: SepName;
  tomlKey: string;
  url: string | null;
  status: 'ok' | 'not_advertised' | 'error';
  error?: string;
  assetCount: number;
}

export interface ConsolidatedAsset {
  asset: string;
  sep: SepName;
  operations: string[];
  minAmount: number | null;
  maxAmount: number | null;
  kycRequired: boolean | null;
}

export interface AnchorInfoReport {
  domain: string;
  tomlUrl: string;
  seps: SepEndpointResult[];
  assets: ConsolidatedAsset[];
}

interface SepSpec {
  sep: SepName;
  tomlKey: string;
}

const SEP_SPECS: readonly SepSpec[] = [
  { sep: 'SEP-6', tomlKey: 'TRANSFER_SERVER' },
  { sep: 'SEP-24', tomlKey: 'TRANSFER_SERVER_SEP0024' },
  { sep: 'SEP-31', tomlKey: 'DIRECT_PAYMENT_SERVER' },
  { sep: 'SEP-38', tomlKey: 'ANCHOR_QUOTE_SERVER' },
];

export function normalizeDomain(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error('Domain must not be empty');
  }
  if (/^http:\/\//i.test(trimmed)) {
    throw new Error(`Insecure HTTP domain is not allowed: "${trimmed}". Use HTTPS.`);
  }
  const withScheme = /^https:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`Invalid domain: "${trimmed}"`);
  }
  if (!parsed.hostname || !parsed.hostname.includes('.')) {
    throw new Error(`Invalid domain: "${trimmed}"`);
  }
  return parsed.host;
}

export function validateHttpsUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid endpoint URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Endpoint URL must use HTTPS: "${rawUrl}"`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function parseStellarToml(toml: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = toml.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    if (line.startsWith('[')) {
      break;
    }
    const match = /^([A-Z0-9_]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(line);
    if (match) {
      const key = match[1];
      const value = match[2] ?? match[3] ?? '';
      result[key] = value;
    }
  }

  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function minNullable(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

function maxNullable(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

function extractSep6Or24Assets(
  sep: 'SEP-6' | 'SEP-24',
  payload: Record<string, unknown>,
): ConsolidatedAsset[] {
  const byAsset = new Map<string, ConsolidatedAsset>();

  const processSection = (sectionName: 'deposit' | 'withdraw') => {
    const section = payload[sectionName];
    if (!isRecord(section)) return;

    for (const [code, rawEntry] of Object.entries(section)) {
      if (!isRecord(rawEntry)) continue;
      if (rawEntry.enabled === false) continue;

      const minAmount = asNumber(rawEntry.min_amount);
      const maxAmount = asNumber(rawEntry.max_amount);
      const hasKycFields =
        sep === 'SEP-24'
          ? true
          : isRecord(rawEntry.fields) && Object.keys(rawEntry.fields).length > 0;

      const existing = byAsset.get(code);
      if (existing) {
        existing.operations.push(sectionName);
        existing.minAmount = minNullable(existing.minAmount, minAmount);
        existing.maxAmount = maxNullable(existing.maxAmount, maxAmount);
        existing.kycRequired = Boolean(existing.kycRequired || hasKycFields);
      } else {
        byAsset.set(code, {
          asset: code,
          sep,
          operations: [sectionName],
          minAmount,
          maxAmount,
          kycRequired: hasKycFields,
        });
      }
    }
  };

  processSection('deposit');
  processSection('withdraw');

  return Array.from(byAsset.values());
}

function extractSep31Assets(payload: Record<string, unknown>): ConsolidatedAsset[] {
  const receive = payload.receive;
  if (!isRecord(receive)) return [];

  const assets: ConsolidatedAsset[] = [];
  for (const [code, rawEntry] of Object.entries(receive)) {
    if (!isRecord(rawEntry)) continue;
    if (rawEntry.enabled === false) continue;

    const sep12 = isRecord(rawEntry.sep12) ? rawEntry.sep12 : null;
    const hasSep12 =
      sep12 !== null &&
      ((isRecord(sep12.sender) &&
        isRecord(sep12.sender.types) &&
        Object.keys(sep12.sender.types).length > 0) ||
        (isRecord(sep12.receiver) &&
          isRecord(sep12.receiver.types) &&
          Object.keys(sep12.receiver.types).length > 0));
    const hasFields = isRecord(rawEntry.fields) && Object.keys(rawEntry.fields).length > 0;

    assets.push({
      asset: code,
      sep: 'SEP-31',
      operations: ['receive'],
      minAmount: asNumber(rawEntry.min_amount),
      maxAmount: asNumber(rawEntry.max_amount),
      kycRequired: hasSep12 || hasFields,
    });
  }

  return assets;
}

function formatSep38AssetCode(assetId: string): string {
  const parts = assetId.split(':');
  if (parts.length >= 2 && parts[1]) {
    return parts[1];
  }
  return assetId;
}

function extractSep38Assets(payload: Record<string, unknown>): ConsolidatedAsset[] {
  const rawAssets = payload.assets;
  if (!Array.isArray(rawAssets)) return [];

  const assets: ConsolidatedAsset[] = [];
  for (const item of rawAssets) {
    if (!isRecord(item) || typeof item.asset !== 'string' || !item.asset.trim()) {
      continue;
    }
    assets.push({
      asset: formatSep38AssetCode(item.asset.trim()),
      sep: 'SEP-38',
      operations: ['quote'],
      minAmount: null,
      maxAmount: null,
      kycRequired: null,
    });
  }

  return assets;
}

function extractAssetsForSep(sep: SepName, payload: Record<string, unknown>): ConsolidatedAsset[] {
  if (sep === 'SEP-6' || sep === 'SEP-24') {
    return extractSep6Or24Assets(sep, payload);
  }
  if (sep === 'SEP-31') {
    return extractSep31Assets(payload);
  }
  return extractSep38Assets(payload);
}

async function querySepInfo(
  spec: SepSpec,
  rawEndpoint: string | undefined,
): Promise<{ result: SepEndpointResult; assets: ConsolidatedAsset[] }> {
  if (!rawEndpoint) {
    return {
      result: {
        sep: spec.sep,
        tomlKey: spec.tomlKey,
        url: null,
        status: 'not_advertised',
        assetCount: 0,
      },
      assets: [],
    };
  }

  let baseUrl: string;
  try {
    baseUrl = validateHttpsUrl(rawEndpoint);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      result: {
        sep: spec.sep,
        tomlKey: spec.tomlKey,
        url: rawEndpoint.trim(),
        status: 'error',
        error: message,
        assetCount: 0,
      },
      assets: [],
    };
  }

  const infoUrl = `${baseUrl}/info`;
  try {
    const response = await fetch(infoUrl);
    if (!response.ok) {
      return {
        result: {
          sep: spec.sep,
          tomlKey: spec.tomlKey,
          url: baseUrl,
          status: 'error',
          error: `HTTP ${response.status} ${response.statusText}`.trim(),
          assetCount: 0,
        },
        assets: [],
      };
    }

    const payload: unknown = await response.json();
    if (!isRecord(payload)) {
      return {
        result: {
          sep: spec.sep,
          tomlKey: spec.tomlKey,
          url: baseUrl,
          status: 'error',
          error: 'Invalid JSON response from /info endpoint',
          assetCount: 0,
        },
        assets: [],
      };
    }

    const assets = extractAssetsForSep(spec.sep, payload);
    return {
      result: {
        sep: spec.sep,
        tomlKey: spec.tomlKey,
        url: baseUrl,
        status: 'ok',
        assetCount: assets.length,
      },
      assets,
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      result: {
        sep: spec.sep,
        tomlKey: spec.tomlKey,
        url: baseUrl,
        status: 'error',
        error: message,
        assetCount: 0,
      },
      assets: [],
    };
  }
}

export async function inspectAnchor(domainInput: string): Promise<AnchorInfoReport> {
  const domain = normalizeDomain(domainInput);
  const tomlUrl = `https://${domain}/.well-known/stellar.toml`;

  const tomlResponse = await fetch(tomlUrl);
  if (!tomlResponse.ok) {
    throw new Error(
      `Failed to fetch stellar.toml from ${tomlUrl}: HTTP ${tomlResponse.status} ${tomlResponse.statusText}`.trim(),
    );
  }

  const tomlText = await tomlResponse.text();
  const tomlFields = parseStellarToml(tomlText);

  const sepOutcomes = await Promise.all(
    SEP_SPECS.map((spec) => querySepInfo(spec, tomlFields[spec.tomlKey])),
  );

  const seps = sepOutcomes.map((outcome) => outcome.result);
  const assets = sepOutcomes.flatMap((outcome) => outcome.assets);

  return {
    domain,
    tomlUrl,
    seps,
    assets,
  };
}

function renderReport(report: AnchorInfoReport): void {
  console.log(`Anchor: ${report.domain}`);
  console.log(`TOML:   ${report.tomlUrl}\n`);

  const capabilityTable = new Table({
    head: ['SEP', 'Endpoint', 'Status', 'Details'],
    style: { head: ['cyan'] },
  });

  for (const sep of report.seps) {
    if (sep.status === 'not_advertised') {
      capabilityTable.push([sep.sep, '-', 'Not advertised', '-']);
    } else if (sep.status === 'error') {
      capabilityTable.push([sep.sep, sep.url ?? '-', 'Error', sep.error ?? 'Unknown error']);
    } else {
      capabilityTable.push([sep.sep, sep.url ?? '-', 'OK', `${sep.assetCount} asset(s)`]);
    }
  }

  console.log('Capability Matrix:');
  console.log(capabilityTable.toString());

  if (report.assets.length === 0) {
    console.log('\nNo supported assets reported.');
    return;
  }

  const assetTable = new Table({
    head: ['Asset', 'SEP', 'Operations', 'Min', 'Max', 'KYC'],
    style: { head: ['cyan'] },
  });

  for (const asset of report.assets) {
    const kycLabel = asset.kycRequired === null ? '-' : asset.kycRequired ? 'Yes' : 'No';
    assetTable.push([
      asset.asset,
      asset.sep,
      asset.operations.join(', '),
      asset.minAmount !== null ? String(asset.minAmount) : '-',
      asset.maxAmount !== null ? String(asset.maxAmount) : '-',
      kycLabel,
    ]);
  }

  console.log('\nSupported Assets:');
  console.log(assetTable.toString());
}

export const anchorCommand = new Command('anchor').description(
  'Inspect Stellar anchor SEP endpoints and supported assets',
);

anchorCommand
  .command('info')
  .description('Inspect SEP-6, SEP-24, SEP-31, and SEP-38 endpoints for an anchor domain')
  .argument('<domain>', 'Anchor domain (e.g. testanchor.stellar.org)')
  .option('--json', 'Output consolidated report as JSON')
  .action(async (domain: string, options: { json?: boolean }) => {
    try {
      const report = await inspectAnchor(domain);
      if (options.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      renderReport(report);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('Error inspecting anchor:', message);
      process.exitCode = 1;
    }
  });
