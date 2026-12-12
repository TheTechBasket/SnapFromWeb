import type { APIRoute } from 'astro';
import { createHash, timingSafeEqual } from 'node:crypto';
import { getConfig } from '@/lib/config';
import { errorResponse } from '@/lib/http';
import { renderMetrics } from '@/lib/metrics';

/**
 * Prometheus metrics for scrapers.
 *
 * Per-process: with several replicas each one exposes its own series. Off by
 * default: set `METRICS_TOKEN` to serve it to scrapers that send the bearer
 * token, or `METRICS_ENABLED=true` alone to serve it without one.
 */

/** Compare in constant time. Hashing first makes both sides the same length. */
function tokensMatch(provided: string, expected: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(provided), digest(expected));
}

export const GET: APIRoute = async ({ request }) => {
  const config = getConfig();

  if (!config.metricsEnabled) {
    return errorResponse({ status: 404, code: 'not_found', error: 'Metrics are disabled' });
  }

  if (config.metricsToken) {
    const provided = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
    if (!provided || !tokensMatch(provided, config.metricsToken)) {
      return errorResponse({
        status: 401,
        code: 'invalid_request',
        error: 'Invalid metrics token',
      });
    }
  }

  return new Response(renderMetrics(), {
    headers: {
      'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
};
