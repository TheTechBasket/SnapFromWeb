import type { APIRoute } from 'astro';
import { GET as serve } from './[...path]';

/**
 * `/i/<domain>/<file>.{ext}` — the URL shape the API and gallery hand out. The
 * extension in the file name puts a dot in the route path, which is what makes
 * Astro match it without a trailing slash (see `screenshot-response.ts`).
 */
export const GET: APIRoute = serve;
