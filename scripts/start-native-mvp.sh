#!/usr/bin/env bash
# scripts/start-native-mvp.sh — Native 5-repo zero-Docker, NO_AUTH=true local MVP launcher on 127.0.0.1.
# Runs directly against the live sibling repos next to atlas-workshop (no container build, no fresh clone).
#
# WARNING: This script intentionally enables *_NO_AUTH=true, disables Atlas CSP, opens CORS/frame-ancestors,
# and strips Nginx rate limits for LOCAL 127.0.0.1 development/debugging ONLY. Never expose to a public network.
#
# Usage:
#   ./scripts/start-native-mvp.sh start [--build]   # start all 5 services (auto-builds missing artifacts)
#   ./scripts/start-native-mvp.sh stop              # stop all 5 services cleanly
#   ./scripts/start-native-mvp.sh restart [--build] # restart all 5 services
#   ./scripts/start-native-mvp.sh status            # show running PIDs
#   ./scripts/start-native-mvp.sh logs              # tail logs for all 5 services
#
# Optional overrides:
#   ATLAS_DEV=1                   Run atlas-hybrid-canvas via `npx tsx server/server.ts` (Vite HMR)
#   ATLAS_NATIVE_ROOT=/path       Runtime dir for bin/data/logs/pids (default: /tmp/atlas-native-local)
#   ATLAS_CANVAS_DIR=/path        Override sibling atlas-hybrid-canvas path
#   PI_RUNNER_DIR=/path           Override sibling pi-runner path
#   GIT_GATEWAY_DIR=/path         Override sibling git-gateway path
#   S3PROXY_DIR=/path             Override sibling s3proxy path
#   PI_DEFAULT_BACKEND=pi|agy|... Override default backend (auto-picks `pi` if installed, else `agy`)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
WORKSHOP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
PARENT_DIR="$(cd "${WORKSHOP_DIR}/.." && pwd)"

CANVAS_DIR="${ATLAS_CANVAS_DIR:-${PARENT_DIR}/atlas-hybrid-canvas}"
PI_DIR="${PI_RUNNER_DIR:-${PARENT_DIR}/pi-runner}"
GITGW_DIR="${GIT_GATEWAY_DIR:-${PARENT_DIR}/git-gateway}"
S3_DIR="${S3PROXY_DIR:-${PARENT_DIR}/s3proxy}"

NATIVE_ROOT="${ATLAS_NATIVE_ROOT:-/tmp/atlas-native-local}"
BIN_DIR="${NATIVE_ROOT}/bin"
DATA_DIR="${NATIVE_ROOT}/data"
LOG_DIR="${NATIVE_ROOT}/logs"
PID_DIR="${NATIVE_ROOT}/pids"
NGINX_CONF="${NATIVE_ROOT}/nginx.conf"

HOST_IP="127.0.0.1"
NGINX_PORT="${NGINX_PORT:-8080}"
ATLAS_PORT="${ATLAS_PORT:-8787}"
PI_PORT="${PI_RUNNER_PORT:-4000}"
GITGW_PORT="${GITGW_PORT:-8000}"
S3_PORT="${S3_PORT:-9000}"

GIT_OWNER="${NGINX_GIT_OWNER:-Hana-ame}"
S3_BUCKET="${NGINX_S3_BUCKET:-atlas}"
S3_AK="${ATLAS_S3_ACCESS_KEY:-atlas-local}"
# Ephemeral local-only secret file under NATIVE_ROOT (never stored in git)
S3_SK_FILE="${DATA_DIR}/s3/.local-sk"
S3_SK="${ATLAS_S3_SECRET_KEY:-}"

DEFAULT_BACKEND="${PI_DEFAULT_BACKEND:-$(command -v pi >/dev/null 2>&1 && echo pi || echo agy)}"
EXTRA_ORIGINS="${ATLAS_CORS_ALLOWED_ORIGINS:-http://127.0.0.1:${NGINX_PORT},http://localhost:${NGINX_PORT},http://127.0.0.1:${ATLAS_PORT},http://localhost:${ATLAS_PORT}}"
WORKDIR_ROOTS="${PI_ALLOWED_WORKDIR_ROOTS:-${HOME},${DATA_DIR}}"

find_nginx() {
  if command -v nginx >/dev/null 2>&1; then
    command -v nginx
  elif [ -x /usr/sbin/nginx ]; then
    echo /usr/sbin/nginx
  else
    echo ""
  fi
}

