import { describe, expect, it, vi } from 'vitest';
import {
  assertSafeUrl,
  isBlockedHostname,
  isPrivateAddress,
  isPrivateIpv4,
  isPrivateIpv6,
  UrlNotAllowedError,
} from '@/lib/url-guard';

/** Resolver stub so the tests never hit real DNS. */
function resolverFor(addresses: string[]) {
  return vi.fn(async () =>
    addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
  ) as never;
}

const PUBLIC_DNS = resolverFor(['93.184.216.34']);

async function rejectionReason(url: string, options = {}) {
  try {
    await assertSafeUrl(url, { lookupFn: PUBLIC_DNS, ...options });
    return null;
  } catch (error) {
    return error instanceof UrlNotAllowedError ? error.reason : 'unexpected';
  }
}

describe('private address classification', () => {
  it.each([
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
  ])('flags %s as private', (ip) => {
    expect(isPrivateIpv4(ip)).toBe(true);
  });

  it.each(['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.32.0.1', '172.15.0.1'])(
    'accepts public %s',
    (ip) => {
      expect(isPrivateIpv4(ip)).toBe(false);
    },
  );

  it.each([
    '::1',
    '::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:a9fe:a9fe',
    '2001:db8::1',
  ])('flags %s as private', (ip) => {
    expect(isPrivateIpv6(ip)).toBe(true);
  });

  it('accepts public IPv6', () => {
    expect(isPrivateIpv6('2606:4700:4700::1111')).toBe(false);
  });

  it('rejects anything that is not a valid IP', () => {
    expect(isPrivateAddress('not-an-ip')).toBe(true);
  });

  it('recognises blocked hostnames', () => {
    expect(isBlockedHostname('LOCALHOST')).toBe(true);
    expect(isBlockedHostname('app.internal')).toBe(true);
    expect(isBlockedHostname('printer.local')).toBe(true);
    expect(isBlockedHostname('localhost.')).toBe(true);
    expect(isBlockedHostname('example.com')).toBe(false);
  });
});

describe('assertSafeUrl', () => {
  it('accepts http(s) URLs on public hosts', async () => {
    await expect(
      assertSafeUrl('https://example.com/path', { lookupFn: PUBLIC_DNS }),
    ).resolves.toBeInstanceOf(URL);
    await expect(
      assertSafeUrl('http://example.com', { lookupFn: PUBLIC_DNS }),
    ).resolves.toBeInstanceOf(URL);
  });

  it.each([
    ['file:///etc/passwd', 'unsupported-protocol'],
    ['ftp://example.com', 'unsupported-protocol'],
    ['data:text/plain,hi', 'unsupported-protocol'],
    ['javascript:alert(1)', 'unsupported-protocol'],
    ['http://user:pass@example.com', 'credentials'],
    ['http://localhost/', 'blocked-host'],
    ['http://metadata.google.internal/', 'blocked-host'],
    ['http://service.internal/', 'blocked-host'],
    ['http://127.0.0.1/', 'private-address'],
    ['http://169.254.169.254/latest/meta-data/', 'private-address'],
    ['http://10.0.0.5/', 'private-address'],
    ['http://192.168.0.1/', 'private-address'],
    ['http://[::1]/', 'private-address'],
    ['http://[::ffff:127.0.0.1]/', 'private-address'],
    ['http://example.com:8080/', 'invalid-port'],
    ['http://example.com:22/', 'invalid-port'],
    ['not a url', 'invalid'],
    ['', 'invalid'],
  ])('rejects %s (%s)', async (url, reason) => {
    expect(await rejectionReason(url)).toBe(reason);
  });

  it('rejects hosts that resolve to private addresses', async () => {
    const resolve = resolverFor(['10.0.0.7']);
    expect(await rejectionReason('https://rebind.example.com/', { lookupFn: resolve })).toBe(
      'private-address',
    );
  });

  it('rejects when DNS resolution fails', async () => {
    const failing = vi.fn(async () => {
      throw new Error('ENOTFOUND');
    }) as never;
    expect(await rejectionReason('https://missing.example/', { lookupFn: failing })).toBe(
      'dns-failure',
    );
  });

  it('allows loopback when allowPrivateHosts is set (dev mode)', async () => {
    await expect(
      assertSafeUrl('http://localhost:4321/', { allowPrivateHosts: true, lookupFn: PUBLIC_DNS }),
    ).resolves.toBeInstanceOf(URL);
    await expect(
      assertSafeUrl('http://192.168.1.10:8080/', { allowPrivateHosts: true, lookupFn: PUBLIC_DNS }),
    ).resolves.toBeInstanceOf(URL);
  });

  it('skips DNS when resolveDns is false', async () => {
    const lookup = resolverFor(['10.0.0.7']);
    await expect(
      assertSafeUrl('https://example.com/', { resolveDns: false, lookupFn: lookup }),
    ).resolves.toBeInstanceOf(URL);
    expect(lookup).not.toHaveBeenCalled();
  });
});
