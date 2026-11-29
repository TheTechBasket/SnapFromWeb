#!/usr/bin/env bash
# A/B benchmark: all-in-one image vs app image + shared browser host.
#
#   ./bench/run.sh              # 1 round per scenario
#   ROUNDS=3 ./bench/run.sh     # run-to-run spread
#
# Everything is held constant except where Chromium runs: same app code, same
# tags/limits, same target, same concurrency. The local page is served from a
# container on the same Docker network, so no internet variance is involved;
# example.com is included as a realistic reference.
#
# Output: JSON per scenario on stdout, plus a peak memory line per mode.
set -uo pipefail

BENCH=$(cd "$(dirname "$0")" && pwd)
PORT=${PORT:-4405}
ROUNDS=${ROUNDS:-1}
LOCAL_N=${LOCAL_N:-30}
LOCAL_CONC=${LOCAL_CONC:-5}
EXAMPLE_N=${EXAMPLE_N:-12}
EXAMPLE_CONC=${EXAMPLE_CONC:-4}
APP_IMAGE=${APP_IMAGE:-snapfromweb:app}
ALLINONE_IMAGE=${ALLINONE_IMAGE:-snapfromweb:local}
BROWSER_IMAGE=${BROWSER_IMAGE:-snapfromweb-browser:local}
CLIENT_IMAGE=${CLIENT_IMAGE:-node:22-bookworm-slim}

docker network inspect bench >/dev/null 2>&1 || docker network create bench >/dev/null
docker rm -f bench-page >/dev/null 2>&1
docker run -d --name bench-page --network bench -v "$BENCH/page.mjs:/page.mjs:ro" \
  "$CLIENT_IMAGE" node /page.mjs >/dev/null

# Chromium HTTPS-upgrades single-label hosts such as http://bench-page/, so the
# target is addressed by IP (see docs/benchmarks.md).
PAGE_IP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' bench-page)
docker run --rm --network bench "$CLIENT_IMAGE" \
  node -e "fetch('http://${PAGE_IP}/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" \
  || { echo "benchmark page is not serving on http://${PAGE_IP}" >&2; exit 1; }

mem_usage() {
  local name=$1
  docker stats --no-stream --format '{{.MemUsage}}' "$name" 2>/dev/null | awk '{print $1}' | sed 's/MiB//' ||
    echo 0
}

run_bench() {
  docker run --rm --network bench -v "$BENCH/bench.mjs:/bench.mjs:ro" \
    -e APP=http://app:4321 -e TARGET="$2" -e LABEL="$1" -e N="$3" -e CONC="$4" \
    "$CLIENT_IMAGE" node /bench.mjs
}

run_mode() {
  local mode=$1
  docker rm -f app browser >/dev/null 2>&1

  if [ "$mode" = sidecar ]; then
    docker run -d --name browser --network bench --shm-size=1g \
      -e BROWSER_WS_PATH=bench "$BROWSER_IMAGE" >/dev/null
    for _ in $(seq 1 90); do
      [ "$(docker inspect -f '{{.State.Health.Status}}' browser 2>/dev/null)" = healthy ] && break
      sleep 1
    done
    docker run -d --name app --network bench -p "${PORT}:4321" --shm-size=1g \
      -e SITE_URL="http://localhost:${PORT}" -e BROWSER_WS_ENDPOINT=ws://browser:3000/bench \
      -e ALLOW_PRIVATE_HOSTS=true -e RATE_LIMIT_MAX=1000000 -e MAX_CONCURRENCY="${LOCAL_CONC}" \
      "$APP_IMAGE" >/dev/null
  else
    docker run -d --name app --network bench -p "${PORT}:4321" --shm-size=1g \
      -e SITE_URL="http://localhost:${PORT}" -e HEADLESS_BROWSER=true \
      -e ALLOW_PRIVATE_HOSTS=true -e RATE_LIMIT_MAX=1000000 -e MAX_CONCURRENCY="${LOCAL_CONC}" \
      "$ALLINONE_IMAGE" >/dev/null
  fi

  for _ in $(seq 1 120); do
    curl -fsS -m 2 "http://127.0.0.1:${PORT}/api/health/" >/dev/null 2>&1 && break
    sleep 1
  done

  local peak_app=0 peak_browser=0
  local ram_log
  ram_log=$(mktemp)
  (for _ in $(seq 1 600); do
    echo "$(mem_usage app) $(mem_usage browser)"
    sleep 1
  done >"$ram_log") &
  local sampler=$!

  for round in $(seq 1 "$ROUNDS"); do
    run_bench "$mode-local-r${round}" "http://${PAGE_IP}" "$LOCAL_N" "$LOCAL_CONC"
  done

  # example.com runs last so the local numbers always start from a cold browser.
  run_bench "$mode-example" "https://example.com" "$EXAMPLE_N" "$EXAMPLE_CONC"

  kill "$sampler" 2>/dev/null
  wait "$sampler" 2>/dev/null

  while read -r app_mem browser_mem; do
    [ -z "${app_mem:-}" ] && continue
    peak_app=$(awk -v v="${app_mem:-0}" -v m="$peak_app" 'BEGIN{print (v+0>m+0)?v+0:m+0}')
    peak_browser=$(awk -v v="${browser_mem:-0}" -v m="$peak_browser" 'BEGIN{print (v+0>m+0)?v+0:m+0}')
  done <"$ram_log"
  rm -f "$ram_log"

  echo "MEMORY $mode app=${peak_app}MiB browser=${peak_browser}MiB total=$(awk -v a="$peak_app" -v b="$peak_browser" 'BEGIN{print a+b}')MiB"
  docker rm -f app browser >/dev/null 2>&1
}

run_mode allinone
run_mode sidecar
docker rm -f bench-page >/dev/null 2>&1
