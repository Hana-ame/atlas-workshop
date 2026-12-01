#!/bin/sh
set -eu

mkdir -p /data/s3/state /data/s3/hot

S3_HOST="${S3_HOST:-0.0.0.0}"
S3_PORT="${S3_PORT:-9000}"
S3_REGION="${S3_REGION:-us-east-1}"
S3_ACCESS_KEY="${S3_ACCESS_KEY:-atlas-local}"
S3_SECRET_KEY="${S3_SECRET_KEY:-}"

if [ -z "${S3_SECRET_KEY}" ]; then
  echo "[ERROR] S3_SECRET_KEY must be set (fail-closed)." >&2
  exit 1
fi

# Render config on every startup into tmpfs (/tmp/s3-config.json) so rotating S3_SECRET_KEY
# or updating S3_COLD_* / S3_WEBHOOK_* takes effect immediately on container restart.
umask 077
CONFIG_PATH="/tmp/s3-config.json"

COLD_POOL_JSON=""
COLD_LIST_JSON=""
if [ -n "${S3_COLD_ENDPOINT:-}" ] && [ -n "${S3_COLD_BUCKET:-}" ]; then
  COLD_REGION="${S3_COLD_REGION:-auto}"
  COLD_AK="${S3_COLD_ACCESS_KEY:-}"
  COLD_SK="${S3_COLD_SECRET_KEY:-}"
  COLD_POOL_JSON=",
    { \"name\": \"remote-cold\", \"backend\": \"s3\", \"endpoint\": \"${S3_COLD_ENDPOINT}\", \"region\": \"${COLD_REGION}\", \"bucket\": \"${S3_COLD_BUCKET}\", \"ak\": \"${COLD_AK}\", \"sk\": \"${COLD_SK}\" }"
  COLD_LIST_JSON="\"remote-cold\""
fi

PUBLIC_BUCKETS_JSON=""
if [ -n "${S3_PUBLIC_READ_BUCKETS:-}" ]; then
  OLD_IFS="${IFS}"
  IFS=","
  for b in ${S3_PUBLIC_READ_BUCKETS}; do
    b_trim="$(printf '%s' "$b" | tr -d '[:space:]')"
    [ -n "$b_trim" ] || continue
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
  WEBHOOKS_JSON="{ \"url\": \"${S3_WEBHOOK_URL}\", \"events\": [\"ObjectCreated:*\", \"ObjectRemoved:*\"], \"secret\": \"${S3_WEBHOOK_SECRET:-}\" }"
fi

cat > "${CONFIG_PATH}" << JSON
{
  "listen": "${S3_HOST}:${S3_PORT}",
  "region": "${S3_REGION}",
  "state_dir": "/data/s3/state",
  "client_creds": [
    { "ak": "${S3_ACCESS_KEY}", "sk": "${S3_SECRET_KEY}" }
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
