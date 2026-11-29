import type { APIRoute } from 'astro';
import { screenshotResponse } from '@/lib/screenshot-response';

/**
 * Serve a captured screenshot: `/i/<domain>/<file>.<png|jpg|webp>`.
 *
 * The per-extension routes (`[...path].png.ts`, `.jpg.ts`, `.webp.ts`) are what
 * upstream requests actually match — Astro relaxes the trailing-slash rule for
 * endpoints whose path carries a file extension. This extension-less catch-all
 * additionally serves anything else, but only in its trailing-slash form.
 */
export const GET: APIRoute = ({ request }) => screenshotResponse(new URL(request.url));
