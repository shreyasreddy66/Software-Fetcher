# Software Fetcher — single-image container.
# The backend serves the built React UI + JSON API on one port AND runs the
# daily scheduler (and the SPOCC audit) in the same process.
#
# IMPORTANT: build with the REPO ROOT as the build context so the workspace
# root package.json + lockfile are available for a cached, reproducible install.
#
# Base image is pulled from Harbor (a signed Node image). Host + repo path are
# build args, matching the shared Enterprise-GIS build pipeline, which passes
#   --build-arg REGISTRY_HOST=$HARBOR_HOST
#   REGISTRY_HOST - Harbor host for the base image (required)
#   NODE_REPO     - path to the node repo within Harbor
#   NODE_TAG      - a specific, signed node tag
#
# The private @Enterprise-GIS/spocc-check package (needed for a live SPOCC
# audit) is installed from the GitLab npm registry. The auth token is provided
# as a BuildKit SECRET named "npm_token" (never a build-arg / ENV), so it is
# NOT baked into any image layer:
#   DOCKER_BUILDKIT=1 docker build \
#     --build-arg REGISTRY_HOST=<harbor-host> \
#     --secret id=npm_token,env=NPM_TOKEN \
#     -t software-fetcher .
# The GitLab instance uses an internal CA; the build sets strict-ssl=false for
# the install (see docs/CONTAINER-BUILD.md for the CA-based alternative).

ARG REGISTRY_HOST
ARG NODE_REPO=core_containers/base/node
ARG NODE_TAG=24.20.0-ubi9

# ---- Stage 1: build the React frontend --------------------------------------
FROM ${REGISTRY_HOST}/${NODE_REPO}:${NODE_TAG} AS build
WORKDIR /app

# Copy manifests first for better layer caching, then the sources. The frontend
# build needs the whole workspace (root + both packages) so Vite + deps resolve.
COPY package.json package-lock.json* ./
COPY packages/fetcher/package.json ./packages/fetcher/
COPY packages/frontend/package.json ./packages/frontend/

# Full install (dev deps needed to build the UI). spocc-check is a dependency of
# the fetcher workspace, so authenticate to the GitLab npm registry using the
# mounted secret. Writing .npmrc inside the RUN (then removing it) keeps the
# token out of every image layer.
RUN --mount=type=secret,id=npm_token \
    sh -eu -c '\
      if [ -f /run/secrets/npm_token ]; then \
        TOKEN="$(cat /run/secrets/npm_token)"; \
        { \
          echo "@Enterprise-GIS:registry=https://gitlab.dso.xc.nga.mil/api/v4/packages/npm/"; \
          echo "//gitlab.dso.xc.nga.mil/api/v4/packages/npm/:_authToken=${TOKEN}"; \
          echo "strict-ssl=false"; \
        } > .npmrc; \
      fi; \
      if [ -f package-lock.json ]; then npm ci; else npm install; fi; \
      rm -f .npmrc'

# Bring in the sources and build the frontend bundle.
COPY packages/ ./packages/
RUN npm run build:ui

# ---- Stage 2: slim runtime --------------------------------------------------
FROM ${REGISTRY_HOST}/${NODE_REPO}:${NODE_TAG} AS runtime
ENV NODE_ENV=production
WORKDIR /app

# Root + fetcher manifests, then production-only install (skips the frontend
# build toolchain and devDeps). spocc-check (a prod dependency) is installed
# from the GitLab registry using the same mounted secret. node-notifier is
# optional and degrades to log-only in a headless container.
COPY package.json package-lock.json* ./
COPY packages/fetcher/package.json ./packages/fetcher/
RUN --mount=type=secret,id=npm_token \
    sh -eu -c '\
      if [ -f /run/secrets/npm_token ]; then \
        TOKEN="$(cat /run/secrets/npm_token)"; \
        { \
          echo "@Enterprise-GIS:registry=https://gitlab.dso.xc.nga.mil/api/v4/packages/npm/"; \
          echo "//gitlab.dso.xc.nga.mil/api/v4/packages/npm/:_authToken=${TOKEN}"; \
          echo "strict-ssl=false"; \
        } > .npmrc; \
      fi; \
      if [ -f package-lock.json ]; then \
        npm ci --omit=dev --workspace @software-fetcher/fetcher --include-workspace-root; \
      else \
        npm install --omit=dev --workspace @software-fetcher/fetcher --include-workspace-root; \
      fi; \
      rm -f .npmrc'

# Backend source + config.
COPY packages/fetcher/src ./packages/fetcher/src
COPY packages/fetcher/config ./packages/fetcher/config

# The built UI from stage 1 (served by the backend at "/").
COPY --from=build /app/packages/frontend/dist ./packages/frontend/dist

# Run as a non-root user. The UBI9-based Node base image is minimal and ships
# neither a "node" user nor shadow-utils (no groupadd/useradd), so instead of
# creating a named user we run as an arbitrary numeric UID in the root group
# (0) — the standard UBI/OpenShift pattern. The runtime data dirs (mounted as
# volumes in compose) and /app are made group-writable so UID 1000, or any
# arbitrary UID OpenShift may assign, can write to them.
RUN mkdir -p ./packages/fetcher/state ./packages/fetcher/downloads ./packages/fetcher/logs \
    && chown -R 1000:0 /app \
    && chmod -R g=u /app

EXPOSE 8787

# Run as the non-root numeric user created above (UID 1000, group 0).
USER 1000:0

# Liveness: the API answers on /api/status once the server is up.
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:8787/api/status').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]

# Combined mode: serve UI + API on 0.0.0.0:8787 AND run the scheduler + audit.
# HOST/PORT/SCHEDULE, SMTP_*/NEXUS_*/DOWNLOAD_DIR and SPOCC_SIMULATED/
# SPOCC_API_TOKEN are configurable via env.
ENV HOST=0.0.0.0 PORT=8787
CMD ["node", "packages/fetcher/src/index.js", "--serve", "--daemon"]
