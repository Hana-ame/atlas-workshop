#!/bin/sh
set -eu

# Persistent volume directories
mkdir -p \
  /data/atlas \
  /data/elyfn \
  /data/git-gateway/content \
  /data/pi-runner \
  /data/s3/state \
  /data/s3/hot \
  /tmp/nginx_client_temp \
  /tmp/nginx_proxy_temp \
  /tmp/nginx_fastcgi_temp \
  /tmp/nginx_uwsgi_temp \
  /tmp/nginx_scgi_temp

# Seed git-gateway repo rules into persistent volume on first boot
if [ ! -f /data/git-gateway/repos.txt ] && [ -f /app/defaults/repos.txt ]; then
  cp /app/defaults/repos.txt /data/git-gateway/repos.txt
fi

# Seed default elyfn Pi helper functions into /data/elyfn (non-destructive)
if [ -x /usr/local/bin/seed-elyfn-defaults.sh ]; then
  /usr/local/bin/seed-elyfn-defaults.sh /app/defaults/elyfn-functions "${ELYFN_BASE_DIR:-/data/elyfn}"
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
warn_default_secret "PI_ADMIN_KEY" "${PI_ADMIN_KEY:-}"
warn_default_secret "S3_SECRET_KEY" "${S3_SECRET_KEY:-}"

# Helper: split `ip:port` (or `[ipv6]:port`) into host & port vars
split_addr() {
  local raw="$1" host_var="$2" port_var="$3"
  raw="${raw#http://}"; raw="${raw#https://}"; raw="${raw%/}"
  if [ -z "$raw" ]; then return; fi
  local h="${raw%:*}" p="${raw##*:}"
  h="${h#[}"; h="${h%]}"
  if [ -n "$h" ] && [ -n "$p" ] && [ "$h" != "$raw" ]; then
    export "${host_var}=${h}" "${port_var}=${p}"
  fi
}


# ── s3proxy local storage (default ON, cold proxy OFF unless S3_COLD_ENDPOINT is set) ──
# S3_ADDR 覆盖内置 s3proxy 的监听地址；S3_UPSTREAM 把 nginx 指向外部 s3proxy。
[ -n "${S3_ADDR:-}" ] && split_addr "${S3_ADDR}" S3_HOST S3_PORT
export S3_HOST="${S3_HOST:-127.0.0.1}"
export S3_PORT="${S3_PORT:-9000}"
S3_UPSTREAM="${S3_UPSTREAM:-${S3_HOST}:${S3_PORT}}"
S3_UPSTREAM="${S3_UPSTREAM#http://}"; S3_UPSTREAM="${S3_UPSTREAM%/}"
export S3_UPSTREAM
export ENABLE_S3_STORAGE="${ENABLE_S3_STORAGE:-true}"
export ENABLE_THIRD_PARTY_PROXY="${ENABLE_THIRD_PARTY_PROXY:-false}"
export S3_ENDPOINT="${S3_ENDPOINT:-http://${S3_UPSTREAM}}"
export S3_REGION="${S3_REGION:-us-east-1}"
export S3_BUCKET="${S3_BUCKET:-atlas}"
export S3_ACCESS_KEY="${S3_ACCESS_KEY:-atlas-local}"
export S3_SECRET_KEY="${S3_SECRET_KEY:-change-me-s3-secret}"

