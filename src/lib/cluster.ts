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
  /** Safe to show to API clients: never raw browser or network error text. */
  error?: string;
  /** Why it failed: the capture itself, or no capacity to attempt it. */
  code?: 'capture_failed' | 'service_unavailable';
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

/** No capacity: the wait queue is full, or the wait for a slot took too long. */
export class BusyError extends Error {}

// Promise-based concurrency limiter capped at maxConcurrency. The queue behind
// it is bounded in length and in time, so a burst cannot pile up work (and
// memory) without limit.
let active = 0;
const waiting: (() => void)[] = [];

async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  const { maxConcurrency, maxQueueSize, queueTimeoutMs } = getConfig();

  if (active >= maxConcurrency) {
    if (waiting.length >= maxQueueSize) throw new BusyError('capture queue is full');

    await new Promise<void>((resolve, reject) => {
      const grant = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const index = waiting.indexOf(grant);
        // Not in the queue any more: the slot was handed over just now.
        if (index === -1) return;
        waiting.splice(index, 1);
        reject(new BusyError(`no free capture slot within ${queueTimeoutMs}ms`));
      }, queueTimeoutMs);
      timer.unref?.();
      waiting.push(grant);
    });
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

/** Only useful in tests. */
export function resetCaptureQueue(): void {
  active = 0;
  waiting.length = 0;
}

class HttpError extends Error {}

/** The capture ran out of time. Trying again would hold a slot just as long. */
class CaptureTimeoutError extends Error {}

function isTimeout(error: unknown): boolean {
  return (
    error instanceof CaptureTimeoutError ||
    (error instanceof Error && (error.name === 'TimeoutError' || /\bTimeout\b/.test(error.message)))
  );
}

/**
 * What the API client is told. Browser and network error text names internal
 * hosts, ports and file paths, so it goes to the log only.
 */
function publicFailure(error: unknown): Pick<ScreenshotResult, 'error' | 'code'> {
  if (error instanceof BusyError) {
    return { error: 'Server is busy, try again later', code: 'service_unavailable' };
  }
  // Our own text: just the upstream status code.
  if (error instanceof HttpError) return { error: error.message, code: 'capture_failed' };
  if (isTimeout(error)) {
    return { error: 'Timed out while loading the page', code: 'capture_failed' };
  }
  return { error: 'Failed to capture screenshot', code: 'capture_failed' };
}

/** Slack on top of the navigation timeout for the settle wait and encoding. */
const CAPTURE_OVERHEAD_MS = 30_000;
/** Deadline base when the navigation timeout is disabled (`0`). */
const FALLBACK_NAVIGATION_MS = 120_000;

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
  const { headless, pageLoadTimeout, maxFullPageHeight } = getConfig();
  const timeout = options.timeout ?? pageLoadTimeout;
  const browser = await getSharedBrowser();
  const context: BrowserContext = await browser.newContext({
    viewport: { width: options.width, height: options.height },
    deviceScaleFactor: options.deviceScaleFactor,
    colorScheme: options.darkMode ? 'dark' : 'light',
    // Service workers fetch outside context.route, so they would skip the guard.
    serviceWorkers: 'block',
    userAgent: headless ? getUserAgent(browser) : undefined,
  });

  const render = async (): Promise<void> => {
    await context.route('**/*', requestBlocker(options));
    await context.routeWebSocket(/.*/, async (ws) => {
      if (await isRequestAllowed(ws.url())) ws.connectToServer();
      else await ws.close().catch(() => {});
    });

    const page = await context.newPage();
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

    // A page can be made arbitrarily tall, and the image is held in memory in
    // the browser and here: cut a full-page capture off at the height cap.
    let clip: { x: number; y: number; width: number; height: number } | undefined;
    if (options.fullPage) {
      const maxCssHeight = Math.max(1, Math.floor(maxFullPageHeight / options.deviceScaleFactor));
      const pageHeight = await page.evaluate(() =>
        Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0),
      );
      if (Number(pageHeight) > maxCssHeight) {
        clip = { x: 0, y: 0, width: options.width, height: maxCssHeight };
      }
    }

    const screenshot = await takeScreenshot(page, {
      type: screenshotType(options.format),
      quality: options.quality ?? undefined,
      fullPage: options.fullPage,
      clip,
    });
    await saveScreenshot(screenshot, outputPath);
  };

  // Each step has its own timeout, and they add up (navigation, settle wait,
  // selector wait, delay, encoding). One deadline bounds how long a capture can
  // hold its slot; closing the context below aborts whatever is still running.
  const deadlineMs =
    (timeout || FALLBACK_NAVIGATION_MS) + (options.delayMs ?? 0) + CAPTURE_OVERHEAD_MS;
  let deadline: NodeJS.Timeout | undefined;

  try {
    const rendering = render();
    // If the deadline wins, the abandoned render rejects when the context closes.
    rendering.catch(() => {});
    await Promise.race([
      rendering,
      new Promise<never>((_, reject) => {
        deadline = setTimeout(
          () => reject(new CaptureTimeoutError(`capture exceeded ${deadlineMs}ms`)),
          deadlineMs,
        );
        deadline.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(deadline);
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
        // HTTP error pages won't change on retry. A timeout or a full queue is
        // not retried either: each attempt would hold a slot for the full
        // timeout again, which is how one slow URL ties up capacity for minutes.
        if (
          error instanceof HttpError ||
          error instanceof BusyError ||
          isTimeout(error) ||
          attempt >= retryLimit
        ) {
          throw error;
        }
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
    // The detail stays in the log; the client gets a generic reason.
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error(`Failed to screenshot ${url}:`, message);
    incrementCounter('snapfromweb_captures_total', 'Captures by result', {
      result: error instanceof BusyError ? 'busy' : 'failure',
    });
    return { url, success: false, ...publicFailure(error) };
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
