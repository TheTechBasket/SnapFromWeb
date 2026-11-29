/**
 * Per-request capture options.
 *
 * Everything is validated here so the route can reject a bad request with a
 * precise message instead of failing mid-capture. Options apply to the whole
 * request.
 */

export type ImageFormat = 'png' | 'jpeg' | 'webp';
export type WaitUntil = 'load' | 'domcontentloaded' | 'networkidle' | 'commit';

export interface ScreenshotOptions {
  format: ImageFormat;
  /** Encoder quality for `jpeg`/`webp`. `null` = encoder default. */
  quality: number | null;
  /** Capture the full scrollable page instead of the viewport. */
  fullPage: boolean;
  width: number;
  height: number;
  deviceScaleFactor: number;
  /** Emulate `prefers-color-scheme: dark`. */
  darkMode: boolean;
  waitUntil: WaitUntil;
  /** Extra wait for a CSS selector before capturing. */
  waitForSelector: string | null;
  /** Fixed extra wait in ms after load. */
  delayMs: number | null;
  /** Navigation timeout in ms. `null` = server default (`PAGE_LOAD_TIMEOUT`). */
  timeout: number | null;
  /** Abort images, media and fonts: much faster for text-only captures. */
  blockMedia: boolean;
  /** Abort known ad/analytics hosts. */
  blockAds: boolean;
}

export const DEFAULT_SCREENSHOT_OPTIONS: ScreenshotOptions = {
  format: 'png',
  quality: null,
  fullPage: false,
  width: 1920,
  height: 1080,
  deviceScaleFactor: 1,
  darkMode: false,
  waitUntil: 'domcontentloaded',
  waitForSelector: null,
  delayMs: null,
  timeout: null,
  blockMedia: false,
  blockAds: false,
};

export const OPTION_LIMITS = {
  minWidth: 320,
  maxWidth: 3840,
  minHeight: 240,
  maxHeight: 4320,
  maxDeviceScaleFactor: 3,
  minQuality: 1,
  maxQuality: 100,
  maxDelayMs: 15_000,
  minTimeoutMs: 1_000,
  maxTimeoutMs: 120_000,
  maxSelectorLength: 200,
} as const;

const FORMATS: ImageFormat[] = ['png', 'jpeg', 'webp'];
const WAIT_UNTIL: WaitUntil[] = ['load', 'domcontentloaded', 'networkidle', 'commit'];

export interface ParsedScreenshotOptions {
  options: ScreenshotOptions;
  problems: string[];
}

function parseBoolean(value: unknown, key: string, problems: string[]): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  problems.push(`${key} must be a boolean`);
  return undefined;
}

function parseIntInRange(
  value: unknown,
  key: string,
  min: number,
  max: number,
  problems: string[],
): number | undefined {
  if (value === undefined) return undefined;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    problems.push(`${key} must be an integer`);
    return undefined;
  }
  if (parsed < min || parsed > max) {
    problems.push(`${key} must be between ${min} and ${max}`);
    return undefined;
  }
  return parsed;
}

/**
 * Parse and validate the `options` object of a request body. Returns the
 * default-filled options plus every problem found (empty = valid).
 */
export function parseScreenshotOptions(raw: unknown): ParsedScreenshotOptions {
  const problems: string[] = [];

  if (raw === undefined || raw === null) {
    return { options: { ...DEFAULT_SCREENSHOT_OPTIONS }, problems };
  }

  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { options: { ...DEFAULT_SCREENSHOT_OPTIONS }, problems: ['options must be an object'] };
  }

  const input = raw as Record<string, unknown>;
  const options: ScreenshotOptions = { ...DEFAULT_SCREENSHOT_OPTIONS };

  if (input.format !== undefined) {
    const format = String(input.format).toLowerCase();
    if (!FORMATS.includes(format as ImageFormat)) {
      problems.push(`format must be one of: ${FORMATS.join(', ')}`);
    } else {
      options.format = format as ImageFormat;
    }
  }

  const qualityFromInput = parseIntInRange(
    input.quality,
    'quality',
    OPTION_LIMITS.minQuality,
    OPTION_LIMITS.maxQuality,
    problems,
  );
  if (qualityFromInput !== undefined) {
    if (options.format === 'png') {
      problems.push('quality only applies to jpeg and webp');
    } else {
      options.quality = qualityFromInput;
    }
  }

  const width = parseIntInRange(
    input.width,
    'width',
    OPTION_LIMITS.minWidth,
    OPTION_LIMITS.maxWidth,
    problems,
  );
  if (width !== undefined) options.width = width;

  const height = parseIntInRange(
    input.height,
    'height',
    OPTION_LIMITS.minHeight,
    OPTION_LIMITS.maxHeight,
    problems,
  );
  if (height !== undefined) options.height = height;

  const deviceScaleFactor = parseIntInRange(
    input.deviceScaleFactor,
    'deviceScaleFactor',
    1,
    OPTION_LIMITS.maxDeviceScaleFactor,
    problems,
  );
  if (deviceScaleFactor !== undefined) options.deviceScaleFactor = deviceScaleFactor;

  const delayMs = parseIntInRange(input.delayMs, 'delayMs', 0, OPTION_LIMITS.maxDelayMs, problems);
  if (delayMs !== undefined) options.delayMs = delayMs;

  const timeout = parseIntInRange(
    input.timeout,
    'timeout',
    OPTION_LIMITS.minTimeoutMs,
    OPTION_LIMITS.maxTimeoutMs,
    problems,
  );
  if (timeout !== undefined) options.timeout = timeout;

  if (input.waitUntil !== undefined) {
    const waitUntil = String(input.waitUntil).toLowerCase();
    if (!WAIT_UNTIL.includes(waitUntil as WaitUntil)) {
      problems.push(`waitUntil must be one of: ${WAIT_UNTIL.join(', ')}`);
    } else {
      options.waitUntil = waitUntil as WaitUntil;
    }
  }

  if (input.waitForSelector !== undefined) {
    if (typeof input.waitForSelector !== 'string' || input.waitForSelector.trim() === '') {
      problems.push('waitForSelector must be a non-empty string');
    } else if (input.waitForSelector.length > OPTION_LIMITS.maxSelectorLength) {
      problems.push(
        `waitForSelector must be at most ${OPTION_LIMITS.maxSelectorLength} characters`,
      );
    } else {
      options.waitForSelector = input.waitForSelector;
    }
  }

  for (const key of ['fullPage', 'darkMode', 'blockMedia', 'blockAds'] as const) {
    const value = parseBoolean(input[key], key, problems);
    if (value !== undefined) options[key] = value;
  }

  return { options, problems };
}

/** True when a request can be served from the hourly cache. */
export function isDefaultOptions(options: ScreenshotOptions): boolean {
  return (Object.keys(DEFAULT_SCREENSHOT_OPTIONS) as (keyof ScreenshotOptions)[]).every(
    (key) => options[key] === DEFAULT_SCREENSHOT_OPTIONS[key],
  );
}

/** Playwright's screenshot `type` values (identical to our format names). */
export function screenshotType(format: ImageFormat): 'png' | 'jpeg' | 'webp' {
  return format;
}

/** File extension for a format (`jpeg` is written as `.jpg`). */
export function extensionForFormat(format: ImageFormat): string {
  return format === 'jpeg' ? 'jpg' : format;
}
