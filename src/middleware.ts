import { defineMiddleware } from 'astro:middleware';
import { getConfig } from '@/lib/config';
import { errorResponse } from '@/lib/http';
import { isShuttingDown } from '@/lib/lifecycle';
import { incrementCounter } from '@/lib/metrics';
import { ensureStartupTasks } from '@/lib/startup';

/**
 * Security headers for every response. The CSP is only applied in production
 * so the dev server's HMR websocket is unaffected.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'self'",
  "form-action 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob: https:",
  "connect-src 'self'",
].join('; ');

const isProduction = process.env.NODE_ENV === 'production';

/** Route label for metrics: keep cardinality bounded. */
function routeLabel(pathname: string): string {
  if (pathname.startsWith('/api/screenshot')) return '/api/screenshot';
  if (pathname.startsWith('/api/gallery')) return '/api/gallery';
  if (pathname.startsWith('/api/health')) return '/api/health';
  if (pathname.startsWith('/api/ready')) return '/api/ready';
  if (pathname.startsWith('/api/metrics')) return '/api/metrics';
  if (pathname.startsWith('/i/')) return '/i/*';
  return pathname === '/' ? '/' : 'other';
}

export const onRequest = defineMiddleware(async ({ request, url }, next) => {
  // First request in the process: report config and start the retention loop.
  ensureStartupTasks();

  // Draining: refuse new API work while in-flight captures finish, so a
  // container restart does not cut a capture in half.
  if (isShuttingDown() && url.pathname.startsWith('/api/')) {
    return errorResponse({
      status: 503,
      code: 'service_unavailable',
      error: 'Server is shutting down',
      data: {},
      headers: { Connection: 'close', 'Retry-After': '5' },
    });
  }

  const started = performance.now();
  const response = await next();
  const headers = new Headers(response.headers);

  if (!headers.has('X-Content-Type-Options')) headers.set('X-Content-Type-Options', 'nosniff');
  if (!headers.has('Referrer-Policy')) headers.set('Referrer-Policy', 'no-referrer');

  headers.set('X-Frame-Options', 'SAMEORIGIN');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');

  const contentType = headers.get('content-type') ?? '';
  if (isProduction && contentType.includes('text/html')) {
    headers.set('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  }

  const forwardedProto = request.headers.get('x-forwarded-proto');
  if (url.protocol === 'https:' || forwardedProto === 'https') {
    headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  if (getConfig().metricsEnabled) {
    incrementCounter('snapfromweb_http_requests_total', 'HTTP responses by route and status', {
      route: routeLabel(url.pathname),
      method: request.method,
      status: String(response.status),
    });
  }

  headers.set('Server-Timing', `app;dur=${(performance.now() - started).toFixed(1)}`);

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
});
