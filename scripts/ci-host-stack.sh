#!/usr/bin/env bash
# scripts/ci-host-stack.sh — Pure host-native (no Docker) launcher for CI E2E testing.
# Builds and runs all 4 services (s3proxy, atlas-hybrid-canvas, git-gateway,
# pi-runner with embedded function engine) behind native nginx on port 8080 without starting any container.
#
# Usage:
#   ./scripts/ci-host-stack.sh start   # clone, build, seed, start all services & wait healthy
#   ./scripts/ci-host-stack.sh status  # check running PIDs and health endpoints
#   ./scripts/ci-host-stack.sh logs    # dump tail of all service logs
#   ./scripts/ci-host-stack.sh stop    # stop all background services cleanly
set -euo pipefail

WORKSHOP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
NATIVE_ROOT="${ATLAS_NATIVE_ROOT:-/tmp/atlas-native}"
SRC_DIR="${NATIVE_ROOT}/src"
BIN_DIR="${NATIVE_ROOT}/bin"
DATA_DIR="${NATIVE_ROOT}/data"
LOG_DIR="${NATIVE_ROOT}/logs"
PID_DIR="${NATIVE_ROOT}/pids"
NGINX_CONF="${NATIVE_ROOT}/nginx.conf"

clone_repo() {
  local name="$1" repo="$2" ref="$3"
  local dst="${SRC_DIR}/${name}"
  if [ -d "${dst}/.git" ]; then
    echo "[native-stack] ${name} already cloned at ${dst}"
    return 0
  fi
  rm -rf "${dst}"
  echo "[native-stack] Cloning ${repo} (${ref}) -> ${dst}"
  git clone --depth 1 --branch "${ref}" "${repo}" "${dst}" \
    || (git clone "${repo}" "${dst}" && git -C "${dst}" checkout "${ref}")
}

