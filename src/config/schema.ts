import { existsSync, readFileSync, writeFileSync } from 'fs';
import { VALID_NETWORK_NAMES, type CliNetworkName } from '../network.js';

export const CURRENT_SCHEMA_VERSION = 1;

export interface LoomProfileConfig {
  network?: CliNetworkName;
  rpcUrl?: string;
  horizonUrl?: string;
  timeoutMs?: number;
}

export interface LoomConfigV1 {
  schemaVersion: 1;
  network?: CliNetworkName;
  rpcUrl?: string;
  horizonUrl?: string;
  profiles?: Record<string, LoomProfileConfig>;
  aliases?: Record<string, string>;
  plugins?: string[];
  extra?: Record<string, string>;
}

export interface ConfigValidationIssue {
  path: string;
  message: string;
}

export interface ConfigValidationResult {
  valid: boolean;
  schemaVersion: number;
  issues: ConfigValidationIssue[];
}

export interface ConfigMigrationResult {
  migrated: boolean;
  backupPath?: string;
  config: LoomConfigV1;
}

const KNOWN_TOP_LEVEL_KEYS = new Set([
  'schemaVersion',
  'network',
  'rpcUrl',
  'horizonUrl',
  'profiles',
  'aliases',
  'plugins',
  'extra',
]);

export function isAllowedConfigUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function validateNetworkField(value: unknown, path: string, issues: ConfigValidationIssue[]): void {
  if (typeof value !== 'string' || !(VALID_NETWORK_NAMES as string[]).includes(value)) {
    issues.push({
      path,
      message: `must be one of: ${VALID_NETWORK_NAMES.join(', ')}`,
    });
  }
}

function validateUrlField(value: unknown, path: string, issues: ConfigValidationIssue[]): void {
  if (typeof value !== 'string' || !isAllowedConfigUrl(value)) {
    issues.push({
      path,
      message: 'must be a valid http:// or https:// URL',
    });
  }
}

function validateProfile(profile: unknown, path: string, issues: ConfigValidationIssue[]): void {
  if (typeof profile !== 'object' || profile === null || Array.isArray(profile)) {
    issues.push({ path, message: 'must be an object' });
    return;
  }
  const obj = profile as Record<string, unknown>;
  if (obj.network !== undefined) {
    validateNetworkField(obj.network, `${path}.network`, issues);
  }
  if (obj.rpcUrl !== undefined) {
    validateUrlField(obj.rpcUrl, `${path}.rpcUrl`, issues);
  }
  if (obj.horizonUrl !== undefined) {
    validateUrlField(obj.horizonUrl, `${path}.horizonUrl`, issues);
  }
  if (obj.timeoutMs !== undefined) {
    if (
      typeof obj.timeoutMs !== 'number' ||
      !Number.isFinite(obj.timeoutMs) ||
      obj.timeoutMs <= 0
    ) {
      issues.push({ path: `${path}.timeoutMs`, message: 'must be a positive number' });
    }
  }
}

export function validateConfigObject(raw: unknown): ConfigValidationResult {
  const issues: ConfigValidationIssue[] = [];

  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {
      valid: false,
      schemaVersion: 0,
      issues: [{ path: '$', message: 'config root must be a JSON object' }],
    };
  }

  const obj = raw as Record<string, unknown>;
  let schemaVersion = 0;

  if (obj.schemaVersion !== undefined) {
    if (
      typeof obj.schemaVersion !== 'number' ||
      !Number.isInteger(obj.schemaVersion) ||
      obj.schemaVersion < 0 ||
      obj.schemaVersion > CURRENT_SCHEMA_VERSION
    ) {
      issues.push({
        path: 'schemaVersion',
        message: `must be an integer between 0 and ${CURRENT_SCHEMA_VERSION}`,
      });
    } else {
      schemaVersion = obj.schemaVersion;
    }
  }

  if (obj.network !== undefined) {
    validateNetworkField(obj.network, 'network', issues);
  }
  if (obj.rpcUrl !== undefined) {
    validateUrlField(obj.rpcUrl, 'rpcUrl', issues);
  }
  if (obj.horizonUrl !== undefined) {
    validateUrlField(obj.horizonUrl, 'horizonUrl', issues);
  }

  if (obj.profiles !== undefined) {
    if (typeof obj.profiles !== 'object' || obj.profiles === null || Array.isArray(obj.profiles)) {
      issues.push({
        path: 'profiles',
        message: 'must be an object mapping profile names to configs',
      });
    } else {
      for (const [name, value] of Object.entries(obj.profiles as Record<string, unknown>)) {
        validateProfile(value, `profiles.${name}`, issues);
      }
    }
  }

  if (obj.aliases !== undefined) {
    if (typeof obj.aliases !== 'object' || obj.aliases === null || Array.isArray(obj.aliases)) {
      issues.push({
        path: 'aliases',
        message: 'must be an object mapping alias names to addresses',
      });
    } else {
      for (const [alias, addr] of Object.entries(obj.aliases as Record<string, unknown>)) {
        if (typeof addr !== 'string' || addr.trim().length === 0) {
          issues.push({ path: `aliases.${alias}`, message: 'must be a non-empty string' });
        }
      }
    }
  }

  if (obj.plugins !== undefined) {
    if (!Array.isArray(obj.plugins)) {
      issues.push({ path: 'plugins', message: 'must be an array of plugin package names' });
    } else {
      obj.plugins.forEach((entry, idx) => {
        if (typeof entry !== 'string' || entry.trim().length === 0) {
          issues.push({ path: `plugins[${idx}]`, message: 'must be a non-empty string' });
        }
      });
    }
  }

  if (obj.extra !== undefined) {
    if (typeof obj.extra !== 'object' || obj.extra === null || Array.isArray(obj.extra)) {
      issues.push({ path: 'extra', message: 'must be an object of string key-value pairs' });
    } else {
      for (const [k, v] of Object.entries(obj.extra as Record<string, unknown>)) {
        if (typeof v !== 'string') {
          issues.push({ path: `extra.${k}`, message: 'must be a string' });
        }
      }
    }
  }

  if (schemaVersion === 0) {
    for (const [key, value] of Object.entries(obj)) {
      if (!KNOWN_TOP_LEVEL_KEYS.has(key) && typeof value !== 'string') {
        issues.push({ path: key, message: 'legacy flat config values must be strings' });
      }
    }
  }

  return {
    valid: issues.length === 0,
    schemaVersion,
    issues,
  };
}

