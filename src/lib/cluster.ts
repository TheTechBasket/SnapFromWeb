import type { Browser, BrowserContext, Route } from 'patchright';
import { getBrowser, getUserAgent, isRemoteBrowser, takeScreenshot } from '@/lib/browser';
import { startScreenshotCleanup } from '@/lib/cleanup';
import { getConfig } from '@/lib/config';
import { isUrlAllowed } from '@/lib/url-guard';
import { invalidateGalleryIndex } from '@/lib/gallery-index';
import {
  beginCapture,
  beginShutdown,
  endCapture,
  getInFlightCount,
  waitForIdle,
} from '@/lib/lifecycle';
import { incrementCounter, observeHistogram, setGauge } from '@/lib/metrics';
import {
  DEFAULT_SCREENSHOT_OPTIONS,
  isDefaultOptions,
  screenshotType,
  type ScreenshotOptions,
} from '@/lib/screenshot-options';
import { getCachedScreenshotPath, getScreenshotPath, saveScreenshot } from '@/lib/storage';
import { ensureThumbnail, removeThumbnail } from '@/lib/thumbnails';

export interface ScreenshotResult {
  url: string;
  success: boolean;
  path?: string;
  error?: string;
  cached?: boolean;
}

export interface CaptureRequest {
  options?: ScreenshotOptions;
  /** Ignore the hourly cache and capture again. */
  refresh?: boolean;
}

// One shared browser, a new isolated context per task (the same model as
// puppeteer-cluster's CONCURRENCY_CONTEXT).
let browserPromise: Promise<Browser> | null = null;

function getSharedBrowser(): Promise<Browser> {
  if (!browserPromise) {
    const launching = getBrowser().then((browser) => {
      browser.on('disconnected', () => {
        if (browserPromise === launching) browserPromise = null;
      });
      return browser;
    });
    launching.catch(() => {
      if (browserPromise === launching) browserPromise = null;
    });
    browserPromise = launching;
  }
  return browserPromise;
}

/**
 * Readiness: can this process obtain a browser right now?
 *
 * Checks the real thing rather than a path on disk, because which build is
 * installed is Patchright's business (the container ships the headless shell
 * only, `--only-shell`, so `chromium.executablePath()` does not exist). The
 * result is cached like any capture, so a healthy probe is nearly free after the
 * first one - which also warms the browser.
 */
export async function ensureBrowser(timeoutMs = 5_000): Promise<void> {
  await withTimeout(getSharedBrowser(), timeoutMs);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`browser did not become available within ${timeoutMs}ms`)),
      timeoutMs,
    );
    timer.unref?.();

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

let cleanupStarted = false;
function ensureCleanupStarted(): void {
  if (cleanupStarted) return;
  cleanupStarted = true;
  startScreenshotCleanup();
}

/**
 * Ask for a graceful stop: refuse new work, let running captures finish, then
 * close the browser and exit. Patchright's own SIGTERM handler closes the
 * browser but keeps Node alive, so exiting is ours to do.
 */
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    void (async () => {
      // Stop taking new API work first, so the in-flight set can only shrink.
      beginShutdown();
      const { shutdownTimeoutMs } = getConfig();
      console.log(`[shutdown] ${signal} received, draining (max ${shutdownTimeoutMs}ms)`);
      const idle = await waitForIdle(shutdownTimeoutMs);
      if (!idle) {
        console.warn(
          `[shutdown] ${getInFlightCount()} capture(s) still running after ${shutdownTimeoutMs}ms, exiting anyway`,
        );
      }
      await closeCluster();
      process.exit(0);
    })();
  });
}

// Promise-based concurrency limiter capped at maxConcurrency.
let active = 0;
const waiting: (() => void)[] = [];

async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  const { maxConcurrency } = getConfig();

  if (active >= maxConcurrency) {
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else {
    active++;
  }

  try {
    return await fn();
  } finally {
    const next = waiting.shift();
    if (next)
      next(); // hand the slot to the next task
    else active--;
  }
}

