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

  check(key: string, now: number = Date.now()): RateLimitDecision {
    if (this.hits.size >= this.maxKeys) this.sweep(now);

    const entry = this.hits.get(key);
    if (!entry || entry.resetAt <= now) {
      this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
      return { allowed: true, limit: this.limit, remaining: this.limit - 1, retryAfterSeconds: 0 };
    }

    if (entry.count >= this.limit) {
      return {
        allowed: false,
        limit: this.limit,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
      };
    }

    entry.count += 1;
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

/**
 * Identify the caller. Prefers the socket address; only trusts
 * `x-forwarded-for` when explicitly configured (i.e. behind a known proxy).
 */
export function getClientKey(
  headers: Headers,
  clientAddress: string | undefined,
  trustProxyHeaders: boolean,
): string {
  if (trustProxyHeaders) {
    const forwarded = headers.get('x-forwarded-for');
    if (forwarded) {
      const first = forwarded.split(',')[0]?.trim();
      if (first) return first;
    }
    const realIp = headers.get('x-real-ip');
    if (realIp) return realIp.trim();
  }
  return clientAddress || 'unknown';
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
