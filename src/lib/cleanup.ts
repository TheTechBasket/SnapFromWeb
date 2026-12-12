import fs from 'fs-extra';
import path from 'node:path';
import { getConfig } from '@/lib/config';
import { invalidateGalleryIndex } from '@/lib/gallery-index';
import {
  getScreenshotsDir,
  getThumbnailFileName,
  isScreenshotFileName,
  isThumbnailFileName,
} from '@/lib/storage';

/**
 * Screenshots are cached per hour and never reused across hours, so without a
 * retention policy `data/i` grows forever (one capture per URL per hour).
 */

export interface PruneResult {
  removedFiles: number;
  removedDirs: number;
  bytesFreed: number;
}

export interface PruneOptions {
  dir?: string;
  retentionHours?: number;
  now?: number;
}

export async function pruneScreenshots(options: PruneOptions = {}): Promise<PruneResult> {
  const dir = options.dir ?? getScreenshotsDir();
  const retentionHours = options.retentionHours ?? getConfig().screenshotTtlHours;
  const result: PruneResult = { removedFiles: 0, removedDirs: 0, bytesFreed: 0 };

  // Retention is opt-in: 0 keeps every capture (the gallery timeline).
  if (retentionHours <= 0) return result;

  const now = options.now ?? Date.now();
  const cutoff = now - retentionHours * 60 * 60 * 1_000;

  let entries: fs.Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return result;
    throw error;
  }

  const domainDirs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);

  await Promise.all(
    domainDirs.map(async (domain) => {
      const domainPath = path.join(dir, domain);

      let files: fs.Dirent[];
      try {
        files = await fs.readdir(domainPath, { withFileTypes: true });
      } catch {
        return;
      }

      const names = files.filter((file) => file.isFile()).map((file) => file.name);
      const present = new Set(names);

      /** Delete one file; resolves to its size, or `null` if it is already gone. */
      const remove = async (name: string): Promise<number | null> => {
        const filePath = path.join(domainPath, name);
        try {
          const { size } = await fs.stat(filePath);
          await fs.unlink(filePath);
          return size;
        } catch {
          return null;
        }
      };

      // Every capture format (png, jpg, webp), each with its thumbnail. The
      // thumbnail goes with its screenshot whatever its own age: it may have
      // been generated long after the capture.
      const expired = await Promise.all(
        names.filter(isScreenshotFileName).map(async (name) => {
          try {
            const stats = await fs.stat(path.join(domainPath, name));
            if (stats.mtimeMs >= cutoff) return [];
          } catch {
            return [];
          }
          const thumbnail = getThumbnailFileName(name);
          present.delete(name);
          return Promise.all([remove(name), present.has(thumbnail) ? remove(thumbnail) : null]);
        }),
      );

      // Thumbnails whose screenshot is gone (deleted by hand or by an older
      // version of this task) would otherwise stay forever.
      const orphans = await Promise.all(
        names
          .filter(
            (name) =>
              isThumbnailFileName(name) && !present.has(name.replace(/\.thumb\.webp$/i, '')),
          )
          .map((name) => remove(name)),
      );

      for (const size of [...expired.flat(), ...orphans]) {
        if (size === null) continue;
        result.removedFiles += 1;
        result.bytesFreed += size;
      }

      // Drop the domain directory once it is empty.
      try {
        const remaining = await fs.readdir(domainPath);
        if (remaining.length === 0) {
          await fs.rmdir(domainPath);
          result.removedDirs += 1;
        }
      } catch {
        /* directory already gone */
      }
    }),
  );

  if (result.removedFiles > 0) invalidateGalleryIndex();
  return result;
}

let timer: NodeJS.Timeout | null = null;

/**
 * Start the cleanup loop. Idempotent: repeated calls share one timer.
 * Returns a stop function.
 */
export function startScreenshotCleanup(): () => void {
  if (timer) return () => stopScreenshotCleanup();

  const run = () => {
    pruneScreenshots()
      .then(({ removedFiles }) => {
        if (removedFiles > 0)
          console.log(`[cleanup] removed ${removedFiles} expired screenshot(s)`);
      })
      .catch((error) => console.error('[cleanup] failed:', error));
  };

  run();
  timer = setInterval(run, getConfig().cleanupIntervalMs);
  // Do not keep the process alive just for cleanup.
  timer.unref?.();

  return () => stopScreenshotCleanup();
}

export function stopScreenshotCleanup(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
