import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/**
 * URL validation for the screenshot API.
 *
 * Without this the API is an open SSRF proxy: anyone can ask the server to
 * fetch `file:///etc/passwd`, `http://169.254.169.254/...` (cloud metadata) or
 * any service on the internal network.
 *
 * Caveat: the hostname is resolved once during validation, and Chromium resolves
 * it again when navigating. A DNS-rebinding attacker can therefore win the race.
 * Full protection needs an egress firewall / proxy that only allows public IPs.
 */

export type UrlRejectionReason =
  | 'invalid'
  | 'unsupported-protocol'
  | 'credentials'
  | 'invalid-port'
  | 'blocked-host'
  | 'private-address'
  | 'dns-failure';

export class UrlNotAllowedError extends Error {
  readonly reason: UrlRejectionReason;
  readonly url: string;

  constructor(reason: UrlRejectionReason, message: string, url: string) {
    super(message);
    this.name = 'UrlNotAllowedError';
    this.reason = reason;
    this.url = url;
  }
}

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);
/** Only the default web ports, so the API cannot be used to port-scan hosts. */
const ALLOWED_PORTS = new Set(['', '80', '443']);

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'instance-data',
]);

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.lan'];

export function normalizeHostname(hostname: string): string {
  return hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
}

export function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return true;

  const octets = parts.map(Number);
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return true;

  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true; // this-network, private, loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 168) return true; // private
  if (a === 192 && b === 0) return true; // 192.0.0/24 + 192.0.2/24 (doc/anycast)
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51) return true; // 198.51.100/24 (doc)
  if (a === 203 && b === 0) return true; // 203.0.113/24 (doc)
  if (a >= 224) return true; // multicast, reserved, broadcast

  return false;
}

export function isPrivateIpv6(ip: string): boolean {
  const address = ip.toLowerCase().split('%')[0];

  if (address === '::' || address === '::1') return true;

  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d)
  const mapped = address.match(/^::(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) return isPrivateIpv4(mapped[1]);

  // Same thing in the normalised hex form, e.g. ::ffff:7f00:1
  const mappedHex = address.match(/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const high = parseInt(mappedHex[1], 16);
    const low = parseInt(mappedHex[2], 16);
    return isPrivateIpv4([high >> 8, high & 0xff, low >> 8, low & 0xff].join('.'));
  }

  if (/^f[cd]/.test(address)) return true; // fc00::/7 unique local
  if (/^fe[89ab]/.test(address)) return true; // fe80::/10 link-local
  if (/^ff/.test(address)) return true; // multicast
  if (address.startsWith('2001:db8')) return true; // documentation
  if (address.startsWith('2002')) return true; // 6to4
  if (address.startsWith('64:ff9b')) return true; // NAT64

  return false;
}

export function isPrivateAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return isPrivateIpv4(ip);
  if (version === 6) return isPrivateIpv6(ip);
  return true; // not an address we understand: reject
}

export function isBlockedHostname(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (!host) return true;
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  return BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

export interface UrlGuardOptions {
  /** Skip the private-network checks (dev only). */
  allowPrivateHosts?: boolean;
  /** Resolve the hostname and reject private results. */
  resolveDns?: boolean;
  /** Injectable resolver, for tests. */
  lookupFn?: typeof lookup;
}

/**
 * Throws `UrlNotAllowedError` when the URL must not be fetched.
 * Returns the parsed URL otherwise.
 */
export async function assertSafeUrl(rawUrl: string, options: UrlGuardOptions = {}): Promise<URL> {
  const { allowPrivateHosts = false, resolveDns = true, lookupFn = lookup } = options;
  const input = String(rawUrl ?? '').trim();

  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    throw new UrlNotAllowedError('invalid', 'Not a valid absolute URL', input);
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new UrlNotAllowedError(
      'unsupported-protocol',
      `Only http and https URLs are supported (got "${parsed.protocol}")`,
      input,
    );
  }

  if (parsed.username || parsed.password) {
    throw new UrlNotAllowedError(
      'credentials',
      'URLs with embedded credentials are not allowed',
      input,
    );
  }

  const hostname = normalizeHostname(parsed.hostname);
  if (!hostname) {
    throw new UrlNotAllowedError('invalid', 'URL is missing a host', input);
  }

  if (allowPrivateHosts) return parsed;

  if (!ALLOWED_PORTS.has(parsed.port)) {
    throw new UrlNotAllowedError(
      'invalid-port',
      `Port ${parsed.port} is not allowed (use 80 or 443)`,
      input,
    );
  }

  if (isBlockedHostname(hostname)) {
    throw new UrlNotAllowedError(
      'blocked-host',
      'Local and internal hostnames are not allowed',
      input,
    );
  }

  if (isIP(hostname)) {
    if (isPrivateAddress(hostname)) {
      throw new UrlNotAllowedError(
        'private-address',
        'Private and reserved IP addresses are not allowed',
        input,
      );
    }
    return parsed;
  }

  if (!resolveDns) return parsed;

  let addresses: { address: string }[];
  try {
    addresses = await lookupFn(hostname, { all: true, verbatim: true });
  } catch {
    throw new UrlNotAllowedError('dns-failure', 'Host could not be resolved', input);
  }

  if (addresses.length === 0) {
    throw new UrlNotAllowedError('dns-failure', 'Host could not be resolved', input);
  }

  if (addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw new UrlNotAllowedError('private-address', 'Host resolves to a private address', input);
  }

  return parsed;
}

/** Convenience wrapper that never throws. */
export async function isUrlAllowed(
  rawUrl: string,
  options: UrlGuardOptions = {},
): Promise<boolean> {
  try {
    await assertSafeUrl(rawUrl, options);
    return true;
  } catch {
    return false;
  }
}
