# syntax=docker/dockerfile:1

ARG NODE_BASE_IMAGE=node:22-bookworm-slim

# ── Shared Git Base for Node.js Builders (avoids repeating apt-get 4x) ───────
FROM ${NODE_BASE_IMAGE} AS git-base

RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# ── Build Stage 1: Atlas Hybrid Canvas ───────────────────────────────────────
FROM git-base AS atlas-builder

ARG ATLAS_REPO=https://github.com/Hana-ame/atlas-hybrid-canvas.git
ARG ATLAS_REF=main
# Relative "/ws" auto-resolves ws(s)://<current-host>/ws at runtime (no rebuild needed for HTTPS/custom domains)
ARG VITE_BACKEND_WS_URL=/ws
ARG VITE_FORCE_BACKEND_PROXY=false
ARG VITE_ENABLE_WEBRTC_P2P=false
ARG VITE_PROXY_ALLOWED_HOSTS=httpbin.org,api.github.com
ARG VITE_PROXY_RATE_LIMIT_PER_MIN=30
ARG VITE_MOCK_SAVE_KEY=""
ARG ATLAS_CACHEBUST=latest

WORKDIR /src/atlas
RUN (git clone --depth 1 --branch "${ATLAS_REF}" "${ATLAS_REPO}" . \
      || (git clone "${ATLAS_REPO}" . && git checkout "${ATLAS_REF}")) \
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

# ── Build Stage 2: elyfn ─────────────────────────────────────────────────────
FROM git-base AS elyfn-builder

ARG ELYFN_REPO=https://github.com/Hana-ame/elyfn.git
ARG ELYFN_REF=master
ARG ELYFN_CACHEBUST=latest

WORKDIR /src/elyfn
RUN (git clone --depth 1 --branch "${ELYFN_REF}" "${ELYFN_REPO}" . \
      || (git clone "${ELYFN_REPO}" . && git checkout "${ELYFN_REF}")) \
    && npm install --omit=dev --no-audit --no-fund \
    && npm cache clean --force

# ── Build Stage 3: git-gateway (Zero-Dependency Node.js, ZERO Python!) ───────
FROM git-base AS git-gateway-builder

ARG GIT_GATEWAY_REPO=https://github.com/Hana-ame/git-gateway.git
ARG GIT_GATEWAY_REF=main
ARG GIT_GATEWAY_CACHEBUST=latest

WORKDIR /src/git-gateway
RUN git clone --depth 1 --branch "${GIT_GATEWAY_REF}" "${GIT_GATEWAY_REPO}" . \
    || (git clone "${GIT_GATEWAY_REPO}" . && git checkout "${GIT_GATEWAY_REF}")

# ── Build Stage 4: pi-runner (Zero-Dependency Node.js Pi RPC Bridge) ─────────
FROM git-base AS pi-runner-builder

ARG PI_RUNNER_REPO=https://github.com/Hana-ame/pi-runner.git
ARG PI_RUNNER_REF=main
ARG PI_RUNNER_CACHEBUST=latest

WORKDIR /src/pi-runner
RUN git clone --depth 1 --branch "${PI_RUNNER_REF}" "${PI_RUNNER_REPO}" . \
    || (git clone "${PI_RUNNER_REPO}" . && git checkout "${PI_RUNNER_REF}")

# ── Build Stage 5: s3proxy (Zero-CGO Go S3 Storage Engine) ───────────────────
FROM golang:1.26-alpine AS s3proxy-builder
ENV GOTOOLCHAIN=auto

ARG S3PROXY_REPO=https://github.com/Hana-ame/s3proxy.git
ARG S3PROXY_REF=main
ARG S3PROXY_CACHEBUST=latest

# GOPROXY: 默认直连 proxy.golang.org 在受限网络下会 dial tcp i/o timeout；
# modernc.org/{sqlite,libc} 等大模块跨网传输偶发 `tls: bad record MAC`。
# 故用国内镜像优先 + 官方回退，并对下载做 5 次重试。海外 CI 可
# --build-arg GOPROXY=https://proxy.golang.org,direct 覆盖。
ARG GOPROXY=https://goproxy.cn,https://goproxy.io,https://proxy.golang.org,direct

WORKDIR /src/s3proxy
RUN apk add --no-cache git ca-certificates \
    && (git clone --depth 1 --branch "${S3PROXY_REF}" "${S3PROXY_REPO}" . \
        || (git clone "${S3PROXY_REPO}" . && git checkout "${S3PROXY_REF}")) \
    && for i in 1 2 3 4 5; do \
         echo "go mod download attempt $$i"; \
         GOPROXY="${GOPROXY}" go mod download && break; \
         [ "$$i" = "5" ] && exit 1; \
         sleep 3; \
       done \
    && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/s3-proxy ./cmd/s3-proxy \
    && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/s3-admin ./cmd/s3-admin

