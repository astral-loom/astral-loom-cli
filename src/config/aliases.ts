import { existsSync, readFileSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { StrKey } from '@stellar/stellar-sdk';
import { VALID_NETWORK_NAMES } from '../network.js';

export const ALIASES_PATH = join(homedir(), '.loom-aliases.json');

const ALIAS_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export interface AliasEntry {
  name: string;
  address: string;
  scope: string;
}

export interface AliasStore {
  global: Record<string, string>;
  networks: Record<string, Record<string, string>>;
}

export function normalizeAliasName(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith('@') ? trimmed.slice(1) : trimmed;
}

export function isValidAliasName(raw: string): boolean {
  const name = normalizeAliasName(raw);
  return ALIAS_NAME_PATTERN.test(name);
}

export function isValidStellarAddress(address: string): boolean {
  return (
    StrKey.isValidEd25519PublicKey(address) ||
    StrKey.isValidContract(address) ||
    StrKey.isValidMed25519PublicKey(address)
  );
}

export function validateAliasNetwork(network: string): string {
  const normalized = network.trim().toLowerCase();
  if (!(VALID_NETWORK_NAMES as string[]).includes(normalized)) {
    throw new Error(
      `Invalid network "${network}". Valid values: ${VALID_NETWORK_NAMES.join(', ')}.`,
    );
  }
  return normalized;
}

function emptyStore(): AliasStore {
  return { global: {}, networks: {} };
}

export function readAliasStore(filePath: string = ALIASES_PATH): AliasStore {
  if (!existsSync(filePath)) return emptyStore();
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return emptyStore();
    }
    const obj = parsed as Record<string, unknown>;
    const store = emptyStore();

    if (typeof obj.global === 'object' && obj.global !== null && !Array.isArray(obj.global)) {
      for (const [k, v] of Object.entries(obj.global as Record<string, unknown>)) {
        if (typeof v === 'string') {
          store.global[k] = v;
        }
      }
    }

    if (typeof obj.networks === 'object' && obj.networks !== null && !Array.isArray(obj.networks)) {
      for (const [net, entries] of Object.entries(obj.networks as Record<string, unknown>)) {
        if (typeof entries === 'object' && entries !== null && !Array.isArray(entries)) {
          const map: Record<string, string> = {};
          for (const [k, v] of Object.entries(entries as Record<string, unknown>)) {
            if (typeof v === 'string') {
              map[k] = v;
            }
          }
          store.networks[net] = map;
        }
      }
    }

    return store;
  } catch {
    return emptyStore();
  }
}

export function writeAliasStore(store: AliasStore, filePath: string = ALIASES_PATH): void {
  writeFileSync(filePath, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
}

export function setAlias(
  rawName: string,
  address: string,
  network?: string,
  filePath: string = ALIASES_PATH,
): AliasEntry {
  const name = normalizeAliasName(rawName);
  if (!isValidAliasName(name)) {
    throw new Error(
      `Invalid alias name "${rawName}". Use 1-64 alphanumeric characters, dots, underscores, or hyphens starting with an alphanumeric character.`,
    );
  }
  const trimmedAddress = address.trim();
  if (!isValidStellarAddress(trimmedAddress)) {
    throw new Error(
      `Invalid Stellar address "${address}". Expected a valid G... public key, C... contract ID, or M... muxed account.`,
    );
  }

  const store = readAliasStore(filePath);
  if (network) {
    const net = validateAliasNetwork(network);
    const bucket = store.networks[net] ?? {};
    bucket[name] = trimmedAddress;
    store.networks[net] = bucket;
    writeAliasStore(store, filePath);
    return { name, address: trimmedAddress, scope: net };
  }

  store.global[name] = trimmedAddress;
  writeAliasStore(store, filePath);
  return { name, address: trimmedAddress, scope: 'global' };
}

export function getAlias(
  rawName: string,
  network?: string,
  filePath: string = ALIASES_PATH,
): AliasEntry | undefined {
  const name = normalizeAliasName(rawName);
  const store = readAliasStore(filePath);
  if (network) {
    const net = validateAliasNetwork(network);
    const scoped = store.networks[net]?.[name];
    if (scoped) {
      return { name, address: scoped, scope: net };
    }
  }
  const globalAddr = store.global[name];
  if (globalAddr) {
    return { name, address: globalAddr, scope: 'global' };
  }
  return undefined;
}

export function listAliases(network?: string, filePath: string = ALIASES_PATH): AliasEntry[] {
  const store = readAliasStore(filePath);
  const entries: AliasEntry[] = [];

  if (network) {
    const net = validateAliasNetwork(network);
    const scoped = store.networks[net] ?? {};
    for (const name of Object.keys(scoped).sort()) {
      entries.push({ name, address: scoped[name], scope: net });
    }
    return entries;
  }

  for (const name of Object.keys(store.global).sort()) {
    entries.push({ name, address: store.global[name], scope: 'global' });
  }
  for (const net of Object.keys(store.networks).sort()) {
    const bucket = store.networks[net];
    for (const name of Object.keys(bucket).sort()) {
      entries.push({ name, address: bucket[name], scope: net });
    }
  }
  return entries;
}

export function removeAlias(
  rawName: string,
  network?: string,
  filePath: string = ALIASES_PATH,
): boolean {
  const name = normalizeAliasName(rawName);
  const store = readAliasStore(filePath);

  if (network) {
    const net = validateAliasNetwork(network);
    const bucket = store.networks[net];
    if (!bucket || !Object.hasOwn(bucket, name)) {
      return false;
    }
    delete bucket[name];
    if (Object.keys(bucket).length === 0) {
      delete store.networks[net];
    }
    writeAliasStore(store, filePath);
    return true;
  }

  if (!Object.hasOwn(store.global, name)) {
    return false;
  }
  delete store.global[name];
  writeAliasStore(store, filePath);
  return true;
}

/**
 * Resolves an `@alias` reference using the network-scoped alias first, falling
 * back to the global alias. Non-alias inputs are returned unchanged.
 */
export function resolveAddressOrAlias(
  input: string,
  network?: string,
  filePath: string = ALIASES_PATH,
): string {
  const trimmed = input.trim();
  if (!trimmed.startsWith('@')) {
    return input;
  }
  const name = trimmed.slice(1);
  if (!ALIAS_NAME_PATTERN.test(name)) {
    throw new Error(
      `Invalid alias reference "${input}". Expected "@<name>" using alphanumeric characters, '.', '_', or '-'.`,
    );
  }
  const found = getAlias(name, network, filePath);
  if (!found) {
    const scopeHint = network ? ` on network "${network}" or globally` : '';
    throw new Error(
      `Unknown alias "${trimmed}"${scopeHint}. Run "loom alias list" to view saved aliases or "loom alias set ${name} <address>" to register it.`,
    );
  }
  return found.address;
}
