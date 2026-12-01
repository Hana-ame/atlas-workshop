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

if [ ! -f /data/s3/config.json ]; then
  umask 077
  cat > /data/s3/config.json << JSON
{
  "listen": "${S3_HOST}:${S3_PORT}",
  "region": "${S3_REGION}",
  "state_dir": "/data/s3/state",
  "client_creds": [
    { "ak": "${S3_ACCESS_KEY}", "sk": "${S3_SECRET_KEY}" }
  ],
  "pools": [
    { "name": "local-hot", "backend": "local", "path": "/data/s3/hot" }
  ],
  "tiering": {
    "hot": ["local-hot"],
    "cold": [],
    "scan_interval": "1h",
    "max_hot_bytes": 0,
    "promote_on_access": true
  }
}
JSON
fi

exec /usr/local/bin/s3-proxy -config /data/s3/config.json
