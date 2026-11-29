# 0001. Browser sidecar is opt-in, not the default

Status: accepted (2026-10)

## Context

The server needs a Chromium to render pages, and Patchright pins its Chromium
build to the exact client version, so the browser must match the app's Patchright
version. That pushed the image to ~843 MB (app + chromium-headless-shell).

Two shapes were possible:

1. **All-in-one** — one image containing the app and the browser.
2. **Sidecar** — a browser-host image (`Dockerfile.browser`) that speaks the
   Playwright wire protocol, plus a browser-less app image (`--target app`,
   ~467 MB) that connects with `BROWSER_WS_ENDPOINT`.

A benchmark (`docs/benchmarks.md`) compared both on the same machine, same fixed
page, 30 captures at concurrency 5.

## Decision

Ship **all-in-one as the default target** (`docker build .` keeps working), and the
sidecar as an **opt-in** deployment via `docker-compose.split.yml`.

The sidecar is not the default because the benchmark showed no throughput benefit
(all-in-one 3.70–3.73 rps, sidecar 3.63–3.76 rps; p95 within noise) and the
memory win only appears at two or more app replicas (one shared browser instead
of one per replica: ~286 MB × N). Its real advantages are faster first capture
(1561 ms vs 2073 ms), a smaller app image, and the ability to restart/scale the
app without touching the browser.

## Consequences

- Two deployment shapes to document, test and keep working. CI builds and smoke
  tests both (`docker` and `docker-sidecar` jobs).
- The browser host reads the Patchright version from the app's `package.json` and
  installs it in an empty directory. Installing there naively pulls the whole app
  dependency tree and inflated the browser image to 834 MB; extracting the version
  first keeps it at ~623 MB.
- `closeCluster()` must never close a *shared* browser, or one replica exiting
  would take down every other replica. It drops the reference instead.
- The wire protocol has no authentication, so the browser host port is never
  published — only reachable on the compose network, with `BROWSER_WS_PATH`
  acting as a shared secret in the URL.
- `HEADLESS_BROWSER` is ignored in sidecar mode (the host owns the launch flags).