class HttpError extends Error {}

/** Ad/analytics hosts aborted when `blockAds` is set. Kept short on purpose. */
const AD_HOST_SUFFIXES = [
  'doubleclick.net',
  'googlesyndication.com',
  'googleadservices.com',
  'google-analytics.com',
  'analytics.google.com',
  'googletagmanager.com',
  'adservice.google.com',
  'facebook.net',
  'connect.facebook.net',
  'hotjar.com',
  'segment.io',
  'segment.com',
  'mixpanel.com',
  'amplitude.com',
  'sentry.io',
  'criteo.com',
  'taboola.com',
  'outbrain.com',
  'scorecardresearch.com',
  'quantserve.com',
];

const BLOCKED_RESOURCE_TYPES = new Set(['image', 'media', 'font']);

function isAdHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return AD_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

/** Abort requests according to `blockMedia` / `blockAds`. */
const PASS_THROUGH_PROTOCOLS = new Set(['data:', 'blob:', 'about:']);

/** Guard one browser request URL. Inline schemes never reach the network. */
export async function isRequestAllowed(rawUrl: string): Promise<boolean> {
  let protocol: string;
  try {
    protocol = new URL(rawUrl).protocol;
  } catch {
    return false;
  }
  if (PASS_THROUGH_PROTOCOLS.has(protocol)) return true;
  const { allowPrivateHosts } = getConfig();
  const wsAsHttp = rawUrl.replace(/^ws(s?):/i, 'http$1:');
  return isUrlAllowed(wsAsHttp, { allowPrivateHosts });
}

function requestBlocker(options: ScreenshotOptions) {
  return async (route: Route): Promise<void> => {
    const request = route.request();

    // Every request the page makes (redirects, iframes, subresources, fetch) passes
    // the same SSRF guard as the submitted URL, not only the first navigation.
    if (!(await isRequestAllowed(request.url()))) {
      await route.abort('blockedbyclient').catch(() => {});
      return;
    }

    if (options.blockAds && isAdHost(new URL(request.url()).hostname)) {
      await route.abort('blockedbyclient').catch(() => {});
      return;
    }

    if (options.blockMedia && BLOCKED_RESOURCE_TYPES.has(request.resourceType())) {
      await route.abort('blockedbyclient').catch(() => {});
      return;
    }

    await route.continue().catch(() => {});
  };
}

/**
 * Load the page in a fresh context and save the screenshot to outputPath.
 */
async function capture(url: string, outputPath: string, options: ScreenshotOptions): Promise<void> {
  const { headless, pageLoadTimeout } = getConfig();
  const browser = await getSharedBrowser();
  const context: BrowserContext = await browser.newContext({
    viewport: { width: options.width, height: options.height },
    deviceScaleFactor: options.deviceScaleFactor,
    colorScheme: options.darkMode ? 'dark' : 'light',
    // Service workers fetch outside context.route, so they would skip the guard.
    serviceWorkers: 'block',
    userAgent: headless ? getUserAgent(browser) : undefined,
  });

  try {
    await context.route('**/*', requestBlocker(options));
    await context.routeWebSocket(/.*/, async (ws) => {
      if (await isRequestAllowed(ws.url())) ws.connectToServer();
      else await ws.close().catch(() => {});
    });

    const page = await context.newPage();
    const timeout = options.timeout ?? pageLoadTimeout;
    const response = await page.goto(url, { waitUntil: options.waitUntil, timeout });

    // Check for HTTP errors - don't screenshot error pages
    const status = response?.status() ?? 0;
    if (status >= 400) {
      throw new HttpError(`HTTP ${status}: Server returned error status`);
    }

    if (options.waitUntil !== 'networkidle') {
      // Playwright has no networkidle2; wait for load and network idle, but don't
      // fail on sites that never settle (analytics, polling, slow ads)
      await page
        .waitForLoadState('networkidle', { timeout: Math.min(10_000, timeout || 10_000) })
        .catch(() => {});
    }

    if (options.waitForSelector) {
      await page.waitForSelector(options.waitForSelector, { timeout, state: 'attached' });
    }

    // Extra wait for any lazy-loaded content or animations to settle
    await page.waitForTimeout(options.delayMs ?? 500);

    const screenshot = await takeScreenshot(page, {
      type: screenshotType(options.format),
      quality: options.quality ?? undefined,
      fullPage: options.fullPage,
    });
    await saveScreenshot(screenshot, outputPath);
  } finally {
    await context.close().catch(() => {});
  }
}

