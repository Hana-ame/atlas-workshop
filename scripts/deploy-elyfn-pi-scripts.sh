#!/usr/bin/env bash
set -euo pipefail

# Deploys the built-in Pi Agent helper functions into elyfn via standard PUT /:folder/:file.js.
# Works against both bundled Docker (:8080) and host-elyfn mode.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKSHOP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${WORKSHOP_DIR}/.env"

if [ -f "${ENV_FILE}" ] && [ -z "${ELYFN_ADMIN_KEY:-}" ]; then
  ELYFN_ADMIN_KEY="$(grep -E '^ELYFN_ADMIN_KEY=' "${ENV_FILE}" | head -n1 | cut -d= -f2- | tr -d '\"' | tr -d "'" || true)"
fi

BASE_URL="${ELYFN_BASE_URL:-http://127.0.0.1:${HOST_PORT:-8080}}"
BASE_URL="${BASE_URL%/}"

if [ -z "${ELYFN_ADMIN_KEY:-}" ]; then
  echo "[ERROR] ELYFN_ADMIN_KEY is required (set in .env or environment)." >&2
  exit 1
fi

upload_fn() {
  local folder="$1"
  local filename="$2"
  local filepath="${WORKSHOP_DIR}/elyfn-functions/${folder}/${filename}"
  echo "[deploy-elyfn] PUT ${BASE_URL}/${folder}/${filename}"
  curl -fsS -X PUT \
    -H "Authorization: Bearer ${ELYFN_ADMIN_KEY}" \
    -F "file=@${filepath};filename=${filename}" \
    "${BASE_URL}/${folder}/${filename}"
  echo ""
}

upload_fn "setup" "install-pi.js"
upload_fn "setup" "check-pi-env.js"
upload_fn "pi" "trigger-session.js"
upload_fn "pi" "watch-ci-and-dispatch.js"
upload_fn "pi" "watch-canvas-tasks.js"

echo "[deploy-elyfn] Verifying /catalog:"
curl -fsS "${BASE_URL}/catalog"
echo ""
