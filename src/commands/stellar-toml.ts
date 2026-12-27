import * as fs from 'node:fs';
import { Command } from 'commander';
import { Networks, StrKey } from '@stellar/stellar-sdk';
import Table from 'cli-table3';
import { createHorizonServer } from '../network-clients.js';
import { resolveNetwork } from '../network.js';

export const SEP0001_MAX_SIZE_BYTES = 100 * 1024; // 100 KB

export type FindingSeverity = 'error' | 'warning';

export interface ValidationFinding {
  ruleId: string;
  severity: FindingSeverity;
  field: string;
  message: string;
  recommendation: string;
}

export interface ValidationResult {
  source: string;
  sourceType: 'domain' | 'file';
  valid: boolean;
  summary: {
    errors: number;
    warnings: number;
  };
  findings: ValidationFinding[];
}

export type TomlValue = string | number | boolean | TomlValue[] | TomlTable;
export type TomlTable = { [key: string]: TomlValue };

const KNOWN_NETWORK_PASSPHRASES = new Set<string>([
  Networks.PUBLIC,
  Networks.TESTNET,
  Networks.FUTURENET,
]);

const HTTPS_ENDPOINT_FIELDS = [
  'FEDERATION_SERVER',
  'AUTH_SERVER',
  'TRANSFER_SERVER',
  'TRANSFER_SERVER_SEP0024',
  'KYC_SERVER',
  'WEB_AUTH_ENDPOINT',
  'DIRECT_PAYMENT_SERVER',
  'ANCHOR_QUOTE_SERVER',
  'HORIZON_URL',
] as const;

const SEMVER_REGEX = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const CURRENCY_CODE_REGEX = /^[a-zA-Z0-9]{1,12}$/;

function stripInlineComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
    } else if (!inDouble && ch === "'") {
      inSingle = !inSingle;
    } else if (!inDouble && !inSingle && ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitArrayItems(inner: string): string[] {
  const items: string[] = [];
  let current = '';
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let depth = 0;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      current += ch;
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      current += ch;
    } else if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      current += ch;
    } else if (!inDouble && !inSingle && ch === '[') {
      depth++;
      current += ch;
    } else if (!inDouble && !inSingle && ch === ']') {
      depth--;
      current += ch;
    } else if (!inDouble && !inSingle && depth === 0 && ch === ',') {
      if (current.trim().length > 0) {
        items.push(current.trim());
      }
      current = '';
    } else {
      current += ch;
    }
  }

  if (current.trim().length > 0) {
    items.push(current.trim());
  }
  return items;
}

function parseTomlValue(raw: string, lineNumber: number): TomlValue {
  const value = raw.trim();

  if (value.startsWith('"')) {
    if (!value.endsWith('"') || value.length < 2) {
      throw new Error(`Unterminated double-quoted string on line ${lineNumber}`);
    }
    return JSON.parse(value) as string;
  }

  if (value.startsWith("'")) {
    if (!value.endsWith("'") || value.length < 2) {
      throw new Error(`Unterminated single-quoted string on line ${lineNumber}`);
    }
    return value.slice(1, -1);
  }

  if (value === 'true') return true;
  if (value === 'false') return false;

  if (value.startsWith('[')) {
    if (!value.endsWith(']')) {
      throw new Error(`Unterminated array on line ${lineNumber}`);
    }
    const inner = value.slice(1, -1).trim();
    if (!inner) return [];
    return splitArrayItems(inner).map((item) => parseTomlValue(item, lineNumber));
  }

  if (/^-?\d+(?:\.\d+)?$/.test(value)) {
    return Number(value);
  }

  throw new Error(`Invalid TOML value "${value}" on line ${lineNumber}`);
}

