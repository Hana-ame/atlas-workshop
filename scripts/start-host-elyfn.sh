#!/usr/bin/env bash
set -euo pipefail

# Thin POSIX wrapper delegating to cross-platform scripts/start-host-elyfn.mjs
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js (>= 18) is required on host to run host elyfn." >&2
  exit 1
fi

exec node "${SCRIPT_DIR}/start-host-elyfn.mjs" "$@"
