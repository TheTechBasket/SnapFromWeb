// Benchmark client for the screenshot API.
//
// Fires N single-URL captures at a fixed concurrency and reports latency
// percentiles. Every URL gets a unique query string so the same-hour screenshot
// cache never short-circuits a capture.
//
// Env: APP (base URL), TARGET (page URL), LABEL, N, CONC.
const APP = process.env.APP;
const TARGET = process.env.TARGET;
const LABEL = process.env.LABEL || 'run';
const N = Number(process.env.N || 30);
const CONC = Number(process.env.CONC || 5);

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[index]);
}

async function capture(url) {
  const started = performance.now();
  try {
    const response = await fetch(`${APP}/api/screenshot/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: [url] }),
      signal: AbortSignal.timeout(180_000),
    });
    const body = await response.json();
    const entry = body?.data?.urls?.[0];
    return {
      ms: performance.now() - started,
      ok: Boolean(entry?.screenshot),
      status: response.status,
      error: entry?.error,
    };
  } catch (error) {
    return { ms: performance.now() - started, ok: false, status: 0, error: String(error) };
  }
}

// Cold: the first capture after container start, so it includes browser
// launch (in-process) or connect (sidecar) plus the first render.
const cold = await capture(`${TARGET}?bench=cold-${Date.now()}`);

const startedAt = performance.now();
let next = 0;
const results = [];
async function worker(id) {
  while (true) {
    const index = next++;
    if (index >= N) return;
    results.push(await capture(`${TARGET}?bench=${LABEL}-${id}-${index}-${Date.now()}`));
  }
}
await Promise.all(Array.from({ length: CONC }, (_, id) => worker(id)));
const totalMs = performance.now() - startedAt;

const ok = results.filter((r) => r.ok);
const failed = results.filter((r) => !r.ok);
const latencies = ok.map((r) => r.ms).sort((a, b) => a - b);

console.log(
  JSON.stringify({
    label: LABEL,
    target: TARGET,
    concurrency: CONC,
    requested: N,
    succeeded: ok.length,
    failed: failed.length,
    coldMs: Math.round(cold.ms),
    coldOk: cold.ok,
    totalMs: Math.round(totalMs),
    rps: Number((ok.length / (totalMs / 1000)).toFixed(2)),
    meanMs: latencies.length
      ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
      : 0,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    maxMs: latencies.length ? Math.round(latencies[latencies.length - 1]) : 0,
    errors: failed.slice(0, 3).map((f) => `${f.status} ${f.error ?? ''}`.trim()),
  }),
);
