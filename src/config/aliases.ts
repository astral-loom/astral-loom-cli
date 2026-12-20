import { existsSync, readFileSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { StrKey } from '@stellar/stellar-sdk';
import { VALID_NETWORK_NAMES, type CliNetworkName } from '../network.js';

export const ALIASES_PATH = join(homedir(), '.loom-aliases.json');

const ALIAS_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export interface AliasEntry {
  name: string;
  address: string;
  network?: CliNetworkName;
}

export interface AliasStoreData {
  global: Record<string, string>;
  networks: Partial<Record<CliNetworkName, Record<string, string>>>;
}

export function isValidAliasName(name: string): boolean {
  return ALIAS_NAME_PATTERN.test(name);
}

export function isValidStellarAddress(address: string): boolean {
  return (
    StrKey.isValidEd25519PublicKey(address) ||
    StrKey.isValidContract(address) ||
    StrKey.isValidMed25519PublicKey(address)
  );
}

function assertValidNetwork(network?: string): CliNetworkName | undefined {
  if (network === undefined) return undefined;
  if (!(VALID_NETWORK_NAMES as string[]).includes(network)) {
    throw new Error(
      `Invalid network "${network}". Valid networks: ${VALID_NETWORK_NAMES.join(', ')}`,
    );
  }
  return network as CliNetworkName;
}

export function readAliasStore(filePath: string = ALIASES_PATH): AliasStoreData {
  if (!existsSync(filePath)) {
    return { global: {}, networks: {} };
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { global: {}, networks: {} };
    }
    const obj = parsed as Record<string, unknown>;
    const global: Record<string, string> = {};
    if (obj.global && typeof obj.global === 'object' && !Array.isArray(obj.global)) {
      for (const [k, v] of Object.entries(obj.global as Record<string, unknown>)) {
        if (typeof v === 'string') global[k] = v;
      }
    }
    const networks: Partial<Record<CliNetworkName, Record<string, string>>> = {};
    if (obj.networks && typeof obj.networks === 'object' && !Array.isArray(obj.networks)) {
      for (const [net, map] of Object.entries(obj.networks as Record<string, unknown>)) {
        if (
          (VALID_NETWORK_NAMES as string[]).includes(net) &&
          map &&
          typeof map === 'object' &&
          !Array.isArray(map)
        ) {
          const clean: Record<string, string> = {};
          for (const [k, v] of Object.entries(map as Record<string, unknown>)) {
            if (typeof v === 'string') clean[k] = v;
          }
          networks[net as CliNetworkName] = clean;
        }
      }
    }
    return { global, networks };
  } catch {
    return { global: {}, networks: {} };
  }
}

export function writeAliasStore(store: AliasStoreData, filePath: string = ALIASES_PATH): void {
  writeFileSync(filePath, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
}

export function setAlias(
  rawName: string,
  address: string,
  options: { network?: string; filePath?: string } = {},
): AliasEntry {
  const name = rawName.startsWith('@') ? rawName.slice(1) : rawName;
  if (!isValidAliasName(name)) {
    throw new Error(
      `Invalid alias name "${rawName}". Use 1-64 alphanumeric characters, hyphens, or underscores.`,
    );
  }
  if (!isValidStellarAddress(address)) {
    throw new Error(
      `Invalid Stellar address "${address}". Expected a valid G... account, C... contract, or M... muxed StrKey.`,
    );
  }
  const network = assertValidNetwork(options.network);
  const store = readAliasStore(options.filePath);

  if (network) {
    store.networks[network] = store.networks[network] ?? {};
    store.networks[network]![name] = address;
  } else {
    store.global[name] = address;
  }

  writeAliasStore(store, options.filePath);
  return { name, address, ...(network ? { network } : {}) };
}

export function getAlias(
  rawName: string,
  options: { network?: string; filePath?: string } = {},
): AliasEntry | undefined {
  const name = rawName.startsWith('@') ? rawName.slice(1) : rawName;
  const network = assertValidNetwork(options.network);
  const store = readAliasStore(options.filePath);

  if (network && store.networks[network] && Object.hasOwn(store.networks[network]!, name)) {
    return { name, address: store.networks[network]![name], network };
  }
  if (Object.hasOwn(store.global, name)) {
    return { name, address: store.global[name] };
  }
  return undefined;
}

export function listAliases(options: { network?: string; filePath?: string } = {}): AliasEntry[] {
  const network = assertValidNetwork(options.network);
  const store = readAliasStore(options.filePath);
  const entries: AliasEntry[] = [];

  if (!network) {
    for (const name of Object.keys(store.global).sort()) {
      entries.push({ name, address: store.global[name] });
    }
    for (const net of VALID_NETWORK_NAMES) {
      const map = store.networks[net];
      if (!map) continue;
      for (const name of Object.keys(map).sort()) {
        entries.push({ name, address: map[name], network: net });
      }
    }
    return entries;
  }

  const netMap = store.networks[network] ?? {};
  for (const name of Object.keys(netMap).sort()) {
    entries.push({ name, address: netMap[name], network });
  }
  return entries;
}

export function removeAlias(
  rawName: string,
  options: { network?: string; filePath?: string } = {},
): boolean {
  const name = rawName.startsWith('@') ? rawName.slice(1) : rawName;
  const network = assertValidNetwork(options.network);
  const store = readAliasStore(options.filePath);

  if (network) {
    const netMap = store.networks[network];
    if (!netMap || !Object.hasOwn(netMap, name)) return false;
    delete netMap[name];
    writeAliasStore(store, options.filePath);
    return true;
  }

  if (!Object.hasOwn(store.global, name)) return false;
  delete store.global[name];
  writeAliasStore(store, options.filePath);
  return true;
}

export function resolveAddressOrAlias(
  input: string,
  network?: string,
  options: { filePath?: string } = {},
): string {
  if (!input.startsWith('@')) {
    return input;
  }
  const name = input.slice(1);
  if (!name) {
    throw new Error('Alias reference "@" cannot be empty. Provide a name like "@treasury".');
  }
  const resolved = getAlias(name, { network, filePath: options.filePath });
  if (!resolved) {
    const scopeHint = network ? ` on network "${network}"` : '';
    throw new Error(
      `Unknown alias "@${name}"${scopeHint}. Run "loom alias list" to view saved aliases or "loom alias set ${name} <address>" to add it.`,
    );
  }
  return resolved.address;
}
