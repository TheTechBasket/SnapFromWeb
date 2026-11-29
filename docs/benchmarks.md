# Benchmarks

Does running Chromium in a separate container cost anything? Measured, not
guessed. Harness: [`bench/run.sh`](../bench/run.sh) (reproduce with
`ROUNDS=3 ./bench/run.sh`).

## Method

Two deployments, same app code and same limits:

| Mode        | Containers                                          |
| ----------- | --------------------------------------------------- |
| `all-in-one` | `snapfromweb:local` (843 MB) — Chromium in-process  |
| `sidecar`    | `snapfromweb:app` (467 MB) + browser host (623 MB)  |

Held constant: `MAX_CONCURRENCY=5`, rate limit raised out of the way, fresh
container and fresh screenshot directory per mode, identical target, identical
concurrency, screenshots served from cache never reused (every URL carries a
unique query string).

Two targets:

- **Local page** — a fixed ~120 KB DOM served from a container on the same
  Docker network, so the numbers measure the architecture with no internet
  variance. 30 captures at concurrency 5 per round.
- **example.com** — realistic reference, 12 captures at concurrency 4. Dominated
  by internet latency, included to confirm nothing degrades under a real load.

`coldMs` is the first capture after container start, so it includes whatever it
costs to get a browser ready.

## Results (local page, 3 rounds)

| Mode         | Throughput (rps)  | p50 (ms)      | p95 (ms)          | First capture (ms) |
| ------------ | ----------------- | ------------- | ----------------- | ------------------ |
| `all-in-one` | 3.70 – 3.73       | 1329 – 1353   | 1367 – 1459       | 2073 (then ~1150)  |
| `sidecar`    | 3.63 – 3.76       | 1306 – 1381   | 1396 – 1422       | 1561 (then ~1160)  |

**Throughput: identical within noise.** The wire protocol hop does not cost
measurable time — the app is bound by rendering, not by the connection.

**First capture is ~500 ms faster in sidecar mode.** The browser host launches
Chromium when it starts, so the app's first request skips a launch that costs
~700–900 ms in-process.

example.com (network-bound, so the spread is larger):

| Mode         | rps        | p50 (ms) | p95 (ms) |
| ------------ | ---------- | -------- | -------- |
| `all-in-one` | 1.69 – 1.69 | 2263 – 2300 | 2529 – 2651 |
| `sidecar`    | 1.56 – 1.71 | 2277 – 2299 | 2376 – 3563 |

Same story: no systematic difference, variance is internet-side.

## Memory

`docker stats` sampled once per second during the runs; peaks over runs.

| State                     | `all-in-one`   | `sidecar`                       |
| ------------------------- | -------------- | ------------------------------- |
| Idle, no capture yet      | 98 MiB         | 94 MiB + 286 MiB = 380 MiB      |
| Load, peak                | 594 – 680 MiB  | 198 + 507–640 = 695 – 838 MiB   |
| Idle, browser warm        | 351 MiB        | 162 + 337 = 499 MiB             |

Chromium dominates and its RSS is noisy (it grows with sustained load because
the browser process is long-lived — in both modes). The line that matters is
**marginal cost per replica**:

- `all-in-one`: every replica carries its own Chromium ≈ **600–680 MiB**.
- `sidecar`: one shared browser (≈ 340–640 MiB) and each app replica ≈ **190 MiB**.

Three replicas, under load: ~1.9 GB vs ~1.2 GB. That, plus the 467 MB image and
the pre-warmed first capture, is the case for the split — not the raw totals,
which are roughly equal for a single replica.

## Thumbnail cost

Gallery cards load a WebP preview, generated with `sharp` (`THUMBNAIL_WIDTH`,
default 480 px). Measured on the same machine, converting six real 1920x1080
captures (257 KB - 1.1 MB) to 480 px WebP at quality 70, 5 runs each:

| Metric   | Value        |
| -------- | ------------ |
| Mean     | 27.7 ms      |
| Min / Max| 22.9 / 36.8 ms |

So a thumbnail adds ~28 ms to a capture that already takes 1.5-2 s (1-2%), and it
is skipped entirely when the thumbnail file already exists. Generation happens
off the request path's critical section but inside the capture, so a burst of
captures pays it in parallel, bounded by `MAX_CONCURRENCY`.

## Caveats

- Single host, Docker on the same machine, so the "network hop" is a bridge, not
  a real network. Over a cross-node link, expect the PNG bytes (~80–200 KB per
  capture) to matter slightly more.
- The local page is synthetic: a fixed DOM with one small script. Real sites vary
  far more by content than by deployment shape.
- Numbers are from one machine, not a fleet; treat them as ratios, not capacity
  planning inputs.
