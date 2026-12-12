import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const browserMocks = vi.hoisted(() => ({
  launch: vi.fn(),
  connect: vi.fn(),
}));

vi.mock('patchright', () => ({ chromium: browserMocks }));

import { closeCluster } from '@/lib/cluster';
import { resetConfigCache } from '@/lib/config';
import {
  beginCapture,
  beginShutdown,
  endCapture,
  getInFlightCount,
  isShuttingDown,
  resetLifecycle,
  waitForIdle,
} from '@/lib/lifecycle';
import { incrementCounter, resetMetrics } from '@/lib/metrics';
import { ensureThumbnail, isThumbnailEnabled, resetThumbnailQueue } from '@/lib/thumbnails';
import { resetStartupTasks } from '@/lib/startup';
import { GET as health } from '@/pages/api/health';
import { GET as metrics } from '@/pages/api/metrics';
import { GET as ready } from '@/pages/api/ready';
import { GET as imageRoute } from '@/pages/i/[...path]';

const tmpDirs: string[] = [];

async function tmpDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'snapfromweb-ops-'));
  tmpDirs.push(dir);
  return dir;
}

function useEnv(env: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfigCache();
}

/** A tiny but real PNG, so sharp has something to decode. */
async function pngBuffer(width = 1200, height = 800): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: '#3366cc' } })
    .png()
    .toBuffer();
}

beforeEach(async () => {
  // A fresh fake browser per test: the cluster caches the shared one.
  await closeCluster();
  const fake = { on: vi.fn(), close: vi.fn(async () => {}) };
  browserMocks.launch.mockReset().mockResolvedValue(fake);
  browserMocks.connect.mockReset().mockResolvedValue(fake);
  resetLifecycle();
  resetMetrics();
  resetThumbnailQueue();
  resetStartupTasks();
  useEnv({
    NODE_ENV: 'production',
    SCREENSHOTS_DIR: undefined,
    METRICS_ENABLED: undefined,
    METRICS_TOKEN: undefined,
    BROWSER_WS_ENDPOINT: undefined,
    THUMBNAIL_WIDTH: undefined,
    LOG_CONFIG: undefined,
  });
});

