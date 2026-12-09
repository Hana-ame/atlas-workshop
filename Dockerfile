# syntax=docker/dockerfile:1

ARG NODE_BASE_IMAGE=node:22-bookworm-slim

# ── Shared Git Base for Node.js Builders ─────────────────────────────────────
FROM ${NODE_BASE_IMAGE} AS git-base

RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# ── Build Stage 1: Atlas Hybrid Canvas ───────────────────────────────────────
FROM git-base AS atlas-builder

ARG ATLAS_REPO=https://github.com/Hana-ame/atlas-hybrid-canvas.git
ARG ATLAS_BUILD_REF=main
ARG VITE_BACKEND_WS_URL=/ws
ARG VITE_FORCE_BACKEND_PROXY=false
ARG VITE_ENABLE_WEBRTC_P2P=false
ARG VITE_PROXY_ALLOWED_HOSTS=api.github.com
ARG VITE_PROXY_RATE_LIMIT_PER_MIN=30
ARG VITE_MOCK_SAVE_KEY=""
ARG ATLAS_CACHEBUST=latest

WORKDIR /src/atlas
# cachebust 必须**被 RUN 引用**才算数。build arg 只在阶段里「声明」、不在任何指令里出现时，
# 改它的值不会让这层失效，clone 到的永远是上一次的 main —— 实测踩过：远端已 0.132.0，
# 镜像里还是 0.130.0，`docker compose build` 全程 CACHED、静默交付旧代码。
# 所以把 cachebust echo 进命令串，让它成为缓存键的一部分。
RUN --mount=type=cache,target=/root/.npm \
    echo "atlas cachebust=${ATLAS_CACHEBUST}" \
    && (git clone --depth 1 --branch "${ATLAS_BUILD_REF}" "${ATLAS_REPO}" . \
      || (git clone "${ATLAS_REPO}" . && git checkout "${ATLAS_BUILD_REF}")) \
    && npm ci --no-audit --no-fund \
    && VITE_BACKEND_WS_URL="${VITE_BACKEND_WS_URL}" \
       VITE_FORCE_BACKEND_PROXY="${VITE_FORCE_BACKEND_PROXY}" \
       VITE_ENABLE_WEBRTC_P2P="${VITE_ENABLE_WEBRTC_P2P}" \
       VITE_PROXY_ALLOWED_HOSTS="${VITE_PROXY_ALLOWED_HOSTS}" \
       VITE_PROXY_RATE_LIMIT_PER_MIN="${VITE_PROXY_RATE_LIMIT_PER_MIN}" \
       VITE_MOCK_SAVE_KEY="${VITE_MOCK_SAVE_KEY}" \
       npm run build \
    && npm run build:server \
    && npm run build:mcp \
    && npm prune --omit=dev \
    && npm cache clean --force

# ── Build Stage 2: git-gateway (Zero-Dependency Node.js) ─────────────────────
FROM git-base AS git-gateway-builder

ARG GIT_GATEWAY_REPO=https://github.com/Hana-ame/git-gateway.git
ARG GITGW_BUILD_REF=main
ARG GIT_GATEWAY_CACHEBUST=latest

WORKDIR /src/git-gateway
RUN echo "git-gateway cachebust=${GIT_GATEWAY_CACHEBUST}" \
    && { git clone --depth 1 --branch "${GITGW_BUILD_REF}" "${GIT_GATEWAY_REPO}" . \
      || (git clone "${GIT_GATEWAY_REPO}" . && git checkout "${GITGW_BUILD_REF}"); }

# ── Build Stage 3: pi-runner (Control Plane + Embedded /fn Engine) ───────────
FROM git-base AS pi-runner-builder

ARG PI_RUNNER_REPO=https://github.com/Hana-ame/pi-runner.git
ARG PI_BUILD_REF=main
ARG PI_RUNNER_CACHEBUST=latest

WORKDIR /src/pi-runner
RUN echo "pi-runner cachebust=${PI_RUNNER_CACHEBUST}" \
    && (git clone --depth 1 --branch "${PI_BUILD_REF}" "${PI_RUNNER_REPO}" . \
      || (git clone "${PI_RUNNER_REPO}" . && git checkout "${PI_BUILD_REF}")) \
    && (npm install --omit=dev --no-audit --no-fund || true) \
    && (npm cache clean --force || true)

