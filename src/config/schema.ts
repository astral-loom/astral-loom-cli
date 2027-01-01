export const SCHEMA_VERSION = 1;

export type CliNetworkName = 'mainnet' | 'testnet' | 'futurenet';

export interface ConfigProfile {
  network?: string;
  rpcUrl?: string;
  horizonUrl?: string;
  networkPassphrase?: string;
  explorerBase?: string;
  friendbotUrl?: string;
  [key: string]: unknown;
}

export interface LoomConfig {
  schemaVersion?: number;
  network?: string;
  rpcUrl?: string;
  horizonUrl?: string;
  profiles?: Record<string, ConfigProfile>;
  aliases?: Record<string, string>;
  plugins?: string[];
  [key: string]: unknown;
}

export interface ConfigValidationError {
  path: string;
  message: string;
}

export interface ConfigValidationResult {
  valid: boolean;
  errors: ConfigValidationError[];
  version: number;
}

const VALID_NETWORKS = new Set(['mainnet', 'testnet', 'futurenet']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function validateConfig(raw: unknown): ConfigValidationResult {
  const errors: ConfigValidationError[] = [];
  if (!isPlainObject(raw)) {
    return {
      valid: false,
      errors: [{ path: '', message: 'Config must be a JSON object.' }],
      version: 0,
    };
  }

  const config = raw as Record<string, unknown>;

  // schemaVersion
  let version = 0;
  if (config.schemaVersion !== undefined) {
    if (typeof config.schemaVersion !== 'number' || !Number.isInteger(config.schemaVersion)) {
      errors.push({ path: 'schemaVersion', message: 'schemaVersion must be an integer.' });
    } else {
      version = config.schemaVersion;
      if (version !== 0 && version !== SCHEMA_VERSION) {
        errors.push({
          path: 'schemaVersion',
          message: `Unsupported schemaVersion ${version}. Expected ${SCHEMA_VERSION}.`,
        });
      }
    }
  } else {
    version = 0;
  }

  // network
  if (config.network !== undefined) {
    const isProfile =
      typeof config.network === 'string' &&
      isPlainObject(config.profiles) &&
      Object.hasOwn(config.profiles, config.network);
    if (!isProfile && (typeof config.network !== 'string' || !VALID_NETWORKS.has(config.network))) {
      errors.push({
        path: 'network',
        message: `network must be one of: mainnet, testnet, futurenet, or a saved profile.`,
      });
    }
  }

  // URLs
  for (const field of ['rpcUrl', 'horizonUrl'] as const) {
    const value = config[field];
    if (value !== undefined) {
      if (typeof value !== 'string' || !isUrl(value)) {
        errors.push({ path: field, message: `${field} must be a valid http(s) URL.` });
      }
    }
  }

  // profiles
  if (config.profiles !== undefined) {
    if (!isPlainObject(config.profiles)) {
      errors.push({ path: 'profiles', message: 'profiles must be an object.' });
    } else {
      for (const [name, profile] of Object.entries(config.profiles)) {
        if (!isPlainObject(profile)) {
          errors.push({ path: `profiles.${name}`, message: 'Profile must be an object.' });
          continue;
        }
        const p = profile as Record<string, unknown>;
        if (
          p.network !== undefined &&
          (typeof p.network !== 'string' || !VALID_NETWORKS.has(p.network))
        ) {
          errors.push({
            path: `profiles.${name}.network`,
            message: 'network must be one of: mainnet, testnet, futurenet.',
          });
        }
        if (
          p.networkPassphrase !== undefined &&
          (typeof p.networkPassphrase !== 'string' || p.networkPassphrase.trim() === '')
        ) {
          errors.push({
            path: `profiles.${name}.networkPassphrase`,
            message: 'networkPassphrase must be a non-empty string.',
          });
        }
        for (const field of ['rpcUrl', 'horizonUrl', 'explorerBase', 'friendbotUrl'] as const) {
          if (
            p[field] !== undefined &&
            (typeof p[field] !== 'string' || !isUrl(p[field] as string))
          ) {
            errors.push({
              path: `profiles.${name}.${field}`,
              message: `${field} must be a valid http(s) URL.`,
            });
          }
        }
      }
    }
  }

  // aliases
  if (config.aliases !== undefined) {
    if (!isPlainObject(config.aliases)) {
      errors.push({ path: 'aliases', message: 'aliases must be an object.' });
    } else {
      for (const [k, v] of Object.entries(config.aliases)) {
        if (typeof v !== 'string') {
          errors.push({ path: `aliases.${k}`, message: 'Alias value must be a string.' });
        }
      }
    }
  }

  // plugins
  if (config.plugins !== undefined) {
    if (!Array.isArray(config.plugins) || !config.plugins.every((p) => typeof p === 'string')) {
      errors.push({ path: 'plugins', message: 'plugins must be an array of strings.' });
    }
  }

  return { valid: errors.length === 0, errors, version };
}

export function isLegacyConfig(raw: unknown): boolean {
  if (!isPlainObject(raw)) return false;
  return (raw as Record<string, unknown>).schemaVersion === undefined;
}

export function migrateConfig(raw: unknown): LoomConfig {
  if (!isPlainObject(raw)) {
    return { schemaVersion: SCHEMA_VERSION };
  }
  const source = raw as Record<string, unknown>;
  const migrated: LoomConfig = { schemaVersion: SCHEMA_VERSION };

  // Copy known scalar keys
  for (const key of ['network', 'rpcUrl', 'horizonUrl']) {
    if (typeof source[key] === 'string') {
      (migrated as Record<string, unknown>)[key] = source[key];
    }
  }

  // Copy aliases/plugins if present and valid
  if (isPlainObject(source.aliases)) migrated.aliases = source.aliases as Record<string, string>;
  if (Array.isArray(source.plugins) && source.plugins.every((p) => typeof p === 'string')) {
    migrated.plugins = source.plugins as string[];
  }

  // Preserve profiles
  if (isPlainObject(source.profiles))
    migrated.profiles = source.profiles as Record<string, ConfigProfile>;

  // Preserve any other string keys as top-level (backward compat)
  for (const [key, value] of Object.entries(source)) {
    if (key === 'schemaVersion') continue;
    if (['network', 'rpcUrl', 'horizonUrl', 'aliases', 'plugins', 'profiles'].includes(key))
      continue;
    if (typeof value === 'string') {
      (migrated as Record<string, unknown>)[key] = value;
    }
  }

  return migrated;
}
