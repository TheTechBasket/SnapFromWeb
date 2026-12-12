import type { APIContext, APIRoute } from 'astro';
import { takeScreenshotOfUrl, takeScreenshots } from '@/lib/cluster';
import { getConfig } from '@/lib/config';
import type { ApiErrorCode } from '@/lib/http';
import { errorResponse, jsonResponse, SECURITY_HEADERS } from '@/lib/http';
import { incrementCounter } from '@/lib/metrics';
import { getClientKey, getScreenshotRateLimiter } from '@/lib/rate-limit';
import { parseScreenshotOptions, type ImageFormat } from '@/lib/screenshot-options';
import {
  contentTypeForFileName,
  getPublicPathForFile,
  getThumbnailPublicPath,
  loadScreenshotFile,
} from '@/lib/storage';
import { assertSafeUrl, UrlNotAllowedError, type UrlRejectionReason } from '@/lib/url-guard';

interface UrlEntry {
  original: string;
  screenshot?: string;
  /** Preview thumbnail of that screenshot (WebP). */
  thumb?: string;
  format?: ImageFormat;
  cached?: boolean;
  error?: string;
  /** Stable, machine-readable reason for an entry that failed. */
  code?: UrlRejectionReason | ApiErrorCode;
}

interface ScreenshotResponse {
  success: boolean;
  data: { urls: UrlEntry[] };
  error?: string;
}

