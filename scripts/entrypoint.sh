#!/bin/sh
set -eu

# Persistent volume directories
mkdir -p \
  /data/atlas \
  /data/git-gateway/content \
  /data/git-gateway/bare-cache \
  /data/pi-runner/functions \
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

# Determine whether bundled pi-runner (which also hosts the embedded function engine)
# should run inside this container. Supports both START_PI_RUNNER and legacy DISABLE_BUNDLED_PI_RUNNER.
if [ "${START_PI_RUNNER:-}" = "false" ] || [ "${START_PI_RUNNER:-}" = "0" ] || [ "${DISABLE_BUNDLED_PI_RUNNER:-false}" = "true" ] || [ "${DISABLE_BUNDLED_PI_RUNNER:-false}" = "1" ]; then
  START_PI_RUNNER="false"
  DISABLE_BUNDLED_PI_RUNNER="true"
else
  START_PI_RUNNER="true"
  DISABLE_BUNDLED_PI_RUNNER="false"
fi
export START_PI_RUNNER DISABLE_BUNDLED_PI_RUNNER

export PI_FN_BASE_DIR="${PI_FN_BASE_DIR:-/data/pi-runner/functions}"

# Seed default Pi helper functions into PI_FN_BASE_DIR only when bundled pi-runner is enabled
if [ "${START_PI_RUNNER}" = "true" ] && [ -x /usr/local/bin/seed-elyfn-defaults.sh ]; then
  /usr/local/bin/seed-elyfn-defaults.sh /app/defaults/elyfn-functions "${PI_FN_BASE_DIR}"
fi

# ── Security check: fail-closed on empty or change-me-* placeholder secrets ──
# Set ALLOW_INSECURE_DEFAULTS=1 explicitly ONLY for local disposable evaluation.
secret_errors=0
check_secret() {
  var_name="$1"
  var_val="$2"
  case "${var_val}" in
    ""|change-me-*)
      if [ "${ALLOW_INSECURE_DEFAULTS:-0}" = "1" ]; then
        echo "[WARN] ${var_name} is unset or still using a default placeholder value (allowed only because ALLOW_INSECURE_DEFAULTS=1)." >&2
      else
        echo "[ERROR] ${var_name} is unset or using a change-me-* placeholder (fail-closed). Set a strong secret in .env, or set ALLOW_INSECURE_DEFAULTS=1 for local evaluation." >&2
        secret_errors=$((secret_errors + 1))
      fi
      ;;
  esac
}

export ENABLE_S3_STORAGE="${ENABLE_S3_STORAGE:-true}"

check_secret "BLUEPRINT_SAVE_KEY" "${BLUEPRINT_SAVE_KEY:-}"
check_secret "AGENT_API_KEY" "${AGENT_API_KEY:-}"
check_secret "GIT_GATEWAY_ADMIN_TOKEN" "${GIT_GATEWAY_ADMIN_TOKEN:-}"
if [ "${ENABLE_S3_STORAGE}" = "true" ] || [ "${ENABLE_S3_STORAGE}" = "1" ]; then
  check_secret "S3_SECRET_KEY" "${S3_SECRET_KEY:-}"
fi
if [ "${START_PI_RUNNER}" = "true" ]; then
  check_secret "PI_ADMIN_KEY" "${PI_ADMIN_KEY:-}"
fi

if [ "${secret_errors}" -gt 0 ]; then
  echo "[ERROR] Refusing to start with ${secret_errors} unset/placeholder secret(s)." >&2
  exit 1
fi

