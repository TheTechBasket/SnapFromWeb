import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetConfigCache } from '@/lib/config';
import { GET as robots } from '@/pages/robots.txt';

afterEach(() => {
  vi.unstubAllEnvs();
  resetConfigCache();
});

describe('GET /robots.txt', () => {
  it('points the sitemap at the configured public origin', async () => {
    vi.stubEnv('SITE_URL', 'https://shots.example.com');
    resetConfigCache();

    const response = await robots({
      site: new URL('http://localhost:4321'),
      request: new Request('http://localhost:4321/robots.txt'),
    } as never);

    expect(response.headers.get('Content-Type')).toContain('text/plain');
    const body = await response.text();
    expect(body).toContain('Sitemap: https://shots.example.com/sitemap-index.xml');
    expect(body).toContain('Disallow: /api/');
    expect(body).toContain('Disallow: /i/');
  });

  it('falls back to the request origin when SITE_URL is unset', async () => {
    vi.stubEnv('SITE_URL', '');
    resetConfigCache();

    const response = await robots({
      request: new Request('https://fallback.example/robots.txt'),
    } as never);

    await expect(response.text()).resolves.toContain(
      'Sitemap: https://fallback.example/sitemap-index.xml',
    );
  });
});