export function parseToml(content: string): TomlTable {
  const root: TomlTable = {};
  let currentTarget: TomlTable = root;

  const lines = content.split(/\r?\n/);
  let i = 0;

  while (i < lines.length) {
    const lineNumber = i + 1;
    const cleaned = stripInlineComment(lines[i]).trim();
    i++;

    if (!cleaned) continue;

    if (cleaned.startsWith('[[') && cleaned.endsWith(']]')) {
      const tableName = cleaned.slice(2, -2).trim();
      if (!tableName) {
        throw new Error(`Empty array-of-tables header on line ${lineNumber}`);
      }
      const existing = root[tableName];
      const entry: TomlTable = {};
      if (Array.isArray(existing)) {
        existing.push(entry);
      } else if (existing === undefined) {
        root[tableName] = [entry];
      } else {
        throw new Error(
          `Cannot redefine key "${tableName}" as array of tables on line ${lineNumber}`,
        );
      }
      currentTarget = entry;
      continue;
    }

    if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
      const tableName = cleaned.slice(1, -1).trim();
      if (!tableName) {
        throw new Error(`Empty table header on line ${lineNumber}`);
      }
      const entry: TomlTable = {};
      root[tableName] = entry;
      currentTarget = entry;
      continue;
    }

    const eqIndex = cleaned.indexOf('=');
    if (eqIndex === -1) {
      throw new Error(`Expected key = value pair on line ${lineNumber}`);
    }

    const key = cleaned.slice(0, eqIndex).trim();
    let rawValue = cleaned.slice(eqIndex + 1).trim();

    if (!key) {
      throw new Error(`Missing key before "=" on line ${lineNumber}`);
    }

    // Support multiline arrays
    if (rawValue.startsWith('[') && !rawValue.endsWith(']')) {
      while (i < lines.length && !rawValue.endsWith(']')) {
        const nextLine = stripInlineComment(lines[i]).trim();
        i++;
        if (nextLine) {
          rawValue = `${rawValue} ${nextLine}`;
        }
      }
    }

    currentTarget[key] = parseTomlValue(rawValue, lineNumber);
  }

  return root;
}

export function isLocalFileTarget(target: string): boolean {
  if (
    target.endsWith('.toml') ||
    target.startsWith('./') ||
    target.startsWith('../') ||
    target.startsWith('/') ||
    target.startsWith('\\') ||
    /^[a-zA-Z]:[\\/]/.test(target)
  ) {
    return true;
  }
  return fs.existsSync(target);
}

export function normalizeDomain(input: string): string {
  return input
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/\.well-known\/stellar\.toml\/?$/i, '')
    .replace(/\/+$/, '');
}

function isValidHttpsUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export interface LintOptions {
  expectedPassphrase?: string;
}

