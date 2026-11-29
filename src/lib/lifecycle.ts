/**
 * Shutdown coordination.
 *
 * The node adapter owns the HTTP server, so there is no handle to close it.
 * Instead the middleware refuses new API work once shutdown starts, and the
 * shutdown hook waits for the captures that are already running before the
 * process exits (container restarts currently cut them off mid-flight).
 */

let shuttingDown = false;
let inFlight = 0;
let idleResolvers: (() => void)[] = [];

export function beginShutdown(): void {
  shuttingDown = true;
}

export function isShuttingDown(): boolean {
  return shuttingDown;
}

export function beginCapture(): void {
  inFlight += 1;
}

export function endCapture(): void {
  inFlight = Math.max(0, inFlight - 1);
  if (inFlight === 0) {
    const resolvers = idleResolvers;
    idleResolvers = [];
    for (const resolve of resolvers) resolve();
  }
}

export function getInFlightCount(): number {
  return inFlight;
}

/**
 * Resolve once no capture is running, or after `timeoutMs` (whichever first).
 * Returns true when the app went idle in time.
 */
export async function waitForIdle(timeoutMs: number): Promise<boolean> {
  if (inFlight === 0) return true;
  if (timeoutMs <= 0) return false;

  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      idleResolvers = idleResolvers.filter((entry) => entry !== onIdle);
      resolve(false);
    }, timeoutMs);
    timer.unref?.();

    const onIdle = () => {
      clearTimeout(timer);
      resolve(true);
    };

    idleResolvers.push(onIdle);
  });
}

/** Only useful in tests. */
export function resetLifecycle(): void {
  shuttingDown = false;
  inFlight = 0;
  idleResolvers = [];
}
