/**
 * Patchright browser host.
 *
 * Serves one long-lived Chromium over the Playwright wire protocol so the app
 * containers can `chromium.connect()` to it instead of shipping their own
 * browser. Runs standalone: clients come and go, the browser stays up, and if
 * the browser process dies (a client called `browser.close()`, OOM, crash) it is
 * relaunched automatically.
 *
 * The endpoint contains a random secret path and the Playwright protocol has no
 * authentication, so never publish this port: keep it on a private network.
 */
import { chromium } from 'patchright';

const PORT = Number(process.env.BROWSER_PORT || 3000);
const HOST = process.env.BROWSER_HOST || '0.0.0.0';
// Fixed path so orchestrators can build the endpoint up front (a random one is
// generated per launch otherwise). It is the only "auth" the wire protocol has,
// so treat it as a shared secret: keep the port on a private network, and set
// BROWSER_WS_PATH to something long if it can be reached by untrusted clients.
const WS_PATH = process.env.BROWSER_WS_PATH;
if (!WS_PATH || WS_PATH.length < 16) {
  console.error(
    '[browser] set BROWSER_WS_PATH to a secret of 16+ characters (openssl rand -hex 16)',
  );
  process.exit(1);
}

// Mirrors CONTAINER_ARGS in src/lib/browser.ts. The browser is launched here, so
// launch flags (including headless) belong to this process, not to the clients.
const LAUNCH_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-accelerated-2d-canvas',
  '--disable-gpu',
];

let shuttingDown = false;

async function start() {
  const server = await chromium.launchServer({
    headless: true,
    host: HOST,
    port: PORT,
    wsPath: WS_PATH,
    args: LAUNCH_ARGS,
  });

  console.log(`[browser] listening on ${server.wsEndpoint()}`);
  return server;
}

async function main() {
  let server = await start();

  // launchServer() closes when its browser is closed, so restart it and keep the
  // port stable for the clients.
  server.on('close', () => {
    if (shuttingDown) return;
    console.log('[browser] server closed, relaunching in 1s');
    setTimeout(() => {
      start()
        .then((next) => {
          server = next;
        })
        .catch((error) => {
          console.error('[browser] relaunch failed:', error);
          setTimeout(main, 3000);
        });
    }, 1000);
  });

  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
      shuttingDown = true;
      server.close().finally(() => process.exit(0));
    });
  }
}

main().catch((error) => {
  console.error('[browser] failed to start:', error);
  process.exit(1);
});
