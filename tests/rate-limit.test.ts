import { describe, expect, it } from 'vitest';
import { FixedWindowRateLimiter, getClientKey, normalizeClientAddress } from '@/lib/rate-limit';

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

  it('charges a batch by its size and refuses one that does not fit', () => {
    const limiter = new FixedWindowRateLimiter(10, 1_000);

    expect(limiter.check('ip', 0, 6)).toMatchObject({ allowed: true, remaining: 4 });
    // Refused whole, and nothing is spent.
    expect(limiter.check('ip', 0, 5)).toMatchObject({ allowed: false, remaining: 4 });
    expect(limiter.check('ip', 0, 4)).toMatchObject({ allowed: true, remaining: 0 });
    expect(limiter.check('ip', 0).allowed).toBe(false);
  });

  it('clamps a cost above the limit so a fresh window can still serve it', () => {
    const limiter = new FixedWindowRateLimiter(3, 1_000);
    expect(limiter.check('ip', 0, 20)).toMatchObject({ allowed: true, remaining: 0 });
    expect(limiter.check('ip', 0).allowed).toBe(false);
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

  it('uses the last forwarded address when trusted', () => {
    // The left side is whatever the client sent; our proxy appends the real peer.
    const headers = new Headers({ 'x-forwarded-for': '1.2.3.4, 5.6.7.8' });
    expect(getClientKey(headers, '10.0.0.1', true)).toBe('5.6.7.8');
  });

  it('gives one IPv6 /64 a single key', () => {
    const a = getClientKey(new Headers(), '2001:db8:1:2:aaaa::1', false);
    const b = getClientKey(new Headers(), '2001:0db8:0001:0002:ffff:ffff:ffff:ffff', false);
    expect(a).toBe('2001:db8:1:2::/64');
    expect(b).toBe(a);
    expect(getClientKey(new Headers(), '2001:db8:1:3::1', false)).not.toBe(a);
  });

  it('falls back to x-real-ip then unknown', () => {
    expect(getClientKey(new Headers({ 'x-real-ip': '9.9.9.9' }), undefined, true)).toBe('9.9.9.9');
    expect(getClientKey(new Headers(), undefined, true)).toBe('unknown');
  });
});

describe('normalizeClientAddress', () => {
  it('leaves IPv4 alone and unwraps IPv4-mapped IPv6', () => {
    expect(normalizeClientAddress('203.0.113.7')).toBe('203.0.113.7');
    expect(normalizeClientAddress('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(normalizeClientAddress('::ffff:cb00:7107')).toBe('203.0.113.7');
    expect(normalizeClientAddress('203.0.113.7:51234')).toBe('203.0.113.7');
  });

  it('keys IPv6 by /64, ignoring brackets, ports and zone ids', () => {
    expect(normalizeClientAddress('::1')).toBe('0:0:0:0::/64');
    expect(normalizeClientAddress('[2001:db8::1]:443')).toBe('2001:db8:0:0::/64');
    expect(normalizeClientAddress('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(normalizeClientAddress('2001:DB8:AB:CD:1:2:3:4')).toBe('2001:db8:ab:cd::/64');
  });

  it('passes through anything that is not an address', () => {
    expect(normalizeClientAddress(' Unknown ')).toBe('unknown');
  });
});
