import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ takeScreenshots: vi.fn(), takeScreenshotOfUrl: vi.fn() }));

vi.mock('@/lib/cluster', () => ({
  takeScreenshots: mocks.takeScreenshots,
  takeScreenshotOfUrl: mocks.takeScreenshotOfUrl,
}));

vi.mock('@/lib/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/storage')>();
  return {
    ...actual,
    loadScreenshotFile: vi.fn(async () => Buffer.from([0x89, 0x50, 0x4e, 0x47])),
  };
});

import { resetConfigCache } from '@/lib/config';
import { resetScreenshotRateLimiter } from '@/lib/rate-limit';
import { resetMetrics } from '@/lib/metrics';
import { GET, POST } from '@/pages/api/screenshot';
import { getScreenshotPath } from '@/lib/storage';

type Env = Record<string, string>;

function useEnv(env: Env) {
  for (const [key, value] of Object.entries({
    SITE_URL: 'https://shots.test',
    MAX_URLS_PER_REQUEST: '3',
    RATE_LIMIT_MAX: '50',
    RATE_LIMIT_WINDOW_MS: '60000',
    ALLOW_PRIVATE_HOSTS: 'true',
    TRUST_PROXY_HEADERS: 'false',
    MAX_BODY_BYTES: '65536',
    ...env,
  })) {
    process.env[key] = value;
  }
  resetConfigCache();
  resetScreenshotRateLimiter();
}

