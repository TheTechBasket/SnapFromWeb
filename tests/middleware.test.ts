import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('astro:middleware', () => ({ defineMiddleware: (handler: unknown) => handler }));

import { onRequest } from '@/middleware';
import { resetConfigCache } from '@/lib/config';
import { beginShutdown, resetLifecycle } from '@/lib/lifecycle';
import { renderMetrics, resetMetrics } from '@/lib/metrics';
import { resetStartupTasks } from '@/lib/startup';

function useEnv(env: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries({
    NODE_ENV: 'production',
    LOG_CONFIG: 'false',
    METRICS_ENABLED: undefined,
    ...env,
  })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfigCache();
}

/** Astro types the middleware context; the test only needs request + url. */
function call(
  ctx: { request: Request; url: URL },
  next: () => Promise<Response>,
): Promise<Response> {
  return onRequest(ctx as never, next as never) as Promise<Response>;
}

function context(pathname: string) {
  const request = new Request(`https://shots.test${pathname}`);
  return { request, url: new URL(request.url) };
}

beforeEach(() => {
  resetLifecycle();
  resetMetrics();
  resetStartupTasks();
  useEnv({});
});

afterEach(() => {
  resetLifecycle();
});

describe('middleware', () => {
  it('adds the safety headers to every response', async () => {
    const response = await call(
      context('/'),
      async () =>
        new Response('<html></html>', {
          headers: { 'Content-Type': 'text/html' },
        }),
    );

    expect(response.headers.get('X-Frame-Options')).toBe('SAMEORIGIN');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(response.headers.get('Permissions-Policy')).toContain('camera=()');
    expect(response.headers.get('Server-Timing')).toMatch(/^app;dur=\d/);
    expect(response.headers.get('Content-Security-Policy')).toContain("default-src 'self'");
  });

  it('leaves the screenshot cache policy to the image route', async () => {
    const response = await call(
      context('/i/example.com/a.png'),
      async () => new Response('png', { headers: { 'Cache-Control': 'public, max-age=3600' } }),
    );

    expect(response.headers.get('Cache-Control')).toBe('public, max-age=3600');
    // No CSP on a binary response.
    expect(response.headers.get('Content-Security-Policy')).toBeNull();
  });

  it('only sets HSTS over https', async () => {
    const httpRequest = new Request('http://shots.test/');
    const http = await call(
      { request: httpRequest, url: new URL(httpRequest.url) },
      async () => new Response('ok'),
    );
    expect(http.headers.get('Strict-Transport-Security')).toBeNull();

    const https = await call(context('/'), async () => new Response('ok'));
    expect(https.headers.get('Strict-Transport-Security')).toContain('max-age=');

    // Behind a TLS-terminating proxy the request is http but the client is not.
    const proxiedRequest = new Request('http://shots.test/', {
      headers: { 'x-forwarded-proto': 'https' },
    });
    const proxied = await call(
      { request: proxiedRequest, url: new URL(proxiedRequest.url) },
      async () => new Response('ok'),
    );
    expect(proxied.headers.get('Strict-Transport-Security')).toContain('max-age=');
  });

  it('counts requests for metrics', async () => {
    useEnv({ METRICS_ENABLED: 'true' });
    await call(
      context('/api/screenshot/?url=https://a.com'),
      async () => new Response('{}', { status: 200 }),
    );

    expect(renderMetrics()).toContain(
      'snapfromweb_http_requests_total{method="GET",route="/api/screenshot",status="200"} 1',
    );
  });

  it('refuses new API work while draining, but still serves pages', async () => {
    beginShutdown();

    const api = await call(context('/api/screenshot/'), async () => new Response('should not run'));
    expect(api.status).toBe(503);
    expect(api.headers.get('Connection')).toBe('close');
    await expect(api.json()).resolves.toMatchObject({ code: 'service_unavailable' });

    const page = await call(context('/'), async () => new Response('<html></html>'));
    expect(page.status).toBe(200);
  });
});
