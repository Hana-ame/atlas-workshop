#!/bin/sh
set -eu

mkdir -p /data/s3/state /data/s3/hot

S3_HOST="${S3_HOST:-0.0.0.0}"
S3_PORT="${S3_PORT:-9000}"
S3_REGION="${S3_REGION:-us-east-1}"
S3_ACCESS_KEY="${S3_ACCESS_KEY:-atlas-local}"
S3_SECRET_KEY="${S3_SECRET_KEY:-}"
S3_NO_AUTH="${S3_NO_AUTH:-false}"

S3_NO_AUTH_BOOL="false"
case "${S3_NO_AUTH}" in
  1 | true | TRUE | yes) S3_NO_AUTH_BOOL="true" ;;
esac

if [ "${S3_NO_AUTH_BOOL}" = "true" ]; then
  echo "[WARN] S3_NO_AUTH=true — running s3proxy without authentication (CI/self-test only!)." >&2
else
  if [ -z "${S3_SECRET_KEY}" ]; then
    echo "[ERROR] S3_SECRET_KEY must be set (fail-closed)." >&2
    exit 1
  fi
  S3_SECRET_KEY_LOWER="$(printf '%s' "${S3_SECRET_KEY}" | tr 'A-Z' 'a-z')"
  case "${S3_SECRET_KEY_LOWER}" in
    change-me-*)
      echo "[ERROR] S3_SECRET_KEY must not use a change-me-* placeholder (fail-closed)." >&2
      exit 1
      ;;
  esac
  if [ "${#S3_SECRET_KEY}" -lt 16 ]; then
    echo "[ERROR] S3_SECRET_KEY must be at least 16 characters long (fail-closed)." >&2
    exit 1
  fi
fi

# Render config on every startup into tmpfs (/tmp/s3-config.json) so rotating S3_SECRET_KEY
# or updating S3_COLD_* / S3_WEBHOOK_* takes effect immediately on container restart.
umask 077
CONFIG_PATH="/tmp/s3-config.json"

# Escape a value for embedding inside a JSON string literal and reject ASCII control
# characters (0x00-0x1F) so untrusted/malformed env values cannot inject JSON fields.
json_escape() {
  val="$1"
  cleaned="$(printf '%sx' "${val}" | tr -d '\000-\037')"
  if [ "${cleaned}" != "${val}x" ]; then
    echo "[ERROR] Control characters are not allowed in S3 configuration values." >&2
    exit 1
  fi
  printf '%s' "${val}" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

ESC_S3_HOST="$(json_escape "${S3_HOST}")"
ESC_S3_PORT="$(json_escape "${S3_PORT}")"
ESC_S3_REGION="$(json_escape "${S3_REGION}")"
ESC_S3_ACCESS_KEY="$(json_escape "${S3_ACCESS_KEY}")"
ESC_S3_SECRET_KEY="$(json_escape "${S3_SECRET_KEY}")"

NO_AUTH_JSON=""
if [ "${S3_NO_AUTH_BOOL}" = "true" ]; then
  NO_AUTH_JSON='  "no_auth": true,
'
fi

COLD_POOL_JSON=""
COLD_LIST_JSON=""
if [ -n "${S3_COLD_ENDPOINT:-}" ] && [ -n "${S3_COLD_BUCKET:-}" ]; then
  COLD_REGION="$(json_escape "${S3_COLD_REGION:-auto}")"
  COLD_AK="$(json_escape "${S3_COLD_ACCESS_KEY:-}")"
  COLD_SK="$(json_escape "${S3_COLD_SECRET_KEY:-}")"
  COLD_EP="$(json_escape "${S3_COLD_ENDPOINT}")"
  COLD_BK="$(json_escape "${S3_COLD_BUCKET}")"
  COLD_POOL_JSON=",
    { \"name\": \"remote-cold\", \"backend\": \"s3\", \"endpoint\": \"${COLD_EP}\", \"region\": \"${COLD_REGION}\", \"bucket\": \"${COLD_BK}\", \"ak\": \"${COLD_AK}\", \"sk\": \"${COLD_SK}\" }"
  COLD_LIST_JSON="\"remote-cold\""
fi

PUBLIC_BUCKETS_JSON=""
if [ -n "${S3_PUBLIC_READ_BUCKETS:-}" ]; then
  OLD_IFS="${IFS}"
  IFS=","
  for b in ${S3_PUBLIC_READ_BUCKETS}; do
    b_trim="$(printf '%s' "$b" | tr -d '[:space:]')"
    [ -n "$b_trim" ] || continue
    b_trim="$(json_escape "$b_trim")"
    if [ -n "${PUBLIC_BUCKETS_JSON}" ]; then
      PUBLIC_BUCKETS_JSON="${PUBLIC_BUCKETS_JSON}, \"${b_trim}\""
    else
      PUBLIC_BUCKETS_JSON="\"${b_trim}\""
    fi
  done
  IFS="${OLD_IFS}"
fi

WEBHOOKS_JSON=""
if [ -n "${S3_WEBHOOK_URL:-}" ]; then
  HOOK_URL="$(json_escape "${S3_WEBHOOK_URL}")"
  HOOK_SECRET="$(json_escape "${S3_WEBHOOK_SECRET:-}")"
  # Webhook receivers in this stack are usually sibling containers on front-net,
  # i.e. a private IP that the default SSRF guard drops on the floor. The switch
  # is explicit (default off) and deliberately does NOT touch allow_metadata_ips:
  # a private receiver has no business reaching 169.254.169.254.
  HOOK_ALLOW_PRIVATE="false"
  case "${S3_WEBHOOK_ALLOW_PRIVATE_IPS:-0}" in
    1 | true | TRUE | yes) HOOK_ALLOW_PRIVATE="true" ;;
  esac
  WEBHOOKS_JSON="{ \"url\": \"${HOOK_URL}\", \"events\": [\"ObjectCreated:*\", \"ObjectRemoved:*\"], \"secret\": \"${HOOK_SECRET}\", \"allow_private_ips\": ${HOOK_ALLOW_PRIVATE} }"
fi

cat > "${CONFIG_PATH}" << JSON
{
  "listen": "${ESC_S3_HOST}:${ESC_S3_PORT}",
  "region": "${ESC_S3_REGION}",
  "state_dir": "/data/s3/state",
${NO_AUTH_JSON}  "client_creds": [
    { "ak": "${ESC_S3_ACCESS_KEY}", "sk": "${ESC_S3_SECRET_KEY}" }
  ],
  "public_read_buckets": [${PUBLIC_BUCKETS_JSON}],
  "webhooks": [${WEBHOOKS_JSON}],
  "pools": [
    { "name": "local-hot", "backend": "local", "path": "/data/s3/hot" }${COLD_POOL_JSON}
  ],
  "tiering": {
    "hot": ["local-hot"],
    "cold": [${COLD_LIST_JSON}],
    "scan_interval": "1h",
    "max_hot_bytes": 0,
    "promote_on_access": true
  }
}
JSON

exec /usr/local/bin/s3-proxy -config "${CONFIG_PATH}"
