#!/bin/sh
set -eu

# Persistent volume directories
mkdir -p \
  /data/atlas \
  /data/elyfn \
  /data/git-gateway/content \
  /tmp/nginx_client_temp \
  /tmp/nginx_proxy_temp \
  /tmp/nginx_fastcgi_temp \
  /tmp/nginx_uwsgi_temp \
  /tmp/nginx_scgi_temp

# Seed git-gateway repo rules into persistent volume on first boot
if [ ! -f /data/git-gateway/repos.txt ] && [ -f /app/defaults/repos.txt ]; then
  cp /app/defaults/repos.txt /data/git-gateway/repos.txt
fi

# ── Security check: warn loudly if placeholder secrets are still in use ──
warn_default_secret() {
  var_name="$1"
  var_val="$2"
  case "${var_val}" in
    ""|change-me-*)
      echo "[WARN] ${var_name} is unset or still using a default placeholder value! Set a strong secret in .env before exposing publicly." >&2
      ;;
  esac
}

warn_default_secret "BLUEPRINT_SAVE_KEY" "${BLUEPRINT_SAVE_KEY:-}"
warn_default_secret "AGENT_API_KEY" "${AGENT_API_KEY:-}"
warn_default_secret "ELYFN_ADMIN_KEY" "${ELYFN_ADMIN_KEY:-}"
warn_default_secret "GIT_GATEWAY_ADMIN_TOKEN" "${GIT_GATEWAY_ADMIN_TOKEN:-}"

# ── Atlas Hybrid Canvas internal settings (behind Nginx :8080) ────────────
export NODE_ENV="${NODE_ENV:-production}"
export PORT=8787
export ATLAS_DATA_DIR="${ATLAS_DATA_DIR:-/data/atlas}"
export TRUST_PROXY="${TRUST_PROXY:-true}"

# ── elyfn internal settings (original paths via Nginx) ────────────────────
export ELYFN_HOST=127.0.0.1
export ELYFN_PORT=3000
export ELYFN_BASE_DIR="${ELYFN_BASE_DIR:-/data/elyfn}"

# ── git-gateway internal settings (original paths via Nginx) ──────────────
export GATEWAY_HOST=127.0.0.1
export GATEWAY_PORT=8000
export CONTENT_DIR="${CONTENT_DIR:-/data/git-gateway/content}"
export REPO_RULES_FILE="${REPO_RULES_FILE:-/data/git-gateway/repos.txt}"
export TRUST_PROXY_HEADERS="${TRUST_PROXY_HEADERS:-true}"
export GH_CONFIG_DIR="${GH_CONFIG_DIR:-/home/node/.config/gh}"

# Support configuring gh / git-gateway via either GH_TOKEN or GITHUB_TOKEN
if [ -n "${GH_TOKEN:-}" ] && [ -z "${GITHUB_TOKEN:-}" ]; then
  export GITHUB_TOKEN="${GH_TOKEN}"
elif [ -n "${GITHUB_TOKEN:-}" ] && [ -z "${GH_TOKEN:-}" ]; then
  export GH_TOKEN="${GITHUB_TOKEN}"
fi

if [ -n "${GIT_GATEWAY_PUBLIC_URL:-}" ]; then
  export PUBLIC_BASE_URL="${GIT_GATEWAY_PUBLIC_URL}"
fi
if [ -n "${GIT_GATEWAY_ADMIN_TOKEN:-}" ]; then
  export ADMIN_TOKEN="${GIT_GATEWAY_ADMIN_TOKEN}"
fi

exec /usr/bin/supervisord -c /etc/supervisor/supervisord.conf
