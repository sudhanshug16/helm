# syntax=docker/dockerfile:1
#
# helm-hub — Helm's self-hosted team server.
#
# Build from the repository root (the hub depends on the @helm/protocol workspace):
#   docker build -f packages/hub/Dockerfile -t helm-hub --build-arg HELM_BUILD_VERSION=$(git describe --tags) .
# or use deploy/hub/docker-compose.yml.

ARG BUN_VERSION=1.4.3

# --- build: install workspace deps from the lockfile, bundle the hub --------
FROM oven/bun:${BUN_VERSION}-slim AS build
WORKDIR /app

# Manifests first so the dependency layer caches across source edits.
COPY package.json bun.lock tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/hub/package.json packages/hub/
RUN bun install --frozen-lockfile --filter @helm/hub

COPY packages/protocol packages/protocol
COPY packages/hub packages/hub
# `bun build` bundles hono, zod and @helm/protocol into dist/ — no node_modules at runtime.
RUN bun run --cwd packages/hub build

# --- runtime ----------------------------------------------------------------
FROM oven/bun:${BUN_VERSION}-slim AS runtime

# git: the hub's built-in Git smart-HTTP server shells out to `git http-backend`.
# curl: HEALTHCHECK. ca-certificates: TLS to upstream OAuth & vendor APIs.
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=build /app/packages/hub/dist ./packages/hub/dist

ENV NODE_ENV=production \
    HELM_HUB_HOST=0.0.0.0 \
    HELM_HUB_PORT=4343 \
    HELM_HUB_DATA_DIR=/data

# What the Hub says it is, in /healthz and the dashboard. Without it that is "dev".
ARG HELM_BUILD_VERSION
ENV HELM_BUILD_VERSION=$HELM_BUILD_VERSION

# Database, admin key, and git repos live in /data.
RUN mkdir -p /data && chown bun:bun /data && chmod 700 /data
USER bun
VOLUME ["/data"]
EXPOSE 4343

# Both 200 (healthy) and 503 (running with a startup notice that needs admin attention) mean the Hub process is alive and serving requests; do not restart or avoid it.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD code=$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:${HELM_HUB_PORT:-4343}/healthz") && { [ "$code" = "200" ] || [ "$code" = "503" ]; } || exit 1

CMD ["bun", "packages/hub/dist/cli.js"]