# ── Build Stage 4: s3proxy (Zero-CGO Go Tiered S3 Engine) ────────────────────
FROM golang:1.26-alpine AS s3proxy-builder
ENV GOTOOLCHAIN=auto

ARG S3PROXY_REPO=https://github.com/Hana-ame/s3proxy.git
ARG S3_BUILD_REF=main
ARG S3PROXY_CACHEBUST=latest
ARG GOPROXY=https://goproxy.cn,https://goproxy.io,https://proxy.golang.org,direct

WORKDIR /src/s3proxy
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    apk add --no-cache git ca-certificates \
    && echo "s3proxy cachebust=${S3PROXY_CACHEBUST}" \
    && (git clone --depth 1 --branch "${S3_BUILD_REF}" "${S3PROXY_REPO}" . \
        || (git clone "${S3PROXY_REPO}" . && git checkout "${S3_BUILD_REF}")) \
    && for i in 1 2 3 4 5; do \
         echo "go mod download attempt $i"; \
         GOPROXY="${GOPROXY}" go mod download && break; \
         [ "$i" = "5" ] && exit 1; \
         sleep 3; \
       done \
    && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/s3-proxy ./cmd/s3-proxy \
    && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/s3-admin ./cmd/s3-admin

# ── Target 1: atlas (Canvas + WS + MCP, Node) ────────────────────────────────
FROM ${NODE_BASE_IMAGE} AS target-atlas
ENV NODE_ENV=production
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data/atlas && chown node:node /data/atlas
# Ordered by change frequency (low -> high) so app rebuilds reuse the node_modules layer
COPY --from=atlas-builder --chown=node:node /src/atlas/package.json /app/atlas/package.json
COPY --from=atlas-builder --chown=node:node /src/atlas/node_modules /app/atlas/node_modules
COPY --from=atlas-builder --chown=node:node /src/atlas/dist-server /app/atlas/dist-server
COPY --from=atlas-builder --chown=node:node /src/atlas/dist /app/atlas/dist
USER node
EXPOSE 8787
ENTRYPOINT ["node", "/app/atlas/dist-server/server.mjs"]

# ── Target 2: git-gateway (Node + git; sole container mounting gh:ro) ────────
FROM ${NODE_BASE_IMAGE} AS target-git-gateway
ENV NODE_ENV=production
RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data/git-gateway/content /data/git-gateway/bare-cache /app/defaults /home/node/.config/gh \
    && chown -R node:node /data/git-gateway /app/defaults /home/node
COPY --from=git-gateway-builder --chown=node:node /src/git-gateway/package.json /src/git-gateway/index.js /src/git-gateway/repos.txt /app/git-gateway/
COPY --from=git-gateway-builder --chown=node:node /src/git-gateway/src /app/git-gateway/src
COPY --chown=node:node config/repos.txt /app/defaults/repos.txt
USER node
EXPOSE 8000
ENTRYPOINT ["node", "/app/git-gateway/index.js"]

# ── Target 3: s3proxy (Pure Go on Alpine, ~15 MB) ────────────────────────────
FROM alpine:3.21 AS target-s3proxy
RUN apk add --no-cache ca-certificates curl \
    && adduser -D -u 1000 s3 \
    && mkdir -p /data/s3/state /data/s3/hot && chown -R s3:s3 /data/s3
COPY --from=s3proxy-builder --chmod=755 /out/s3-proxy /out/s3-admin /usr/local/bin/
COPY --chmod=755 scripts/s3-entrypoint.sh /usr/local/bin/s3-entrypoint.sh
USER s3
EXPOSE 9000
ENTRYPOINT ["/usr/local/bin/s3-entrypoint.sh"]

# ── Target 4: nginx (Minimal Alpine Edge Proxy, worker_processes 2) ──────────
FROM nginx:1.27-alpine AS target-nginx
RUN apk add --no-cache curl \
    && mkdir -p /var/cache/nginx /tmp \
    && chown -R nginx:nginx /var/cache/nginx /etc/nginx
COPY config/nginx.conf /etc/nginx/nginx.conf.template
COPY --chmod=755 scripts/nginx-entrypoint.sh /usr/local/bin/nginx-entrypoint.sh
USER nginx
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/nginx-entrypoint.sh"]

# ── Target 5: pi-runner (Control Plane + /fn Pool, zero pi CLI inside) ───────
FROM ${NODE_BASE_IMAGE} AS target-pi-runner
ENV NODE_ENV=production
RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data/pi-runner/functions /workspaces /app/defaults \
    && chown -R node:node /data/pi-runner /workspaces /app/defaults