# Helper: validate upstream values before sed substitution into nginx.conf
validate_upstream() {
  var_name="$1"
  val="$2"
  if [ -z "${val}" ]; then
    echo "[ERROR] Empty ${var_name} value" >&2
    exit 1
  fi
  case "${val}" in
    unix:/*)
      sock_path="${val#unix:}"
      case "${sock_path}" in
        ""|*[!A-Za-z0-9._/-]*|*..*)
          echo "[ERROR] Unsafe ${var_name} unix socket path: '${val}'" >&2
          exit 1
          ;;
      esac
      ;;
    *)
      case "${val}" in
        *[!A-Za-z0-9._:\[\]-]*)
          echo "[ERROR] Unsafe ${var_name} value: '${val}'" >&2
          exit 1
          ;;
      esac
      # Must contain a port separator and numeric port
      port_part="${val##*:}"
      case "${port_part}" in
        ""|*[!0-9]*)
          echo "[ERROR] Invalid port in ${var_name}: '${val}'" >&2
          exit 1
          ;;
      esac
      ;;
  esac
}

# Helper: split `ip:port` (or `[ipv6]:port`) into host & port vars (strict POSIX sh)
split_addr() {
  raw="$1"
  host_var="$2"
  port_var="$3"
  raw="${raw#http://}"; raw="${raw#https://}"; raw="${raw%/}"
  if [ -z "$raw" ]; then return; fi
  h="${raw%:*}"
  p="${raw##*:}"
  h="${h#[}"; h="${h%]}"
  if [ -n "$h" ] && [ -n "$p" ] && [ "$h" != "$raw" ]; then
    export "${host_var}=${h}" "${port_var}=${p}"
  fi
}

# Helper: validate GIT_OWNER and S3_BUCKET before sed substitution into nginx.conf
is_reserved_prefix() {
  lower_val=$(printf '%s' "$1" | tr 'A-Z' 'a-z')
  case "${lower_val}" in
    api|ws|room|r|assets|pi|fn) return 0 ;;
    *) return 1 ;;
  esac
}

validate_git_owner() {
  val="$1"
  if ! printf '%s\n' "${val}" | grep -Eq '^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$'; then
    echo "[ERROR] Invalid GIT_OWNER: '${val}' (must match ^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$)" >&2
    exit 1
  fi
  if is_reserved_prefix "${val}"; then
    echo "[ERROR] GIT_OWNER '${val}' conflicts with reserved system prefix (api|ws|room|r|assets|pi|fn)" >&2
    exit 1
  fi
}

validate_s3_bucket() {
  val="$1"
  owner="$2"
  if ! printf '%s\n' "${val}" | grep -Eq '^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$'; then
    echo "[ERROR] Invalid S3_BUCKET: '${val}' (must match ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$)" >&2
    exit 1
  fi
  if is_reserved_prefix "${val}"; then
    echo "[ERROR] S3_BUCKET '${val}' conflicts with reserved system prefix (api|ws|room|r|assets|pi|fn)" >&2
    exit 1
  fi
  owner_lower=$(printf '%s' "${owner}" | tr 'A-Z' 'a-z')
  if [ "${val}" = "${owner_lower}" ]; then
    echo "[ERROR] S3_BUCKET '${val}' conflicts with GIT_OWNER '${owner}'" >&2
    exit 1
  fi
}

# ── s3proxy local storage (default ON, cold proxy OFF unless S3_COLD_ENDPOINT is set) ──
# S3_ADDR 覆盖内置 s3proxy 的监听地址；S3_UPSTREAM 把 nginx 指向外部 s3proxy。
[ -n "${S3_ADDR:-}" ] && split_addr "${S3_ADDR}" S3_HOST S3_PORT
export S3_HOST="${S3_HOST:-127.0.0.1}"
export S3_PORT="${S3_PORT:-9000}"
S3_UPSTREAM="${S3_UPSTREAM:-${S3_HOST}:${S3_PORT}}"
S3_UPSTREAM="${S3_UPSTREAM#http://}"; S3_UPSTREAM="${S3_UPSTREAM%/}"
validate_upstream "S3_UPSTREAM" "${S3_UPSTREAM}"
export S3_UPSTREAM
export ENABLE_THIRD_PARTY_PROXY="${ENABLE_THIRD_PARTY_PROXY:-false}"
export S3_ENDPOINT="${S3_ENDPOINT:-http://${S3_UPSTREAM}}"
export S3_REGION="${S3_REGION:-us-east-1}"
export S3_BUCKET="${S3_BUCKET:-atlas}"
export S3_ACCESS_KEY="${S3_ACCESS_KEY:-atlas-local}"
export S3_SECRET_KEY="${S3_SECRET_KEY:-}"

if [ "${ENABLE_S3_STORAGE}" = "true" ] || [ "${ENABLE_S3_STORAGE}" = "1" ]; then
  if [ ! -f /data/s3/config.json ]; then
    node -e '
      const fs = require("fs");
      const host = process.env.S3_HOST || "127.0.0.1";
      const port = process.env.S3_PORT || "9000";
      const listen = host.includes(":") && !host.startsWith("[") ? `[${host}]:${port}` : `${host}:${port}`;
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
        listen,
        region: process.env.S3_REGION || "us-east-1",
        state_dir: "/data/s3/state",
        client_creds: [{ ak: process.env.S3_ACCESS_KEY || "atlas-local", sk: process.env.S3_SECRET_KEY || "" }],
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
validate_upstream "ATLAS_UPSTREAM" "${ATLAS_UPSTREAM}"
export ATLAS_UPSTREAM

# ── git-gateway (gitproxy) internal & upstream settings ───────────────────
export REPO_RULES_FILE="${REPO_RULES_FILE:-/data/git-gateway/repos.txt}"
if [ -z "${GIT_OWNER:-}" ]; then
  rules_src=""
  if [ -f "${REPO_RULES_FILE}" ]; then
    rules_src="${REPO_RULES_FILE}"
  elif [ -f /app/defaults/repos.txt ]; then
    rules_src="/app/defaults/repos.txt"
  fi
  if [ -n "${rules_src}" ]; then
    first_rule=$(grep -E '^[[:space:]]*[^#[:space:]]+/' "${rules_src}" 2>/dev/null | head -n 1 | sed 's/^[[:space:]]*//; s/^!//' || true)
    if [ -n "${first_rule}" ]; then
      GIT_OWNER="${first_rule%%/*}"
    fi
  fi
fi
export GIT_OWNER="${GIT_OWNER:-Hana-ame}"
validate_git_owner "${GIT_OWNER}"
validate_s3_bucket "${S3_BUCKET}" "${GIT_OWNER}"

[ -n "${GIT_GATEWAY_ADDR:-}" ] && split_addr "${GIT_GATEWAY_ADDR}" GATEWAY_HOST GATEWAY_PORT
[ -n "${GATEWAY_ADDR:-}" ] && split_addr "${GATEWAY_ADDR}" GATEWAY_HOST GATEWAY_PORT
export GATEWAY_HOST="${GATEWAY_HOST:-127.0.0.1}"
export GATEWAY_PORT="${GATEWAY_PORT:-8000}"
GIT_GATEWAY_UPSTREAM="${GIT_GATEWAY_UPSTREAM:-${GATEWAY_HOST}:${GATEWAY_PORT}}"
GIT_GATEWAY_UPSTREAM="${GIT_GATEWAY_UPSTREAM#http://}"; GIT_GATEWAY_UPSTREAM="${GIT_GATEWAY_UPSTREAM%/}"
validate_upstream "GIT_GATEWAY_UPSTREAM" "${GIT_GATEWAY_UPSTREAM}"
export GIT_GATEWAY_UPSTREAM

# ── pi-runner internal & upstream settings ────────────────────────────────
[ -n "${PI_RUNNER_ADDR:-}" ] && split_addr "${PI_RUNNER_ADDR}" PI_RUNNER_HOST PI_RUNNER_PORT
export PI_RUNNER_HOST="${PI_RUNNER_HOST:-127.0.0.1}"
export PI_RUNNER_PORT="${PI_RUNNER_PORT:-4000}"
if [ "${START_PI_RUNNER}" = "false" ]; then
  PI_RUNNER_UPSTREAM="${PI_RUNNER_UPSTREAM:-pi-runner:${PI_RUNNER_PORT}}"
else
  PI_RUNNER_UPSTREAM="${PI_RUNNER_UPSTREAM:-${PI_RUNNER_HOST}:${PI_RUNNER_PORT}}"
fi
PI_RUNNER_UPSTREAM="${PI_RUNNER_UPSTREAM#http://}"
PI_RUNNER_UPSTREAM="${PI_RUNNER_UPSTREAM%/}"
validate_upstream "PI_RUNNER_UPSTREAM" "${PI_RUNNER_UPSTREAM}"
export PI_RUNNER_UPSTREAM
export PI_RUNNER_DATA_DIR="${PI_RUNNER_DATA_DIR:-/data/pi-runner}"
export ATLAS_BASE_URL="${ATLAS_BASE_URL:-http://${ATLAS_UPSTREAM}}"

sed \
  -e "s|__ATLAS_UPSTREAM__|${ATLAS_UPSTREAM}|g" \
  -e "s|__GIT_GATEWAY_UPSTREAM__|${GIT_GATEWAY_UPSTREAM}|g" \
  -e "s|__PI_RUNNER_UPSTREAM__|${PI_RUNNER_UPSTREAM}|g" \
  -e "s|__S3_UPSTREAM__|${S3_UPSTREAM}|g" \
  -e "s|__GIT_OWNER__|${GIT_OWNER}|g" \
  -e "s|__S3_BUCKET__|${S3_BUCKET}|g" \
  /etc/nginx/nginx.conf > /tmp/nginx.conf

if [ "${ATLAS_DISABLE_RATE_LIMIT:-0}" = "1" ]; then
  sed -i '/limit_req /d' /tmp/nginx.conf
  echo "[INFO] nginx rate limits disabled for this run" >&2
fi

if [ "${START_PI_RUNNER}" = "false" ]; then
  echo "[INFO] External pi-runner mode active: nginx routes pi-runner & function traffic -> ${PI_RUNNER_UPSTREAM}" >&2
else
  echo "[INFO] Bundled container pi-runner mode active (${PI_RUNNER_HOST}:${PI_RUNNER_PORT})." >&2
fi

export CONTENT_DIR="${CONTENT_DIR:-/data/git-gateway/content}"
export CACHE_DIR="${CACHE_DIR:-/data/git-gateway/bare-cache}"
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
