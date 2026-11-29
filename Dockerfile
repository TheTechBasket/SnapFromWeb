# syntax=docker/dockerfile:1

ARG NODE_VERSION=22

# ---------------------------------------------------------------------------
# Base: Node + pnpm, shared by the build stages.
# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH
RUN corepack enable
WORKDIR /app

# ---------------------------------------------------------------------------
# Full dependency install (needed for the Astro build).
# ---------------------------------------------------------------------------
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile

# ---------------------------------------------------------------------------
# Build the Astro server bundle.
# ---------------------------------------------------------------------------
FROM deps AS build
COPY . .
ENV NODE_ENV=production
# Baked into sitemap.xml at build time (robots.txt is generated at request time
# from the runtime SITE_URL).
ARG SITE_URL
ENV SITE_URL=${SITE_URL}
RUN pnpm build

# ---------------------------------------------------------------------------
# Production-only dependencies (no devDeps, no test/build tooling).
# ---------------------------------------------------------------------------
FROM base AS prod-deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --prod

# ---------------------------------------------------------------------------
# `app`: the server without a browser. Use this target with a browser host
# (Dockerfile.browser + BROWSER_WS_ENDPOINT) for a smaller, faster-to-deploy
# app image. ~467 MB vs ~843 MB for the all-in-one image.
# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS app
WORKDIR /app
ENV NODE_ENV=production \
    HEADLESS_BROWSER=true \
    HOST=0.0.0.0 \
    PORT=4321 \
    SCREENSHOTS_DIR=/data/i \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/package.json ./package.json

# Screenshots live on a volume so image layers stay small and read-only.
# npm is not needed to run the server (only to build it).
RUN install -d -o node -g node /data/i \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

USER node
EXPOSE 4321

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4321)+'/api/health/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "./dist/server/entry.mjs"]

# ---------------------------------------------------------------------------
# `all-in-one` (default target): app + Chromium, for single-container deploys.
# ---------------------------------------------------------------------------
FROM app AS all-in-one

USER root
COPY docker/browser-deps.txt /tmp/browser-deps.txt

# Curated runtime libraries instead of `patchright install --with-deps`, which
# would add ~230 MB of desktop/GPU/X-server packages this browser never loads.
# See docker/browser-deps.txt.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        $(grep -v '^#' /tmp/browser-deps.txt | xargs) \
    && rm -rf /var/lib/apt/lists/* /tmp/browser-deps.txt

# `--only-shell` installs chromium-headless-shell (no full Chrome, no UI), and
# the CLI is invoked directly so pnpm is not needed at runtime. ffmpeg is unused
# (no video recording), so it is removed again.
RUN node ./node_modules/patchright/cli.js install --only-shell chromium \
    && rm -rf /ms-playwright/ffmpeg-* /root/.cache /tmp/*

RUN install -d -o node -g node /data/i

USER node
