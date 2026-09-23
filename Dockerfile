# Software Fetcher — single-image container (Option A):
# the backend serves the built React UI + JSON API on one port AND runs the
# daily scheduler in the same process.
#
# Build:  docker build -t software-fetcher .
# Run:    docker run -d -p 8787:8787 -v sf-state:/app/packages/fetcher/state \
#           -v sf-downloads:/app/packages/fetcher/downloads software-fetcher
# (or use docker-compose.yml)

# ---- Stage 1: build the React frontend --------------------------------------
FROM node:20-alpine AS build
WORKDIR /app

# Install the whole workspace (root + both packages) so Vite + its deps resolve.
# Copy manifests first for better layer caching, then the sources.
COPY package.json package-lock.json* ./
COPY packages/fetcher/package.json ./packages/fetcher/
COPY packages/frontend/package.json ./packages/frontend/

# Full install (dev deps needed to build the UI). If no lockfile is present,
# fall back to `npm install`.
RUN npm ci || npm install

# Bring in the sources and build the frontend bundle.
COPY packages/ ./packages/
RUN npm run build:ui

# ---- Stage 2: slim runtime --------------------------------------------------
FROM node:20-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app

# Root + fetcher manifests, then production-only install (skips the frontend
# build toolchain and devDeps). node-notifier is optional and degrades to
# log-only in a headless container.
COPY package.json package-lock.json* ./
COPY packages/fetcher/package.json ./packages/fetcher/
RUN npm ci --omit=dev --workspace @software-fetcher/fetcher --include-workspace-root \
    || npm install --omit=dev --workspace @software-fetcher/fetcher --include-workspace-root

# Backend source + config.
COPY packages/fetcher/src ./packages/fetcher/src
COPY packages/fetcher/config ./packages/fetcher/config

# The built UI from stage 1 (served by the backend at "/").
COPY --from=build /app/packages/frontend/dist ./packages/frontend/dist

# Runtime data dirs (mounted as volumes in compose so they persist).
RUN mkdir -p ./packages/fetcher/state ./packages/fetcher/downloads ./packages/fetcher/logs

EXPOSE 8787

# Combined mode: serve UI + API on 0.0.0.0:8787 AND run the scheduler.
# HOST/PORT/SCHEDULE and SMTP_*/NEXUS_*/DOWNLOAD_DIR are configurable via env.
ENV HOST=0.0.0.0 PORT=8787
CMD ["node", "packages/fetcher/src/index.js", "--serve", "--daemon"]