function makeContext(body: unknown, headers: Record<string, string> = {}) {
  const request = new Request('https://shots.test/api/screenshot/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

  return {
    request,
    url: new URL(request.url),
    clientAddress: '203.0.113.7',
  } as never;
}

function makeGetContext(query: string) {
  const request = new Request(`https://shots.test/api/screenshot/?${query}`, { method: 'GET' });

  return {
    request,
    url: new URL(request.url),
    clientAddress: '203.0.113.7',
  } as never;
}

beforeEach(() => {
  mocks.takeScreenshots.mockReset();
  mocks.takeScreenshotOfUrl.mockReset();
  mocks.takeScreenshots.mockImplementation(async (urls: string[]) =>
    urls.map((url) => ({ url, success: true, path: getScreenshotPath(url) })),
  );
  mocks.takeScreenshotOfUrl.mockResolvedValue({
    url: 'https://a.com',
    success: true,
    path: getScreenshotPath('https://a.com'),
  });
  resetMetrics();
  useEnv({});
});

describe('POST /api/screenshot', () => {
  it('rejects an empty body with a machine-readable code', async () => {
    const response = await POST(makeContext({}));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      success: false,
      code: 'no_valid_urls',
      error: 'No valid URLs provided',
    });
  });

  it('rejects invalid JSON', async () => {
    const response = await POST(makeContext('{not json'));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: 'invalid_request' });
  });

  it('rejects oversized bodies', async () => {
    useEnv({ MAX_BODY_BYTES: '2048' });
    const response = await POST(makeContext({ urls: [`https://example.com/${'a'.repeat(4000)}`] }));
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ code: 'body_too_large' });
  });

  it('enforces the per-request URL limit', async () => {
    const response = await POST(
      makeContext({ urls: ['https://a.com', 'https://b.com', 'https://c.com', 'https://d.com'] }),
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      code: 'too_many_urls',
      error: expect.stringContaining('limit is 3'),
    });
  });

  it('de-duplicates URLs before capturing', async () => {
    const response = await POST(
      makeContext({ urls: ['https://a.com', 'https://a.com', ' https://a.com '] }),
    );
    expect(response.status).toBe(200);
    expect(mocks.takeScreenshots).toHaveBeenCalledTimes(1);
    expect(mocks.takeScreenshots.mock.calls[0][0]).toEqual(['https://a.com']);

    const body = await response.json();
    expect(body.data.urls[0]).toMatchObject({
      original: 'https://a.com',
      screenshot: expect.stringContaining('https://shots.test/i/a.com/'),
      thumb: expect.stringContaining('.thumb.webp'),
      format: 'png',
    });
  });

  it('accepts the single-url form', async () => {
    const response = await POST(makeContext({ url: 'https://a.com' }));
    expect(response.status).toBe(200);
    expect(mocks.takeScreenshots.mock.calls[0][0]).toEqual(['https://a.com']);
  });

  it('blocks private and local URLs with per-URL reasons', async () => {
    useEnv({ ALLOW_PRIVATE_HOSTS: 'false' });

    const response = await POST(
      makeContext({ urls: ['http://169.254.169.254/latest/meta-data/', 'file:///etc/passwd'] }),
    );
    expect(response.status).toBe(400);
    expect(mocks.takeScreenshots).not.toHaveBeenCalled();

    const body = await response.json();
    expect(body.code).toBe('url_not_allowed');
    expect(body.data.urls).toHaveLength(2);
    expect(body.data.urls[0]).toMatchObject({ code: 'private-address' });
    expect(body.data.urls[0].error).toContain('Private and reserved IP');
    expect(body.data.urls[1]).toMatchObject({ code: 'unsupported-protocol' });
  });

  it('keeps allowed URLs when others are rejected', async () => {
    useEnv({ ALLOW_PRIVATE_HOSTS: 'false' });

    const response = await POST(
      makeContext({ urls: ['http://localhost/', 'https://example.com/'] }),
    );
    expect(response.status).toBe(200);
    expect(mocks.takeScreenshots.mock.calls[0][0]).toEqual(['https://example.com/']);

    const body = await response.json();
    expect(body.data.urls[0].error).toContain('Local and internal hostnames');
    expect(body.data.urls[1].screenshot).toContain('/i/example.com/');
  });

  it('passes validated options and refresh through to the capture', async () => {
    const response = await POST(
      makeContext({
        urls: ['https://a.com'],
        refresh: true,
        options: { format: 'webp', quality: 55, fullPage: true, width: 1280, blockAds: true },
      }),
    );

    expect(response.status).toBe(200);
    const request = mocks.takeScreenshots.mock.calls[0][1];
    expect(request.refresh).toBe(true);
    expect(request.options).toMatchObject({
      format: 'webp',
      quality: 55,
      fullPage: true,
      width: 1280,
      // Unspecified fields fall back to the defaults.
      height: 1080,
      blockAds: true,
      blockMedia: false,
    });
  });

  it('rejects bad options with the offending fields listed', async () => {
    const response = await POST(
      makeContext({ urls: ['https://a.com'], options: { format: 'gif', width: 10, quality: 300 } }),
    );
    expect(response.status).toBe(400);
    expect(mocks.takeScreenshots).not.toHaveBeenCalled();

    const body = await response.json();
    expect(body.code).toBe('invalid_request');
    expect(body.data.problems).toEqual(
      expect.arrayContaining([
        'format must be one of: png, jpeg, webp',
        expect.stringContaining('width must be between'),
        expect.stringContaining('quality must be between'),
      ]),
    );
  });

  it('rejects quality without a lossy format', async () => {
    const response = await POST(makeContext({ urls: ['https://a.com'], options: { quality: 50 } }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      data: { problems: ['quality only applies to jpeg and webp'] },
    });
  });

  it('reports per-URL capture failures with a code', async () => {
    mocks.takeScreenshots.mockResolvedValue([
      { url: 'https://a.com', success: false, error: 'HTTP 500: Server returned error status' },
    ]);

    const response = await POST(makeContext({ urls: ['https://a.com'] }));
    expect(response.status).toBe(200);

    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.data.urls[0]).toEqual({
      original: 'https://a.com',
      error: 'HTTP 500: Server returned error status',
      code: 'capture_failed',
    });
  });

  it('builds the URL from the file that was written, not from the clock', async () => {
    // Captured at 10:59, answered after 11:00: the file is under hour 10.
    const started = new Date(2026, 0, 2, 10, 59);
    const written = getScreenshotPath('https://a.com', started, 'webp');
    mocks.takeScreenshots.mockResolvedValue([
      { url: 'https://a.com', success: true, path: written },
    ]);

    const response = await POST(
      makeContext({ urls: ['https://a.com'], options: { format: 'webp' } }),
    );
    const body = await response.json();
    const fileName = written.split('/').pop();

    expect(fileName).toContain('20260102-10');
    expect(body.data.urls[0].screenshot).toBe(`https://shots.test/i/a.com/${fileName}`);
    expect(body.data.urls[0].thumb).toBe(`https://shots.test/i/a.com/${fileName}.thumb.webp`);
  });

  it('reports a busy server per URL with its own code', async () => {
    mocks.takeScreenshots.mockResolvedValue([
      {
        url: 'https://a.com',
        success: false,
        error: 'Server is busy, try again later',
        code: 'service_unavailable',
      },
    ]);

    const body = await (await POST(makeContext({ urls: ['https://a.com'] }))).json();
    expect(body.data.urls[0]).toEqual({
      original: 'https://a.com',
      error: 'Server is busy, try again later',
      code: 'service_unavailable',
    });
  });

  it('counts every URL of a batch against the rate limit', async () => {
    useEnv({ RATE_LIMIT_MAX: '5' });

    const first = await POST(
      makeContext({ urls: ['https://a.com', 'https://b.com', 'https://c.com'] }),
    );
    expect(first.status).toBe(200);
    expect(first.headers.get('X-RateLimit-Remaining')).toBe('2');

    // Three more do not fit in the two that are left.
    const blocked = await POST(
      makeContext({ urls: ['https://d.com', 'https://e.com', 'https://f.com'] }),
    );
    expect(blocked.status).toBe(429);
    await expect(blocked.json()).resolves.toMatchObject({ code: 'rate_limited' });
    expect(mocks.takeScreenshots).toHaveBeenCalledTimes(1);
  });

  it('sets rate-limit and safety headers', async () => {
    const response = await POST(makeContext({ urls: ['https://a.com'] }));
    expect(response.headers.get('X-RateLimit-Limit')).toBe('50');
    expect(response.headers.get('X-RateLimit-Remaining')).toBe('49');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('returns 429 once the rate limit is exceeded', async () => {
    useEnv({ RATE_LIMIT_MAX: '2' });

    expect((await POST(makeContext({ urls: ['https://a.com'] }))).status).toBe(200);
    expect((await POST(makeContext({ urls: ['https://a.com'] }))).status).toBe(200);

    const blocked = await POST(makeContext({ urls: ['https://a.com'] }));
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('Retry-After')).toBe('60');
    expect(mocks.takeScreenshots).toHaveBeenCalledTimes(2);
    await expect(blocked.json()).resolves.toMatchObject({
      code: 'rate_limited',
      error: expect.stringContaining('Rate limit exceeded'),
    });
  });

  it('returns 500 when capture throws', async () => {
    mocks.takeScreenshots.mockRejectedValue(new Error('boom'));
    const response = await POST(makeContext({ urls: ['https://a.com'] }));
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({ code: 'internal_error' });
  });
});