require_repos() {
  local missing=0
  for pair in \
    "atlas-hybrid-canvas:${CANVAS_DIR}" \
    "pi-runner:${PI_DIR}" \
    "git-gateway:${GITGW_DIR}" \
    "s3proxy:${S3_DIR}"; do
    local name="${pair%%:*}" dir="${pair#*:}"
    if [ ! -d "${dir}" ]; then
      echo "[ERROR] Missing sibling repo '${name}' at ${dir}" >&2
      missing=1
    fi
  done
  [ "${missing}" -eq 0 ] || exit 1
}

ensure_s3_secret() {
  if [ -n "${S3_SK}" ]; then
    return 0
  fi
  mkdir -p "${DATA_DIR}/s3"
  if [ -s "${S3_SK_FILE}" ]; then
    S3_SK="$(cat "${S3_SK_FILE}")"
  else
    S3_SK="$(node -e "process.stdout.write(require('crypto').randomBytes(24).toString('hex'))")"
    umask 077
    printf '%s' "${S3_SK}" > "${S3_SK_FILE}"
  fi
}

build_artifacts() {
  local force="${1:-0}"
  mkdir -p "${BIN_DIR}"

  if [ "${ATLAS_DEV:-0}" != "1" ]; then
    if [ "${force}" = "1" ] || [ ! -f "${CANVAS_DIR}/dist/index.html" ] || [ ! -f "${CANVAS_DIR}/dist-server/server.mjs" ] || [ ! -f "${CANVAS_DIR}/dist-server/mcp-server.mjs" ]; then
      echo "[native-mvp] Building atlas-hybrid-canvas..."
      (
        cd "${CANVAS_DIR}"
        if [ ! -d node_modules ]; then
          npm ci --no-audit --no-fund --include=dev
        fi
        VITE_BACKEND_WS_URL=/ws \
        VITE_FORCE_BACKEND_PROXY=false \
        VITE_ENABLE_WEBRTC_P2P=false \
        npm run build
        npm run build:server
        npm run build:mcp
      )
    fi
  elif [ "${force}" = "1" ] || [ ! -f "${CANVAS_DIR}/dist-server/mcp-server.mjs" ]; then
    echo "[native-mvp] Building atlas-hybrid-canvas MCP bundle..."
    (cd "${CANVAS_DIR}" && npm run build:mcp)
  fi

  if [ "${force}" = "1" ] || [ ! -x "${BIN_DIR}/s3-proxy" ]; then
    if ! command -v go >/dev/null 2>&1; then
      echo "[ERROR] Go toolchain not found; required to build s3proxy." >&2
      exit 1
    fi
    echo "[native-mvp] Building s3proxy (Go)..."
    (
      cd "${S3_DIR}"
      CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o "${BIN_DIR}/s3-proxy" ./cmd/s3-proxy
      CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o "${BIN_DIR}/s3-admin" ./cmd/s3-admin
    )
  fi
}

