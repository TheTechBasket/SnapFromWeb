import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closeCluster,
  isRequestAllowed,
  takeScreenshotOfUrl,
  takeScreenshots,
} from '@/lib/cluster';
import { resetConfigCache } from '@/lib/config';
import { resetGalleryIndex } from '@/lib/gallery-index';
import { resetLifecycle } from '@/lib/lifecycle';
import {
  CAPTURE_DURATION_BUCKETS,
  incrementCounter,
  observeHistogram,
  renderMetrics,
  resetMetrics,
  setGauge,
} from '@/lib/metrics';
import { parseScreenshotOptions } from '@/lib/screenshot-options';

/**
 * The capture pipeline, exercised against a fake browser: this is where the
 * request options (format, viewport, wait strategies, request blocking) turn
 * into Playwright calls, so it is worth pinning down without a real Chromium.
 */

const mocks = vi.hoisted(() => ({
  launch: vi.fn(),
  connect: vi.fn(),
  saveScreenshot: vi.fn(),
  getCachedScreenshotPath: vi.fn(),
  ensureThumbnail: vi.fn(),
  removeThumbnail: vi.fn(),
}));

vi.mock('patchright', () => ({ chromium: { launch: mocks.launch, connect: mocks.connect } }));

vi.mock('@/lib/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/storage')>();
  return {
    ...actual,
    saveScreenshot: mocks.saveScreenshot,
    getCachedScreenshotPath: mocks.getCachedScreenshotPath,
  };
});

vi.mock('@/lib/thumbnails', () => ({
  ensureThumbnail: mocks.ensureThumbnail,
  removeThumbnail: mocks.removeThumbnail,
  isThumbnailEnabled: () => true,
  resetThumbnailQueue: () => {},
}));

interface FakePage {
  goto: ReturnType<typeof vi.fn>;
  waitForLoadState: ReturnType<typeof vi.fn>;
  waitForSelector: ReturnType<typeof vi.fn>;
  waitForTimeout: ReturnType<typeof vi.fn>;
  screenshot: ReturnType<typeof vi.fn>;
}

let page: FakePage;
let context: {
  newPage: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  route: ReturnType<typeof vi.fn>;
  routeWebSocket: ReturnType<typeof vi.fn>;
};
let browser: {
  newContext: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  version: () => string;
};

function buildBrowser(status = 200) {
  page = {
    goto: vi.fn(async () => ({ status: () => status })),
    waitForLoadState: vi.fn(async () => {}),
    waitForSelector: vi.fn(async () => {}),
    waitForTimeout: vi.fn(async () => {}),
    screenshot: vi.fn(async () => Buffer.from('fake-image')),
  };
  context = {
    newPage: vi.fn(async () => page),
    close: vi.fn(async () => {}),
    route: vi.fn(async () => {}),
    routeWebSocket: vi.fn(async () => {}),
  };
  browser = {
    newContext: vi.fn(async () => context),
    on: vi.fn(),
    close: vi.fn(async () => {}),
    version: () => '131.0.0.0',
  };
  return browser;
}

