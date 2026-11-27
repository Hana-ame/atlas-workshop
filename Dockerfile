# syntax=docker/dockerfile:1

ARG NODE_BASE_IMAGE=node:22-bookworm-slim

# ── Build Stage 1: Atlas Hybrid Canvas ───────────────────────────────────────
FROM ${NODE_BASE_IMAGE} AS atlas-builder

ARG ATLAS_REPO=https://github.com/Hana-ame/atlas-hybrid-canvas.git
ARG ATLAS_REF=main
# Relative "/ws" auto-resolves ws(s)://<current-host>/ws at runtime (no rebuild needed for HTTPS/custom domains)
ARG VITE_BACKEND_WS_URL=/ws
ARG VITE_FORCE_BACKEND_PROXY=false
ARG VITE_ENABLE_WEBRTC_P2P=false
ARG VITE_PROXY_ALLOWED_HOSTS=httpbin.org,api.github.com
ARG VITE_PROXY_RATE_LIMIT_PER_MIN=30
ARG VITE_MOCK_SAVE_KEY=""

RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

ARG ATLAS_CACHEBUST=v107
WORKDIR /src/atlas
RUN git clone --depth 1 --branch "${ATLAS_REF}" "${ATLAS_REPO}" . \
    || (git clone "${ATLAS_REPO}" . && git checkout "${ATLAS_REF}")

RUN npm ci
RUN VITE_BACKEND_WS_URL="${VITE_BACKEND_WS_URL}" \
    VITE_FORCE_BACKEND_PROXY="${VITE_FORCE_BACKEND_PROXY}" \
    VITE_ENABLE_WEBRTC_P2P="${VITE_ENABLE_WEBRTC_P2P}" \
    VITE_PROXY_ALLOWED_HOSTS="${VITE_PROXY_ALLOWED_HOSTS}" \
    VITE_PROXY_RATE_LIMIT_PER_MIN="${VITE_PROXY_RATE_LIMIT_PER_MIN}" \
    VITE_MOCK_SAVE_KEY="${VITE_MOCK_SAVE_KEY}" \
    npm run build \
    && npm run build:server \
    && npm run build:mcp \
    && npm prune --omit=dev

# ── Build Stage 2: elyfn ─────────────────────────────────────────────────────
FROM ${NODE_BASE_IMAGE} AS elyfn-builder

ARG ELYFN_REPO=https://github.com/Hana-ame/elyfn.git
ARG ELYFN_REF=master

RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

ARG ELYFN_CACHEBUST=v2.3.4
WORKDIR /src/elyfn
RUN git clone --depth 1 --branch "${ELYFN_REF}" "${ELYFN_REPO}" . \
    || (git clone "${ELYFN_REPO}" . && git checkout "${ELYFN_REF}")

RUN npm install --omit=dev && npm cache clean --force

# ── Build Stage 3: git-gateway (Zero-Dependency Node.js, ZERO Python!) ───────
FROM ${NODE_BASE_IMAGE} AS git-gateway-builder

ARG GIT_GATEWAY_REPO=https://github.com/Hana-ame/git-gateway.git
ARG GIT_GATEWAY_REF=main

RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /src/git-gateway
RUN git clone --depth 1 --branch "${GIT_GATEWAY_REF}" "${GIT_GATEWAY_REPO}" . \
    || (git clone "${GIT_GATEWAY_REPO}" . && git checkout "${GIT_GATEWAY_REF}")

# ── Runtime Stage: Slim Pure-Node Single-Container Image (0 Python!) ─────────
FROM ${NODE_BASE_IMAGE} AS runtime

ENV NODE_ENV=production

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       nginx \
       git \
       poppler-utils \
       ca-certificates \
       curl \
       gpg \
    && mkdir -p -m 755 /etc/apt/keyrings \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
       -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
    && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
       > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends gh \
    && apt-get purge -y --auto-remove gpg \
    && rm -rf /var/lib/apt/lists/*

# Built applications (all 3 services run on Node.js)
COPY --from=atlas-builder --chown=node:node /src/atlas/package.json /app/atlas/package.json
COPY --from=atlas-builder --chown=node:node /src/atlas/node_modules /app/atlas/node_modules
COPY --from=atlas-builder --chown=node:node /src/atlas/dist /app/atlas/dist
COPY --from=atlas-builder --chown=node:node /src/atlas/dist-server /app/atlas/dist-server

COPY --from=elyfn-builder --chown=node:node /src/elyfn/package.json /app/elyfn/package.json
COPY --from=elyfn-builder --chown=node:node /src/elyfn/node_modules /app/elyfn/node_modules
COPY --from=elyfn-builder --chown=node:node /src/elyfn/index.js /app/elyfn/index.js
COPY --from=elyfn-builder --chown=node:node /src/elyfn/server.js /app/elyfn/server.js
COPY --from=elyfn-builder --chown=node:node /src/elyfn/app.js /app/elyfn/app.js
COPY --from=elyfn-builder --chown=node:node /src/elyfn/adapter.js /app/elyfn/adapter.js
COPY --from=elyfn-builder --chown=node:node /src/elyfn/config.js /app/elyfn/config.js
COPY --from=elyfn-builder --chown=node:node /src/elyfn/handlers /app/elyfn/handlers
COPY --from=elyfn-builder --chown=node:node /src/elyfn/utils /app/elyfn/utils
COPY --from=elyfn-builder --chown=node:node /src/elyfn/examples /app/elyfn/examples

COPY --from=git-gateway-builder --chown=node:node /src/git-gateway/package.json /app/git-gateway/package.json
COPY --from=git-gateway-builder --chown=node:node /src/git-gateway/index.js /app/git-gateway/index.js
COPY --from=git-gateway-builder --chown=node:node /src/git-gateway/src /app/git-gateway/src
COPY --from=git-gateway-builder --chown=node:node /src/git-gateway/repos.txt /app/git-gateway/repos.txt

# Reverse proxy, process supervisor, defaults, backup, and entrypoint
COPY config/nginx.conf /etc/nginx/nginx.conf
COPY config/repos.txt /app/defaults/repos.txt
COPY scripts/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY scripts/launcher.js /usr/local/bin/launcher.js
COPY scripts/backup.sh /usr/local/bin/backup.sh

RUN chmod 755 /usr/local/bin/entrypoint.sh /usr/local/bin/launcher.js /usr/local/bin/backup.sh \
    && mkdir -p /data/atlas /data/elyfn /data/git-gateway/content /home/node/.config/gh \
    && chown -R node:node /app /data /home/node

USER node

EXPOSE 8080

VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -fsS http://127.0.0.1:8080/api/health >/dev/null \
     && curl -fsS -H "Host: fn.localhost" http://127.0.0.1:8080/ >/dev/null \
     && curl -fsS http://127.0.0.1:8080/health >/dev/null

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