/** Accepts `{ url }`, `{ urls: [...] }` and de-duplicates while preserving order. */
function collectUrls(body: unknown): string[] {
  const raw: unknown[] = [];
  if (body && typeof body === 'object') {
    const { url, urls } = body as { url?: unknown; urls?: unknown };
    if (Array.isArray(urls)) raw.push(...urls);
    else if (typeof urls === 'string') raw.push(urls);
    if (url !== undefined) raw.push(url);
  }

  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of raw) {
    const value = typeof entry === 'string' ? entry.trim() : '';
    if (!value || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

interface ValidatedUrl {
  original: string;
  allowed: boolean;
  reason?: string;
  code?: UrlRejectionReason;
}

async function validateUrls(urls: string[], allowPrivateHosts: boolean): Promise<ValidatedUrl[]> {
  return Promise.all(
    urls.map(async (original): Promise<ValidatedUrl> => {
      try {
        await assertSafeUrl(original, { allowPrivateHosts });
        return { original, allowed: true };
      } catch (error) {
        if (error instanceof UrlNotAllowedError) {
          incrementCounter('snapfromweb_url_rejected_total', 'URLs rejected by the SSRF guard', {
            reason: error.reason,
          });
          return { original, allowed: false, reason: error.message, code: error.reason };
        }
        return { original, allowed: false, reason: 'URL is not allowed', code: 'invalid' };
      }
    }),
  );
}

interface RateLimitOutcome {
  response?: Response;
  headers: Record<string, string>;
}

/**
 * Rate limit check shared by both verbs. The budget is counted in captures:
 * every request costs one up front (so malformed requests are not free), and a
 * batch then pays for each URL beyond the first.
 */
function enforceRateLimit(context: APIContext, cost: number): RateLimitOutcome {
  const config = getConfig();
  const decision = getScreenshotRateLimiter().check(
    getClientKey(context.request.headers, context.clientAddress, config.trustProxyHeaders),
    Date.now(),
    cost,
  );

  const headers = {
    'X-RateLimit-Limit': String(decision.limit),
    'X-RateLimit-Remaining': String(decision.remaining),
  };

  if (decision.allowed) return { headers };

  incrementCounter('snapfromweb_rate_limited_total', 'Requests refused by the rate limiter');
  return {
    headers,
    response: errorResponse({
      status: 429,
      code: 'rate_limited',
      error: `Rate limit exceeded. Try again in ${decision.retryAfterSeconds}s.`,
      data: { urls: [], retryAfterSeconds: decision.retryAfterSeconds },
      headers: { ...headers, 'Retry-After': String(decision.retryAfterSeconds) },
    }),
  };
}

export const POST: APIRoute = async (context) => {
  const config = getConfig();

  try {
    // 1. Refuse a client that is out of budget before reading the body.
    const precheck = enforceRateLimit(context, 1);
    if (precheck.response) return precheck.response;
    let rateHeaders = precheck.headers;

    // 2. Body size limits (declared and actual).
    const declaredLength = Number(context.request.headers.get('content-length') ?? '');
    if (Number.isFinite(declaredLength) && declaredLength > config.maxBodyBytes) {
      return errorResponse({
        status: 413,
        code: 'body_too_large',
        error: `Request body must be smaller than ${config.maxBodyBytes} bytes`,
        data: { urls: [] },
        headers: rateHeaders,
      });
    }

    const rawBody = await context.request.text();
    if (Buffer.byteLength(rawBody) > config.maxBodyBytes) {
      return errorResponse({
        status: 413,
        code: 'body_too_large',
        error: `Request body must be smaller than ${config.maxBodyBytes} bytes`,
        data: { urls: [] },
        headers: rateHeaders,
      });
    }

    let body: unknown;
    try {
      body = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      return errorResponse({
        status: 400,
        code: 'invalid_request',
        error: 'Request body must be valid JSON',
        data: { urls: [] },
        headers: rateHeaders,
      });
    }

    // 3. Shape and count limits.
    const candidates = collectUrls(body);
    if (candidates.length === 0) {
      return errorResponse({
        status: 400,
        code: 'no_valid_urls',
        error: 'No valid URLs provided',
        data: { urls: [] },
        headers: rateHeaders,
      });
    }
    if (candidates.length > config.maxUrlsPerRequest) {
      return errorResponse({
        status: 400,
        code: 'too_many_urls',
        error: `Too many URLs: ${candidates.length} provided, the limit is ${config.maxUrlsPerRequest} per request`,
        data: { urls: [] },
        headers: rateHeaders,
      });
    }

    // Every URL is a capture, so every URL counts against the rate limit.
    if (candidates.length > 1) {
      const limited = enforceRateLimit(context, candidates.length - 1);
      if (limited.response) return limited.response;
      rateHeaders = limited.headers;
    }

    // 4. Capture options.
    const { options, problems } = parseScreenshotOptions((body as { options?: unknown })?.options);
    if (problems.length > 0) {
      return errorResponse({
        status: 400,
        code: 'invalid_request',
        error: `Invalid options: ${problems.join('; ')}`,
        data: { urls: [], problems },
        headers: rateHeaders,
      });
    }

    const refresh = (body as { refresh?: unknown })?.refresh === true;

    // 5. SSRF guard.
    const validated = await validateUrls(candidates, config.allowPrivateHosts);
    const allowed = validated.filter((entry) => entry.allowed).map((entry) => entry.original);

    if (allowed.length === 0) {
      return errorResponse({
        status: 400,
        code: 'url_not_allowed',
        error: 'No allowed URLs provided',
        data: {
          urls: validated.map((entry) => ({
            original: entry.original,
            error: entry.reason,
            code: entry.code,
          })),
        },
        headers: rateHeaders,
      });
    }

    // 6. Capture.
    const results = await takeScreenshots(allowed, { options, refresh });
    const byUrl = new Map(results.map((result) => [result.url, result]));

    const urls: UrlEntry[] = validated.map((entry) => {
      if (!entry.allowed)
        return { original: entry.original, error: entry.reason, code: entry.code };

      const result = byUrl.get(entry.original);
      if (result?.success && result.path) {
        // From the file that was written, not from the clock: a capture that
        // crosses the hour is stored under the hour it started in.
        const publicPath = getPublicPathForFile(result.path);
        const base = config.baseUrl ?? context.url.origin;
        return {
          original: entry.original,
          screenshot: new URL(publicPath, base).toString(),
          thumb: new URL(getThumbnailPublicPath(publicPath), base).toString(),
          format: options.format,
          cached: result.cached === true,
        };
      }
      return {
        original: entry.original,
        error: result?.error ?? 'Failed to capture screenshot',
        code: result?.code ?? 'capture_failed',
      };
    });

    return jsonResponse({ success: true, data: { urls } } satisfies ScreenshotResponse, {
      headers: rateHeaders,
    });
  } catch (error) {
    console.error('Screenshot generation error:', error);
    return errorResponse({
      status: 500,
      code: 'internal_error',
      error: 'Internal server error',
      data: { urls: [] },
    });
  }
};

function booleanParam(value: string | null): boolean | undefined {
  if (value === null) return undefined;
  const normalized = value.toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return undefined;
}

/**
 * `GET /api/screenshot/?url=…` returns the image itself, so it can be used
 * directly in `<img src>`, curl, shortcuts and no-code tools. Query params map
 * to the same options as the POST body.
 */
export const GET: APIRoute = async (context) => {
  const config = getConfig();

  try {
    const limited = enforceRateLimit(context, 1);
    if (limited.response) return limited.response;
    const rateHeaders = limited.headers;

    const query = context.url.searchParams;
    const original = query.get('url')?.trim() ?? '';
    if (!original) {
      return errorResponse({
        status: 400,
        code: 'no_valid_urls',
        error: 'Missing required query parameter: url',
        data: { urls: [] },
        headers: rateHeaders,
      });
    }

    const { options, problems } = parseScreenshotOptions({
      format: query.get('format') ?? undefined,
      quality: query.get('quality') ?? undefined,
      fullPage: booleanParam(query.get('fullPage')),
      width: query.get('width') ?? undefined,
      height: query.get('height') ?? undefined,
      deviceScaleFactor: query.get('deviceScaleFactor') ?? undefined,
      darkMode: booleanParam(query.get('darkMode')),
      waitUntil: query.get('waitUntil') ?? undefined,
      waitForSelector: query.get('waitForSelector') ?? undefined,
      delayMs: query.get('delayMs') ?? undefined,
      timeout: query.get('timeout') ?? undefined,
      blockMedia: booleanParam(query.get('blockMedia')),
      blockAds: booleanParam(query.get('blockAds')),
    });

    if (problems.length > 0) {
      return errorResponse({
        status: 400,
        code: 'invalid_request',
        error: `Invalid options: ${problems.join('; ')}`,
        data: { urls: [], problems },
        headers: rateHeaders,
      });
    }

    const refresh = booleanParam(query.get('refresh')) === true;

    try {
      await assertSafeUrl(original, { allowPrivateHosts: config.allowPrivateHosts });
    } catch (error) {
      const reason = error instanceof UrlNotAllowedError ? error.reason : 'invalid';
      const message = error instanceof UrlNotAllowedError ? error.message : 'URL is not allowed';
      incrementCounter('snapfromweb_url_rejected_total', 'URLs rejected by the SSRF guard', {
        reason,
      });
      return errorResponse({
        status: 400,
        code: 'url_not_allowed',
        error: message,
        data: { urls: [{ original, error: message, code: reason }] },
        headers: rateHeaders,
      });
    }

    const result = await takeScreenshotOfUrl(original, { options, refresh });
    if (!result.success || !result.path) {
      const code = result.code ?? 'capture_failed';
      const message = result.error ?? 'Failed to capture screenshot';
      return errorResponse({
        status: code === 'service_unavailable' ? 503 : 502,
        code,
        error: message,
        data: { urls: [{ original, error: message, code }] },
        headers: rateHeaders,
      });
    }

    const body = await loadScreenshotFile(result.path);
    return new Response(new Uint8Array(body), {
      headers: {
        'Content-Type': contentTypeForFileName(result.path),
        'Cache-Control': 'public, max-age=3600',
        'X-Screenshot-Cached': result.cached ? 'true' : 'false',
        'X-Screenshot-Format': options.format,
        ...SECURITY_HEADERS,
        ...rateHeaders,
      },
    });
  } catch (error) {
    console.error('Screenshot generation error:', error);
    return errorResponse({
      status: 500,
      code: 'internal_error',
      error: 'Internal server error',
      data: { urls: [] },
    });
  }
};
