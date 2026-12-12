import 'dotenv/config';
import path from 'node:path';

/**
 * Runtime configuration, resolved from environment variables once per process.
 *
 * Use `loadConfig()` directly in tests (pass an env object) and `getConfig()`
 * everywhere else so the resolved values are shared.
 */

/** Tolerate inline comments (`30000 # ms`) in .env files. */
function cleanValue(value: string | undefined): string | undefined {
  const cleaned = value?.split('#')[0].trim();
  // Orchestrators happily stringify absent variables ("undefined"); treat those
  // as unset rather than as a configuration error.
  if (!cleaned || cleaned === 'undefined' || cleaned === 'null') return undefined;
  return cleaned;
}

function toBool(value: string | undefined, fallback: boolean): boolean {
  const cleaned = cleanValue(value);
  if (cleaned === undefined || cleaned === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(cleaned.toLowerCase());
}

function toInt(value: string | undefined, fallback: number, min = 0): number {
  const parsed = Number(cleanValue(value));
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.floor(parsed);
}

function toBaseUrl(value: string | undefined): string | null {
  const cleaned = cleanValue(value);
  if (!cleaned) return null;
  try {
    return new URL(cleaned).origin;
  } catch {
    return null;
  }
}

interface ConfigProblem {
  variable: string;
  message: string;
}

export class ConfigError extends Error {
  readonly problems: ConfigProblem[];

  constructor(problems: ConfigProblem[]) {
    super(
      `Invalid configuration:\n${problems.map((problem) => `  - ${problem.variable}: ${problem.message}`).join('\n')}`,
    );
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

/**
 * Fail fast on values that would otherwise produce confusing behaviour much
 * later (a browser endpoint that cannot be dialled, an origin that is not http).
 */
export function findConfigProblems(config: AppConfig): ConfigProblem[] {
  const problems: ConfigProblem[] = [];

  if (config.browserWsEndpoint && !/^wss?:\/\//i.test(config.browserWsEndpoint)) {
    problems.push({
      variable: 'BROWSER_WS_ENDPOINT',
      message: `must be a ws:// or wss:// URL, got "${config.browserWsEndpoint}"`,
    });
  }

  if (config.baseUrl && !/^https?:\/\//i.test(config.baseUrl)) {
    problems.push({
      variable: 'SITE_URL',
      message: `must be an http(s) URL, got "${config.baseUrl}"`,
    });
  }

  return problems;
}

export interface AppConfig {
  /** Run Chromium headless. Playwright/Patchright must run headless in containers. */
  headless: boolean;
  /** Max pages captured in parallel. */
  maxConcurrency: number;
  /** Navigation timeout in ms. `0` disables the timeout. */
  pageLoadTimeout: number;
  /** Extra attempts after the first failure (HTTP errors are never retried). */
  retryLimit: number;
  /** Hard cap on URLs accepted per API request. */
  maxUrlsPerRequest: number;
  /** Hard cap on the request body size in bytes. */
  maxBodyBytes: number;
  /** Captures that may wait for a free slot. More are refused as busy. */
  maxQueueSize: number;
  /** How long a capture may wait for a free slot, in ms. */
  queueTimeoutMs: number;
  /** Tallest `fullPage` capture, in device pixels. Longer pages are cut off. */
  maxFullPageHeight: number;
  /** Allowed captures (URLs) per client per window. */
  rateLimitMax: number;
  /** Rate limit window in ms. */
  rateLimitWindowMs: number;
  /**
   * Delete screenshots older than this. `0` disables pruning, which is the
   * default: captures are the gallery's timeline, so retention is opt-in.
   */
  screenshotTtlHours: number;
  /** How often the cleanup task runs. */
  cleanupIntervalMs: number;
  /** How long the in-memory gallery index is reused. */
  galleryIndexTtlMs: number;
  /**
   * Connect to a shared browser host instead of launching Chromium in-process
   * (sidecar mode, see Dockerfile.browser). `null` = launch locally.
   */
  browserWsEndpoint: string | null;
  /** Absolute directory screenshots are written to and served from. */
  screenshotsDir: string;
  /** Public origin used to build screenshot URLs. `null` = infer from the request. */
  baseUrl: string | null;
  /** Allow loopback/private hosts (needed to screenshot local sites in dev). */
  allowPrivateHosts: boolean;
  /** Trust `x-forwarded-*` headers (only behind a proxy you control). */
  trustProxyHeaders: boolean;
  /** Thumbnail width in px for the gallery. `0` disables thumbnail generation. */
  thumbnailWidth: number;
  /** WebP quality for thumbnails (1-100). */
  thumbnailQuality: number;
  /** How long to wait for in-flight captures while shutting down. */
  shutdownTimeoutMs: number;
  /**
   * Expose Prometheus metrics at `/api/metrics/`. Off by default unless a
   * token is set, so the endpoint is never public by accident.
   */
  metricsEnabled: boolean;
  /** When set, `/api/metrics/` requires `Authorization: Bearer <token>`. */
  metricsToken: string | null;
  /** Log the effective configuration once at startup. */
  logConfig: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const isProduction = env.NODE_ENV === 'production';
  const isTest = env.NODE_ENV === 'test' || Boolean(env.VITEST);
  // Deliberately not `public/i`: anything under `public/` is copied into the
  // build output and would shadow the `/i/[...path]` route that serves captures.
  const screenshotsDir = env.SCREENSHOTS_DIR?.trim() || path.join(process.cwd(), 'data', 'i');

  const config: AppConfig = {
    // Containers and CI have no display, so headless is the safe default.
    headless: toBool(env.HEADLESS_BROWSER, true),
    maxConcurrency: toInt(env.MAX_CONCURRENCY, 10, 1),
    pageLoadTimeout: toInt(env.PAGE_LOAD_TIMEOUT, 30_000, 0),
    retryLimit: toInt(env.RETRY_LIMIT, 2, 0),
    maxUrlsPerRequest: toInt(env.MAX_URLS_PER_REQUEST, 20, 1),
    maxBodyBytes: toInt(env.MAX_BODY_BYTES, 64 * 1024, 1024),
    maxQueueSize: toInt(env.MAX_QUEUE_SIZE, 100, 0),
    queueTimeoutMs: toInt(env.QUEUE_TIMEOUT_MS, 30_000, 1_000),
    maxFullPageHeight: toInt(env.MAX_FULL_PAGE_HEIGHT, 16_384, 240),
    rateLimitMax: toInt(env.RATE_LIMIT_MAX, 30, 1),
    rateLimitWindowMs: toInt(env.RATE_LIMIT_WINDOW_MS, 60_000, 1_000),
    screenshotTtlHours: toInt(env.SCREENSHOT_TTL_HOURS, 0, 0),
    cleanupIntervalMs: toInt(env.CLEANUP_INTERVAL_MS, 60 * 60 * 1_000, 60_000),
    galleryIndexTtlMs: toInt(env.GALLERY_INDEX_TTL_MS, 10_000, 0),
    browserWsEndpoint: cleanValue(env.BROWSER_WS_ENDPOINT) || null,
    screenshotsDir: path.resolve(screenshotsDir),
    baseUrl: toBaseUrl(env.SITE_URL || env.PUBLIC_BASE_URL),
    // Screenshotting localhost is a common dev workflow, so allow it outside production.
    allowPrivateHosts: toBool(env.ALLOW_PRIVATE_HOSTS, false),
    trustProxyHeaders: toBool(env.TRUST_PROXY_HEADERS, false),
    thumbnailWidth: Math.min(2048, toInt(env.THUMBNAIL_WIDTH, 480, 0)),
    thumbnailQuality: Math.min(100, toInt(env.THUMBNAIL_QUALITY, 70, 1)),
    shutdownTimeoutMs: toInt(env.SHUTDOWN_TIMEOUT_MS, 10_000, 0),
    metricsEnabled: toBool(env.METRICS_ENABLED, Boolean(cleanValue(env.METRICS_TOKEN))),
    metricsToken: cleanValue(env.METRICS_TOKEN) || null,
    logConfig: toBool(env.LOG_CONFIG, !isTest),
  };

  const problems = findConfigProblems(config);
  if (problems.length > 0) throw new ConfigError(problems);

  return config;
}

let cached: AppConfig | null = null;

export function getConfig(): AppConfig {
  if (!cached) cached = loadConfig();
  return cached;
}

/** Clear the memoized config. Only useful in tests. */
export function resetConfigCache(): void {
  cached = null;
}

/** Mask the shared-secret path of a browser endpoint. */
function maskEndpoint(endpoint: string | null): string | null {
  if (!endpoint) return null;
  return endpoint.replace(/\/([^/]*)$/, '/****');
}

/**
 * Config as a log-safe object: no secrets, one key per setting, so the startup
 * line can be diffed against `.env.example`.
 */
export function describeConfig(config: AppConfig): Record<string, unknown> {
  return {
    screenshotsDir: config.screenshotsDir,
    siteUrl: config.baseUrl,
    headless: config.headless,
    browserWsEndpoint: maskEndpoint(config.browserWsEndpoint),
    maxConcurrency: config.maxConcurrency,
    pageLoadTimeout: config.pageLoadTimeout,
    retryLimit: config.retryLimit,
    maxUrlsPerRequest: config.maxUrlsPerRequest,
    maxBodyBytes: config.maxBodyBytes,
    queue: `${config.maxQueueSize} waiting, ${config.queueTimeoutMs}ms`,
    maxFullPageHeight: config.maxFullPageHeight,
    rateLimit: `${config.rateLimitMax}/${config.rateLimitWindowMs}ms`,
    screenshotTtlHours: config.screenshotTtlHours || 'off',
    cleanupIntervalMs: config.cleanupIntervalMs,
    galleryIndexTtlMs: config.galleryIndexTtlMs,
    thumbnail:
      config.thumbnailWidth > 0 ? `${config.thumbnailWidth}px q${config.thumbnailQuality}` : 'off',
    shutdownTimeoutMs: config.shutdownTimeoutMs,
    allowPrivateHosts: config.allowPrivateHosts,
    trustProxyHeaders: config.trustProxyHeaders,
    metrics: config.metricsEnabled
      ? config.metricsToken
        ? 'enabled+token'
        : 'enabled (public)'
      : 'disabled',
  };
}
