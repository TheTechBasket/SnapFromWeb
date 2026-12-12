# Docker

The image is built to stay as small as a screenshot service can reasonably be.
Chromium and its libraries are what make it heavy, so most of the work goes into
shipping less of them.

**Measured:** 843 MB all-in-one vs ~1.13 GB for the naive build (multi-stage +
`patchright install --with-deps chromium`). A browser-free `app` target is
**467 MB** (see [Browser as a separate image](#browser-as-a-separate-image)). See
[Size breakdown](#size-breakdown).

## Build and run

Prebuilt images are published from tags (`.github/workflows/release.yml`), so most
deployments can pull rather than build:

```bash
docker pull ghcr.io/amitind/snapfromweb:latest          # all-in-one
docker pull ghcr.io/amitind/snapfromweb-browser:latest  # browser host only
```

To build locally:

```bash
docker compose up --build
# or
docker build --build-arg SITE_URL=https://snapfromweb.example.com -t snapfromweb:latest .
docker run --rm -p 4321:4321 -v snapshots:/data/i \
  -e SITE_URL=https://snapfromweb.example.com \
  --shm-size=1g snapfromweb:latest
```

Then open <http://localhost:4321>. `GET /api/health/` is the liveness probe used
by the image `HEALTHCHECK`; `GET /api/ready/` additionally checks that the browser
is reachable and `/data/i` is writable, so use it for orchestrator readiness
probes. `GET /api/metrics/` exposes Prometheus metrics once `METRICS_TOKEN` is
set (scrapers send `Authorization: Bearer <token>`); it is off by default.

## Stages

| Stage        | Purpose                                                       |
| ------------ | ------------------------------------------------------------- |
| `deps`       | full `pnpm install` (dev deps included) to build              |
| `build`      | `astro build` → `dist/server` + `dist/client`                 |
| `prod-deps`  | `pnpm install --prod` for runtime only                        |
| `app`        | prod `node_modules` + `dist`, **no browser** (467 MB)         |
| `all-in-one` | `app` + chromium headless shell (default target, 843 MB)      |

`Dockerfile.browser` is a separate, generic browser host (623 MB) — see
[Browser as a separate image](#browser-as-a-separate-image).

## Decisions that keep it small

- **Multi-stage build.** Dev dependencies, `src/`, tests and the pnpm store never
  reach the final image. Only prod `node_modules` and `dist/` are copied.
- **`--only-shell`.** `chromium-headless-shell` instead of full Chromium: the
  browser is only ever launched headless, so the UI/GPU binaries are dead weight
  (~120 MB). `HEADLESS_BROWSER=true` is baked into the image to match.
- **Curated runtime libraries instead of `--with-deps`.** `patchright install
  --with-deps` installs a desktop stack — mesa, LLVM, z3, GTK, xvfb, X bitmap
  fonts (~230 MB) — for a browser we always run with `--disable-gpu` and never
  show. The Dockerfile installs the library set that `ldd` reports for
  `chrome-headless-shell` instead (verified: 0 unresolved libraries), plus fonts.
  If a launch ever fails on a missing `.so`, either add the package or switch
  that `RUN` back to `--with-deps chromium`.
- **ffmpeg removed.** Playwright ships it for video recording; this service does
  not record.
- **No pnpm in the runtime stage.** The browser install calls
  `node node_modules/patchright/cli.js` directly, so `corepack`/pnpm (and its
  dependency status checks) are not shipped.
- **`.dockerignore`** excludes `node_modules`, `dist`, `.git`, `tests`, `docs`,
  `data` and `public/i`, so captures from your machine are never baked into a
  layer. (Captures default to `data/i` precisely so they never end up in the
  build output, where the static handler would shadow the `/i/` route.)
- **Screenshots on a volume** (`SCREENSHOTS_DIR=/data/i`). Runtime writes create
  no layers and the container can run read-only apart from the volume. Retention
  is off by default — set `SCREENSHOT_TTL_HOURS=720` to prune after 30 days.
- **Non-root user** plus `init: true` in Compose, so `SIGTERM` reaches the app
  (which closes the browser and exits cleanly).
- **`fonts-*` kept on purpose.** CJK (wqy-zenhei, ipafont) and emoji fonts cost
  ~50 MB but screenshots of non-Latin pages would otherwise be tofu boxes.

## Browser as a separate image

The browser is the single heaviest thing in the image, so it can be moved out
into a **generic browser host** that the app connects to over the Playwright wire
protocol. This is implemented and opt-in (default behaviour is unchanged):

```bash
# 1. browser host (private network, no published port)
docker network create snapfromweb
docker run -d --name browser --network snapfromweb --shm-size=1g \
  -e BROWSER_WS_PATH=$(openssl rand -hex 16) snapfromweb-browser:latest

# 2. app image, pointed at it
docker run -d --name app --network snapfromweb -p 4321:4321 \
  -v snapshots:/data/i -e SITE_URL=http://localhost:4321 \
  -e BROWSER_WS_ENDPOINT=ws://browser:3000/<BROWSER_WS_PATH> \
  snapfromweb:app

# or the whole thing:
BROWSER_WS_PATH=$(openssl rand -hex 16) docker compose -f docker-compose.split.yml up --build
```

`BROWSER_WS_ENDPOINT` is the only switch: unset (default) launches Chromium
in-process as before, set means `chromium.connect()` instead. `HEADLESS_BROWSER`
and the container launch flags are ignored in sidecar mode because the host owns
the launch. Stealth is unaffected — contexts are still created client-side, and
the host runs the same Patchright version (verified: identical
`navigator.webdriver`, UA, plugin count and screenshot bytes local vs remote).

**Measured, single host with one replica:** app 467 MB + browser 623 MB = 1090 MB
vs 843 MB all-in-one. So it does **not** reduce total bytes. What it does change:

|                    | all-in-one | sidecar                                   |
| ------------------ | ---------- | ----------------------------------------- |
| App image          | 843 MB     | **467 MB** (−45%)                         |
| Pulled per release | 843 MB     | **467 MB** (browser image rarely changes) |
| 3 app replicas     | 2529 MB    | 623 + 3×467 = **2024 MB**                 |
| Browser RAM        | N × chromium | 1 chromium shared                        |
| Extra moving part  | –          | browser host + network hop                |

Pick it when you deploy often, run several replicas, or want to reuse one browser
host for other screenshot projects. Pick the all-in-one image for a single
container on a single box.

Measured on the same host ([full numbers and method](./benchmarks.md)):
throughput is identical within noise (3.70 rps median in both modes, 30 captures
at concurrency 5), the first capture is ~500 ms **faster** in sidecar mode
because the host pre-warms Chromium, and each extra app replica costs ~190 MiB
instead of ~600–680 MiB for another in-process Chromium.

**Caveats**

- The wire protocol has **no authentication** and grants full control of the
  browser. Never publish port 3000; keep it on a private network, and treat
  `BROWSER_WS_PATH` as a shared secret: the browser host refuses to start
  without one of 16+ characters.
- Browser host down = captures fail. The app reconnects on the next request
  (a dropped connection clears the cached browser), and the host relaunches
  Chromium automatically if its browser process dies.
- Both images must run the **same Patchright version**. `Dockerfile.browser`
  reads the version from the app's `package.json`, so they cannot drift.
- The `app` image has no Chromium at all. Launching locally in it fails with a
  message pointing at `BROWSER_WS_ENDPOINT`.

## Size breakdown

| Part                                   | Approx.  | Notes                                        |
| -------------------------------------- | -------- | -------------------------------------------- |
| Chromium headless shell + assets       | 260 MB   | `chrome-headless-shell` binary is ~190 MB    |
| Prod `node_modules`                    | ~250 MB  | Astro's toolchain (rolldown, esbuild, shiki) |
| Debian base + apt libraries + fonts    | ~270 MB  | fonts ≈ 50 MB of that                        |
| App (`dist/`)                          | 15 MB    | server bundle + client assets                |

`@astrojs/check`, `@tailwindcss/vite` and `tailwindcss` were moved to
`devDependencies` so their trees (typescript, prettier, Volar, lightningcss) stay
out of the runtime image. `sharp` is a direct dependency: the server needs it for
`astro:assets` `<Image>` and for gallery thumbnails. It adds ~10 MB (the prebuilt
libvips) and no extra system packages.

## Further shrinking options

Ranked by saving vs. risk:

1. ~~**Push Chromium out of the image.**~~ **Done** — see
   [Browser as a separate image](#browser-as-a-separate-image): the `app` target
   is browser-free (467 MB) and connects to `Dockerfile.browser` (623 MB) over
   the Playwright wire protocol. It shrinks the image you deploy, not the total
   bytes on the host.
2. **Drop CJK fonts.** `fonts-wqy-zenhei` + `fonts-ipafont-gothic` are ~28 MB.
   Only do this if you never screenshot Japanese/Chinese pages.
3. **Trim Astro's toolchain deps.** The SSR bundle only needs a fraction of what
   `astro` pulls in; bundling the server with an external bundler (`rollup` on
   `dist/server`) or shipping a hand-pruned `node_modules` can remove tens of MB,
   but it is fragile across Astro upgrades.
4. **Distroless / Chainguard `node` base.** Small attack-surface win, but Chromium
   is dynamically linked against glibc and a pile of X libraries you end up
   copying in anyway.
5. **`--squash` the final image.** Marginal, and it hides provenance.
6. **Build on a runner, publish only `dist`.** Keeps the toolchain out of the
   registry entirely if you would rather copy build output than build in-image.

Do not use `mcr.microsoft.com/playwright` as the base: convenient for debugging,
but it ships Firefox, WebKit and full Chromium (~2 GB).

Also upstream: the browser host is generic, so several apps (any Patchright
project on the same version) can share one instance instead of each shipping
Chromium.

## Operational notes

- `SITE_URL` is used two ways: the **sitemap** embeds it at image build time (pass
  `--build-arg SITE_URL=...`, or set it in `.env` for Compose), while `robots.txt`
  and screenshot URLs read it at runtime from the container environment. Set both
  to the same public origin.
- The in-process rate limiter and gallery index assume **one replica**. With
  several replicas, move the rate limit to a shared store (Redis) and either share
  the `/data/i` volume or push captures to object storage.
- `ALLOW_PRIVATE_HOSTS` is `false` in production (the SSRF guard is active). Only
  enable it where private targets are genuinely intended.
- **Private targets with single-label hostnames do not work in Chromium.** A
  request to `http://service/` (no dot) is treated as an intranet host and
  HTTPS-upgraded: Chromium connects to `service:443` instead of `service:80`,
  so with nothing on 443 you get `net::ERR_CONNECTION_REFUSED`. It is not
  fixable with flags — `--disable-features=HttpsUpgrades` and
  `--host-resolver-rules` were both tested and neither applies to single-label
  names (Chromium's netlog shows `should_upgrade_to_ssl: true`, `port: 443`).
  Public http hosts fall back to http, and dot-names, IP literals and `localhost`
  are exempt. So for internal targets use the **container IP**, or a hostname
  with a dot in it. Note the port restriction: only 80 and 443 are allowed, so
  an internal service on 8080 must be reached by IP on port 80 (or through a
  reverse proxy).
- The browser process is long-lived in both modes, and Chromium's RSS grows with
  sustained use. If you care about long-uptime memory, restart the container (or
  the browser host) on a schedule; both recover automatically.
- **Graceful shutdown:** on `SIGTERM`/`SIGINT` the app stops accepting new API
  requests (503) and waits up to `SHUTDOWN_TIMEOUT_MS` for in-flight captures
  before exiting, so a rolling restart does not lose work. Give your orchestrator
  a stop grace period at least as long as that timeout. In sidecar mode the shared
  browser is left running for the other replicas.
- **Gallery thumbnails** are WebP previews written next to each screenshot
  (`<name>.<ext>.thumb.webp`, `THUMBNAIL_WIDTH`/`THUMBNAIL_QUALITY`). They are
  generated at capture time and on demand for older files, and cost `sharp` — which
  is already in the image for `astro:assets`. Set `THUMBNAIL_WIDTH=0` to turn them
  off (the UI then loads the full-size images).
- **Retention** (`SCREENSHOT_TTL_HOURS`) prunes on startup (first request) and
  then on `CLEANUP_INTERVAL_MS`. It is disabled by default, matching the gallery's
  "keep everything" behaviour.
- **Metrics and the gallery index are per process.** With several replicas, scrape
  each replica (or aggregate in Prometheus) and expect the gallery to reflect only
  what that replica can see.