export function lintStellarToml(parsed: TomlTable, options: LintOptions = {}): ValidationFinding[] {
  const findings: ValidationFinding[] = [];

  // 1. VERSION
  if (parsed.VERSION === undefined) {
    findings.push({
      ruleId: 'SEP0001_VERSION_MISSING',
      severity: 'warning',
      field: 'VERSION',
      message: 'VERSION field is missing.',
      recommendation: 'Add VERSION = "2.0.0" (or your current SEP-0001 version) at the top level.',
    });
  } else if (typeof parsed.VERSION !== 'string' || !SEMVER_REGEX.test(parsed.VERSION)) {
    findings.push({
      ruleId: 'SEP0001_VERSION_FORMAT',
      severity: 'warning',
      field: 'VERSION',
      message: `VERSION "${String(parsed.VERSION)}" is not a valid semver string.`,
      recommendation: 'Set VERSION to a valid semantic version string, e.g. VERSION = "2.0.0".',
    });
  }

  // 2. NETWORK_PASSPHRASE
  if (parsed.NETWORK_PASSPHRASE === undefined) {
    findings.push({
      ruleId: 'SEP0001_NETWORK_PASSPHRASE_MISSING',
      severity: 'warning',
      field: 'NETWORK_PASSPHRASE',
      message: 'NETWORK_PASSPHRASE field is missing.',
      recommendation:
        'Set NETWORK_PASSPHRASE to the target Stellar network passphrase (e.g. "Public Global Stellar Network ; September 2015").',
    });
  } else if (typeof parsed.NETWORK_PASSPHRASE !== 'string') {
    findings.push({
      ruleId: 'SEP0001_NETWORK_PASSPHRASE_INVALID',
      severity: 'error',
      field: 'NETWORK_PASSPHRASE',
      message: 'NETWORK_PASSPHRASE must be a string.',
      recommendation: 'Set NETWORK_PASSPHRASE to a valid Stellar network passphrase string.',
    });
  } else if (options.expectedPassphrase) {
    if (parsed.NETWORK_PASSPHRASE !== options.expectedPassphrase) {
      findings.push({
        ruleId: 'SEP0001_NETWORK_PASSPHRASE_MISMATCH',
        severity: 'error',
        field: 'NETWORK_PASSPHRASE',
        message: `NETWORK_PASSPHRASE "${parsed.NETWORK_PASSPHRASE}" does not match expected "${options.expectedPassphrase}".`,
        recommendation: `Update NETWORK_PASSPHRASE to "${options.expectedPassphrase}".`,
      });
    }
  } else if (!KNOWN_NETWORK_PASSPHRASES.has(parsed.NETWORK_PASSPHRASE)) {
    findings.push({
      ruleId: 'SEP0001_NETWORK_PASSPHRASE_UNKNOWN',
      severity: 'warning',
      field: 'NETWORK_PASSPHRASE',
      message: `NETWORK_PASSPHRASE "${parsed.NETWORK_PASSPHRASE}" is not a standard Stellar network passphrase.`,
      recommendation:
        'Verify NETWORK_PASSPHRASE matches Public, Testnet, or Futurenet (unless using a custom private network).',
    });
  }

  // 3. SIGNING_KEY
  if (parsed.SIGNING_KEY !== undefined) {
    if (
      typeof parsed.SIGNING_KEY !== 'string' ||
      !StrKey.isValidEd25519PublicKey(parsed.SIGNING_KEY)
    ) {
      findings.push({
        ruleId: 'SEP0001_SIGNING_KEY_INVALID',
        severity: 'error',
        field: 'SIGNING_KEY',
        message: `SIGNING_KEY "${String(parsed.SIGNING_KEY)}" is not a valid Stellar Ed25519 public key (StrKey).`,
        recommendation: 'Replace SIGNING_KEY with a valid G... Ed25519 Stellar public key.',
      });
    }
  }

  // 4. ACCOUNTS
  if (parsed.ACCOUNTS !== undefined) {
    if (!Array.isArray(parsed.ACCOUNTS)) {
      findings.push({
        ruleId: 'SEP0001_ACCOUNTS_TYPE',
        severity: 'error',
        field: 'ACCOUNTS',
        message: 'ACCOUNTS must be an array of Stellar public keys.',
        recommendation: 'Define ACCOUNTS as a TOML array of G... public key strings.',
      });
    } else {
      parsed.ACCOUNTS.forEach((account, index) => {
        if (typeof account !== 'string' || !StrKey.isValidEd25519PublicKey(account)) {
          findings.push({
            ruleId: 'SEP0001_ACCOUNT_INVALID',
            severity: 'error',
            field: `ACCOUNTS[${index}]`,
            message: `ACCOUNTS[${index}] "${String(account)}" is not a valid Stellar Ed25519 public key.`,
            recommendation: 'Use a valid G... Ed25519 Stellar public key in ACCOUNTS.',
          });
        }
      });
    }
  }

  // 5. HTTPS endpoint URLs
  for (const field of HTTPS_ENDPOINT_FIELDS) {
    const value = parsed[field];
    if (value !== undefined) {
      if (typeof value !== 'string' || !isValidHttpsUrl(value)) {
        findings.push({
          ruleId: 'SEP0001_URL_NOT_HTTPS',
          severity: 'error',
          field,
          message: `${field} "${String(value)}" must be a valid HTTPS URL.`,
          recommendation: `Update ${field} to use a valid https:// URL.`,
        });
      }
    }
  }

  // 6. [[CURRENCIES]]
  if (parsed.CURRENCIES !== undefined) {
    if (!Array.isArray(parsed.CURRENCIES)) {
      findings.push({
        ruleId: 'SEP0001_CURRENCIES_TYPE',
        severity: 'error',
        field: 'CURRENCIES',
        message: 'CURRENCIES must be an array of [[CURRENCIES]] tables.',
        recommendation: 'Define each currency using a [[CURRENCIES]] table block.',
      });
    } else {
      parsed.CURRENCIES.forEach((entry, index) => {
        const prefix = `CURRENCIES[${index}]`;
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          findings.push({
            ruleId: 'SEP0001_CURRENCY_ENTRY_INVALID',
            severity: 'error',
            field: prefix,
            message: `${prefix} must be a TOML table.`,
            recommendation: 'Define each currency entry as a [[CURRENCIES]] table.',
          });
          return;
        }

        const currency = entry as TomlTable;

        // code (unless code_template is provided)
        if (currency.code === undefined && currency.code_template === undefined) {
          findings.push({
            ruleId: 'SEP0001_CURRENCY_CODE_MISSING',
            severity: 'error',
            field: `${prefix}.code`,
            message: `${prefix} is missing a "code" field.`,
            recommendation: 'Add a 1-12 character alphanumeric asset code, e.g. code = "USDC".',
          });
        } else if (currency.code !== undefined) {
          if (typeof currency.code !== 'string' || !CURRENCY_CODE_REGEX.test(currency.code)) {
            findings.push({
              ruleId: 'SEP0001_CURRENCY_CODE_INVALID',
              severity: 'error',
              field: `${prefix}.code`,
              message: `${prefix}.code "${String(currency.code)}" is invalid (must be 1-12 ASCII alphanumeric characters).`,
              recommendation: 'Use a valid Stellar asset code containing 1-12 letters or digits.',
            });
          }
        }

        // issuer
        if (currency.issuer === undefined) {
          findings.push({
            ruleId: 'SEP0001_CURRENCY_ISSUER_MISSING',
            severity: 'error',
            field: `${prefix}.issuer`,
            message: `${prefix} is missing an "issuer" field.`,
            recommendation:
              'Add the asset issuer G... Ed25519 public key to this [[CURRENCIES]] entry.',
          });
        } else if (
          typeof currency.issuer !== 'string' ||
          !StrKey.isValidEd25519PublicKey(currency.issuer)
        ) {
          findings.push({
            ruleId: 'SEP0001_CURRENCY_ISSUER_INVALID',
            severity: 'error',
            field: `${prefix}.issuer`,
            message: `${prefix}.issuer "${String(currency.issuer)}" is not a valid Stellar Ed25519 public key.`,
            recommendation: 'Replace issuer with a valid G... Ed25519 Stellar public key.',
          });
        }

        // display_decimals
        if (currency.display_decimals !== undefined) {
          if (
            typeof currency.display_decimals !== 'number' ||
            !Number.isInteger(currency.display_decimals) ||
            currency.display_decimals < 0 ||
            currency.display_decimals > 7
          ) {
            findings.push({
              ruleId: 'SEP0001_CURRENCY_DISPLAY_DECIMALS_INVALID',
              severity: 'error',
              field: `${prefix}.display_decimals`,
              message: `${prefix}.display_decimals "${String(currency.display_decimals)}" must be an integer between 0 and 7.`,
              recommendation:
                'Set display_decimals to an integer from 0 to 7 (Stellar supports up to 7 decimal places).',
            });
          }
        }
      });
    }
  }

  return findings;
}

