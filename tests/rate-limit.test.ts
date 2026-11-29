import { describe, expect, it } from 'vitest';
import { FixedWindowRateLimiter, getClientKey } from '@/lib/rate-limit';

describe('FixedWindowRateLimiter', () => {
  it('allows up to the limit then rejects', () => {
    const limiter = new FixedWindowRateLimiter(2, 1_000);
    const now = 1_000_000;

    expect(limiter.check('ip', now)).toMatchObject({ allowed: true, remaining: 1 });
    expect(limiter.check('ip', now)).toMatchObject({ allowed: true, remaining: 0 });

    const blocked = limiter.check('ip', now);
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfterSeconds).toBe(1);
  });

  it('tracks clients independently', () => {
    const limiter = new FixedWindowRateLimiter(1, 1_000);
    expect(limiter.check('a', 0).allowed).toBe(true);
    expect(limiter.check('b', 0).allowed).toBe(true);
    expect(limiter.check('a', 0).allowed).toBe(false);
  });

  it('resets after the window elapses', () => {
    const limiter = new FixedWindowRateLimiter(1, 1_000);
    expect(limiter.check('ip', 0).allowed).toBe(true);
    expect(limiter.check('ip', 500).allowed).toBe(false);
    expect(limiter.check('ip', 1_000).allowed).toBe(true);
  });

  it('reports a retry-after that counts down', () => {
    const limiter = new FixedWindowRateLimiter(1, 10_000);
    limiter.check('ip', 0);
    expect(limiter.check('ip', 4_000).retryAfterSeconds).toBe(6);
  });

  it('sweeps expired entries to bound memory', () => {
    const limiter = new FixedWindowRateLimiter(1, 1_000, 2);
    limiter.check('a', 0);
    limiter.check('b', 0);
    limiter.check('c', 2_000);
    // 'a' and 'b' expired, so the map is small again
    expect(limiter.check('d', 2_000).allowed).toBe(true);
  });
});

describe('getClientKey', () => {
  it('prefers the socket address by default', () => {
    const headers = new Headers({ 'x-forwarded-for': '1.2.3.4' });
    expect(getClientKey(headers, '10.0.0.1', false)).toBe('10.0.0.1');
  });

  it('uses the first forwarded address when trusted', () => {
    const headers = new Headers({ 'x-forwarded-for': '1.2.3.4, 5.6.7.8' });
    expect(getClientKey(headers, '10.0.0.1', true)).toBe('1.2.3.4');
  });

  it('falls back to x-real-ip then unknown', () => {
    expect(getClientKey(new Headers({ 'x-real-ip': '9.9.9.9' }), undefined, true)).toBe('9.9.9.9');
    expect(getClientKey(new Headers(), undefined, true)).toBe('unknown');
  });
});
