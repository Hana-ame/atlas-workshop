#!/usr/bin/env bash
# scripts/start-native-mvp.sh — Native 4-process zero-Docker, zero-Nginx, NO_AUTH=true local MVP on 127.0.0.1.
# Atlas Hybrid Canvas (:8787) acts as the single same-origin entry point and proxies:
#   /pi, /pi/*, /fn, /fn/* -> pi-runner (127.0.0.1:4000)
#   /<owner>, /<owner>/*   -> git-gateway (127.0.0.1:8000)
#   /<bucket>, /<bucket>/* -> s3proxy (127.0.0.1:9000)
#
# WARNING: Enables *_NO_AUTH=true for LOCAL 127.0.0.1 debugging ONLY.
# Never expose to a public network without an external auth/TLS gateway (Tailscale / Access / Caddy).
#
# Usage:
#   ./scripts/start-native-mvp.sh start [--build] [--seed-rooms]   # start all 4 services
#   ./scripts/start-native-mvp.sh stop                             # stop all 4 services cleanly
#   ./scripts/start-native-mvp.sh restart [--build] [--seed-rooms] # restart all 4 services
#   ./scripts/start-native-mvp.sh seed-rooms [--force]             # optionally publish demo rooms (`architecture`, `rooms`)
#   ./scripts/start-native-mvp.sh status                           # show running PIDs
#   ./scripts/start-native-mvp.sh logs                             # tail logs for all 4 services
#
# Optional overrides:
#   ATLAS_DEV=1                   Run atlas-hybrid-canvas via `npx tsx server/server.ts` (Vite HMR)
#   ATLAS_SEED_DEMO_ROOMS=1       Publish optional demo rooms (`architecture`, `rooms`) after healthy start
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

HOST_IP="127.0.0.1"
ATLAS_PORT="${ATLAS_PORT:-8787}"
PI_PORT="${PI_RUNNER_PORT:-4000}"
GITGW_PORT="${GITGW_PORT:-8000}"
S3_PORT="${S3_PORT:-9000}"

GIT_OWNER="${ATLAS_GIT_OWNER:-Hana-ame}"
S3_BUCKET="${ATLAS_S3_BUCKET:-atlas}"
S3_AK="${ATLAS_S3_ACCESS_KEY:-atlas-local}"
# Ephemeral local-only secret file under NATIVE_ROOT (never stored in git)
S3_SK_FILE="${DATA_DIR}/s3/.local-sk"
S3_SK="${ATLAS_S3_SECRET_KEY:-}"

DEFAULT_BACKEND="${PI_DEFAULT_BACKEND:-$(command -v pi >/dev/null 2>&1 && echo pi || echo agy)}"
SAME_ORIGINS="${ATLAS_CORS_ALLOWED_ORIGINS:-http://127.0.0.1:${ATLAS_PORT},http://localhost:${ATLAS_PORT}}"
WORKDIR_ROOTS="${PI_ALLOWED_WORKDIR_ROOTS:-${HOME},${DATA_DIR}}"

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

seed_runtime() {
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
    "${PID_DIR}"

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
  local entry="http://${HOST_IP}:${ATLAS_PORT}"
  while [ "${elapsed}" -lt "${max_sec}" ]; do
    if curl -fsS "${entry}/api/health" >/dev/null 2>&1 \
      && curl -fsS "${entry}/${GIT_OWNER}/health" >/dev/null 2>&1 \
      && curl -fsS "${entry}/pi/health" >/dev/null 2>&1 \
      && curl -fsS "${entry}/fn/health" >/dev/null 2>&1 \
      && curl -fsS "http://${HOST_IP}:${S3_PORT}/healthz" >/dev/null 2>&1; then
      echo "[native-mvp] All 4 services healthy via Canvas single entry ${entry} (no Nginx, ${elapsed}s)."
      return 0
    fi
    sleep 1
    elapsed=$((elapsed + 1))
  done
  echo "[native-mvp] Timed out waiting for services!" >&2
  return 1
}

cmd_seed_rooms() {
  local force_flag=""
  for arg in "$@"; do
    if [ "${arg}" = "--force" ]; then
      force_flag="--force"
    fi
  done
  if [ -n "${force_flag}" ]; then
    "${SCRIPT_DIR}/seed-demo-rooms.sh" "http://${HOST_IP}:${ATLAS_PORT}" "${force_flag}"
  else
    "${SCRIPT_DIR}/seed-demo-rooms.sh" "http://${HOST_IP}:${ATLAS_PORT}"
  fi
}