# Safe .env loader without `source` or `eval` (prevents arbitrary command execution)
load_dotenv_safe() {
  local file="$1"
  [ -f "${file}" ] || return 0
  local line key val
  while IFS= read -r line || [ -n "${line}" ]; do
    line="${line%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"
    [ -z "${line}" ] && continue
    [[ "${line}" == \#* ]] && continue
    [[ "${line}" == *=* ]] || continue
    key="${line%%=*}"
    key="${key%"${key##*[![:space:]]}"}"
    [[ "${key}" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    if [ "${!key+x}" = "x" ]; then
      continue
    fi
    val="${line#*=}"
    val="${val#"${val%%[![:space:]]*}"}"
    val="${val%"${val##*[![:space:]]}"}"
    if [[ "${val}" == \"*\" && ${#val} -ge 2 ]]; then
      val="${val:1:${#val}-2}"
    elif [[ "${val}" == \'*\' && ${#val} -ge 2 ]]; then
      val="${val:1:${#val}-2}"
    fi
    printf -v "${key}" '%s' "${val}"
    export "${key}"
  done < "${file}"
}

load_env() {
  load_dotenv_safe "${WORKSHOP_DIR}/.env"

  export NODE_ENV="${NODE_ENV:-production}"
  export ATLAS_HOST="${ATLAS_HOST:-127.0.0.1}"
  export ATLAS_PORT="${ATLAS_PORT:-8787}"
  export PORT="${ATLAS_PORT}"
  export ATLAS_DATA_DIR="${DATA_DIR}/atlas"
  export TRUST_PROXY="${TRUST_PROXY:-true}"

  export GATEWAY_HOST="${GATEWAY_HOST:-127.0.0.1}"
  export GATEWAY_PORT="${GATEWAY_PORT:-8000}"
  export CONTENT_DIR="${DATA_DIR}/git-gateway/content"
  export CACHE_DIR="${DATA_DIR}/git-gateway/bare-cache"
  export REPO_RULES_FILE="${DATA_DIR}/git-gateway/repos.txt"
  if [ -z "${GIT_OWNER:-}" ] && [ -f "${WORKSHOP_DIR}/config/repos.txt" ]; then
    local first_rule
    first_rule=$(grep -E '^[[:space:]]*[^#[:space:]]+/' "${WORKSHOP_DIR}/config/repos.txt" 2>/dev/null | head -n1 | sed 's/^[[:space:]]*//; s/^!//' || true)
    if [ -n "${first_rule}" ]; then
      GIT_OWNER="${first_rule%%/*}"
    fi
  fi
  export GIT_OWNER="${GIT_OWNER:-Hana-ame}"
  export TRUST_PROXY_HEADERS="${TRUST_PROXY_HEADERS:-true}"
  export GH_CONFIG_DIR="${GH_CONFIG_DIR:-${HOME}/.config/gh}"
  if [ -n "${GH_TOKEN:-}" ] && [ -z "${GITHUB_TOKEN:-}" ]; then
    export GITHUB_TOKEN="${GH_TOKEN}"
  elif [ -n "${GITHUB_TOKEN:-}" ] && [ -z "${GH_TOKEN:-}" ]; then
    export GH_TOKEN="${GITHUB_TOKEN}"
  fi
  if [ -n "${GIT_GATEWAY_PUBLIC_URL:-}" ]; then
    export PUBLIC_BASE_URL="${GIT_GATEWAY_PUBLIC_URL}"
  fi
  if [ -n "${GIT_GATEWAY_ADMIN_TOKEN:-}" ]; then
    export ADMIN_TOKEN="${GIT_GATEWAY_ADMIN_TOKEN}"
  fi

  export PI_RUNNER_HOST="${PI_RUNNER_HOST:-127.0.0.1}"
  export PI_RUNNER_PORT="${PI_RUNNER_PORT:-4000}"
  export PI_RUNNER_DATA_DIR="${DATA_DIR}/pi-runner"
  export PI_FN_BASE_DIR="${DATA_DIR}/pi-runner/functions"
  export ATLAS_BASE_URL="http://${ATLAS_HOST}:${ATLAS_PORT}"
  export ATLAS_AGENT_API_KEY="${AGENT_API_KEY:-}"

  export ENABLE_S3_STORAGE="${ENABLE_S3_STORAGE:-true}"
  export ENABLE_THIRD_PARTY_PROXY="${ENABLE_THIRD_PARTY_PROXY:-false}"
  export S3_ENDPOINT="${S3_ENDPOINT:-http://127.0.0.1:9000}"
  export S3_REGION="${S3_REGION:-us-east-1}"
  export S3_BUCKET="${S3_BUCKET:-atlas}"
  export S3_ACCESS_KEY="${S3_ACCESS_KEY:-atlas-local}"
  export S3_SECRET_KEY="${S3_SECRET_KEY:-}"
}

build_all() {
  mkdir -p "${SRC_DIR}" "${BIN_DIR}" "${DATA_DIR}" "${LOG_DIR}" "${PID_DIR}"

  clone_repo "atlas-hybrid-canvas" "${ATLAS_REPO:-https://github.com/Hana-ame/atlas-hybrid-canvas.git}" "${ATLAS_REF:-main}"
  clone_repo "git-gateway"         "${GIT_GATEWAY_REPO:-https://github.com/Hana-ame/git-gateway.git}"   "${GIT_GATEWAY_REF:-main}"
  clone_repo "pi-runner"           "${PI_RUNNER_REPO:-https://github.com/Hana-ame/pi-runner.git}"       "${PI_RUNNER_REF:-main}"
  clone_repo "s3proxy"             "${S3PROXY_REPO:-https://github.com/Hana-ame/s3proxy.git}"           "${S3PROXY_REF:-main}"

  echo "[native-stack] Building atlas-hybrid-canvas..."
  (
    cd "${SRC_DIR}/atlas-hybrid-canvas"
    npm ci --no-audit --no-fund --include=dev
    VITE_BACKEND_WS_URL="${VITE_BACKEND_WS_URL:-/ws}" \
    VITE_FORCE_BACKEND_PROXY="${VITE_FORCE_BACKEND_PROXY:-false}" \
    VITE_ENABLE_WEBRTC_P2P="${VITE_ENABLE_WEBRTC_P2P:-false}" \
    VITE_PROXY_ALLOWED_HOSTS="${VITE_PROXY_ALLOWED_HOSTS:-httpbin.org,api.github.com}" \
    VITE_PROXY_RATE_LIMIT_PER_MIN="${VITE_PROXY_RATE_LIMIT_PER_MIN:-30}" \
    VITE_MOCK_SAVE_KEY="${VITE_MOCK_SAVE_KEY:-}" \
    npm run build
    npm run build:server
    npm run build:mcp
  )

  echo "[native-stack] Installing pi-runner dependencies..."
  (
    cd "${SRC_DIR}/pi-runner"
    npm install --omit=dev --no-audit --no-fund || true
  )

  echo "[native-stack] Building s3proxy (Go)..."
  (
    cd "${SRC_DIR}/s3proxy"
    CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o "${BIN_DIR}/s3-proxy" ./cmd/s3-proxy
    CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o "${BIN_DIR}/s3-admin" ./cmd/s3-admin
  )
}

seed_runtime() {
  mkdir -p \
    "${DATA_DIR}/atlas" \
    "${DATA_DIR}/git-gateway/content" \
    "${DATA_DIR}/git-gateway/bare-cache" \
    "${DATA_DIR}/pi-runner/functions" \
    "${DATA_DIR}/s3/state" \
    "${DATA_DIR}/s3/hot" \
    /tmp/nginx_client_temp \
    /tmp/nginx_proxy_temp \
    /tmp/nginx_fastcgi_temp \
    /tmp/nginx_uwsgi_temp \
    /tmp/nginx_scgi_temp

  if [ ! -f "${DATA_DIR}/git-gateway/repos.txt" ] && [ -f "${WORKSHOP_DIR}/config/repos.txt" ]; then
    cp "${WORKSHOP_DIR}/config/repos.txt" "${DATA_DIR}/git-gateway/repos.txt"
  fi

  if [ -x "${WORKSHOP_DIR}/scripts/seed-elyfn-defaults.sh" ]; then
    "${WORKSHOP_DIR}/scripts/seed-elyfn-defaults.sh" "${WORKSHOP_DIR}/elyfn-functions" "${DATA_DIR}/pi-runner/functions"
  fi

  if [ ! -f "${DATA_DIR}/s3/config.json" ]; then
    S3_STATE_DIR="${DATA_DIR}/s3/state" S3_HOT_DIR="${DATA_DIR}/s3/hot" S3_CFG_PATH="${DATA_DIR}/s3/config.json" node -e '
      const fs = require("fs");
      const cfg = {
        listen: "127.0.0.1:9000",
        region: process.env.S3_REGION || "us-east-1",
        state_dir: process.env.S3_STATE_DIR,
        client_creds: [{ ak: process.env.S3_ACCESS_KEY || "atlas-local", sk: process.env.S3_SECRET_KEY || "" }],
        pools: [{ name: "local-hot", backend: "local", path: process.env.S3_HOT_DIR }],
        public_read_buckets: [],
        webhooks: [],
        tiering: { hot: ["local-hot"], cold: [], scan_interval: "1h", max_hot_bytes: 0, promote_on_access: true }
      };
      fs.writeFileSync(process.env.S3_CFG_PATH, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
    '
  fi

  sed \
    -e "s|__ATLAS_UPSTREAM__|${ATLAS_HOST}:${ATLAS_PORT}|g" \
    -e "s|__GIT_GATEWAY_UPSTREAM__|${GATEWAY_HOST}:${GATEWAY_PORT}|g" \
    -e "s|__PI_RUNNER_UPSTREAM__|${PI_RUNNER_HOST}:${PI_RUNNER_PORT}|g" \
    -e "s|__S3_UPSTREAM__|127.0.0.1:9000|g" \
    -e "s|__GIT_OWNER__|${GIT_OWNER}|g" \
    -e "s|__S3_BUCKET__|${S3_BUCKET}|g" \
    "${WORKSHOP_DIR}/config/nginx.conf" > "${NGINX_CONF}"
  if [ "${ATLAS_DISABLE_RATE_LIMIT:-0}" = "1" ]; then
    sed -i '/limit_req /d' "${NGINX_CONF}"
  fi
}

start_bg() {
  local name="$1" cwd="$2"
  shift 2
  echo "[native-stack] Starting ${name}..."
  (
    cd "${cwd}"
    nohup "$@" >"${LOG_DIR}/${name}.log" 2>&1 &
    echo "$!" > "${PID_DIR}/${name}.pid"
  )
}

wait_healthy() {
  local max_sec="${1:-120}"
  local elapsed=0

  echo "[native-stack] Waiting for all services on http://127.0.0.1:8080 and s3-proxy on :9000..."
  while [ "${elapsed}" -lt "${max_sec}" ]; do
    if curl -fsS http://127.0.0.1:8080/api/health >/dev/null 2>&1 \
      && curl -fsS "http://127.0.0.1:8080/${GIT_OWNER}/health" >/dev/null 2>&1 \
      && curl -fsS http://127.0.0.1:8080/fn/health >/dev/null 2>&1 \
      && curl -fsS http://127.0.0.1:8080/pi/health >/dev/null 2>&1 \
      && (exec 3<>/dev/tcp/127.0.0.1/9000) 2>/dev/null; then
      echo "[native-stack] All 4 services + nginx are healthy (${elapsed}s)."
      return 0
    fi
    sleep 2
    elapsed=$((elapsed + 2))
  done

  echo "[native-stack] Timed out waiting for services after ${max_sec}s!" >&2
  return 1
}

cmd_start() {
  load_env
  build_all
  seed_runtime

  start_bg "s3-proxy"    "${DATA_DIR}/s3"                 "${BIN_DIR}/s3-proxy" -config "${DATA_DIR}/s3/config.json"
  start_bg "atlas"       "${SRC_DIR}/atlas-hybrid-canvas" node "${SRC_DIR}/atlas-hybrid-canvas/dist-server/server.mjs"
  start_bg "git-gateway" "${SRC_DIR}/git-gateway"         node "${SRC_DIR}/git-gateway/index.js"
  start_bg "pi-runner"   "${SRC_DIR}/pi-runner"           node "${SRC_DIR}/pi-runner/index.js"
  sleep 1
  start_bg "nginx"       "${NATIVE_ROOT}"                 /usr/sbin/nginx -c "${NGINX_CONF}" -g "daemon off;"

  wait_healthy 120
}

cmd_status() {
  for f in "${PID_DIR}"/*.pid; do
    [ -f "$f" ] || continue
    local name pid state
    name="$(basename "$f" .pid)"
    pid="$(cat "$f")"
    if kill -0 "${pid}" 2>/dev/null; then
      state="running (pid ${pid})"
    else
      state="dead (pid ${pid})"
    fi
    echo "  ${name}: ${state}"
  done
}

cmd_logs() {
  for f in "${LOG_DIR}"/*.log; do
    [ -f "$f" ] || continue
    echo "===== $(basename "$f") ====="
    tail -n 100 "$f" || true
  done
}

cmd_stop() {
  if [ -d "${PID_DIR}" ]; then
    for f in "${PID_DIR}"/*.pid; do
      [ -f "$f" ] || continue
      local pid
      pid="$(cat "$f")"
      kill -TERM "${pid}" 2>/dev/null || true
    done
    sleep 2
    for f in "${PID_DIR}"/*.pid; do
      [ -f "$f" ] || continue
      local pid
      pid="$(cat "$f")"
      kill -KILL "${pid}" 2>/dev/null || true
      rm -f "$f"
    done
  fi
  echo "[native-stack] Stopped."
}

case "${1:-}" in
  start)  cmd_start ;;
  status) cmd_status ;;
  logs)   cmd_logs ;;
  stop)   cmd_stop ;;
  *)
    echo "Usage: $0 {start|status|logs|stop}" >&2
    exit 1
    ;;
esac
