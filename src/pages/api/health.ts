import type { APIRoute } from 'astro';
import { getConfig } from '@/lib/config';
import { jsonResponse } from '@/lib/http';
import { isShuttingDown } from '@/lib/lifecycle';

/**
 * Liveness probe. Deliberately cheap: no browser launch, no disk scan, so a
 * busy app is never reported unhealthy. Readiness lives at `/api/ready/`.
 */
export const GET: APIRoute = () => {
  const { maxConcurrency } = getConfig();

  return jsonResponse({
    success: true,
    data: {
      status: isShuttingDown() ? 'shutting-down' : 'ok',
      uptime: Math.round(process.uptime()),
      maxConcurrency,
    },
  });
};
