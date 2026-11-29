import fs from 'fs-extra';
import path from 'node:path';
import { SECURITY_HEADERS } from '@/lib/http';
import { contentTypeForFileName, getScreenshotsDir, isThumbnailFileName } from '@/lib/storage';
import { ensureThumbnail, isThumbnailEnabled } from '@/lib/thumbnails';

/**
 * Serve captured screenshots and their thumbnails from disk.
 *
 * Screenshots are written at runtime, so the built server cannot serve them as
 * static files: they are streamed from disk through the `/i/[...path]` routes.
 *
 * The requested file is read from the URL rather than the route params. The
 * extension is part of the route pattern (`[...path].png`) because Astro only
 * skips the trailing-slash rule for endpoints whose path has a file extension
 * (`trailingSlashForPath` in Astro's manifest builder), and route params do not
 * include the pattern's own suffix.
 *
 * Thumbnails (`<name>.<ext>.thumb.webp`) are generated on demand, so a capture
 * taken before thumbnails existed gets one the first time the gallery asks for it.
 */

const PREFIX = '/i/';

function notFound(): Response {
  return new Response('Not found', {
    status: 404,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS },
  });
}

export async function screenshotResponse(url: URL): Promise<Response> {
  if (!url.pathname.startsWith(PREFIX)) return notFound();

  let requested: string;
  try {
    requested = decodeURIComponent(url.pathname.slice(PREFIX.length));
  } catch {
    return notFound();
  }

  if (!requested || requested.includes('\0')) return notFound();

  const baseDir = getScreenshotsDir();
  const filePath = path.resolve(baseDir, requested);
  if (!filePath.startsWith(baseDir + path.sep)) return notFound();

  if (isThumbnailFileName(requested)) {
    if (!isThumbnailEnabled()) return notFound();

    if (!(await fs.pathExists(filePath))) {
      const sourcePath = filePath.replace(/\.thumb\.webp$/i, '');
      if (!(await fs.pathExists(sourcePath))) return notFound();
      if (!(await ensureThumbnail(sourcePath))) return notFound();
    }
  } else if (!(await fs.pathExists(filePath))) {
    return notFound();
  }

  return new Response(new Uint8Array(await fs.readFile(filePath)), {
    headers: {
      'Content-Type': contentTypeForFileName(filePath),
      'Cache-Control': 'public, max-age=3600',
      ...SECURITY_HEADERS,
    },
  });
}