afterEach(async () => {
  await closeCluster();
  resetLifecycle();
  await Promise.all(tmpDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('lifecycle', () => {
  it('tracks in-flight captures', () => {
    expect(getInFlightCount()).toBe(0);
    beginCapture();
    beginCapture();
    expect(getInFlightCount()).toBe(2);
    endCapture();
    expect(getInFlightCount()).toBe(1);
    endCapture();
    expect(getInFlightCount()).toBe(0);
    // Never goes negative.
    endCapture();
    expect(getInFlightCount()).toBe(0);
  });

  it('resolves waitForIdle as soon as the last capture ends', async () => {
    beginCapture();
    const waiting = waitForIdle(5_000);
    beginShutdown();
    expect(isShuttingDown()).toBe(true);

    endCapture();
    await expect(waiting).resolves.toBe(true);
  });

  it('returns false when the timeout expires with work still running', async () => {
    beginCapture();
    await expect(waitForIdle(10)).resolves.toBe(false);
    endCapture();
  });

  it('is idle immediately when nothing is running', async () => {
    await expect(waitForIdle(1_000)).resolves.toBe(true);
  });
});

describe('thumbnails', () => {
  it('writes a bounded WebP next to the screenshot', async () => {
    const dir = await tmpDir();
    useEnv({ THUMBNAIL_WIDTH: '480', THUMBNAIL_QUALITY: '70' });
    const source = path.join(dir, 'shot.png');
    await writeFile(source, await pngBuffer(1920, 1080));

    const thumbPath = await ensureThumbnail(source);

    expect(thumbPath).toBe(`${source}.thumb.webp`);
    const thumb = await sharp(thumbPath!).metadata();
    expect(thumb.format).toBe('webp');
    expect(thumb.width).toBe(480);
    expect(isThumbnailEnabled()).toBe(true);
  });

  it('is disabled with THUMBNAIL_WIDTH=0', async () => {
    const dir = await tmpDir();
    useEnv({ THUMBNAIL_WIDTH: '0' });
    const source = path.join(dir, 'shot.png');
    await writeFile(source, await pngBuffer());

    expect(isThumbnailEnabled()).toBe(false);
    await expect(ensureThumbnail(source)).resolves.toBeNull();
  });

  it('returns null instead of throwing on an unreadable file', async () => {
    const dir = await tmpDir();
    useEnv({ THUMBNAIL_WIDTH: '480' });
    const source = path.join(dir, 'broken.png');
    await writeFile(source, 'not an image');

    await expect(ensureThumbnail(source)).resolves.toBeNull();
  });

  it('collapses concurrent requests for the same file', async () => {
    const dir = await tmpDir();
    useEnv({ THUMBNAIL_WIDTH: '480' });
    const source = path.join(dir, 'shot.png');
    await writeFile(source, await pngBuffer());

    const [first, second] = await Promise.all([ensureThumbnail(source), ensureThumbnail(source)]);
    expect(first).toBe(second);
  });
});

describe('startup tasks', () => {
  it('logs the effective configuration once, without secrets', async () => {
    const { ensureStartupTasks } = await import('@/lib/startup');
    useEnv({ BROWSER_WS_ENDPOINT: 'ws://browser:3000/supersecret', LOG_CONFIG: 'true' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    ensureStartupTasks();
    ensureStartupTasks();

    const configLogs = log.mock.calls.filter((call) => String(call[0]).includes('[config]'));
    expect(configLogs).toHaveLength(1);
    const line = String(configLogs[0][1]);
    expect(line).toContain('thumbnail');
    expect(line).not.toContain('supersecret');
  });

  it('stays quiet when LOG_CONFIG is off', async () => {
    const { ensureStartupTasks } = await import('@/lib/startup');
    useEnv({ LOG_CONFIG: 'false' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    ensureStartupTasks();

    expect(log.mock.calls.filter((call) => String(call[0]).includes('[config]'))).toHaveLength(0);
  });
});

describe('ops endpoints', () => {
  it('reports liveness without touching the browser', async () => {
    const response = await health({} as never);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      data: { status: 'ok', maxConcurrency: expect.any(Number), uptime: expect.any(Number) },
    });
  });

  it('reports readiness once a browser and the storage are available', async () => {
    useEnv({ SCREENSHOTS_DIR: await tmpDir() });
    const response = await ready({} as never);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      data: { status: 'ready', browser: 'ok', storage: 'ok', mode: 'in-process' },
    });
    expect(browserMocks.launch).toHaveBeenCalled();
  });

  it('reports not-ready when the browser cannot be obtained', async () => {
    useEnv({ SCREENSHOTS_DIR: await tmpDir() });
    browserMocks.launch.mockRejectedValue(
      new Error("Executable doesn't exist at /ms-playwright/x"),
    );

    const response = await ready({} as never);
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.data.status).toBe('not-ready');
    // getBrowser() turns the raw "executable doesn't exist" error into advice.
    expect(body.data.browser).toBe('browser unavailable'); // never the raw error (leaks the ws endpoint)
  });

  it('uses the sidecar when BROWSER_WS_ENDPOINT is set', async () => {
    useEnv({ SCREENSHOTS_DIR: await tmpDir(), BROWSER_WS_ENDPOINT: 'ws://browser:3000/secret' });

    const response = await ready({} as never);
    const body = await response.json();

    expect(body.data.mode).toBe('sidecar');
    expect(browserMocks.connect).toHaveBeenCalledWith(
      'ws://browser:3000/secret',
      expect.anything(),
    );
    expect(browserMocks.launch).not.toHaveBeenCalled();
  });

  it('answers 503 once shutdown has started', async () => {
    useEnv({ SCREENSHOTS_DIR: await tmpDir() });
    beginShutdown();
    const response = await ready({} as never);
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ data: { status: 'not-ready' } });
  });

  it('keeps metrics off unless enabled or given a token', async () => {
    const response = await metrics({
      request: new Request('https://shots.test/api/metrics/'),
    } as never);
    expect(response.status).toBe(404);
  });

  it('exposes Prometheus metrics', async () => {
    useEnv({ METRICS_ENABLED: 'true' });
    incrementCounter('snapfromweb_http_requests_total', 'HTTP responses by route and status', {
      route: '/',
      method: 'GET',
      status: '200',
    });

    const response = await metrics({
      request: new Request('https://shots.test/api/metrics/'),
    } as never);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('text/plain');
    expect(await response.text()).toContain(
      'snapfromweb_http_requests_total{method="GET",route="/",status="200"} 1',
    );
  });

  it('hides metrics when disabled and requires the token when set', async () => {
    useEnv({ METRICS_ENABLED: 'false' });
    expect(
      (await metrics({ request: new Request('https://shots.test/api/metrics/') } as never)).status,
    ).toBe(404);

    useEnv({ METRICS_ENABLED: undefined, METRICS_TOKEN: 's3cret' });
    const unauthorized = await metrics({
      request: new Request('https://shots.test/api/metrics/'),
    } as never);
    expect(unauthorized.status).toBe(401);

    for (const authorization of ['Bearer wrong', 'Bearer s3cret-and-more', 's3cret', 'Bearer ']) {
      const rejected = await metrics({
        request: new Request('https://shots.test/api/metrics/', { headers: { authorization } }),
      } as never);
      expect(rejected.status).toBe(401);
    }

    const authorized = await metrics({
      request: new Request('https://shots.test/api/metrics/', {
        headers: { authorization: 'Bearer s3cret' },
      }),
    } as never);
    expect(authorized.status).toBe(200);
  });
});