export function parseAndValidateConfigJson(rawJson: string): ConfigValidationResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      valid: false,
      schemaVersion: 0,
      issues: [{ path: '$', message: `Invalid JSON syntax: ${detail}` }],
    };
  }
  return validateConfigObject(parsed);
}

export function isLegacyV0Config(raw: Record<string, unknown>): boolean {
  return raw.schemaVersion === undefined || raw.schemaVersion === 0;
}

export function migrateV0ToV1(raw: Record<string, unknown>): LoomConfigV1 {
  const migrated: LoomConfigV1 = {
    schemaVersion: 1,
  };

  if (typeof raw.network === 'string') {
    migrated.network = raw.network as CliNetworkName;
  }
  if (typeof raw.rpcUrl === 'string') {
    migrated.rpcUrl = raw.rpcUrl;
  }
  if (typeof raw.horizonUrl === 'string') {
    migrated.horizonUrl = raw.horizonUrl;
  }
  if (raw.profiles && typeof raw.profiles === 'object' && !Array.isArray(raw.profiles)) {
    migrated.profiles = raw.profiles as Record<string, LoomProfileConfig>;
  }
  if (raw.aliases && typeof raw.aliases === 'object' && !Array.isArray(raw.aliases)) {
    migrated.aliases = raw.aliases as Record<string, string>;
  }
  if (Array.isArray(raw.plugins)) {
    migrated.plugins = raw.plugins as string[];
  }

  const extra: Record<string, string> = {};
  if (raw.extra && typeof raw.extra === 'object' && !Array.isArray(raw.extra)) {
    for (const [k, v] of Object.entries(raw.extra as Record<string, unknown>)) {
      if (typeof v === 'string') extra[k] = v;
    }
  }
  for (const [key, value] of Object.entries(raw)) {
    if (!KNOWN_TOP_LEVEL_KEYS.has(key) && typeof value === 'string') {
      extra[key] = value;
    }
  }
  if (Object.keys(extra).length > 0) {
    migrated.extra = extra;
  }

  return migrated;
}

export function extractFlatConfigValues(raw: Record<string, unknown>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') {
      result[key] = value;
    }
  }
  if (raw.extra && typeof raw.extra === 'object' && !Array.isArray(raw.extra)) {
    for (const [key, value] of Object.entries(raw.extra as Record<string, unknown>)) {
      if (typeof value === 'string' && !Object.hasOwn(result, key)) {
        result[key] = value;
      }
    }
  }
  return result;
}

export function migrateConfigFile(filePath: string): ConfigMigrationResult {
  if (!existsSync(filePath)) {
    throw new Error(`Config file not found: ${filePath}`);
  }
  const rawContent = readFileSync(filePath, 'utf-8');
  const validation = parseAndValidateConfigJson(rawContent);
  if (!validation.valid) {
    const summary = validation.issues.map((i) => `${i.path}: ${i.message}`).join('; ');
    throw new Error(`Cannot migrate invalid config: ${summary}`);
  }

  const parsed = JSON.parse(rawContent) as Record<string, unknown>;
  if (!isLegacyV0Config(parsed)) {
    return {
      migrated: false,
      config: parsed as unknown as LoomConfigV1,
    };
  }

  const backupPath = `${filePath}.bak`;
  writeFileSync(backupPath, rawContent, { mode: 0o600 });

  const migratedConfig = migrateV0ToV1(parsed);
  writeFileSync(filePath, `${JSON.stringify(migratedConfig, null, 2)}\n`, { mode: 0o600 });

  return {
    migrated: true,
    backupPath,
    config: migratedConfig,
  };
}
