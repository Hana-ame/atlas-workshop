#!/usr/bin/env bash
set -euo pipefail

# Host-deployed pi-runner launcher for Docker `host-pi-runner` mode.
# Runs `pi-runner` directly on the host so Admin sessions can use the host-installed
# `pi` CLI (@earendil-works/pi-coding-agent) with full host capabilities while Docker
# :8080 proxies `/pi/*` to this process cleanly.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKSHOP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${WORKSHOP_DIR}/.env"

# Safe .env loader without `source` or `eval` (prevents arbitrary command expansion)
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

load_dotenv_safe "${ENV_FILE}"

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js (>= 22.19 recommended for Pi Agent) is required on host." >&2
  exit 1
fi

PI_RUNNER_DIR="${PI_RUNNER_DIR:-${WORKSHOP_DIR}/../pi-runner}"
if [ ! -f "${PI_RUNNER_DIR}/index.js" ]; then
  echo "[ERROR] Could not locate pi-runner at '${PI_RUNNER_DIR}'." >&2
  echo "        Clone pi-runner next to atlas-workshop or set PI_RUNNER_DIR=/path/to/pi-runner." >&2
  exit 1
fi

if [ -z "${PI_BIN_PATH:-}" ]; then
  PI_BIN_PATH="$(command -v pi || true)"
fi
export PI_BIN_PATH="${PI_BIN_PATH:-pi}"

# 6 前缀重构：绑定地址的权威名是 PI_BIND_ADDR（host:port）。
# PI_RUNNER_HOST / PI_RUNNER_PORT 仍被 config.js 接受为回落，但 PI_BIND_ADDR 优先。
if [ -n "${PI_BIND_ADDR:-}" ]; then
  PI_RUNNER_HOST="${PI_BIND_ADDR%:*}"; PI_RUNNER_HOST="${PI_RUNNER_HOST#[}"; PI_RUNNER_HOST="${PI_RUNNER_HOST%]}"
  PI_RUNNER_PORT="${PI_BIND_ADDR##*:}"
fi
if [ -z "${PI_RUNNER_HOST:-}" ]; then
  BRIDGE_IP="$(ip -4 -o addr show docker0 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -n1 || true)"
  PI_RUNNER_HOST="${BRIDGE_IP:-0.0.0.0}"
fi
export PI_RUNNER_HOST
export PI_RUNNER_PORT="${PI_RUNNER_PORT:-4000}"
export PI_BIND_ADDR="${PI_RUNNER_HOST}:${PI_RUNNER_PORT}"
export PI_DATA_DIR="${HOST_PI_RUNNER_DATA_DIR:-${WORKSHOP_DIR}/data/host-pi-runner}"
# 对外入口（宿主机直连 nginx 的端口）：NGINX_BIND_ADDR 的端口段。
NGINX_BIND_VAL="${NGINX_BIND_ADDR:-127.0.0.1:8080}"
export PI_ATLAS_BASE_URL="${PI_ATLAS_BASE_URL:-http://127.0.0.1:${HOST_PORT:-${NGINX_BIND_VAL##*:}}}"
# PI_FN_BASE_DIR in .env is the in-container path (/data/pi-runner/functions); using it on the
# host would mkdir at the filesystem root and fail. Keep it only when it sits inside the data dir.
if [ -n "${PI_FN_BASE_DIR:-}" ]; then
  case "${PI_FN_BASE_DIR}" in
    "${PI_DATA_DIR}"/*) ;;
    *)
      echo "[host-pi-runner] ignoring PI_FN_BASE_DIR=${PI_FN_BASE_DIR} (container-only path); use HOST_PI_FN_BASE_DIR to customise." >&2
      unset PI_FN_BASE_DIR
      ;;
  esac
fi
export PI_FN_BASE_DIR="${PI_FN_BASE_DIR:-${HOST_PI_FN_BASE_DIR:-${PI_DATA_DIR}/functions}}"
mkdir -p "${PI_DATA_DIR}" "${PI_FN_BASE_DIR}"
if [ -x "${WORKSHOP_DIR}/scripts/seed-elyfn-defaults.sh" ]; then
  "${WORKSHOP_DIR}/scripts/seed-elyfn-defaults.sh" "${WORKSHOP_DIR}/elyfn-functions" "${PI_FN_BASE_DIR}"
fi

echo "[host-pi-runner] dir:       ${PI_RUNNER_DIR}"
echo "[host-pi-runner] data:      ${PI_DATA_DIR}"
echo "[host-pi-runner] listen:    http://${PI_RUNNER_HOST}:${PI_RUNNER_PORT}"
echo "[host-pi-runner] atlas:     ${PI_ATLAS_BASE_URL}"
echo "[host-pi-runner] node:      $(node -v)"

if command -v "${PI_BIN_PATH}" >/dev/null 2>&1; then
  echo "[host-pi-runner] PI_BIN_PATH: ${PI_BIN_PATH} ($("${PI_BIN_PATH}" --version 2>/dev/null | head -n1 || echo 'detected'))"
else
  echo "[WARN] 宿主机未检测到 pi CLI (${PI_BIN_PATH})！" >&2
  echo "       请单独安装：npm install -g --ignore-scripts @earendil-works/pi-coding-agent" >&2
  echo "       或在 Atlas 画布 PiAgentBlock 中通过内置函数执行安装。" >&2
fi

if [ -z "${PI_ADMIN_KEY:-}" ] || [[ "${PI_ADMIN_KEY:-}" == change-me-* ]]; then
  echo "[WARN] PI_ADMIN_KEY 未设置或仍为默认占位值（已与 ATLAS_AGENT_API_KEY 独立分离），管理员接口将返回 403/401！" >&2
fi

cd "${PI_RUNNER_DIR}"
exec node "${PI_RUNNER_DIR}/index.js"
