import fs from 'fs-extra';
import path from 'node:path';
import sharp from 'sharp';
import { getConfig } from '@/lib/config';
import { getThumbnailPath } from '@/lib/storage';

/**
 * Gallery thumbnails.
 *
 * Gallery cards used to load full 1920x1080 PNGs — tens of MB for one page
 * view. One bounded WebP per screenshot keeps the grid cheap. Generated when a
 * capture lands, and lazily for screenshots that predate thumbnails.
 */

/** Deduplicates concurrent generation for the same file. */
const inFlight = new Map<string, Promise<string | null>>();

export function isThumbnailEnabled(): boolean {
  return getConfig().thumbnailWidth > 0;
}

/**
 * Generate (or refresh) the thumbnail for a screenshot. Returns its path, or
 * `null` when thumbnails are disabled or the source cannot be decoded.
 */
export async function ensureThumbnail(screenshotPath: string): Promise<string | null> {
  if (!isThumbnailEnabled()) return null;

  const existing = inFlight.get(screenshotPath);
  if (existing) return existing;

  const task = generate(screenshotPath).finally(() => {
    inFlight.delete(screenshotPath);
  });
  inFlight.set(screenshotPath, task);
  return task;
}

async function generate(screenshotPath: string): Promise<string | null> {
  const { thumbnailWidth, thumbnailQuality } = getConfig();
  const thumbnailPath = getThumbnailPath(screenshotPath);

  try {
    const source = await fs.readFile(screenshotPath);
    const buffer = await sharp(source)
      .resize({ width: thumbnailWidth, withoutEnlargement: true })
      .webp({ quality: thumbnailQuality })
      .toBuffer();

    await fs.ensureDir(path.dirname(thumbnailPath));
    await fs.writeFile(thumbnailPath, buffer);
    return thumbnailPath;
  } catch (error) {
    // A screenshot that sharp cannot read (truncated, wrong format) should not
    // fail the capture that just succeeded.
    console.error(`[thumbnails] failed for ${path.basename(screenshotPath)}:`, error);
    return null;
  }
}

/** Remove a stale thumbnail (e.g. after a forced re-capture). */
export async function removeThumbnail(screenshotPath: string): Promise<void> {
  await fs.remove(getThumbnailPath(screenshotPath)).catch(() => {});
}

/** Only useful in tests. */
export function resetThumbnailQueue(): void {
  inFlight.clear();
}