COPY --from=pi-runner-builder --chown=node:node /src/pi-runner /app/pi-runner
COPY --chown=node:node elyfn-functions /app/defaults/elyfn-functions
COPY --chown=node:node --chmod=755 scripts/seed-elyfn-defaults.sh /usr/local/bin/seed-elyfn-defaults.sh
USER node
EXPOSE 4000
ENTRYPOINT ["/bin/sh", "-c", "/usr/local/bin/seed-elyfn-defaults.sh /app/defaults/elyfn-functions \"${PI_FN_BASE_DIR:-/data/pi-runner/functions}\" && exec node /app/pi-runner/index.js"]

# ── Target 6A: pi-sandbox-base (Shared Agent Cage Base + Custom Pi Overlay) ─
FROM ${NODE_BASE_IMAGE} AS target-pi-sandbox-base
ARG PI_AGENT_PACKAGE=@earendil-works/pi-coding-agent
ARG EXTRA_APT_PACKAGES=""
ARG EXTRA_NPM_GLOBALS=""
ENV PATH="/opt/pi-custom/bin:/home/node/.local/bin:${PATH}"
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       git ripgrep curl ca-certificates build-essential ${EXTRA_APT_PACKAGES} \
    && rm -rf /var/lib/apt/lists/* \
    && if [ -n "${PI_AGENT_PACKAGE}" ]; then npm install -g "${PI_AGENT_PACKAGE}"; fi \
    && if [ -n "${EXTRA_NPM_GLOBALS}" ]; then npm install -g ${EXTRA_NPM_GLOBALS}; fi \
    && npm cache clean --force \
    && mkdir -p /workspace /workspaces /opt/pi-custom /home/node/.pi /home/node/.cache /home/node/.local/bin \
    && chown -R node:node /workspace /workspaces /home/node
USER node
WORKDIR /workspace
CMD ["sleep", "infinity"]

# ── Target 6B: pi-sandbox-py (Base + Python / uv Layer) ──────────────────────
FROM target-pi-sandbox-base AS target-pi-sandbox-py
USER root
ARG EXTRA_UV_TOOLS=""
COPY --from=ghcr.io/astral-sh/uv:0.6.14 /uv /uvx /usr/local/bin/
RUN if [ -n "${EXTRA_UV_TOOLS}" ]; then \
      su - node -c "for t in ${EXTRA_UV_TOOLS}; do uv tool install \"\$t\"; done"; \
    fi
USER node

# ── Target 6C: pi-sandbox-js (Base + JS/TS pnpm/yarn Layer) ──────────────────
FROM target-pi-sandbox-base AS target-pi-sandbox-js
USER root
RUN corepack enable && corepack prepare pnpm@10.6.5 --activate
USER node

# ── Target 6D: pi-sandbox-polyglot (Stacked: Base + Python/uv + JS/pnpm) ─────
FROM target-pi-sandbox-py AS target-pi-sandbox-polyglot
USER root
RUN corepack enable && corepack prepare pnpm@10.6.5 --activate
USER node

# ── Target 7A/7B/7C: Read-Only Per-Room Language Toolchains (0 overlay2 lowerdir cost) ──
# Mount into any room container via:
#   - Docker 28+ Image Volume: --mount type=image,source=atlas-toolchain-py312:latest,destination=/opt/py,readonly
#   - Universal Named Volume:  -v toolchain_py312:/opt/py:ro (seeded once from these images)
FROM alpine:3.21 AS target-toolchain-py312
COPY --from=ghcr.io/astral-sh/uv:0.6.14 /uv /uvx /opt/py/bin/
RUN mkdir -p /opt/py/bin /opt/py/python && chmod 755 /opt/py/bin/uv /opt/py/bin/uvx

FROM node:22-bookworm-slim AS target-toolchain-node22
RUN corepack enable && corepack prepare pnpm@10.6.5 --activate \
    && mkdir -p /opt/node/bin /opt/node/lib \
    && cp -a /usr/local/bin/node /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/node/bin/ \
    && cp -a /usr/local/lib/node_modules /opt/node/lib/node_modules

FROM golang:1.26-alpine AS target-toolchain-go126
RUN mkdir -p /opt/go && cp -a /usr/local/go/. /opt/go/
