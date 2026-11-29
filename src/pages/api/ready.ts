import type { APIRoute } from 'astro';
import { constants } from 'node:fs';
import fs from 'fs-extra';
import { ensureBrowser } from '@/lib/cluster';
import { getConfig } from '@/lib/config';
import { jsonResponse } from '@/lib/http';
import { isShuttingDown } from '@/lib/lifecycle';

/**
 * Readiness probe: is this replica able to capture right now?
 *
 * Liveness (`/api/health/`) only says the process is up. This one also checks
 * that a browser can be obtained (launched, or the sidecar answering) and that
 * the screenshot directory is writable, which is what an orchestrator needs
 * before sending traffic.
 */

async function checkBrowser(): Promise<string> {
  try {
    await ensureBrowser();
    return 'ok';
  } catch (error) {
    // Log the detail, return a fixed string: Playwright's message holds the ws:// endpoint (the sidecar secret).
    console.error('[ready] browser check failed:', error);
    return 'browser unavailable';
  }
}

async function checkStorage(dir: string): Promise<string> {
  try {
    await fs.ensureDir(dir);
    await fs.access(dir, constants.W_OK);
    return 'ok';
  } catch (error) {
    return error instanceof Error ? error.message : 'not writable';
  }
}

export const GET: APIRoute = async () => {
  const { browserWsEndpoint, screenshotsDir } = getConfig();

  const [browser, storage] = await Promise.all([checkBrowser(), checkStorage(screenshotsDir)]);
  const ready = !isShuttingDown() && browser === 'ok' && storage === 'ok';

  return jsonResponse(
    {
      success: ready,
      data: {
        status: ready ? 'ready' : 'not-ready',
        browser,
        storage,
        mode: browserWsEndpoint ? 'sidecar' : 'in-process',
      },
    },
    { status: ready ? 200 : 503 },
  );
};