function useEnv(env: Record<string, string | undefined> = {}) {
  for (const [key, value] of Object.entries({
    NODE_ENV: 'production',
    SITE_URL: 'https://shots.test',
    MAX_CONCURRENCY: '5',
    RETRY_LIMIT: '0',
    BROWSER_WS_ENDPOINT: undefined,
    THUMBNAIL_WIDTH: undefined,
    ALLOW_PRIVATE_HOSTS: 'true',
    SCREENSHOTS_DIR: '/tmp/snapfromweb-capture-tests',
    ...env,
  })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfigCache();
}

beforeEach(async () => {
  // Each test starts from a fresh process-level browser.
  await closeCluster();
  resetMetrics();
  resetLifecycle();
  resetGalleryIndex();
  mocks.launch.mockReset().mockResolvedValue(buildBrowser());
  mocks.saveScreenshot.mockReset().mockResolvedValue(true);
  mocks.getCachedScreenshotPath.mockReset().mockResolvedValue(null);
  mocks.ensureThumbnail.mockReset().mockResolvedValue(null);
  mocks.removeThumbnail.mockReset().mockResolvedValue(undefined);
  useEnv();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('capture', () => {
  it('captures with the request options applied', async () => {
    const { options } = parseScreenshotOptions({
      format: 'webp',
      quality: 60,
      fullPage: true,
      width: 1280,
      height: 720,
      deviceScaleFactor: 2,
      darkMode: true,
      waitUntil: 'load',
      waitForSelector: '#app',
      delayMs: 900,
      timeout: 5000,
      blockMedia: true,
    });

    const result = await takeScreenshotOfUrl('https://example.com/', { options, refresh: true });

    expect(result.success).toBe(true);
    expect(context.newPage).toHaveBeenCalled();
    expect(browser.newContext).toHaveBeenCalledWith(
      expect.objectContaining({
        viewport: { width: 1280, height: 720 },
        deviceScaleFactor: 2,
        colorScheme: 'dark',
      }),
    );
    expect(context.route).toHaveBeenCalledWith('**/*', expect.any(Function));
    expect(page.goto).toHaveBeenCalledWith('https://example.com/', {
      waitUntil: 'load',
      timeout: 5000,
    });
    expect(page.waitForSelector).toHaveBeenCalledWith('#app', { timeout: 5000, state: 'attached' });
    expect(page.waitForTimeout).toHaveBeenCalledWith(900);
    expect(page.screenshot).toHaveBeenCalledWith({ type: 'webp', quality: 60, fullPage: true });
    // The file is written with the extension of the requested format.
    expect(mocks.saveScreenshot).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringMatching(/\.webp$/),
    );
    expect(context.close).toHaveBeenCalled();
  });

  it('uses the default settle wait and page timeout when nothing is asked for', async () => {
    await takeScreenshotOfUrl('https://example.com/', { refresh: true });

    expect(page.goto).toHaveBeenCalledWith('https://example.com/', {
      waitUntil: 'domcontentloaded',
      timeout: 30_000,
    });
    expect(page.waitForTimeout).toHaveBeenCalledWith(500);
    expect(page.waitForLoadState).toHaveBeenCalledWith('networkidle', expect.any(Object));
    expect(page.screenshot).toHaveBeenCalledWith({
      type: 'png',
      quality: undefined,
      fullPage: false,
    });
    expect(context.route).toHaveBeenCalledTimes(1); // SSRF guard only
  });

  it('serves a cached screenshot without launching a context', async () => {
    mocks.getCachedScreenshotPath.mockResolvedValue('/tmp/cache/shot.png');

    const result = await takeScreenshotOfUrl('https://example.com/');

    expect(result).toMatchObject({ success: true, cached: true, path: '/tmp/cache/shot.png' });
    expect(browser.newContext).not.toHaveBeenCalled();
    // A cached file still gets a thumbnail if it never had one.
    expect(mocks.ensureThumbnail).toHaveBeenCalledWith('/tmp/cache/shot.png');
    expect(renderMetrics()).toContain('snapfromweb_captures_total{result="cached"} 1');
  });

  it('never uses the cache for an options-bearing request', async () => {
    mocks.getCachedScreenshotPath.mockResolvedValue('/tmp/cache/shot.png');

    const { options } = parseScreenshotOptions({ format: 'jpeg' });

    const result = await takeScreenshotOfUrl('https://example.com/', { options });

    expect(result.cached).toBeUndefined();
    expect(mocks.getCachedScreenshotPath).not.toHaveBeenCalled();
  });

  it('turns an HTTP error page into a failure without retrying', async () => {
    mocks.launch.mockResolvedValue(buildBrowser(503));

    const result = await takeScreenshotOfUrl('https://example.com/', { refresh: true });

    expect(result.success).toBe(false);
    expect(result.error).toContain('HTTP 503');
    expect(mocks.saveScreenshot).not.toHaveBeenCalled();
    expect(context.close).toHaveBeenCalled();
  });

  it('retries a launch-level failure up to RETRY_LIMIT', async () => {
    useEnv({ RETRY_LIMIT: '2' });

    // Fail the first two page loads, succeed on the third.
    let attempts = 0;
    context.newPage.mockImplementation(async () => {
      attempts += 1;
      if (attempts < 3) throw new Error('net::ERR_CONNECTION_RESET');
      return page;
    });

    const result = await takeScreenshotOfUrl('https://example.com/', { refresh: true });

    expect(attempts).toBe(3);
    expect(result.success).toBe(true);
  });

  it('records metrics for successes, failures and durations', async () => {
    mocks.launch.mockResolvedValueOnce(buildBrowser(200));

    await takeScreenshots(['https://a.com/', 'https://b.com/'], { refresh: true });

    const metrics = renderMetrics();
    expect(metrics).toContain('snapfromweb_captures_total{result="success"} 2');
    expect(metrics).toContain('# TYPE snapfromweb_capture_duration_seconds histogram');
    expect(metrics).toContain('snapfromweb_capture_duration_seconds_count 2');
    expect(metrics).toContain('snapfromweb_captures_in_flight 0');
  });

  it('closes a locally launched browser but leaves a shared one alone', async () => {
    // Local mode: the process owns the browser, so shutdown closes it.
    await takeScreenshotOfUrl('https://a.com/', { refresh: true });
    await closeCluster();
    expect(browser.close).toHaveBeenCalledTimes(1);

    // Sidecar mode: the browser is shared, so it must survive this replica.
    useEnv({ BROWSER_WS_ENDPOINT: 'ws://browser:3000/secret' });
    mocks.connect.mockResolvedValue(browser);
    await takeScreenshots(['https://a.com/'], { refresh: true });
    await closeCluster();
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(mocks.connect).toHaveBeenCalledWith('ws://browser:3000/secret', expect.anything());
  });
});

describe('request blocking', () => {
  it('aborts media, fonts and known ad hosts when asked', async () => {
    const { options } = parseScreenshotOptions({ blockMedia: true, blockAds: true });

    await takeScreenshotOfUrl('https://example.com/', { options });

    const handler = context.route.mock.calls[0][1] as (route: unknown) => Promise<void>;

    const makeRoute = (url: string, resourceType: string) => ({
      request: () => ({ url: () => url, resourceType: () => resourceType }),
      abort: vi.fn(async () => {}),
      continue: vi.fn(async () => {}),
    });

    const image = makeRoute('https://example.com/hero.png', 'image');
    await handler(image);
    expect(image.abort).toHaveBeenCalledWith('blockedbyclient');
    expect(image.continue).not.toHaveBeenCalled();

    const font = makeRoute('https://example.com/font.woff2', 'font');
    await handler(font);
    expect(font.abort).toHaveBeenCalled();

    const analytics = makeRoute('https://www.google-analytics.com/collect', 'script');
    await handler(analytics);
    expect(analytics.abort).toHaveBeenCalled();

    const document = makeRoute('https://example.com/', 'document');
    await handler(document);
    expect(document.continue).toHaveBeenCalled();
    expect(document.abort).not.toHaveBeenCalled();
  });

  it('lets non-ad scripts through when only media is blocked', async () => {
    const { options } = parseScreenshotOptions({ blockMedia: true });

    await takeScreenshotOfUrl('https://example.com/', { options });
    const handler = context.route.mock.calls[0][1] as (route: unknown) => Promise<void>;

    const script = {
      request: () => ({
        url: () => 'https://www.google-analytics.com/collect',
        resourceType: () => 'script',
      }),
      abort: vi.fn(async () => {}),
      continue: vi.fn(async () => {}),
    };

    await handler(script);
    expect(script.continue).toHaveBeenCalled();
  });
});

describe('SSRF guard on page requests', () => {
  it('blocks private targets reached by redirects, frames and WebSockets', async () => {
    useEnv({ ALLOW_PRIVATE_HOSTS: 'false' });
    expect(await isRequestAllowed('http://169.254.169.254/latest/meta-data/')).toBe(false);
    expect(await isRequestAllowed('http://127.0.0.1:4321/api/metrics/')).toBe(false);
    expect(await isRequestAllowed('ws://127.0.0.1:3000/snapfromweb')).toBe(false);
    expect(await isRequestAllowed('file:///etc/passwd')).toBe(false);
    expect(await isRequestAllowed('https://93.184.216.34/')).toBe(true);
    expect(await isRequestAllowed('data:image/png;base64,AAAA')).toBe(true);
  });

  it('installs the guard even with no blocking options', async () => {
    await takeScreenshotOfUrl('https://example.com/', {});
    expect(context.route).toHaveBeenCalled();
    expect(context.routeWebSocket).toHaveBeenCalled();
  });
});

describe('metrics registry', () => {
  it('renders counters, gauges and histograms in the text format', () => {
    incrementCounter('snapfromweb_test_total', 'A counter', { result: 'ok' }, 2);
    setGauge('snapfromweb_test_gauge', 'A gauge', 3);
    observeHistogram('snapfromweb_test_histogram', 'A histogram', 0.9);
    observeHistogram('snapfromweb_test_histogram', 'A histogram', 90);

    const output = renderMetrics();
    expect(output).toContain('# HELP snapfromweb_test_total A counter');
    expect(output).toContain('# TYPE snapfromweb_test_total counter');
    expect(output).toContain('snapfromweb_test_total{result="ok"} 2');
    expect(output).toContain('snapfromweb_test_gauge 3');
    expect(output).toContain(
      `snapfromweb_test_histogram_bucket{le="${CAPTURE_DURATION_BUCKETS[3]}"} 1`,
    );
    expect(output).toContain('snapfromweb_test_histogram_bucket{le="+Inf"} 2');
    expect(output).toContain('snapfromweb_test_histogram_count 2');
    expect(output.endsWith('\n')).toBe(true);
  });

  it('escapes label values', () => {
    incrementCounter('snapfromweb_escape_total', 'Escaping', { value: 'a"b\\c\nd' });
    expect(renderMetrics()).toContain('snapfromweb_escape_total{value="a\\"b\\\\c\\nd"} 1');
  });
});
