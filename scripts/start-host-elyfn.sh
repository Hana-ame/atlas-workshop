#!/usr/bin/env bash
set -euo pipefail

# Host-deployed elyfn launcher for Docker `host-elyfn` mode.
# Runs `elyfn` directly on the host so uploaded developer functions can invoke
# host Node.js and host CLIs (agy / pi / gh) cleanly without baking heavy CLIs
# or hitting glibc/musl incompatibilities inside the Docker image.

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
    # trim leading whitespace
    line="${line#"${line%%[![:space:]]*}"}"
    [ -z "${line}" ] && continue
    [[ "${line}" == \#* ]] && continue
    [[ "${line}" == *=* ]] || continue
    key="${line%%=*}"
    key="${key%"${key##*[![:space:]]}"}"
    [[ "${key}" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    # Do not overwrite variables already set in environment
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
  echo "[ERROR] Node.js (>= 18) is required on host to run host elyfn." >&2
  exit 1
fi

ELYFN_DIR="${ELYFN_DIR:-${WORKSHOP_DIR}/../elyfn}"
if [ ! -f "${ELYFN_DIR}/index.js" ]; then
  echo "[ERROR] Could not locate elyfn at '${ELYFN_DIR}'." >&2
  echo "        Clone https://github.com/Hana-ame/elyfn next to atlas-workshop or set ELYFN_DIR=/path/to/elyfn." >&2
  exit 1
fi
if [ ! -d "${ELYFN_DIR}/node_modules" ]; then
  echo "[ERROR] Missing dependencies in '${ELYFN_DIR}/node_modules'. Run: (cd \"${ELYFN_DIR}\" && npm install)" >&2
  exit 1
fi

# Auto-detect host CLIs (agy / pi / gh) unless explicitly configured
if [ -z "${AGY_PATH:-}" ]; then
  AGY_PATH="$(command -v agy || true)"
fi
if [ -z "${PI_PATH:-}" ]; then
  PI_PATH="$(command -v pi || true)"
fi
if [ -z "${GH_CLI_PATH:-}" ]; then
  GH_CLI_PATH="$(command -v gh || true)"
fi
export AGY_PATH PI_PATH GH_CLI_PATH

# Bind host-elyfn safely: Unix socket if ELYFN_SOCKET is set, else Docker bridge IP (docker0) -> fallback 0.0.0.0
if [ -n "${ELYFN_SOCKET:-}" ]; then
  mkdir -p "$(dirname "${ELYFN_SOCKET}")"
  export ELYFN_SOCKET
  export ELYFN_SOCKET_MODE="${ELYFN_SOCKET_MODE:-0666}"
  LISTEN_DESC="unix:${ELYFN_SOCKET} (mode=${ELYFN_SOCKET_MODE})"
else
  if [ -n "${ELYFN_ADDR:-}" ]; then
    ELYFN_HOST="${ELYFN_ADDR%:*}"; ELYFN_HOST="${ELYFN_HOST#[}"; ELYFN_HOST="${ELYFN_HOST%]}"
    ELYFN_PORT="${ELYFN_ADDR##*:}"
  fi
  if [ -z "${ELYFN_HOST:-}" ]; then
    BRIDGE_IP="$(ip -4 -o addr show docker0 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -n1 || true)"
    ELYFN_HOST="${BRIDGE_IP:-0.0.0.0}"
  fi
  export ELYFN_HOST
  export ELYFN_PORT="${ELYFN_PORT:-3000}"
  LISTEN_DESC="http://${ELYFN_HOST}:${ELYFN_PORT}"
fi

export ELYFN_BASE_DIR="${HOST_ELYFN_BASE_DIR:-${WORKSHOP_DIR}/data/host-elyfn}"
mkdir -p "${ELYFN_BASE_DIR}"
if [ -x "${WORKSHOP_DIR}/scripts/seed-elyfn-defaults.sh" ]; then
  "${WORKSHOP_DIR}/scripts/seed-elyfn-defaults.sh" "${WORKSHOP_DIR}/elyfn-functions" "${ELYFN_BASE_DIR}"
fi

echo "[host-elyfn] dir:       ${ELYFN_DIR}"
echo "[host-elyfn] data:      ${ELYFN_BASE_DIR}"
echo "[host-elyfn] listen:    ${LISTEN_DESC}"
echo "[host-elyfn] node:      $(node -v) ($(command -v node))"
echo "[host-elyfn] AGY_PATH:  ${AGY_PATH:-<not found - set AGY_PATH if installed elsewhere>}"
echo "[host-elyfn] PI_PATH:   ${PI_PATH:-<not found - install pi or set PI_PATH in .env>}"
echo "[host-elyfn] GH_CLI_PATH: ${GH_CLI_PATH:-<not found - install gh or set GH_CLI_PATH/GH_TOKEN>}"
if [ -z "${ELYFN_WORKER_ENV_ALLOW:-}" ]; then
  echo "[host-elyfn] Worker secret isolation active: host env stripped except PATH/AGY_PATH/PI_PATH/GH_CLI_PATH + ELYFN_FN_*."
  echo "             To run authenticated host gh/agy/pi CLIs from elyfn functions, set e.g.:"
  echo "             ELYFN_WORKER_ENV_ALLOW=HOME,GH_CONFIG_DIR (or set ELYFN_FN_* API keys in .env)."
else
  echo "[host-elyfn] ELYFN_WORKER_ENV_ALLOW=${ELYFN_WORKER_ENV_ALLOW}"
fi

if [ "${ELYFN_ADMIN_KEY:-}" = "" ] || [[ "${ELYFN_ADMIN_KEY:-}" == change-me-* ]]; then
  echo "[WARN] ELYFN_ADMIN_KEY is empty or default placeholder; update .env before untrusted access!" >&2
fi

cd "${ELYFN_DIR}"
exec node "${ELYFN_DIR}/index.js"