export async function verifyIssuersOnChain(
  parsed: TomlTable,
  expectedDomain: string,
  horizonUrl: string,
): Promise<ValidationFinding[]> {
  const findings: ValidationFinding[] = [];
  if (!Array.isArray(parsed.CURRENCIES)) {
    return findings;
  }

  const issuers = new Set<string>();
  for (const entry of parsed.CURRENCIES) {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const issuer = (entry as TomlTable).issuer;
      if (typeof issuer === 'string' && StrKey.isValidEd25519PublicKey(issuer)) {
        issuers.add(issuer);
      }
    }
  }

  if (issuers.size === 0) {
    return findings;
  }

  const server = createHorizonServer(horizonUrl);
  const normalizedExpected = expectedDomain.toLowerCase();

  for (const issuer of issuers) {
    try {
      const account = await server.accounts().accountId(issuer).call();
      const homeDomain = (account.home_domain ?? '').toLowerCase();
      if (homeDomain !== normalizedExpected) {
        findings.push({
          ruleId: 'SEP0001_ONCHAIN_HOME_DOMAIN_MISMATCH',
          severity: 'error',
          field: `CURRENCIES.issuer(${issuer})`,
          message: `Issuer ${issuer} has on-chain home_domain "${account.home_domain ?? ''}", expected "${expectedDomain}".`,
          recommendation: `Set the account's home_domain to "${expectedDomain}" using a setOptions transaction.`,
        });
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      findings.push({
        ruleId: 'SEP0001_ONCHAIN_ACCOUNT_ERROR',
        severity: 'error',
        field: `CURRENCIES.issuer(${issuer})`,
        message: `Failed to verify issuer ${issuer} on Horizon: ${message}`,
        recommendation:
          'Ensure the issuer account exists on the selected network and Horizon is reachable.',
      });
    }
  }

  return findings;
}

