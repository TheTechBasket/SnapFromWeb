import type { APIRoute } from 'astro';
import { getConfig } from '@/lib/config';
import { errorResponse } from '@/lib/http';
import { renderMetrics } from '@/lib/metrics';

/**
 * Prometheus metrics for scrapers.
 *
 * Per-process: with several replicas each one exposes its own series. Disable
 * with `METRICS_ENABLED=false`, or require a bearer token with `METRICS_TOKEN`.
 */
export const GET: APIRoute = async ({ request }) => {
  const config = getConfig();

  if (!config.metricsEnabled) {
    return errorResponse({ status: 404, code: 'not_found', error: 'Metrics are disabled' });
  }

  if (config.metricsToken) {
    const provided = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
    if (provided !== config.metricsToken) {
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
