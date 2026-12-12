import { isIPv4, isIPv6 } from 'node:net';
import { getConfig } from '@/lib/config';

/**
 * Small fixed-window rate limiter.
 *
 * In-process only: accurate for a single instance (which is what the standalone
 * Node adapter deploys). Behind multiple replicas use a shared store instead.
 */

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
}

export class FixedWindowRateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys = 10_000,
  ) {}

  /**
   * Spend `cost` units of the client's budget (one unit per capture). A request
   * that does not fit is refused whole and spends nothing. A cost above the
   * limit is clamped, so a full-size batch is still possible in a fresh window.
   */
  check(key: string, now: number = Date.now(), cost = 1): RateLimitDecision {
    if (this.hits.size >= this.maxKeys) this.sweep(now);

    const units = Math.min(this.limit, Math.max(1, Math.floor(cost)));
    let entry = this.hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + this.windowMs };
      this.hits.set(key, entry);
    }

    if (entry.count + units > this.limit) {
      return {
        allowed: false,
        limit: this.limit,
        remaining: Math.max(0, this.limit - entry.count),
        retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
      };
    }

    entry.count += units;
    return {
      allowed: true,
      limit: this.limit,
      remaining: this.limit - entry.count,
      retryAfterSeconds: 0,
    };
  }

  reset(): void {
    this.hits.clear();
  }

  /** Drop expired windows so the map cannot grow forever. */
  sweep(now: number = Date.now()): void {
    for (const [key, entry] of this.hits) {
      if (entry.resetAt <= now) this.hits.delete(key);
    }
  }
}

/** Expand an IPv6 address to its eight 16-bit groups, or `null` if malformed. */
function ipv6Groups(address: string): number[] | null {
  let text = address;
  // A trailing dotted quad (`::ffff:1.2.3.4`) is the last two groups.
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const octets = dotted[2].split('.').map(Number);
    text = `${dotted[1]}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }

  const [head, tail, ...rest] = text.split('::');
  if (rest.length > 0) return null;
  const parse = (part: string) => (part ? part.split(':').map((group) => parseInt(group, 16)) : []);
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  const missing = 8 - left.length - right.length;
  if (tail === undefined ? missing !== 0 : missing < 0) return null;

  const groups = [...left, ...new Array<number>(Math.max(0, missing)).fill(0), ...right];
  return groups.length === 8 && groups.every((group) => group >= 0 && group <= 0xffff)
    ? groups
    : null;
}

/**
 * Turn an address into a rate limit key.
 *
 * One IPv6 customer usually owns a whole /64 (2^64 addresses), so a key per
 * address would give them an unlimited budget: IPv6 is keyed by its /64 prefix.
 * IPv4-mapped IPv6 (`::ffff:1.2.3.4`) shares the key of the IPv4 address.
 */
export function normalizeClientAddress(address: string): string {
  let value = address.trim();
  // `[::1]:1234`, `[::1]` and zone ids (`fe80::1%eth0`).
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(value);
  if (bracketed) value = bracketed[1];
  value = value.split('%')[0];
  // `1.2.3.4:5678`
  const withPort = /^(\d+\.\d+\.\d+\.\d+):\d+$/.exec(value);
  if (withPort) value = withPort[1];

  if (isIPv4(value)) return value;
  if (!isIPv6(value)) return value.toLowerCase();

  const groups = ipv6Groups(value);
  if (!groups) return value.toLowerCase();

  const mapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  if (mapped) {
    return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.');
  }

  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(':')}::/64`;
}

/**
 * Identify the caller. Prefers the socket address; only trusts
 * `x-forwarded-for` when explicitly configured (i.e. behind a known proxy).
 *
 * Proxies append the address they saw to `x-forwarded-for`, so everything left
 * of the last entry is whatever the client sent. Only the last entry, written
 * by our own proxy, is trustworthy.
 */
export function getClientKey(
  headers: Headers,
  clientAddress: string | undefined,
  trustProxyHeaders: boolean,
): string {
  if (trustProxyHeaders) {
    const forwarded = headers.get('x-forwarded-for');
    if (forwarded) {
      const last = forwarded.split(',').pop()?.trim();
      if (last) return normalizeClientAddress(last);
    }
    const realIp = headers.get('x-real-ip')?.trim();
    if (realIp) return normalizeClientAddress(realIp);
  }
  return clientAddress ? normalizeClientAddress(clientAddress) : 'unknown';
}

let limiter: FixedWindowRateLimiter | null = null;

export function getScreenshotRateLimiter(): FixedWindowRateLimiter {
  if (!limiter) {
    const { rateLimitMax, rateLimitWindowMs } = getConfig();
    limiter = new FixedWindowRateLimiter(rateLimitMax, rateLimitWindowMs);
  }
  return limiter;
}

/** Only useful in tests. */
export function resetScreenshotRateLimiter(): void {
  limiter = null;
}
