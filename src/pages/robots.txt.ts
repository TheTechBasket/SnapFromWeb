import type { APIRoute } from 'astro';
import { getConfig } from '@/lib/config';

/**
 * Generated at request time so `SITE_URL` can be configured per deployment
 * (the sitemap itself is built at build time by @astrojs/sitemap).
 */
export const GET: APIRoute = ({ site, request }) => {
  const origin = getConfig().baseUrl ?? site?.origin ?? new URL(request.url).origin;

  const lines = [
    'User-agent: *',
    'Allow: /',
    'Disallow: /api/',
    'Disallow: /i/',
    '',
    `Sitemap: ${origin}/sitemap-index.xml`,
    '',
  ];

  return new Response(lines.join('\n'), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
};
