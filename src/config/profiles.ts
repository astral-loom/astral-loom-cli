import { homeFile } from '../io/paths.js';
import { readTextFile } from '../io/text.js';

/** A named network stored under `profiles` in `~/.loomrc.json`. */
export interface NetworkProfile {
  horizonUrl: string;
  rpcUrl: string;
  networkPassphrase: string;
  explorerBase?: string;
  friendbotUrl?: string;
}

const REQUIRED_FIELDS = ['horizonUrl', 'rpcUrl', 'networkPassphrase'] as const;
const OPTIONAL_FIELDS = ['explorerBase', 'friendbotUrl'] as const;

/** Lower case only: alias scopes and some commands lower-case network names. */
const PROFILE_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function isValidProfileName(name: string): boolean {
  return PROFILE_NAME_PATTERN.test(name);
}

const isText = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';

/** A complete profile, or `undefined` when a required field is missing or empty. */
function toProfile(raw: unknown): NetworkProfile | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const source = raw as Record<string, unknown>;
  if (!REQUIRED_FIELDS.every((field) => isText(source[field]))) return undefined;
  const fields = [...REQUIRED_FIELDS, ...OPTIONAL_FIELDS].filter((field) => isText(source[field]));
  return Object.fromEntries(
    fields.map((field) => [field, source[field]]),
  ) as unknown as NetworkProfile;
}

/**
 * The usable profiles in `~/.loomrc.json`.
 *
 * Never throws: a missing or malformed file has no profiles, and an entry that
 * is not a complete network is left out (the schema has always allowed partial
 * entries such as `{ "network": "testnet" }`). `loom config validate` reports
 * what is wrong with a file.
 */
export function readNetworkProfiles(): Map<string, NetworkProfile> {
  const profiles = new Map<string, NetworkProfile>();
  let stored: unknown;
  try {
    stored = (JSON.parse(readTextFile(homeFile('.loomrc.json'))) as { profiles?: unknown } | null)
      ?.profiles;
  } catch {
    return profiles;
  }
  if (typeof stored !== 'object' || stored === null) return profiles;
  for (const [name, raw] of Object.entries(stored)) {
    const profile = isValidProfileName(name) ? toProfile(raw) : undefined;
    if (profile) profiles.set(name, profile);
  }
  return profiles;
}
