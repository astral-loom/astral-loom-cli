import { isIP } from 'node:net';
import { CliError, ExitCode } from '../exit-codes.js';

export interface ValidateEndpointUrlOptions {
  /** Permit plaintext `http://` only for loopback hosts (localhost, 127.0.0.0/8, ::1). */
  allowHttpLocalhost?: boolean;
  /** Permit HTTPS endpoints on private network ranges (RFC 1918, ULA, link-local). */
  allowPrivateNetwork?: boolean;
}

const DANGEROUS_SCHEMES = new Set(['file:', 'javascript:', 'data:']);
const METADATA_HOSTNAMES = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
]);

function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, '');
}

function parseIpv4(host: string): number[] | null {
  if (isIP(host) !== 4) return null;
  return host.split('.').map((part) => Number(part));
}

function parseMappedIpv4(host: string): number[] | null {
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
  if (hexMapped) {
    const high = parseInt(hexMapped[1], 16);
    const low = parseInt(hexMapped[2], 16);
    return [high >> 8, high & 0xff, low >> 8, low & 0xff];
  }
  return null;
}

function isLoopbackHost(host: string): boolean {
  if (host === 'localhost' || host === '::1') return true;
  const ipv4 = parseIpv4(host) ?? parseMappedIpv4(host);
  return ipv4 !== null && ipv4[0] === 127;
}

function isLinkLocalOrMetadataHost(host: string): boolean {
  if (METADATA_HOSTNAMES.has(host)) return true;
  const ipv4 = parseIpv4(host) ?? parseMappedIpv4(host);
  if (ipv4 !== null) {
    // 169.254.0.0/16 is link-local and contains cloud metadata endpoints
    // such as 169.254.169.254 (AWS, GCP, Azure) and 169.254.170.2 (ECS).
    return ipv4[0] === 169 && ipv4[1] === 254;
  }
  if (isIP(host) === 6) {
    if (host === 'fd00:ec2::254') return true;
    const firstHextet = parseInt(host.split(':')[0] || '0', 16);
    // fe80::/10 link-local IPv6 range.
    return (firstHextet & 0xffc0) === 0xfe80;
  }
  return false;
}

function isPrivateNetworkHost(host: string): boolean {
  const ipv4 = parseIpv4(host) ?? parseMappedIpv4(host);
  if (ipv4 !== null) {
    const [a, b] = ipv4;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (isIP(host) === 6) {
    const firstHextet = parseInt(host.split(':')[0] || '0', 16);
    // fc00::/7 unique local addresses.
    return (firstHextet & 0xfe00) === 0xfc00;
  }
  return false;
}

/**
 * Validates a custom RPC, Horizon, or config endpoint before the CLI connects.
 *
 * Blocks non-HTTP schemes, remote plaintext HTTP, link-local cloud metadata
 * addresses, private network ranges, and malformed URLs. Returns the original
 * URL string when it is safe to use.
 */
export function validateEndpointUrl(
  rawUrl: string,
  options: ValidateEndpointUrlOptions = {},
): string {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    throw new CliError('Invalid endpoint URL: URL cannot be empty.', ExitCode.VALIDATION_ERROR);
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch (error) {
    throw new CliError(`Invalid endpoint URL "${rawUrl}".`, ExitCode.VALIDATION_ERROR, {
      cause: error,
    });
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    const reason = DANGEROUS_SCHEMES.has(url.protocol)
      ? 'Dangerous URL scheme is not allowed'
      : 'Unsupported URL scheme';
    throw new CliError(
      `${reason} "${url.protocol}". Use an https:// endpoint.`,
      ExitCode.VALIDATION_ERROR,
    );
  }

  const host = normalizeHost(url.hostname);

  if (isLinkLocalOrMetadataHost(host)) {
    throw new CliError(
      `Blocked link-local or cloud metadata endpoint "${host}".`,
      ExitCode.VALIDATION_ERROR,
    );
  }

  const loopback = isLoopbackHost(host);

  if (url.protocol === 'http:') {
    if (!loopback || options.allowHttpLocalhost !== true) {
      throw new CliError(
        `Insecure http:// endpoint "${rawUrl}" is blocked. Use https://, or pass --allow-http for localhost development endpoints.`,
        ExitCode.VALIDATION_ERROR,
      );
    }
  }

  if (!loopback && isPrivateNetworkHost(host) && options.allowPrivateNetwork !== true) {
    throw new CliError(
      `Private network endpoint "${host}" is blocked by default. Set allowPrivateNetwork only for trusted networks.`,
      ExitCode.VALIDATION_ERROR,
    );
  }

  return rawUrl;
}