seed_and_render() {
  mkdir -p \
    "${BIN_DIR}" \
    "${DATA_DIR}/atlas" \
    "${DATA_DIR}/git-gateway/content" \
    "${DATA_DIR}/git-gateway/bare-cache" \
    "${DATA_DIR}/pi-runner/functions" \
    "${DATA_DIR}/pi-runner/workspaces" \
    "${DATA_DIR}/s3/state" \
    "${DATA_DIR}/s3/hot" \
    "${LOG_DIR}" \
    "${PID_DIR}" \
    "${NATIVE_ROOT}/nginx-temp/client" \
    "${NATIVE_ROOT}/nginx-temp/proxy" \
    "${NATIVE_ROOT}/nginx-temp/fastcgi" \
    "${NATIVE_ROOT}/nginx-temp/uwsgi" \
    "${NATIVE_ROOT}/nginx-temp/scgi"

  if [ ! -f "${DATA_DIR}/git-gateway/repos.txt" ] && [ -f "${WORKSHOP_DIR}/config/repos.txt" ]; then
    cp "${WORKSHOP_DIR}/config/repos.txt" "${DATA_DIR}/git-gateway/repos.txt"
  fi

  if [ -x "${WORKSHOP_DIR}/scripts/seed-elyfn-defaults.sh" ]; then
    "${WORKSHOP_DIR}/scripts/seed-elyfn-defaults.sh" "${WORKSHOP_DIR}/elyfn-functions" "${DATA_DIR}/pi-runner/functions" >/dev/null
  fi

  ensure_s3_secret
  S3_STATE_DIR="${DATA_DIR}/s3/state" \
  S3_HOT_DIR="${DATA_DIR}/s3/hot" \
  S3_CFG_PATH="${DATA_DIR}/s3/config.json" \
  S3_LISTEN="${HOST_IP}:${S3_PORT}" \
  S3_AK="${S3_AK}" \
  S3_SK="${S3_SK}" \
  S3_BUCKET="${S3_BUCKET}" \
  node -e '
    const fs = require("fs");
    const cfg = {
      listen: process.env.S3_LISTEN,
      region: "us-east-1",
      state_dir: process.env.S3_STATE_DIR,
      no_auth: true,
      client_creds: [{ ak: process.env.S3_AK, sk: process.env.S3_SK }],
      pools: [{ name: "local-hot", backend: "local", path: process.env.S3_HOT_DIR }],
      public_read_buckets: [process.env.S3_BUCKET],
      webhooks: [],
      tiering: { hot: ["local-hot"], cold: [], scan_interval: "1h", max_hot_bytes: 0, promote_on_access: true }
    };
    fs.writeFileSync(process.env.S3_CFG_PATH, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  '

  sed \
    -e "s|pid /tmp/nginx.pid;|pid ${PID_DIR}/nginx-master.pid;|g" \
    -e "s|error_log /dev/stderr warn;|error_log ${LOG_DIR}/nginx-error.log warn;|g" \
    -e "s|access_log /dev/stdout;|access_log ${LOG_DIR}/nginx-access.log;|g" \
    -e "s|client_body_temp_path /tmp/nginx_client_temp;|client_body_temp_path ${NATIVE_ROOT}/nginx-temp/client;|g" \
    -e "s|proxy_temp_path /tmp/nginx_proxy_temp;|proxy_temp_path ${NATIVE_ROOT}/nginx-temp/proxy;|g" \
    -e "s|fastcgi_temp_path /tmp/nginx_fastcgi_temp;|fastcgi_temp_path ${NATIVE_ROOT}/nginx-temp/fastcgi;|g" \
    -e "s|uwsgi_temp_path /tmp/nginx_uwsgi_temp;|uwsgi_temp_path ${NATIVE_ROOT}/nginx-temp/uwsgi;|g" \
    -e "s|scgi_temp_path /tmp/nginx_scgi_temp;|scgi_temp_path ${NATIVE_ROOT}/nginx-temp/scgi;|g" \
    -e "s|listen 0.0.0.0:8080|listen ${HOST_IP}:${NGINX_PORT}|g" \
    -e "s|__ATLAS_UPSTREAM__|${HOST_IP}:${ATLAS_PORT}|g" \
    -e "s|__GIT_GATEWAY_UPSTREAM__|${HOST_IP}:${GITGW_PORT}|g" \
    -e "s|__PI_RUNNER_UPSTREAM__|${HOST_IP}:${PI_PORT}|g" \
    -e "s|__S3_UPSTREAM__|${HOST_IP}:${S3_PORT}|g" \
    -e "s|__GIT_OWNER__|${GIT_OWNER}|g" \
    -e "s|__S3_BUCKET__|${S3_BUCKET}|g" \
    "${WORKSHOP_DIR}/config/nginx.conf" > "${NGINX_CONF}"

  # Strip rate limits for friction-free local NO_AUTH MVP
  sed -i '/limit_req /d' "${NGINX_CONF}"
}

start_bg() {
  local name="$1" cwd="$2"
  shift 2
  if [ -f "${PID_DIR}/${name}.pid" ] && kill -0 "$(cat "${PID_DIR}/${name}.pid")" 2>/dev/null; then
    echo "[native-mvp] ${name} already running (pid $(cat "${PID_DIR}/${name}.pid"))"
    return 0
  fi
  echo "[native-mvp] Starting ${name}..."
  (
    cd "${cwd}"
    nohup "$@" >"${LOG_DIR}/${name}.log" 2>&1 </dev/null &
    echo "$!" > "${PID_DIR}/${name}.pid"
  )
}

wait_healthy() {
  local max_sec="${1:-60}" elapsed=0
  while [ "${elapsed}" -lt "${max_sec}" ]; do
    if curl -fsS "http://${HOST_IP}:${ATLAS_PORT}/api/health" >/dev/null 2>&1 \
      && curl -fsS "http://${HOST_IP}:${PI_PORT}/pi/health" >/dev/null 2>&1 \
      && curl -fsS "http://${HOST_IP}:${PI_PORT}/fn/health" >/dev/null 2>&1 \
      && curl -fsS "http://${HOST_IP}:${GITGW_PORT}/health" >/dev/null 2>&1 \
      && curl -fsS "http://${HOST_IP}:${S3_PORT}/healthz" >/dev/null 2>&1 \
      && curl -fsS "http://${HOST_IP}:${NGINX_PORT}/api/health" >/dev/null 2>&1 \
      && curl -fsS "http://${HOST_IP}:${NGINX_PORT}/${GIT_OWNER}/health" >/dev/null 2>&1 \
      && curl -fsS "http://${HOST_IP}:${NGINX_PORT}/pi/health" >/dev/null 2>&1 \
      && curl -fsS "http://${HOST_IP}:${NGINX_PORT}/fn/health" >/dev/null 2>&1; then
      echo "[native-mvp] All 5 services healthy on http://${HOST_IP}:${NGINX_PORT} (${elapsed}s)."
      return 0
    fi
    sleep 1
    elapsed=$((elapsed + 1))
  done
  echo "[native-mvp] Timed out waiting for services!" >&2
  return 1
}

cmd_start() {
  local force_build=0
  if [ "${1:-}" = "--build" ]; then
    force_build=1
  fi

  local nginx_bin
  nginx_bin="$(find_nginx)"
  if [ -z "${nginx_bin}" ]; then
    echo "[ERROR] nginx binary not found. Install nginx (e.g. apt-get install nginx-light) first." >&2
    exit 1
  fi
  require_repos
  build_artifacts "${force_build}"
  seed_and_render
  "${nginx_bin}" -t -e "${LOG_DIR}/nginx-error.log" -c "${NGINX_CONF}" >/dev/null

  echo "[native-mvp] WARN: Running all 5 services in LOCAL NO_AUTH=true mode on ${HOST_IP} (do NOT expose publicly)."

  # 1. s3proxy
  start_bg "s3-proxy" "${DATA_DIR}/s3" \
    env \
      S3_NO_AUTH=true \
      "${BIN_DIR}/s3-proxy" -config "${DATA_DIR}/s3/config.json"

  # 2. atlas-hybrid-canvas
  if [ "${ATLAS_DEV:-0}" = "1" ]; then
    start_bg "atlas" "${CANVAS_DIR}" \
      env \
        NODE_ENV=development \
        ATLAS_NO_AUTH=true \
        ATLAS_HOST="${HOST_IP}" \
        ATLAS_PORT="${ATLAS_PORT}" \
        ATLAS_DATA_DIR="${DATA_DIR}/atlas" \
        ATLAS_TRUST_PROXY=true \
        ATLAS_TRUSTED_PROXIES="127.0.0.1/32,::1" \
        ATLAS_CSP_MODE=off \
        ATLAS_CORS_ALLOWED_ORIGINS="${EXTRA_ORIGINS}" \
        ATLAS_ENABLE_S3=true \
        ATLAS_S3_ENDPOINT="http://${HOST_IP}:${S3_PORT}" \
        ATLAS_S3_REGION=us-east-1 \
        ATLAS_S3_BUCKET="${S3_BUCKET}" \
        ATLAS_S3_ACCESS_KEY="${S3_AK}" \
        ATLAS_S3_SECRET_KEY="${S3_SK}" \
        ATLAS_ENABLE_PROXY=false \
        npx tsx server/server.ts
  else
    start_bg "atlas" "${CANVAS_DIR}" \
      env \
        NODE_ENV=production \
        ATLAS_NO_AUTH=true \
        ATLAS_HOST="${HOST_IP}" \
        ATLAS_PORT="${ATLAS_PORT}" \
        ATLAS_DATA_DIR="${DATA_DIR}/atlas" \
        ATLAS_TRUST_PROXY=true \
        ATLAS_TRUSTED_PROXIES="127.0.0.1/32,::1" \
        ATLAS_CSP_MODE=off \
        ATLAS_CORS_ALLOWED_ORIGINS="${EXTRA_ORIGINS}" \
        ATLAS_ENABLE_S3=true \
        ATLAS_S3_ENDPOINT="http://${HOST_IP}:${S3_PORT}" \
        ATLAS_S3_REGION=us-east-1 \
        ATLAS_S3_BUCKET="${S3_BUCKET}" \
        ATLAS_S3_ACCESS_KEY="${S3_AK}" \
        ATLAS_S3_SECRET_KEY="${S3_SK}" \
        ATLAS_ENABLE_PROXY=false \
        node "${CANVAS_DIR}/dist-server/server.mjs"
  fi

  # 3. git-gateway
  start_bg "git-gateway" "${GITGW_DIR}" \
    env \
      NODE_ENV=production \
      GITGW_NO_AUTH=true \
      GITGW_HOST="${HOST_IP}" \
      GITGW_PORT="${GITGW_PORT}" \
      GITGW_OWNER="${GIT_OWNER}" \
      GITGW_CONTENT_DIR="${DATA_DIR}/git-gateway/content" \
      GITGW_CACHE_DIR="${DATA_DIR}/git-gateway/bare-cache" \
      GITGW_REPO_RULES_FILE="${DATA_DIR}/git-gateway/repos.txt" \
      GITGW_TRUST_PROXY=true \
      GITGW_TRUST_PROXY_HOPS=1 \
      GITGW_TRUSTED_PROXIES="127.0.0.1/32,::1" \
      GITGW_GH_CONFIG_DIR="${GITGW_GH_CONFIG_DIR:-${HOME}/.config/gh}" \
      GITGW_USE_GH_CLI=true \
      GITGW_DEFAULT_BASE_BRANCH=main \
      GITGW_PUBLIC_URL="http://${HOST_IP}:${NGINX_PORT}" \
      node "${GITGW_DIR}/index.js"

  # 4. pi-runner (+ /fn)
  start_bg "pi-runner" "${PI_DIR}" \
    env \
      NODE_ENV=production \
      PI_NO_AUTH=true \
      PI_BIND_ADDR="${HOST_IP}:${PI_PORT}" \
      PI_RUNNER_HOST="${HOST_IP}" \
      PI_RUNNER_PORT="${PI_PORT}" \
      PI_DATA_DIR="${DATA_DIR}/pi-runner" \
      PI_WORKSPACES_DIR="${DATA_DIR}/pi-runner/workspaces" \
      PI_FN_BASE_DIR="${DATA_DIR}/pi-runner/functions" \
      PI_TRUST_PROXY_HOPS=1 \
      PI_TRUSTED_PROXIES="127.0.0.1/32,::1" \
      PI_ATLAS_BASE_URL="http://${HOST_IP}:${ATLAS_PORT}" \
      PI_FN_ATLAS_URL="http://${HOST_IP}:${ATLAS_PORT}" \
      PI_FN_GITGW_URL="http://${HOST_IP}:${GITGW_PORT}" \
      PI_FN_SELF_URL="http://${HOST_IP}:${PI_PORT}" \
      PI_MCP_ARGS="${CANVAS_DIR}/dist-server/mcp-server.mjs" \
      PI_RUNNER_CORS_ORIGIN="*" \
      PI_FRAME_ANCESTORS="*" \
      PI_ALLOW_WORKSPACE_EXEC=true \
      PI_ALLOW_HTTP_BINPATH_EDIT=true \
      PI_PUBLIC_ENABLED=true \
      PI_ALLOWED_WORKDIR_ROOTS="${WORKDIR_ROOTS}" \
      PI_DEFAULT_BACKEND="${DEFAULT_BACKEND}" \
      node "${PI_DIR}/index.js"

  sleep 1

  # 5. nginx unified entry
  start_bg "nginx" "${NATIVE_ROOT}" \
    "${nginx_bin}" -e "${LOG_DIR}/nginx-error.log" -c "${NGINX_CONF}" -g "daemon off;"

  wait_healthy 60

  # Ensure default bucket exists for immediate Atlas uploads
  curl -fsS -X PUT "http://${HOST_IP}:${S3_PORT}/${S3_BUCKET}" >/dev/null 2>&1 || true
}

cmd_status() {
  for name in s3-proxy atlas git-gateway pi-runner nginx; do
    local pf="${PID_DIR}/${name}.pid"
    if [ -f "${pf}" ] && kill -0 "$(cat "${pf}")" 2>/dev/null; then
      echo "  ${name}: running (pid $(cat "${pf}"))"
    else
      echo "  ${name}: stopped"
    fi
  done
}

cmd_logs() {
  for f in "${LOG_DIR}"/*.log; do
    [ -f "$f" ] || continue
    echo "===== $(basename "$f") ====="
    tail -n 30 "$f" || true
  done
}

cmd_stop() {
  for name in nginx pi-runner git-gateway atlas s3-proxy; do
    local pf="${PID_DIR}/${name}.pid"
    if [ -f "${pf}" ]; then
      kill -TERM "$(cat "${pf}")" 2>/dev/null || true
    fi
  done
  sleep 2
  for name in nginx pi-runner git-gateway atlas s3-proxy; do
    local pf="${PID_DIR}/${name}.pid"
    if [ -f "${pf}" ]; then
      kill -KILL "$(cat "${pf}")" 2>/dev/null || true
      rm -f "$pf"
    fi
  done
  echo "[native-mvp] Stopped."
}

case "${1:-}" in
  start)   cmd_start "${2:-}" ;;
  stop)    cmd_stop ;;
  restart) cmd_stop; cmd_start "${2:-}" ;;
  status)  cmd_status ;;
  logs)    cmd_logs ;;
  *) echo "Usage: $0 {start|stop|restart|status|logs} [--build]" >&2; exit 2 ;;
esac
