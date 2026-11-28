#!/usr/bin/env bash
set -euo pipefail

# Thin POSIX wrapper delegating to cross-platform scripts/start-host-pi-runner.mjs
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js (>= 22.19 recommended for Pi Agent) is required on host." >&2
  exit 1
fi

exec node "${SCRIPT_DIR}/start-host-pi-runner.mjs" "$@"
