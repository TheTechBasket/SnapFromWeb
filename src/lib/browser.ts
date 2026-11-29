import {
  chromium,
  type Browser,
  type LaunchOptions,
  type Page,
  type PageScreenshotOptions,
} from 'patchright';
import { getConfig } from '@/lib/config';

/**
 * Flags that make Chromium behave in a container. Only used when this process
 * launches the browser; in sidecar mode the host (docker/browser-server.mjs)
 * owns the launch flags. Stealth itself is built into Patchright, so no custom
 * headers/plugins are added here (per its README).
 */
export const CONTAINER_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-accelerated-2d-canvas',
  '--disable-gpu',
];

/** True when a shared browser host is configured instead of a local launch. */
export function isRemoteBrowser(): boolean {
  return getConfig().browserWsEndpoint !== null;
}

/**
 * Launch a local Chromium, or connect to a browser host when
 * `BROWSER_WS_ENDPOINT` is set.
 *
 * Connecting still creates contexts client-side, so the stealth work that
 * happens per context (and the user-agent override) behaves the same as a local
 * launch; the remote browser is started by the same Patchright version, which
 * the wire protocol requires anyway.
 */
export async function getBrowser(options: LaunchOptions = {}): Promise<Browser> {
  const { browserWsEndpoint, headless } = getConfig();

  if (browserWsEndpoint) {
    return chromium.connect(browserWsEndpoint, { timeout: 30_000 });
  }

  try {
    return await chromium.launch({
      headless,
      args: [...CONTAINER_ARGS],
      ...options,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The `app` image ships no browser on purpose: point people at the fix
    // instead of a raw "Executable doesn't exist" stack trace.
    if (/executable doesn't exist|patchright install/i.test(message)) {
      throw new Error(
        'Chromium is not installed in this container. Use the all-in-one image, run "pnpm exec patchright install chromium", or set BROWSER_WS_ENDPOINT to a browser host (see Dockerfile.browser).',
      );
    }
    throw error;
  }
}

/**
 * Headless Chromium reports "HeadlessChrome" in its user agent. Replace it with
 * a normal Chrome user agent.
 */
export function getUserAgent(browser: Browser): string {
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${browser.version()} Safari/537.36`;
}

export async function takeScreenshot(page: Page, options: PageScreenshotOptions = { type: 'png' }) {
  return page.screenshot(options);
}