describe('screenshot file route', () => {
  /**
   * Requests reach the route with the file extension in the URL, no trailing
   * slash (that is what the API and gallery hand out) - the shape Astro only
   * matches for endpoints whose path has a file extension.
   */
  async function serve(pathname: string) {
    const request = new Request(`https://shots.test/i/${pathname}`);
    return imageRoute({ request, url: new URL(request.url) } as never);
  }

  it('serves a png with the right content type', async () => {
    const dir = await tmpDir();
    useEnv({ SCREENSHOTS_DIR: dir });
    await writeFile(path.join(dir, `${'a'.repeat(12)}-20260101-00.png`), await pngBuffer(40, 30));

    const response = await serve(`${'a'.repeat(12)}-20260101-00.png`);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('image/png');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=3600');
  });

  it('serves every capture format', async () => {
    const dir = await tmpDir();
    useEnv({ SCREENSHOTS_DIR: dir });
    for (const [extension, type] of [
      ['png', 'image/png'],
      ['jpg', 'image/jpeg'],
      ['webp', 'image/webp'],
    ] as const) {
      await writeFile(path.join(dir, `cafe${'c'.repeat(8)}-20260101-00.${extension}`), 'bytes');
      const response = await serve(`cafe${'c'.repeat(8)}-20260101-00.${extension}`);
      expect(response.headers.get('Content-Type')).toBe(type);
      expect(response.status).toBe(200);
    }
  });

  it('serves a URL-encoded domain', async () => {
    const dir = await tmpDir();
    useEnv({ SCREENSHOTS_DIR: dir });
    await mkdir(path.join(dir, 'localhost:8080'), { recursive: true });
    await writeFile(path.join(dir, 'localhost:8080', 'shot.png'), 'bytes');

    const response = await serve(`${encodeURIComponent('localhost:8080')}/shot.png`);
    expect(response.status).toBe(200);
  });

  it('exposes the same handler from the per-extension routes', async () => {
    // `/i/<domain>/<file>.<ext>` is what the API hands out, and those requests
    // only match the routes whose own path carries the extension.
    const routes = await Promise.all([
      import('@/pages/i/[...path].png'),
      import('@/pages/i/[...path].jpg'),
      import('@/pages/i/[...path].webp'),
    ]);

    for (const route of routes) {
      expect(typeof route.GET).toBe('function');
    }
  });

  it('generates a missing thumbnail on demand', async () => {
    const dir = await tmpDir();
    useEnv({ SCREENSHOTS_DIR: dir, THUMBNAIL_WIDTH: '480' });
    const name = `${'b'.repeat(12)}-20260101-00.png`;
    await writeFile(path.join(dir, name), await pngBuffer(1600, 900));

    const response = await serve(`${name}.thumb.webp`);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('image/webp');
  });

  it('does not escape the screenshots directory', async () => {
    const dir = await tmpDir();
    useEnv({ SCREENSHOTS_DIR: dir });
    await writeFile(path.join(path.dirname(dir), 'escape.png'), await pngBuffer(10, 10));

    // Percent-encoded so the URL parser cannot normalise it away.
    const response = await serve('%2E%2E%2Fescape.png');
    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe('Not found');
  });

  it('returns 404 for a missing file or a disabled thumbnail', async () => {
    const dir = await tmpDir();
    useEnv({ SCREENSHOTS_DIR: dir });
    expect((await serve('nope.png')).status).toBe(404);

    useEnv({ SCREENSHOTS_DIR: dir, THUMBNAIL_WIDTH: '0' });
    expect((await serve('a.png.thumb.webp')).status).toBe(404);
  });
});
