#!/usr/bin/env bash
set -euo pipefail

# Host-deployed pi-runner launcher for Docker `host-pi-runner` mode.
# Thin wrapper delegating to scripts/start-host-pi-runner.mjs so 6-prefix secret
# isolation (stripping ATLAS_*, GITGW_*, S3_*, NGINX_*, SANDBOX_*) and docker0
# bridge IP auto-detection remain consistent across Linux/macOS/Windows.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js (>= 22.19 recommended for Pi Agent) is required on host." >&2
  exit 1
fi

exec node "${SCRIPT_DIR}/start-host-pi-runner.mjs" "$@"