export function buildValidationResult(
  source: string,
  sourceType: 'domain' | 'file',
  findings: ValidationFinding[],
): ValidationResult {
  const errors = findings.filter((f) => f.severity === 'error').length;
  const warnings = findings.filter((f) => f.severity === 'warning').length;
  return {
    source,
    sourceType,
    valid: errors === 0,
    summary: { errors, warnings },
    findings,
  };
}

function renderResult(result: ValidationResult, json?: boolean): void {
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(`SEP-0001 Validation (${result.sourceType}): ${result.source}\n`);

  if (result.findings.length === 0) {
    console.log('✓ No issues found. stellar.toml is valid.');
    return;
  }

  const table = new Table({
    head: ['Severity', 'Rule ID', 'Field', 'Message', 'Recommendation'],
    style: { head: ['cyan'] },
    wordWrap: true,
  });

  for (const finding of result.findings) {
    table.push([
      finding.severity.toUpperCase(),
      finding.ruleId,
      finding.field,
      finding.message,
      finding.recommendation,
    ]);
  }

  console.log(table.toString());
  console.log(
    `\nSummary: ${result.summary.errors} error(s), ${result.summary.warnings} warning(s)`,
  );
}

export const stellarTomlCommand = new Command('stellar-toml').description(
  'Validate and inspect SEP-0001 stellar.toml files',
);

