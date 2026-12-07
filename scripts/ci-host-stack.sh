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

# 保证变量是一个"够强"的密钥：非空、非 change-me-* 占位符、长度 >= 16。
# 不满足就落回给定的 CI 专用值，并提示一次（子仓库默认 fail-closed，弱密钥会拒绝启动）。
ensure_strong() {
  local key="$1" fallback="$2" cur="${!1:-}"
  if [ ${#cur} -ge 16 ] && [[ "${cur}" != change-me-* ]]; then
    return 0
  fi
  printf -v "${key}" '%s' "${fallback}"
  export "${key}"
  echo "[native-stack] ${key} 不是合格密钥（空 / change-me-* / 短于 16 位），已用 CI 专用值替代"
}

load_env() {
  load_dotenv_safe "${WORKSHOP_DIR}/.env"

  export NODE_ENV="${NODE_ENV:-production}"
  export ATLAS_HOST="${ATLAS_HOST:-127.0.0.1}"
  export ATLAS_PORT="${ATLAS_PORT:-8787}"
  export ATLAS_DATA_DIR="${DATA_DIR}/atlas"
  export ATLAS_TRUST_PROXY="${ATLAS_TRUST_PROXY:-true}"
  export ATLAS_TRUSTED_PROXIES="${ATLAS_TRUSTED_PROXIES:-127.0.0.1/32,::1}"
  # 四个子仓库在 v1.7 都改成了「启动期 fail-closed 密钥校验」：
  # 密钥为空 / 以 change-me- 开头 / 短于 16 位，进程会直接退出而不是降级放行。
  # .env 里原样留着模板占位符时，这里补一个 CI 专用强值，否则 host-native 模式起不来。
  ensure_strong ATLAS_SAVE_KEY "ci-blueprint-save-key-9f2a7c4e8b1d6f30"
  ensure_strong ATLAS_AGENT_API_KEY "ci-agent-api-key-5d8e2a7b4c9f1e60"
  ensure_strong ATLAS_S3_SECRET_KEY "ci-s3-secret-7c1e4a9f2b6d8e50"

  export GITGW_HOST="${GITGW_HOST:-127.0.0.1}"
  export GITGW_PORT="${GITGW_PORT:-8000}"
  export GITGW_CONTENT_DIR="${DATA_DIR}/git-gateway/content"
  export GITGW_CACHE_DIR="${DATA_DIR}/git-gateway/bare-cache"
  export GITGW_REPO_RULES_FILE="${DATA_DIR}/git-gateway/repos.txt"
  if [ -z "${GITGW_OWNER:-}" ] && [ -f "${WORKSHOP_DIR}/config/repos.txt" ]; then
    local first_rule
    first_rule=$(grep -E '^[[:space:]]*[^#[:space:]]+/' "${WORKSHOP_DIR}/config/repos.txt" 2>/dev/null | head -n1 | sed 's/^[[:space:]]*//; s/^!//' || true)
    if [ -n "${first_rule}" ]; then
      GITGW_OWNER="${first_rule%%/*}"
    fi
  fi
  export GITGW_OWNER="${GITGW_OWNER:-Hana-ame}"
  export GITGW_TRUST_PROXY="${GITGW_TRUST_PROXY:-true}"
  export GITGW_TRUST_PROXY_HOPS="${GITGW_TRUST_PROXY_HOPS:-1}"
  export GITGW_TRUSTED_PROXIES="${GITGW_TRUSTED_PROXIES:-127.0.0.1/32,::1}"
  export GITGW_GH_CONFIG_DIR="${GITGW_GH_CONFIG_DIR:-${HOME}/.config/gh}"
  ensure_strong GITGW_ADMIN_TOKEN "ci-git-gateway-token-3a7f9c2e5b8d1a40"
  # git-gateway v3.3.0 起只认 GITGW_GH_TOKEN：历史 GITHUB_TOKEN / GH_TOKEN 已被
  # resolveGithubToken() 显式废弃（有单测钉住「不得被拾取」）。这里把 CI 提供的
  # GH_TOKEN / GITHUB_TOKEN 归一成网关自己的名字。
  if [ -z "${GITGW_GH_TOKEN:-}" ]; then
    export GITGW_GH_TOKEN="${GH_TOKEN:-${GITHUB_TOKEN:-}}"
  fi
  if [ -n "${GITGW_PUBLIC_URL:-}" ]; then
    export GITGW_PUBLIC_URL="${GITGW_PUBLIC_URL}"
  fi

  export PI_RUNNER_HOST="${PI_RUNNER_HOST:-127.0.0.1}"
  export PI_RUNNER_PORT="${PI_RUNNER_PORT:-4000}"
  export PI_TRUST_PROXY_HOPS="${PI_TRUST_PROXY_HOPS:-1}"
  export PI_TRUSTED_PROXIES="${PI_TRUSTED_PROXIES:-127.0.0.1/32,::1}"
  # PI_BIND_ADDR 优先于 PI_RUNNER_HOST/PORT，两者一起给最稳。
  export PI_BIND_ADDR="${PI_BIND_ADDR:-${PI_RUNNER_HOST}:${PI_RUNNER_PORT}}"
  export PI_DATA_DIR="${DATA_DIR}/pi-runner"
  export PI_FN_BASE_DIR="${DATA_DIR}/pi-runner/functions"
  export PI_ATLAS_BASE_URL="http://${ATLAS_HOST}:${ATLAS_PORT}"
  export PI_ATLAS_AGENT_API_KEY="${PI_ATLAS_AGENT_API_KEY:-${ATLAS_AGENT_API_KEY}}"
  ensure_strong PI_ADMIN_KEY "ci-pi-admin-6d3c9e2a8f1b5a70"

  export ATLAS_ENABLE_S3="${ATLAS_ENABLE_S3:-true}"
  export ATLAS_ENABLE_PROXY="${ATLAS_ENABLE_PROXY:-false}"
  export S3_HOST="${S3_HOST:-127.0.0.1}"
  export S3_PORT="${S3_PORT:-9000}"
  export S3_REGION="${S3_REGION:-us-east-1}"
  export S3_BUCKET="${S3_BUCKET:-atlas}"
  export S3_ACCESS_KEY="${S3_ACCESS_KEY:-atlas-local}"
  # 必须与 ATLAS_S3_SECRET_KEY 同值，否则 atlas 连 s3proxy 时签名对不上 —— 契约 [6]
  # 要求这对跨容器字段一致，这里不再让 S3_SECRET_KEY 停在 change-me-* 占位值。
  ensure_strong S3_SECRET_KEY "ci-s3-secret-7c1e4a9f2b6d8e50"
  export ATLAS_S3_SECRET_KEY="${S3_SECRET_KEY}"
  export ATLAS_S3_ACCESS_KEY="${S3_ACCESS_KEY}"
  export ATLAS_S3_ENDPOINT="http://${S3_HOST}:${S3_PORT}"
}

build_all() {
  mkdir -p "${SRC_DIR}" "${BIN_DIR}" "${DATA_DIR}" "${LOG_DIR}" "${PID_DIR}"

  clone_repo "atlas-hybrid-canvas" "${ATLAS_REPO:-https://github.com/Hana-ame/atlas-hybrid-canvas.git}" "${ATLAS_BUILD_REF:-main}"
  clone_repo "git-gateway"         "${GIT_GATEWAY_REPO:-https://github.com/Hana-ame/git-gateway.git}"   "${GITGW_BUILD_REF:-main}"
  clone_repo "pi-runner"           "${PI_RUNNER_REPO:-https://github.com/Hana-ame/pi-runner.git}"       "${PI_BUILD_REF:-main}"
  clone_repo "s3proxy"             "${S3PROXY_REPO:-https://github.com/Hana-ame/s3proxy.git}"           "${S3_BUILD_REF:-main}"

  echo "[native-stack] Building atlas-hybrid-canvas..."
  (
    cd "${SRC_DIR}/atlas-hybrid-canvas"
    npm ci --no-audit --no-fund --include=dev
    VITE_BACKEND_WS_URL="${ATLAS_VITE_BACKEND_WS_URL:-/ws}" \
    VITE_FORCE_BACKEND_PROXY="${ATLAS_VITE_FORCE_BACKEND_PROXY:-false}" \
    VITE_ENABLE_WEBRTC_P2P="${ATLAS_VITE_ENABLE_WEBRTC_P2P:-false}" \
    VITE_PROXY_ALLOWED_HOSTS="${ATLAS_VITE_PROXY_ALLOWED_HOSTS:-httpbin.org,api.github.com}" \
    VITE_PROXY_RATE_LIMIT_PER_MIN="${ATLAS_VITE_PROXY_RATE_LIMIT_PER_MIN:-30}" \
    VITE_MOCK_SAVE_KEY="${ATLAS_VITE_MOCK_SAVE_KEY:-}" \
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

  # nginx 路由里的 owner / bucket 以 NGINX_* 为准（与容器模式同一口径），
  # 未设置时回落到子服务的同名配置。
  local nginx_owner="${NGINX_GIT_OWNER:-${GITGW_OWNER}}"
  local nginx_bucket="${NGINX_S3_BUCKET:-${S3_BUCKET}}"
  sed \
    -e "s|__ATLAS_UPSTREAM__|${ATLAS_HOST}:${ATLAS_PORT}|g" \
    -e "s|__GIT_GATEWAY_UPSTREAM__|${GITGW_HOST}:${GITGW_PORT}|g" \
    -e "s|__PI_RUNNER_UPSTREAM__|${PI_RUNNER_HOST}:${PI_RUNNER_PORT}|g" \
    -e "s|__S3_UPSTREAM__|127.0.0.1:9000|g" \
    -e "s|__GIT_OWNER__|${nginx_owner}|g" \
    -e "s|__S3_BUCKET__|${nginx_bucket}|g" \
    "${WORKSHOP_DIR}/config/nginx.conf" > "${NGINX_CONF}"
  if [ "${NGINX_DISABLE_RATE_LIMIT:-0}" = "1" ] || [ "${NGINX_DISABLE_RATE_LIMIT:-0}" = "true" ]; then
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
      && curl -fsS "http://127.0.0.1:8080/${GITGW_OWNER}/health" >/dev/null 2>&1 \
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