cmd_start() {
  local force_build=0
  local seed_rooms="${ATLAS_SEED_DEMO_ROOMS:-0}"
  for arg in "$@"; do
    case "${arg}" in
      --build)      force_build=1 ;;
      --seed-rooms) seed_rooms=1 ;;
    esac
  done

  require_repos
  build_artifacts "${force_build}"
  seed_runtime

  echo "[native-mvp] WARN: Running 4 services (no Nginx) in LOCAL NO_AUTH=true mode on ${HOST_IP}."

  # 1. s3proxy
  start_bg "s3-proxy" "${DATA_DIR}/s3" \
    env \
      S3_NO_AUTH=true \
      "${BIN_DIR}/s3-proxy" -config "${DATA_DIR}/s3/config.json"

  # 2. git-gateway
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
      GITGW_PUBLIC_URL="http://${HOST_IP}:${ATLAS_PORT}" \
      node "${GITGW_DIR}/index.js"

  # 3. pi-runner (+ /fn) — accessed same-origin through Canvas, so no CORS or cross-origin frame-ancestors needed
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
      PI_FRAME_ANCESTORS="'self'" \
      PI_ALLOW_WORKSPACE_EXEC=true \
      PI_ALLOW_HTTP_BINPATH_EDIT=true \
      PI_PUBLIC_ENABLED=true \
      PI_ALLOWED_WORKDIR_ROOTS="${WORKDIR_ROOTS}" \
      PI_DEFAULT_BACKEND="${DEFAULT_BACKEND}" \
      node "${PI_DIR}/index.js"

  # 4. atlas-hybrid-canvas (single unified entry point on 127.0.0.1:8787)
  local canvas_cmd=(node "${CANVAS_DIR}/dist-server/server.mjs")
  local canvas_node_env="production"
  if [ "${ATLAS_DEV:-0}" = "1" ]; then
    canvas_cmd=(npx tsx server/server.ts)
    canvas_node_env="development"
  fi
  start_bg "atlas" "${CANVAS_DIR}" \
    env \
      NODE_ENV="${canvas_node_env}" \
      ATLAS_NO_AUTH=true \
      ATLAS_HOST="${HOST_IP}" \
      ATLAS_PORT="${ATLAS_PORT}" \
      ATLAS_DATA_DIR="${DATA_DIR}/atlas" \
      ATLAS_TRUST_PROXY=true \
      ATLAS_TRUSTED_PROXIES="127.0.0.1/32,::1" \
      ATLAS_CORS_ALLOWED_ORIGINS="${SAME_ORIGINS}" \
      ATLAS_PI_UPSTREAM="http://${HOST_IP}:${PI_PORT}" \
      ATLAS_GITGW_UPSTREAM="http://${HOST_IP}:${GITGW_PORT}" \
      ATLAS_GIT_OWNER="${GIT_OWNER}" \
      ATLAS_ENABLE_S3=true \
      ATLAS_S3_PROXY_ENABLED=true \
      ATLAS_S3_ENDPOINT="http://${HOST_IP}:${S3_PORT}" \
      ATLAS_S3_REGION=us-east-1 \
      ATLAS_S3_BUCKET="${S3_BUCKET}" \
      ATLAS_S3_ACCESS_KEY="${S3_AK}" \
      ATLAS_S3_SECRET_KEY="${S3_SK}" \
      ATLAS_ENABLE_PROXY=false \
      "${canvas_cmd[@]}"

  wait_healthy 60

  # Ensure default bucket exists for immediate uploads
  curl -fsS -X PUT "http://${HOST_IP}:${S3_PORT}/${S3_BUCKET}" >/dev/null 2>&1 || true

  # Optional: seed demo rooms (`architecture`, `rooms`) when explicitly requested
  if [ "${seed_rooms}" = "1" ]; then
    cmd_seed_rooms
  fi
}

cmd_status() {
  for name in s3-proxy git-gateway pi-runner atlas; do
    local pf="${PID_DIR}/${name}.pid"
    if [ -f "${pf}" ] && kill -0 "$(cat "${pf}")" 2>/dev/null; then
      echo "  ${name}: running (pid $(cat "${pf}"))"
    else
      echo "  ${name}: stopped"
    fi
  done
}

cmd_logs() {
  for name in s3-proxy git-gateway pi-runner atlas; do
    local f="${LOG_DIR}/${name}.log"
    [ -f "$f" ] || continue
    echo "===== ${name}.log ====="
    tail -n 30 "$f" || true
  done
}

cmd_stop() {
  # Stop legacy nginx pid too if left over from an earlier 5-process run
  for name in nginx atlas pi-runner git-gateway s3-proxy; do
    local pf="${PID_DIR}/${name}.pid"
    if [ -f "${pf}" ]; then
      kill -TERM "$(cat "${pf}")" 2>/dev/null || true
    fi
  done
  sleep 2
  for name in nginx atlas pi-runner git-gateway s3-proxy; do
    local pf="${PID_DIR}/${name}.pid"
    if [ -f "${pf}" ]; then
      kill -KILL "$(cat "${pf}")" 2>/dev/null || true
      rm -f "$pf"
    fi
  done
  echo "[native-mvp] Stopped."
}

case "${1:-}" in
  start)      shift; cmd_start "$@" ;;
  stop)       cmd_stop ;;
  restart)    shift; cmd_stop; cmd_start "$@" ;;
  seed-rooms) shift; cmd_seed_rooms "$@" ;;
  status)     cmd_status ;;
  logs)       cmd_logs ;;
  *) echo "Usage: $0 {start|stop|restart|seed-rooms|status|logs} [--build] [--seed-rooms] [--force]" >&2; exit 2 ;;
esac
