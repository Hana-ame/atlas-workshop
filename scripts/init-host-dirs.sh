#!/usr/bin/env sh
# Initialize host bind-mount data directories (zero Docker named volumes, read-only containers).
# Reads *_HOST_*_DIR overrides from .env if present; defaults to ./data/*.
set -eu

if [ -f .env ]; then
  # shellcheck disable=SC1091
  set -a
  . ./.env 2>/dev/null || true
  set +a
fi

DIRS="
${ATLAS_HOST_DATA_DIR:-./data/atlas}
${GITGW_HOST_DATA_DIR:-./data/git-gateway}
${S3_HOST_DATA_DIR:-./data/s3}
${PI_HOST_DATA_DIR:-./data/pi-runner}
${PI_HOST_WORKSPACES_DIR:-./data/pi-workspaces}
${SANDBOX_HOST_TOOL_CACHE_DIR:-./data/pi-tool-cache}
${SANDBOX_HOST_AGENT_HOME_DIR:-./data/pi-agent-home}
"

for d in ${DIRS}; do
  mkdir -p "${d}"
  chmod 0775 "${d}" 2>/dev/null || true
done

echo "Initialized host data directories cleanly."
