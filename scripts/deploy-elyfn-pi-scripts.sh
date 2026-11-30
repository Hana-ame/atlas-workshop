#!/usr/bin/env bash
set -euo pipefail

# Deploys the built-in Pi Agent helper functions into pi-runner's embedded function engine
# via PUT /fn/:folder/:file.js (works against both Docker :8080 and host-pi-runner).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKSHOP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${WORKSHOP_DIR}/.env"

env_get() {
  [ -f "${ENV_FILE}" ] || return 0
  grep -E "^${1}=" "${ENV_FILE}" 2>/dev/null | tail -n1 | cut -d= -f2- \
    | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//" || true
}

FN_ADMIN_KEY="${PI_FN_ADMIN_KEY:-${ELYFN_ADMIN_KEY:-${PI_ADMIN_KEY:-}}}"
if [ -z "${FN_ADMIN_KEY}" ]; then
  FN_ADMIN_KEY="$(env_get PI_FN_ADMIN_KEY)"
fi
if [ -z "${FN_ADMIN_KEY}" ]; then
  FN_ADMIN_KEY="$(env_get ELYFN_ADMIN_KEY)"
fi
if [ -z "${FN_ADMIN_KEY}" ]; then
  FN_ADMIN_KEY="$(env_get PI_ADMIN_KEY)"
fi

FN_EXEC_KEY="${PI_FN_EXEC_KEY:-${ELYFN_EXEC_KEY:-}}"
if [ -z "${FN_EXEC_KEY}" ]; then
  FN_EXEC_KEY="$(env_get PI_FN_EXEC_KEY)"
fi
if [ -z "${FN_EXEC_KEY}" ]; then
  FN_EXEC_KEY="$(env_get ELYFN_EXEC_KEY)"
fi

if [ -z "${HOST_PORT:-}" ]; then
  HOST_PORT="$(env_get HOST_PORT)"
fi

BASE_URL="${PI_FN_BASE_URL:-${ELYFN_BASE_URL:-${ATLAS_BASE_URL:-http://127.0.0.1:${HOST_PORT:-8080}}}}"
BASE_URL="${BASE_URL%/}"

if [ -z "${FN_ADMIN_KEY}" ]; then
  echo "[ERROR] PI_FN_ADMIN_KEY (or PI_ADMIN_KEY) is required (set in .env or environment)." >&2
  exit 1
fi

upload_fn() {
  local folder="$1"
  local filename="$2"
  local filepath="${WORKSHOP_DIR}/elyfn-functions/${folder}/${filename}"
  echo "[deploy-pi-fn] PUT ${BASE_URL}/fn/${folder}/${filename}"
  curl -fsS -X PUT \
    -H "Authorization: Bearer ${FN_ADMIN_KEY}" \
    -F "file=@${filepath};filename=${filename}" \
    "${BASE_URL}/fn/${folder}/${filename}"
  echo ""
}

upload_fn "setup" "install-pi.js"
upload_fn "setup" "check-pi-env.js"
upload_fn "pi" "trigger-session.js"
upload_fn "pi" "watch-ci-and-dispatch.js"
upload_fn "pi" "watch-canvas-tasks.js"

echo "[deploy-pi-fn] Verifying /fn/catalog:"
if [ -n "${FN_EXEC_KEY}" ]; then
  curl -fsS -H "Authorization: Bearer ${FN_EXEC_KEY}" "${BASE_URL}/fn/catalog"
else
  curl -fsS "${BASE_URL}/fn/catalog"
fi
echo ""