describe('GET /api/screenshot', () => {
  it('requires the url parameter', async () => {
    const response = await GET(makeGetContext(''));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: 'no_valid_urls' });
  });

  it('returns the image bytes with screenshot headers', async () => {
    mocks.takeScreenshotOfUrl.mockResolvedValue({
      url: 'https://a.com',
      success: true,
      path: getScreenshotPath('https://a.com/'),
      cached: true,
    });

    const response = await GET(makeGetContext('url=https%3A%2F%2Fa.com'));
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('image/png');
    expect(response.headers.get('X-Screenshot-Cached')).toBe('true');
    expect(response.headers.get('X-RateLimit-Limit')).toBe('50');
    expect(new Uint8Array(await response.arrayBuffer())[0]).toBe(0x89);
  });

  it('maps query parameters onto capture options', async () => {
    mocks.takeScreenshotOfUrl.mockResolvedValue({
      url: 'https://a.com',
      success: true,
      path: getScreenshotPath('https://a.com/', new Date(), 'webp'),
    });

    const response = await GET(
      makeGetContext(
        'url=https%3A%2F%2Fa.com&format=webp&fullPage=1&width=1440&blockMedia=true&refresh=1',
      ),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('image/webp');
    expect(response.headers.get('X-Screenshot-Format')).toBe('webp');
    const request = mocks.takeScreenshotOfUrl.mock.calls[0][1];
    expect(request.refresh).toBe(true);
    expect(request.options).toMatchObject({
      format: 'webp',
      fullPage: true,
      width: 1440,
      blockMedia: true,
    });
  });

  it('reports capture failures as 502', async () => {
    mocks.takeScreenshotOfUrl.mockResolvedValue({
      url: 'https://a.com',
      success: false,
      error: 'timeout',
    });
    const response = await GET(makeGetContext('url=https%3A%2F%2Fa.com'));
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({
      code: 'capture_failed',
      error: 'timeout',
    });
  });

  it('reports a busy server as 503', async () => {
    mocks.takeScreenshotOfUrl.mockResolvedValue({
      url: 'https://a.com',
      success: false,
      error: 'Server is busy, try again later',
      code: 'service_unavailable',
    });
    const response = await GET(makeGetContext('url=https%3A%2F%2Fa.com'));
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ code: 'service_unavailable' });
  });

  it('rejects a blocked URL without capturing', async () => {
    useEnv({ ALLOW_PRIVATE_HOSTS: 'false' });
    const response = await GET(makeGetContext('url=http%3A%2F%2F169.254.169.254%2F'));
    expect(response.status).toBe(400);
    expect(mocks.takeScreenshotOfUrl).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({ code: 'url_not_allowed' });
  });

  it('rejects invalid options', async () => {
    const response = await GET(makeGetContext('url=https%3A%2F%2Fa.com&format=gif'));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: 'invalid_request' });
    expect(mocks.takeScreenshotOfUrl).not.toHaveBeenCalled();
  });
});
