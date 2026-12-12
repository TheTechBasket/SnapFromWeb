import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, describeConfig, loadConfig, resetConfigCache } from '@/lib/config';
import { pruneScreenshots } from '@/lib/cleanup';
import { getGalleryIndex, resetGalleryIndex, selectGalleryImages } from '@/lib/gallery-index';
import {
  contentTypeForFileName,
  getDateHourString,
  getScreenshotFileName,
  getThumbnailFileName,
  isScreenshotFileName,
  isThumbnailFileName,
  parseScreenshotFileName,
} from '@/lib/storage';
import { jsonResponse, errorResponse, JSON_HEADERS } from '@/lib/http';

const tmpDirs: string[] = [];

async function tmpDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'snapfromweb-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  resetConfigCache();
  resetGalleryIndex();
  await Promise.all(tmpDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('config', () => {
  it('computes safe production defaults', () => {
    const config = loadConfig({ NODE_ENV: 'production' });
    expect(config.headless).toBe(true);
    expect(config.maxConcurrency).toBe(10);
    expect(config.maxUrlsPerRequest).toBe(20);
    expect(config.baseUrl).toBeNull();
    expect(config.allowPrivateHosts).toBe(false);
    expect(config.trustProxyHeaders).toBe(false);
  });

  it('blocks private hosts by default in development too', () => {
    expect(loadConfig({ NODE_ENV: 'development' }).allowPrivateHosts).toBe(false);
  });

  it('parses booleans, numbers and the public base URL', () => {
    const config = loadConfig({
      NODE_ENV: 'production',
      HEADLESS_BROWSER: 'false',
      MAX_CONCURRENCY: '3',
      PAGE_LOAD_TIMEOUT: '0',
      MAX_URLS_PER_REQUEST: 'not-a-number',
      ALLOW_PRIVATE_HOSTS: '1',
      TRUST_PROXY_HEADERS: 'yes',
      SITE_URL: 'https://shots.example.com/some/path',
    });

    expect(config.headless).toBe(false);
    expect(config.maxConcurrency).toBe(3);
    expect(config.pageLoadTimeout).toBe(0);
    expect(config.maxUrlsPerRequest).toBe(20); // falls back on garbage
    expect(config.allowPrivateHosts).toBe(true);
    expect(config.trustProxyHeaders).toBe(true);
    expect(config.baseUrl).toBe('https://shots.example.com'); // origin only
  });

  it('ignores an invalid base URL', () => {
    expect(loadConfig({ SITE_URL: 'not-a-url' }).baseUrl).toBeNull();
  });

  it('reads the browser host endpoint, treating empty as a local launch', () => {
    expect(loadConfig({}).browserWsEndpoint).toBeNull();
    expect(loadConfig({ BROWSER_WS_ENDPOINT: '' }).browserWsEndpoint).toBeNull();
    expect(loadConfig({ BROWSER_WS_ENDPOINT: '  ' }).browserWsEndpoint).toBeNull();
    expect(loadConfig({ BROWSER_WS_ENDPOINT: 'ws://browser:3000/secret' }).browserWsEndpoint).toBe(
      'ws://browser:3000/secret',
    );
  });

  it('fails fast on values that cannot work', () => {
    expect(() => loadConfig({ BROWSER_WS_ENDPOINT: 'http://browser:3000' })).toThrow(ConfigError);
    expect(() => loadConfig({ BROWSER_WS_ENDPOINT: 'browser:3000' })).toThrow(
      /BROWSER_WS_ENDPOINT/,
    );
    expect(() => loadConfig({ SITE_URL: 'ftp://shots.example.com' })).toThrow(/SITE_URL/);
    // An unparseable origin is ignored rather than fatal (existing behaviour).
    expect(loadConfig({ SITE_URL: 'not-a-url' }).baseUrl).toBeNull();
  });

  it('resolves the new operational settings with safe defaults', () => {
    const config = loadConfig({ NODE_ENV: 'production' });
    expect(config.thumbnailWidth).toBe(480);
    expect(config.thumbnailQuality).toBe(70);
    expect(config.shutdownTimeoutMs).toBe(10_000);
    // Metrics are never public by accident: off unless a token or an explicit opt-in.
    expect(config.metricsEnabled).toBe(false);
    expect(config.metricsToken).toBeNull();
    expect(loadConfig({ METRICS_TOKEN: 's3cret' }).metricsEnabled).toBe(true);
    expect(loadConfig({ METRICS_ENABLED: 'true' }).metricsEnabled).toBe(true);
    expect(config.logConfig).toBe(true);
    expect(config.maxQueueSize).toBe(100);
    expect(config.queueTimeoutMs).toBe(30_000);
    expect(config.maxFullPageHeight).toBe(16_384);

    const tuned = loadConfig({
      NODE_ENV: 'production',
      THUMBNAIL_WIDTH: '0',
      THUMBNAIL_QUALITY: '150',
      SHUTDOWN_TIMEOUT_MS: '2500',
      METRICS_ENABLED: 'false',
      METRICS_TOKEN: 's3cret',
      LOG_CONFIG: 'off',
    });
    expect(tuned.thumbnailWidth).toBe(0);
    expect(tuned.thumbnailQuality).toBe(100); // clamped
    expect(tuned.shutdownTimeoutMs).toBe(2500);
    expect(tuned.metricsEnabled).toBe(false);
    expect(tuned.metricsToken).toBe('s3cret');
    expect(tuned.logConfig).toBe(false);
  });

  it('never logs a browser endpoint secret', () => {
    const config = loadConfig({ BROWSER_WS_ENDPOINT: 'ws://browser:3000/supersecret' });
    expect(JSON.stringify(describeConfig(config))).not.toContain('supersecret');
  });
});

describe('screenshot file names', () => {
  it('builds the hour bucket from a date', () => {
    expect(getDateHourString(new Date(2026, 0, 2, 3, 59, 59))).toBe('20260102-03');
  });

  it('names files hash-hour.png', () => {
    const name = getScreenshotFileName('https://example.com/', new Date(2026, 0, 2, 3));
    expect(name).toMatch(/^[0-9a-f]{12}-20260102-03\.png$/);
  });

  it('parses the current, epoch and legacy formats', () => {
    expect(parseScreenshotFileName('abcdef123456-20260102-03.png')).toEqual({
      hash: 'abcdef123456',
      timestamp: Date.UTC(2026, 0, 2, 3),
    });
    expect(parseScreenshotFileName('abcdef123456-1768239666996.png')).toEqual({
      hash: 'abcdef123456',
      timestamp: 1768239666996,
    });
    expect(parseScreenshotFileName('abcdef123456.png').hash).toBe('abcdef123456');
    expect(parseScreenshotFileName('abcdef123456.png').timestamp).toBeNull();
    expect(parseScreenshotFileName('new.png')).toEqual({ hash: null, timestamp: null });
  });

  it('accepts every format but not thumbnails', () => {
    expect(parseScreenshotFileName('abcdef123456-20260102-03.jpg').hash).toBe('abcdef123456');
    expect(parseScreenshotFileName('abcdef123456-20260102-03.jpeg').hash).toBe('abcdef123456');
    expect(parseScreenshotFileName('abcdef123456-20260102-03.webp').hash).toBe('abcdef123456');

    expect(isScreenshotFileName('abcdef123456-20260102-03.png')).toBe(true);
    expect(isScreenshotFileName('abcdef123456-20260102-03.webp')).toBe(true);
    expect(isScreenshotFileName('abcdef123456-20260102-03.png.thumb.webp')).toBe(false);
    expect(isThumbnailFileName('abcdef123456-20260102-03.png.thumb.webp')).toBe(true);
    expect(contentTypeForFileName('a.webp')).toBe('image/webp');
    expect(contentTypeForFileName('a.jpg')).toBe('image/jpeg');
    expect(contentTypeForFileName('a.png')).toBe('image/png');
  });

  it('names files after the requested format', () => {
    const now = new Date(2026, 0, 2, 3);
    expect(getScreenshotFileName('https://example.com/', now, 'jpeg')).toMatch(
      /-20260102-03\.jpg$/,
    );
    expect(getScreenshotFileName('https://example.com/', now, 'webp')).toMatch(
      /-20260102-03\.webp$/,
    );
    // The thumbnail keeps the source extension so formats cannot collide.
    expect(getThumbnailFileName('abcdef123456-20260102-03.png')).toBe(
      'abcdef123456-20260102-03.png.thumb.webp',
    );
  });
});

describe('gallery index', () => {
  it('returns an empty index when the directory does not exist', async () => {
    vi.stubEnv('SCREENSHOTS_DIR', path.join(await tmpDir(), 'missing'));
    resetConfigCache();
    expect(await getGalleryIndex()).toEqual([]);
  });

  it('indexes screenshots, skipping junk and thumbnails, and caches the result', async () => {
    const dir = await tmpDir();
    vi.stubEnv('SCREENSHOTS_DIR', dir);
    resetConfigCache();
    resetGalleryIndex();

    const { mkdir, writeFile, utimes } = await import('node:fs/promises');
    await mkdir(path.join(dir, 'example.com'), { recursive: true });
    await mkdir(path.join(dir, '.tmp'), { recursive: true });
    await writeFile(path.join(dir, 'example.com', 'aaaaaaaaaaaa-20260101-00.png'), 'a');
    await writeFile(path.join(dir, 'example.com', 'bbbbbbbbbbbb-20260102-00.png'), 'b');
    await writeFile(path.join(dir, 'example.com', 'cccccccccccc.png'), 'c');
    await writeFile(
      path.join(dir, 'example.com', 'aaaaaaaaaaaa-20260101-00.png.thumb.webp'),
      'skip',
    );
    await writeFile(path.join(dir, 'example.com', 'dddddddddddd-20260104-00.webp'), 'w');
    await writeFile(path.join(dir, 'example.com', 'notes.txt'), 'skip');
    await writeFile(path.join(dir, '.tmp', 'dddddddddddd.png'), 'skip');
    await utimes(
      path.join(dir, 'example.com', 'cccccccccccc.png'),
      new Date(2030, 0, 1),
      new Date(2030, 0, 1),
    );

    const images = await getGalleryIndex({ force: true });
    expect(images).toHaveLength(4);
    expect(images.map((image) => image.domain)).toEqual([
      'example.com',
      'example.com',
      'example.com',
      'example.com',
    ]);
    // newest first: mtime 2030, then 2026-01-04, 2026-01-02, 2026-01-01
    expect(images[0].url).toBe('/i/example.com/cccccccccccc.png');
    expect(images[0].thumbUrl).toBe('/i/example.com/cccccccccccc.png.thumb.webp');
    expect(images[2].timestamp).toBe(Date.UTC(2026, 0, 2));
    expect(images[2].originalUrl).toBe('https://example.com');

    // Second call is served from cache: a new file is not picked up yet.
    await writeFile(path.join(dir, 'example.com', 'eeeeeeeeeeee-20260103-00.png'), 'e');
    expect(await getGalleryIndex()).toHaveLength(4);
    expect(await getGalleryIndex({ force: true })).toHaveLength(5);
  });

  it('filters by domain and paginates', () => {
    const images = [
      {
        url: '/i/a.com/1.png',
        thumbUrl: '/i/a.com/1.png.thumb.webp',
        originalUrl: 'https://a.com',
        domain: 'a.com',
        timestamp: 4,
      },
      {
        url: '/i/a.com/2.png',
        thumbUrl: '/i/a.com/2.png.thumb.webp',
        originalUrl: 'https://a.com',
        domain: 'a.com',
        timestamp: 3,
      },
      {
        url: '/i/a.com/3.png',
        thumbUrl: '/i/a.com/3.png.thumb.webp',
        originalUrl: 'https://a.com',
        domain: 'a.com',
        timestamp: 2,
      },
      {
        url: '/i/b.com/1.png',
        thumbUrl: '/i/b.com/1.png.thumb.webp',
        originalUrl: 'https://b.com',
        domain: 'b.com',
        timestamp: 1,
      },
    ];

    expect(selectGalleryImages(images, { page: 1, pageSize: 2 }).images.map((i) => i.url)).toEqual([
      '/i/a.com/1.png',
      '/i/a.com/2.png',
    ]);
    expect(selectGalleryImages(images, { page: 2, pageSize: 2 }).images.map((i) => i.url)).toEqual([
      '/i/a.com/3.png',
      '/i/b.com/1.png',
    ]);
    expect(selectGalleryImages(images, { domain: 'a.com' }).total).toBe(3);
    expect(selectGalleryImages(images, { domain: 'www.a.com' }).total).toBe(0);
    expect(selectGalleryImages(images, { pageSize: 10_000 }).pageSize).toBe(500);
    expect(selectGalleryImages(images, {}).pageSize).toBe(12);
  });
});

describe('cleanup', () => {
  it('removes screenshots older than the retention window only', async () => {
    const dir = await tmpDir();
    const { mkdir, writeFile, utimes } = await import('node:fs/promises');
    const domainDir = path.join(dir, 'example.com');
    await mkdir(domainDir, { recursive: true });

    const now = Date.now();
    const oldFile = path.join(domainDir, 'old.png');
    const newFile = path.join(domainDir, 'new.png');
    await writeFile(oldFile, 'old');
    await writeFile(newFile, 'new');
    await utimes(oldFile, new Date(now - 48 * 3_600_000), new Date(now - 48 * 3_600_000));
    await utimes(newFile, new Date(now), new Date(now));

    const result = await pruneScreenshots({ dir, retentionHours: 24, now });
    expect(result.removedFiles).toBe(1);
    expect(await import('node:fs/promises').then((fs) => fs.readdir(domainDir))).toEqual([
      'new.png',
    ]);
  });

  it('removes every capture format and its thumbnail, and orphaned thumbnails', async () => {
    const dir = await tmpDir();
    const { mkdir, writeFile, utimes, readdir } = await import('node:fs/promises');
    const domainDir = path.join(dir, 'example.com');
    await mkdir(domainDir, { recursive: true });

    const now = Date.now();
    const old = new Date(now - 48 * 3_600_000);
    const expired = ['a.png', 'b.jpg', 'c.jpeg', 'd.webp'];
    for (const name of expired) {
      await writeFile(path.join(domainDir, name), 'shot');
      await utimes(path.join(domainDir, name), old, old);
      // Thumbnails are newer than the capture (generated on first view).
      await writeFile(path.join(domainDir, `${name}.thumb.webp`), 'thumb');
    }
    // A thumbnail whose screenshot no longer exists.
    await writeFile(path.join(domainDir, 'gone.png.thumb.webp'), 'thumb');
    // A recent capture and its thumbnail stay, and so does an unrelated file.
    await writeFile(path.join(domainDir, 'new.webp'), 'shot');
    await writeFile(path.join(domainDir, 'new.webp.thumb.webp'), 'thumb');
    await writeFile(path.join(domainDir, 'notes.txt'), 'keep');

    const result = await pruneScreenshots({ dir, retentionHours: 24, now });

    expect(result.removedFiles).toBe(9);
    expect(result.bytesFreed).toBe(4 * 4 + 5 * 5);
    expect((await readdir(domainDir)).sort()).toEqual([
      'new.webp',
      'new.webp.thumb.webp',
      'notes.txt',
    ]);
  });

  it('deletes emptied domain directories and tolerates a missing root', async () => {
    const dir = await tmpDir();
    const { mkdir, writeFile, utimes } = await import('node:fs/promises');
    const domainDir = path.join(dir, 'gone.com');
    await mkdir(domainDir, { recursive: true });
    const file = path.join(domainDir, 'x.png');
    await writeFile(file, 'x');
    await utimes(file, new Date(0), new Date(0));

    const result = await pruneScreenshots({ dir, retentionHours: 1, now: Date.now() });
    expect(result.removedFiles).toBe(1);
    expect(result.removedDirs).toBe(1);

    await expect(pruneScreenshots({ dir: path.join(dir, 'nope') })).resolves.toEqual({
      removedFiles: 0,
      removedDirs: 0,
      bytesFreed: 0,
    });
  });

  it('keeps everything when retention is disabled (0)', async () => {
    const dir = await tmpDir();
    const { mkdir, writeFile, utimes } = await import('node:fs/promises');
    const domainDir = path.join(dir, 'example.com');
    await mkdir(domainDir, { recursive: true });
    const ancient = path.join(domainDir, 'ancient.png');
    await writeFile(ancient, 'ancient');
    await utimes(ancient, new Date(0), new Date(0));

    expect(loadConfig({ NODE_ENV: 'production' }).screenshotTtlHours).toBe(0);

    await expect(pruneScreenshots({ dir }) as Promise<unknown>).resolves.toEqual({
      removedFiles: 0,
      removedDirs: 0,
      bytesFreed: 0,
    });
    await expect(import('node:fs/promises').then((fs) => fs.readdir(domainDir))).resolves.toEqual([
      'ancient.png',
    ]);
  });
});

describe('http helpers', () => {
  it('adds the standard JSON headers', async () => {
    const response = jsonResponse({ ok: true }, { status: 201 });
    expect(response.status).toBe(201);
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Content-Type')).toBe(JSON_HEADERS['Content-Type']);
    await expect(response.json()).resolves.toEqual({ ok: true });
  });

  it('builds error payloads with a stable code and extra headers', async () => {
    const response = errorResponse({
      status: 429,
      code: 'rate_limited',
      error: 'slow down',
      data: { urls: [] },
      headers: { 'Retry-After': '5' },
    });
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('5');
    await expect(response.json()).resolves.toEqual({
      success: false,
      code: 'rate_limited',
      error: 'slow down',
      data: { urls: [] },
    });
  });
});