# ── Stage 6: Assemble Final Rootfs Overlay (squashes 30+ COPY + chown layers) ─
FROM ${NODE_BASE_IMAGE} AS rootfs

RUN --mount=type=bind,from=atlas-builder,source=/src/atlas,target=/mnt/atlas \
    --mount=type=bind,from=elyfn-builder,source=/src/elyfn,target=/mnt/elyfn \
    --mount=type=bind,from=git-gateway-builder,source=/src/git-gateway,target=/mnt/git-gateway \
    --mount=type=bind,from=pi-runner-builder,source=/src/pi-runner,target=/mnt/pi-runner \
    --mount=type=bind,from=s3proxy-builder,source=/out,target=/mnt/s3proxy \
    --mount=type=bind,source=.,target=/mnt/ctx \
    set -eu \
    && mkdir -p \
         /rootfs/app/atlas \
         /rootfs/app/elyfn \
         /rootfs/app/git-gateway \
         /rootfs/app/pi-runner \
         /rootfs/app/defaults \
         /rootfs/etc/nginx \
         /rootfs/usr/local/bin \
         /rootfs/data/atlas \
         /rootfs/data/elyfn \
         /rootfs/data/git-gateway/content \
         /rootfs/data/pi-runner \
         /rootfs/data/s3/state \
         /rootfs/data/s3/hot \
         /rootfs/home/node/.config/gh \
    && cp -a /mnt/atlas/package.json /mnt/atlas/node_modules /mnt/atlas/dist /mnt/atlas/dist-server /rootfs/app/atlas/ \
    && cp -a /mnt/elyfn/package.json /mnt/elyfn/node_modules /mnt/elyfn/index.js /mnt/elyfn/server.js /mnt/elyfn/app.js /mnt/elyfn/adapter.js /mnt/elyfn/config.js /mnt/elyfn/handlers /mnt/elyfn/utils /mnt/elyfn/examples /rootfs/app/elyfn/ \
    && cp -a /mnt/git-gateway/package.json /mnt/git-gateway/index.js /mnt/git-gateway/src /mnt/git-gateway/repos.txt /rootfs/app/git-gateway/ \
    && cp -a /mnt/pi-runner/package.json /mnt/pi-runner/index.js /mnt/pi-runner/src /rootfs/app/pi-runner/ \
    && cp -a /mnt/s3proxy/s3-proxy /mnt/s3proxy/s3-admin /rootfs/usr/local/bin/ \
    && cp -a /mnt/ctx/config/nginx.conf /rootfs/etc/nginx/nginx.conf \
    && cp -a /mnt/ctx/config/repos.txt /rootfs/app/defaults/repos.txt \
    && cp -a /mnt/ctx/elyfn-functions /rootfs/app/defaults/elyfn-functions \
    && cp -a /mnt/ctx/scripts/entrypoint.sh /mnt/ctx/scripts/launcher.js /mnt/ctx/scripts/backup.sh /mnt/ctx/scripts/seed-elyfn-defaults.sh /rootfs/usr/local/bin/ \
    && chmod 755 \
         /rootfs/usr/local/bin/entrypoint.sh \
         /rootfs/usr/local/bin/launcher.js \
         /rootfs/usr/local/bin/backup.sh \
         /rootfs/usr/local/bin/seed-elyfn-defaults.sh \
         /rootfs/usr/local/bin/s3-proxy \
         /rootfs/usr/local/bin/s3-admin \
    && chown -R node:node \
         /rootfs/app \
         /rootfs/data \
         /rootfs/home/node \
         /rootfs/usr/local/bin/s3-proxy \
         /rootfs/usr/local/bin/s3-admin

# ── Runtime Stage: Minimal-Layer Pure-Node Single-Container Image (0 Python!) ─
# Adds only 2 filesystem layers on top of node:22-bookworm-slim:
#   1. System runtime packages (nginx, git, poppler-utils, ca-certificates, curl)
#   2. Pre-owned, pre-chmodded application rootfs overlay
FROM ${NODE_BASE_IMAGE} AS runtime

ENV NODE_ENV=production

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       nginx \
       git \
       poppler-utils \
       ca-certificates \
       curl \
    && rm -rf /var/lib/apt/lists/*

COPY --from=rootfs /rootfs/ /

USER node

EXPOSE 8080

VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -fsS http://127.0.0.1:8080/api/health >/dev/null \
     && curl -fsS -H "Host: fn.localhost" http://127.0.0.1:8080/ >/dev/null \
     && curl -fsS http://127.0.0.1:8080/health >/dev/null \
     && curl -fsS http://127.0.0.1:8080/pi/health >/dev/null

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
