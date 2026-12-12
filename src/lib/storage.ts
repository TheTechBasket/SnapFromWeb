import { createHash } from 'node:crypto';
import fs from 'fs-extra';
import path from 'node:path';
import { getConfig } from '@/lib/config';
import { extensionForFormat, type ImageFormat } from '@/lib/screenshot-options';

export async function fileExists(filePath: string): Promise<boolean> {
  return fs.pathExists(filePath);
}

export async function saveScreenshot(screenshot: Buffer, outputPath: string): Promise<boolean> {
  await fs.ensureDir(path.dirname(outputPath));
  await fs.writeFile(outputPath, screenshot);
  return true;
}

/** Read a captured screenshot (or thumbnail) back off disk. */
export async function loadScreenshotFile(filePath: string): Promise<Buffer> {
  return fs.readFile(filePath);
}

export function getScreenshotsDir(): string {
  return getConfig().screenshotsDir;
}

/**
 * Date-based cache key: YYYYMMDD-HH.
 * Screenshots are reused within the same hour and re-captured after that.
 */
export function getDateHourString(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const hour = String(now.getHours()).padStart(2, '0');
  return `${year}${month}${day}-${hour}`;
}

/** `sha256(url)[0..12]-YYYYMMDD-HH.png` */
export function getScreenshotFileName(
  url: string,
  now: Date = new Date(),
  format: ImageFormat = 'png',
): string {
  const urlHash = createHash('sha256').update(url).digest('hex').substring(0, 12);
  return `${urlHash}-${getDateHourString(now)}.${extensionForFormat(format)}`;
}

export function getScreenshotPath(
  url: string,
  now: Date = new Date(),
  format: ImageFormat = 'png',
): string {
  const hostname = new URL(url).hostname;
  return path.join(getScreenshotsDir(), hostname, getScreenshotFileName(url, now, format));
}

/** Path (not absolute URL) the screenshot is served from. */
export function getScreenshotPublicPath(
  url: string,
  now: Date = new Date(),
  format: ImageFormat = 'png',
): string {
  const hostname = new URL(url).hostname;
  return ['i', hostname, getScreenshotFileName(url, now, format)].map(encodeURIComponent).join('/');
}

/**
 * Public path (`i/<domain>/<file>`) of a screenshot file on disk.
 *
 * Derived from where the file actually is, not from the clock: a capture that
 * starts at 10:59 is stored under hour 10 even if it finishes at 11:00.
 */
export function getPublicPathForFile(filePath: string): string {
  const relative = path.relative(getScreenshotsDir(), filePath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('screenshot file is outside the screenshots directory');
  }
  return ['i', ...relative.split(path.sep)].map(encodeURIComponent).join('/');
}

/**
 * Check if a valid cached screenshot exists (within the current hour).
 *
 * Only default renders are cached — an options-bearing request always renders
 * again, otherwise a JPEG request could be served a cached PNG.
 */
export async function getCachedScreenshotPath(
  url: string,
  now: Date = new Date(),
): Promise<string | null> {
  const currentPath = getScreenshotPath(url, now);
  if (await fileExists(currentPath)) return currentPath;
  return null;
}

/**
 * Thumbnail for a screenshot file: `<name>.<ext>.thumb.webp` next to it.
 *
 * The source extension is kept in the name so a PNG and a WebP capture of the
 * same URL and hour cannot collide.
 */
export function getThumbnailFileName(screenshotFileName: string): string {
  return `${screenshotFileName}.thumb.webp`;
}

export function getThumbnailPath(screenshotPath: string): string {
  return path.join(
    path.dirname(screenshotPath),
    getThumbnailFileName(path.basename(screenshotPath)),
  );
}

/** Public path of a thumbnail, derived from the screenshot's public path. */
export function getThumbnailPublicPath(screenshotPublicPath: string): string {
  const segments = screenshotPublicPath.split('/');
  const fileName = segments.pop() ?? '';
  return [...segments, getThumbnailFileName(fileName)].join('/');
}

export interface ParsedScreenshotFileName {
  /** URL hash prefix when the file follows the `<hash>-...` convention. */
  hash: string | null;
  /** Capture time derived from the filename, when it can be derived. */
  timestamp: number | null;
}

const IMAGE_EXTENSIONS = 'png|jpe?g|webp';
const DATE_HOUR_FILE = new RegExp(
  `^([0-9a-f]{8,64})-(\\d{4})(\\d{2})(\\d{2})-(\\d{2})\\.(?:${IMAGE_EXTENSIONS})$`,
  'i',
);
const EPOCH_FILE = new RegExp(`^([0-9a-f]{8,64})-(\\d{10,16})\\.(?:${IMAGE_EXTENSIONS})$`, 'i');
const HASH_FILE = new RegExp(`^([0-9a-f]{8,64})\\.(?:${IMAGE_EXTENSIONS})$`, 'i');

const THUMBNAIL_FILE = new RegExp(`\\.(?:${IMAGE_EXTENSIONS})\\.thumb\\.webp$`, 'i');

/** A captured screenshot (not a thumbnail), whatever the format. */
export function isScreenshotFileName(fileName: string): boolean {
  return (
    !isThumbnailFileName(fileName) && new RegExp(`\\.(?:${IMAGE_EXTENSIONS})$`, 'i').test(fileName)
  );
}

/** A gallery thumbnail generated from a screenshot. */
export function isThumbnailFileName(fileName: string): boolean {
  return THUMBNAIL_FILE.test(fileName);
}

/** `Content-Type` for a screenshot or thumbnail file name. */
export function contentTypeForFileName(fileName: string): string {
  if (isThumbnailFileName(fileName)) return 'image/webp';
  if (/\.png$/i.test(fileName)) return 'image/png';
  if (/\.jpe?g$/i.test(fileName)) return 'image/jpeg';
  if (/\.webp$/i.test(fileName)) return 'image/webp';
  return 'application/octet-stream';
}

/**
 * Screenshot filenames have changed over time, so parse the ones we know and
 * report `timestamp: null` for the rest (callers fall back to the file mtime).
 * Keeps the gallery index from having to `stat` every file.
 */
export function parseScreenshotFileName(fileName: string): ParsedScreenshotFileName {
  const dateHour = DATE_HOUR_FILE.exec(fileName);
  if (dateHour) {
    const [, hash, year, month, day, hour] = dateHour;
    return {
      hash: hash.toLowerCase(),
      timestamp: Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour)),
    };
  }

  const epoch = EPOCH_FILE.exec(fileName);
  if (epoch) return { hash: epoch[1].toLowerCase(), timestamp: Number(epoch[2]) };

  const hashed = HASH_FILE.exec(fileName);
  if (hashed) return { hash: hashed[1].toLowerCase(), timestamp: null };

  return { hash: null, timestamp: null };
}