/**
 * Screenshot task function - processes a single URL
 */
async function screenshotTask(
  url: string,
  request: CaptureRequest = {},
): Promise<ScreenshotResult> {
  const options = request.options ?? DEFAULT_SCREENSHOT_OPTIONS;
  const started = performance.now();

  beginCapture();
  setGauge('snapfromweb_captures_in_flight', 'Captures currently running', getInFlightCount());

  try {
    // Only default renders are cacheable: an options-bearing request must
    // render again, otherwise a webp request could be served a cached png.
    if (!request.refresh && isDefaultOptions(options)) {
      const cachedPath = await getCachedScreenshotPath(url);
      if (cachedPath) {
        // Older screenshots predate thumbnails; fill one in on the way through.
        await ensureThumbnail(cachedPath);
        incrementCounter('snapfromweb_captures_total', 'Captures by result', { result: 'cached' });
        return { url, success: true, path: cachedPath, cached: true };
      }
    }

    const outputPath = getScreenshotPath(url, new Date(), options.format);
    const { retryLimit } = getConfig();

    for (let attempt = 0; ; attempt++) {
      try {
        await withSlot(() => capture(url, outputPath, options));
        break;
      } catch (error) {
        // HTTP error pages won't change on retry
        if (error instanceof HttpError || attempt >= retryLimit) throw error;
        console.error(
          `Retrying ${url} (${attempt + 1}/${retryLimit}):`,
          error instanceof Error ? error.message : error,
        );
      }
    }

    // A forced or re-rendered capture invalidates the previous thumbnail.
    await removeThumbnail(outputPath);
    await ensureThumbnail(outputPath);

    invalidateGalleryIndex();
    incrementCounter('snapfromweb_captures_total', 'Captures by result', { result: 'success' });
    return { url, success: true, path: outputPath };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error(`Failed to screenshot ${url}:`, message);
    incrementCounter('snapfromweb_captures_total', 'Captures by result', { result: 'failure' });
    return { url, success: false, error: message };
  } finally {
    endCapture();
    setGauge('snapfromweb_captures_in_flight', 'Captures currently running', getInFlightCount());
    observeHistogram(
      'snapfromweb_capture_duration_seconds',
      'Wall time per URL capture in seconds',
      (performance.now() - started) / 1000,
    );
  }
}

/**
 * Take screenshots of one or more URLs.
 * Uses the shared browser - it stays open between requests.
 */
export async function takeScreenshots(
  urls: string[],
  request: CaptureRequest = {},
): Promise<ScreenshotResult[]> {
  ensureCleanupStarted();
  return Promise.all(urls.map((url) => screenshotTask(url, request)));
}

/**
 * Take a screenshot of a single URL.
 */
export async function takeScreenshotOfUrl(
  url: string,
  request: CaptureRequest = {},
): Promise<ScreenshotResult> {
  ensureCleanupStarted();
  return screenshotTask(url, request);
}

/**
 * Close the shared browser.
 * Call this during graceful shutdown.
 *
 * In sidecar mode the browser is owned by the host and shared with other
 * replicas, so closing it would take everyone down: drop the reference instead
 * and let the process exit.
 */
export async function closeCluster(): Promise<void> {
  const browser = await (browserPromise ?? Promise.resolve(null)).catch(() => null);
  browserPromise = null;

  if (isRemoteBrowser()) return;

  await browser?.close();
}
