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

# ── elyfn mode switching (bundled 127.0.0.1:3000 vs host-deployed elyfn) ─
DISABLE_BUNDLED_ELYFN="${DISABLE_BUNDLED_ELYFN:-false}"
if [ "${DISABLE_BUNDLED_ELYFN}" = "true" ] || [ "${DISABLE_BUNDLED_ELYFN}" = "1" ]; then
  ELYFN_UPSTREAM="${ELYFN_UPSTREAM:-host.docker.internal:3000}"
else
  ELYFN_UPSTREAM="${ELYFN_UPSTREAM:-127.0.0.1:3000}"
fi

# Accept accidental http:// prefix or trailing slash on TCP upstream without breaking unix:/...
ELYFN_UPSTREAM="${ELYFN_UPSTREAM#http://}"
ELYFN_UPSTREAM="${ELYFN_UPSTREAM%/}"
case "${ELYFN_UPSTREAM}" in
  ""|*[[:space:]\;\{\}\'\"\\\&\|]*)
    echo "[ERROR] Unsafe or empty ELYFN_UPSTREAM value: '${ELYFN_UPSTREAM}'" >&2
    exit 1
    ;;
esac
export DISABLE_BUNDLED_ELYFN ELYFN_UPSTREAM

sed "s|__ELYFN_UPSTREAM__|${ELYFN_UPSTREAM}|g" /etc/nginx/nginx.conf > /tmp/nginx.conf

# ── elyfn internal settings (original paths via Nginx) ────────────────────
export ELYFN_HOST=127.0.0.1
export ELYFN_PORT=3000
export ELYFN_BASE_DIR="${ELYFN_BASE_DIR:-/data/elyfn}"

if [ "${DISABLE_BUNDLED_ELYFN}" = "true" ] || [ "${DISABLE_BUNDLED_ELYFN}" = "1" ]; then
  echo "[INFO] Host-elyfn mode active: nginx routes elyfn traffic -> ${ELYFN_UPSTREAM}" >&2
else
  echo "[INFO] Bundled container elyfn mode active (127.0.0.1:3000). Use docker-compose.host-elyfn.yml + scripts/start-host-elyfn.sh to run elyfn on host with agy/pi/gh CLIs." >&2
fi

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

if [ -s "${GH_CONFIG_DIR}/hosts.yml" ]; then
  echo "[INFO] git-gateway borrowing host gh OAuth config: ${GH_CONFIG_DIR}/hosts.yml" >&2
elif [ -n "${GH_CLI_PATH:-}" ] && [ -x "${GH_CLI_PATH}" ]; then
  echo "[INFO] git-gateway borrowing host gh CLI: ${GH_CLI_PATH}" >&2
elif [ -n "${GH_TOKEN:-}" ] || [ -n "${GITHUB_TOKEN:-}" ]; then
  echo "[INFO] git-gateway using GH_TOKEN/GITHUB_TOKEN API key from environment" >&2
else
  echo "[WARN] No GitHub auth detected! Mount host ~/.config/gh via GH_HOST_CONFIG_DIR, pass GH_CLI_PATH, or set GH_TOKEN/GITHUB_TOKEN in .env (PR & private repo operations will fail until configured)." >&2
fi

if [ -n "${GIT_GATEWAY_PUBLIC_URL:-}" ]; then
  export PUBLIC_BASE_URL="${GIT_GATEWAY_PUBLIC_URL}"
fi
if [ -n "${GIT_GATEWAY_ADMIN_TOKEN:-}" ]; then
  export ADMIN_TOKEN="${GIT_GATEWAY_ADMIN_TOKEN}"
fi

exec node /usr/local/bin/launcher.js