if [ "${ENABLE_S3_STORAGE}" = "true" ] || [ "${ENABLE_S3_STORAGE}" = "1" ]; then
  if [ ! -f /data/s3/config.json ]; then
    node -e '
      const fs = require("fs");
      const pools = [{ name: "local-hot", backend: "local", path: "/data/s3/hot" }];
      const cold = [];
      if (process.env.S3_COLD_ENDPOINT && process.env.S3_COLD_BUCKET) {
        pools.push({
          name: "remote-cold",
          backend: "s3",
          endpoint: process.env.S3_COLD_ENDPOINT,
          region: process.env.S3_COLD_REGION || "auto",
          bucket: process.env.S3_COLD_BUCKET,
          ak: process.env.S3_COLD_ACCESS_KEY || "",
          sk: process.env.S3_COLD_SECRET_KEY || ""
        });
        cold.push("remote-cold");
      }
      const pubBuckets = (process.env.S3_PUBLIC_READ_BUCKETS || "").split(",").map(s => s.trim()).filter(Boolean);
      const webhooks = process.env.S3_WEBHOOK_URL ? [{ url: process.env.S3_WEBHOOK_URL, events: ["ObjectCreated:*", "ObjectRemoved:*"], secret: process.env.S3_WEBHOOK_SECRET || "" }] : [];
      const cfg = {
        listen: "127.0.0.1:9000",
        region: process.env.S3_REGION || "us-east-1",
        state_dir: "/data/s3/state",
        client_creds: [{ ak: process.env.S3_ACCESS_KEY || "atlas-local", sk: process.env.S3_SECRET_KEY || "change-me-s3-secret" }],
        pools,
        public_read_buckets: pubBuckets,
        webhooks,
        tiering: { hot: ["local-hot"], cold, scan_interval: "1h", max_hot_bytes: 0, promote_on_access: true }
      };
      fs.writeFileSync("/data/s3/config.json", JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
    '
  fi
fi

# ── Atlas Hybrid Canvas internal settings (behind Nginx :8080) ────────────
export NODE_ENV="${NODE_ENV:-production}"
[ -n "${ATLAS_ADDR:-}" ] && split_addr "${ATLAS_ADDR}" ATLAS_HOST ATLAS_PORT
export ATLAS_HOST="${ATLAS_HOST:-127.0.0.1}"
export ATLAS_PORT="${ATLAS_PORT:-${PORT:-8787}}"
export PORT="${ATLAS_PORT}"
export ATLAS_DATA_DIR="${ATLAS_DATA_DIR:-/data/atlas}"
export TRUST_PROXY="${TRUST_PROXY:-true}"
ATLAS_UPSTREAM="${ATLAS_UPSTREAM:-${ATLAS_HOST}:${ATLAS_PORT}}"
ATLAS_UPSTREAM="${ATLAS_UPSTREAM#http://}"; ATLAS_UPSTREAM="${ATLAS_UPSTREAM%/}"

# ── elyfn internal & upstream settings ────────────────────────────────────
[ -n "${ELYFN_ADDR:-}" ] && split_addr "${ELYFN_ADDR}" ELYFN_HOST ELYFN_PORT
export ELYFN_HOST="${ELYFN_HOST:-127.0.0.1}"
export ELYFN_PORT="${ELYFN_PORT:-3000}"
export ELYFN_BASE_DIR="${ELYFN_BASE_DIR:-/data/elyfn}"

DISABLE_BUNDLED_ELYFN="${DISABLE_BUNDLED_ELYFN:-false}"
if [ "${DISABLE_BUNDLED_ELYFN}" = "true" ] || [ "${DISABLE_BUNDLED_ELYFN}" = "1" ]; then
  ELYFN_UPSTREAM="${ELYFN_UPSTREAM:-host.docker.internal:${ELYFN_PORT}}"
else
  ELYFN_UPSTREAM="${ELYFN_UPSTREAM:-${ELYFN_HOST}:${ELYFN_PORT}}"
fi
ELYFN_UPSTREAM="${ELYFN_UPSTREAM#http://}"
ELYFN_UPSTREAM="${ELYFN_UPSTREAM%/}"
case "${ELYFN_UPSTREAM}" in
  ""|*[[:space:]\;\{\}\'\"\\\&\|]*)
    echo "[ERROR] Unsafe or empty ELYFN_UPSTREAM value: '${ELYFN_UPSTREAM}'" >&2
    exit 1
    ;;
esac
export DISABLE_BUNDLED_ELYFN ELYFN_UPSTREAM

# ── git-gateway (gitproxy) internal & upstream settings ───────────────────
[ -n "${GIT_GATEWAY_ADDR:-}" ] && split_addr "${GIT_GATEWAY_ADDR}" GATEWAY_HOST GATEWAY_PORT
[ -n "${GATEWAY_ADDR:-}" ] && split_addr "${GATEWAY_ADDR}" GATEWAY_HOST GATEWAY_PORT
export GATEWAY_HOST="${GATEWAY_HOST:-127.0.0.1}"
export GATEWAY_PORT="${GATEWAY_PORT:-8000}"
GIT_GATEWAY_UPSTREAM="${GIT_GATEWAY_UPSTREAM:-${GATEWAY_HOST}:${GATEWAY_PORT}}"
GIT_GATEWAY_UPSTREAM="${GIT_GATEWAY_UPSTREAM#http://}"; GIT_GATEWAY_UPSTREAM="${GIT_GATEWAY_UPSTREAM%/}"

# ── pi-runner internal & upstream settings ────────────────────────────────
[ -n "${PI_RUNNER_ADDR:-}" ] && split_addr "${PI_RUNNER_ADDR}" PI_RUNNER_HOST PI_RUNNER_PORT
export PI_RUNNER_HOST="${PI_RUNNER_HOST:-127.0.0.1}"
export PI_RUNNER_PORT="${PI_RUNNER_PORT:-4000}"
DISABLE_BUNDLED_PI_RUNNER="${DISABLE_BUNDLED_PI_RUNNER:-false}"
if [ "${DISABLE_BUNDLED_PI_RUNNER}" = "true" ] || [ "${DISABLE_BUNDLED_PI_RUNNER}" = "1" ]; then
  PI_RUNNER_UPSTREAM="${PI_RUNNER_UPSTREAM:-host.docker.internal:${PI_RUNNER_PORT}}"
else
  PI_RUNNER_UPSTREAM="${PI_RUNNER_UPSTREAM:-${PI_RUNNER_HOST}:${PI_RUNNER_PORT}}"
fi
PI_RUNNER_UPSTREAM="${PI_RUNNER_UPSTREAM#http://}"
PI_RUNNER_UPSTREAM="${PI_RUNNER_UPSTREAM%/}"
export DISABLE_BUNDLED_PI_RUNNER PI_RUNNER_UPSTREAM
export PI_RUNNER_DATA_DIR="${PI_RUNNER_DATA_DIR:-/data/pi-runner}"
export ATLAS_BASE_URL="${ATLAS_BASE_URL:-http://${ATLAS_UPSTREAM}}"

sed   -e "s|__ATLAS_UPSTREAM__|${ATLAS_UPSTREAM}|g"   -e "s|__ELYFN_UPSTREAM__|${ELYFN_UPSTREAM}|g"   -e "s|__GIT_GATEWAY_UPSTREAM__|${GIT_GATEWAY_UPSTREAM}|g"   -e "s|__PI_RUNNER_UPSTREAM__|${PI_RUNNER_UPSTREAM}|g"   -e "s|__S3_UPSTREAM__|${S3_UPSTREAM}|g"   /etc/nginx/nginx.conf > /tmp/nginx.conf
  if [ "${ATLAS_DISABLE_RATE_LIMIT:-0}" = "1" ]; then
    sed -i '/limit_req /d' /tmp/nginx.conf
    echo "[INFO] nginx rate limits disabled for this run" >&2
  fi

if [ "${DISABLE_BUNDLED_ELYFN}" = "true" ] || [ "${DISABLE_BUNDLED_ELYFN}" = "1" ]; then
  echo "[INFO] Host-elyfn mode active: nginx routes elyfn traffic -> ${ELYFN_UPSTREAM}" >&2
else
  echo "[INFO] Bundled container elyfn mode active (${ELYFN_HOST}:${ELYFN_PORT}). Use docker-compose.host-elyfn.yml + scripts/start-host-elyfn.sh to run elyfn on host with agy/pi/gh CLIs." >&2
fi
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