stellarTomlCommand
  .command('validate')
  .description('Validate a live domain /.well-known/stellar.toml or local .toml file')
  .argument('<domainOrFile>', 'Domain name (e.g. example.com) or local path to a .toml file')
  .option('-n, --network <network>', 'Expected Stellar network (mainnet, testnet, futurenet)')
  .option('--verify-onchain', 'Cross-check issuer accounts home_domain on Horizon')
  .option('--domain <domain>', 'Expected home_domain when using --verify-onchain with a local file')
  .option('--json', 'Output validation results as JSON')
  .action(
    async (
      domainOrFile: string,
      options: {
        network?: string;
        verifyOnchain?: boolean;
        domain?: string;
        json?: boolean;
      },
    ) => {
      const findings: ValidationFinding[] = [];
      const isFile = isLocalFileTarget(domainOrFile);
      const sourceType: 'domain' | 'file' = isFile ? 'file' : 'domain';
      const source = isFile ? domainOrFile : normalizeDomain(domainOrFile);

      try {
        const netConfig = options.network ? resolveNetwork(options.network) : undefined;
        let content: string | undefined;

        if (isFile) {
          try {
            content = fs.readFileSync(domainOrFile, 'utf8');
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            findings.push({
              ruleId: 'TOML_FILE_READ_ERROR',
              severity: 'error',
              field: 'file',
              message: `Failed to read local file "${domainOrFile}": ${message}`,
              recommendation: 'Verify the file path exists and is readable.',
            });
          }
        } else {
          const url = `https://${source}/.well-known/stellar.toml`;
          try {
            const response = await fetch(url);
            if (!response.ok) {
              findings.push({
                ruleId: 'TOML_HTTP_STATUS',
                severity: 'error',
                field: 'http',
                message: `HTTP ${response.status} ${response.statusText} fetching ${url}.`,
                recommendation:
                  'Ensure /.well-known/stellar.toml is served over HTTPS with HTTP 200.',
              });
            } else {
              const corsHeader = response.headers.get('access-control-allow-origin');
              if (corsHeader !== '*') {
                findings.push({
                  ruleId: 'TOML_CORS_HEADER',
                  severity: 'error',
                  field: 'Access-Control-Allow-Origin',
                  message: corsHeader
                    ? `Access-Control-Allow-Origin header is "${corsHeader}", expected "*".`
                    : 'Missing Access-Control-Allow-Origin: * CORS header.',
                  recommendation:
                    'Configure your web server to return "Access-Control-Allow-Origin: *" for /.well-known/stellar.toml.',
                });
              }
              content = await response.text();
            }
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            findings.push({
              ruleId: 'TOML_FETCH_ERROR',
              severity: 'error',
              field: 'http',
              message: `Failed to fetch ${url}: ${message}`,
              recommendation: 'Check DNS, TLS certificate, and server availability for the domain.',
            });
          }
        }

        if (content !== undefined) {
          const byteLength = Buffer.byteLength(content, 'utf8');
          if (byteLength > SEP0001_MAX_SIZE_BYTES) {
            findings.push({
              ruleId: 'TOML_SIZE_LIMIT',
              severity: 'error',
              field: 'size',
              message: `stellar.toml is ${byteLength} bytes, exceeding the 100KB (${SEP0001_MAX_SIZE_BYTES} bytes) SEP-0001 limit.`,
              recommendation:
                'Reduce the file size to 100KB or less by trimming unnecessary metadata.',
            });
          }

          let parsed: TomlTable | undefined;
          try {
            parsed = parseToml(content);
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            findings.push({
              ruleId: 'TOML_PARSE_ERROR',
              severity: 'error',
              field: 'syntax',
              message: `Failed to parse TOML: ${message}`,
              recommendation: 'Fix the TOML syntax error and re-run validation.',
            });
          }

          if (parsed) {
            findings.push(
              ...lintStellarToml(parsed, {
                expectedPassphrase: netConfig?.networkPassphrase,
              }),
            );

            if (options.verifyOnchain) {
              const expectedDomain = isFile
                ? options.domain
                  ? normalizeDomain(options.domain)
                  : undefined
                : source;

              if (!expectedDomain) {
                findings.push({
                  ruleId: 'SEP0001_ONCHAIN_DOMAIN_REQUIRED',
                  severity: 'error',
                  field: 'domain',
                  message:
                    'Cannot verify on-chain home_domain for a local file without --domain <domain>.',
                  recommendation:
                    'Pass --domain <your-domain> when using --verify-onchain on a local file.',
                });
              } else {
                const onchainNetwork = netConfig ?? resolveNetwork('mainnet');
                const onchainFindings = await verifyIssuersOnChain(
                  parsed,
                  expectedDomain,
                  onchainNetwork.horizonUrl,
                );
                findings.push(...onchainFindings);
              }
            }
          }
        }

        const result = buildValidationResult(source, sourceType, findings);
        renderResult(result, options.json);

        if (!result.valid) {
          process.exitCode = 1;
        }
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        if (options.json) {
          console.error(JSON.stringify({ error: message }));
        } else {
          console.error('Error validating stellar.toml:', message);
        }
        process.exitCode = 1;
      }
    },
  );
