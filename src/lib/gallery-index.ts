import fs from 'fs-extra';
import path from 'node:path';
import { getConfig } from '@/lib/config';
import {
  getScreenshotsDir,
  getThumbnailFileName,
  isScreenshotFileName,
  parseScreenshotFileName,
} from '@/lib/storage';

/**
 * In-memory index of every captured screenshot.
 *
 * Reading the directory tree and `stat`-ing every file on each request is O(n)
 * per request and blocks the event loop (`statSync`). The index is built once,
 * reused for `GALLERY_INDEX_TTL_MS` and invalidated whenever a capture lands.
 */

export interface GalleryImage {
  url: string;
  /** Small WebP preview of the full screenshot (may not exist yet). */
  thumbUrl: string;
  originalUrl: string;
  domain: string;
  timestamp: number;
}

interface IndexCache {
  expiresAt: number;
  images: GalleryImage[];
}

let cache: IndexCache | null = null;
let inFlight: Promise<GalleryImage[]> | null = null;

export function invalidateGalleryIndex(): void {
  cache = null;
}

export async function getGalleryIndex(
  options: { force?: boolean; now?: number } = {},
): Promise<GalleryImage[]> {
  const { force = false, now = Date.now() } = options;

  if (!force && cache && cache.expiresAt > now) return cache.images;
  // Collapse concurrent rebuilds (e.g. the homepage + gallery loading at once).
  if (inFlight) return inFlight;

  inFlight = buildGalleryIndex()
    .then((images) => {
      cache = { expiresAt: Date.now() + getConfig().galleryIndexTtlMs, images };
      return images;
    })
    .finally(() => {
      inFlight = null;
    });

  return inFlight;
}

/** Only useful in tests. */
export function resetGalleryIndex(): void {
  cache = null;
  inFlight = null;
}

async function buildGalleryIndex(): Promise<GalleryImage[]> {
  const baseDir = getScreenshotsDir();

  let entries: fs.Dirent[];
  try {
    entries = await fs.readdir(baseDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }

  const domains = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name);

  const perDomain = await Promise.all(domains.map((domain) => indexDomain(baseDir, domain)));
  return perDomain.flat().sort((a, b) => b.timestamp - a.timestamp);
}

async function indexDomain(baseDir: string, domain: string): Promise<GalleryImage[]> {
  const domainPath = path.join(baseDir, domain);

  let files: fs.Dirent[];
  try {
    files = await fs.readdir(domainPath, { withFileTypes: true });
  } catch {
    return [];
  }

  const images = await Promise.all(
    files
      .filter((file) => file.isFile() && isScreenshotFileName(file.name))
      .map(async (file): Promise<GalleryImage> => {
        const parsed = parseScreenshotFileName(file.name);
        let timestamp = parsed.timestamp;

        if (timestamp === null) {
          try {
            timestamp = (await fs.stat(path.join(domainPath, file.name))).mtimeMs;
          } catch {
            timestamp = 0;
          }
        }

        return {
          url: `/i/${encodeURIComponent(domain)}/${encodeURIComponent(file.name)}`,
          thumbUrl: `/i/${encodeURIComponent(domain)}/${encodeURIComponent(getThumbnailFileName(file.name))}`,
          originalUrl: `https://${domain}`,
          domain,
          timestamp,
        };
      }),
  );

  return images;
}

export interface GalleryQuery {
  domain?: string | null;
  page?: number;
  pageSize?: number;
}

export interface GalleryPage {
  images: GalleryImage[];
  total: number;
  page: number;
  pageSize: number;
}

const MAX_PAGE_SIZE = 500;

/** Filter + paginate an already-sorted index. */
export function selectGalleryImages(images: GalleryImage[], query: GalleryQuery = {}): GalleryPage {
  const page = Math.max(1, Math.floor(query.page ?? 1) || 1);
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(query.pageSize ?? 12) || 12));
  const domain = query.domain?.trim().toLowerCase();

  const filtered = domain
    ? images.filter((image) => {
        const name = image.domain.toLowerCase();
        return name === domain || name.endsWith(`.${domain}`);
      })
    : images;

  const start = (page - 1) * pageSize;
  return {
    images: filtered.slice(start, start + pageSize),
    total: filtered.length,
    page,
    pageSize,
  };
}
