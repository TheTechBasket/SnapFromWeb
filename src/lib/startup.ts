import { describeConfig, getConfig } from '@/lib/config';
import { startScreenshotCleanup } from '@/lib/cleanup';

/**
 * Work that should happen once the server is up: report the effective
 * configuration and start the retention loop.
 *
 * There is no startup hook in the generated standalone entry, so this runs on
 * the first request instead — which in practice is the container health check,
 * i.e. at boot.
 */

let started = false;

export function ensureStartupTasks(): void {
  if (started) return;
  started = true;

  const config = getConfig();

  if (config.logConfig) {
    console.log('[config] effective configuration', JSON.stringify(describeConfig(config)));
  }

  // Prunes immediately when retention is enabled, then keeps the interval.
  startScreenshotCleanup();
}

/** Only useful in tests. */
export function resetStartupTasks(): void {
  started = false;
}
