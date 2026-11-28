#!/usr/bin/env bash
set -euo pipefail

# Host-deployed pi-runner launcher for Docker `host-pi-runner` mode.
# Runs `pi-runner` directly on the host so Admin sessions can use the host-installed
# `pi` CLI (@earendil-works/pi-coding-agent) with full host capabilities while Docker
# :8080 proxies `/pi/*` to this process cleanly.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKSHOP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${WORKSHOP_DIR}/.env"

if [ -f "${ENV_FILE}" ] && command -v node >/dev/null 2>&1; then
  eval "$(
    node -e '
      const fs = require("fs");
      const raw = fs.readFileSync(process.argv[1], "utf8");
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eq = trimmed.indexOf("=");
        if (eq <= 0) continue;
        const key = trimmed.slice(0, eq).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
        if (process.env[key] !== undefined) continue;
        let val = trimmed.slice(eq + 1).trim();
        if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("\x27") && val.endsWith("\x27"))) {
          val = val.slice(1, -1);
        }
        process.stdout.write(`export ${key}=${JSON.stringify(val)}\n`);
      }
    ' "${ENV_FILE}"
  )"
fi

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

if [ -z "${PI_PATH:-}" ]; then
  PI_PATH="$(command -v pi || true)"
fi
export PI_PATH="${PI_PATH:-pi}"

if [ -z "${PI_RUNNER_HOST:-}" ]; then
  BRIDGE_IP="$(ip -4 -o addr show docker0 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -n1 || true)"
  PI_RUNNER_HOST="${BRIDGE_IP:-127.0.0.1}"
fi
export PI_RUNNER_HOST
export PI_RUNNER_PORT="${PI_RUNNER_PORT:-4000}"
export PI_RUNNER_DATA_DIR="${HOST_PI_RUNNER_DATA_DIR:-${WORKSHOP_DIR}/data/host-pi-runner}"
export ATLAS_BASE_URL="${ATLAS_BASE_URL:-http://127.0.0.1:${HOST_PORT:-8080}}"
mkdir -p "${PI_RUNNER_DATA_DIR}"

echo "[host-pi-runner] dir:       ${PI_RUNNER_DIR}"
echo "[host-pi-runner] data:      ${PI_RUNNER_DATA_DIR}"
echo "[host-pi-runner] listen:    http://${PI_RUNNER_HOST}:${PI_RUNNER_PORT}"
echo "[host-pi-runner] atlas:     ${ATLAS_BASE_URL}"
echo "[host-pi-runner] node:      $(node -v)"

if command -v "${PI_PATH}" >/dev/null 2>&1; then
  echo "[host-pi-runner] PI_PATH:   ${PI_PATH} ($("${PI_PATH}" --version 2>/dev/null | head -n1 || echo 'detected'))"
else
  echo "[WARN] 宿主机未检测到 pi CLI (${PI_PATH})！" >&2
  echo "       请单独安装：npm install -g --ignore-scripts @earendil-works/pi-coding-agent" >&2
  echo "       或在 Atlas 画布 PiAgentBlock 中点击「调用 elyfn 安装」执行安装。" >&2
fi

if [ -z "${PI_ADMIN_KEY:-}" ] || [[ "${PI_ADMIN_KEY:-}" == change-me-* ]]; then
  echo "[WARN] PI_ADMIN_KEY 未设置或仍为默认占位值（已与 AGENT_API_KEY 独立分离），管理员接口将返回 403/401！" >&2
fi

cd "${PI_RUNNER_DIR}"
if [ -n "${PI_RUNNER_ADDR:-}" ]; then export PI_RUNNER_ADDR; fi
exec node "${PI_RUNNER_DIR}/index.js"
