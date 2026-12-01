#!/bin/sh
set -eu

mkdir -p \
  /tmp/nginx_client_temp \
  /tmp/nginx_proxy_temp \
  /tmp/nginx_fastcgi_temp \
  /tmp/nginx_uwsgi_temp \
  /tmp/nginx_scgi_temp

ATLAS_UPSTREAM="${ATLAS_UPSTREAM:-atlas:8787}"
GIT_GATEWAY_UPSTREAM="${GIT_GATEWAY_UPSTREAM:-git-gateway:8000}"
PI_RUNNER_UPSTREAM="${PI_RUNNER_UPSTREAM:-host.docker.internal:4000}"
S3_UPSTREAM="${S3_UPSTREAM:-s3proxy:9000}"
GIT_OWNER="${GIT_OWNER:-Hana-ame}"
S3_BUCKET="${S3_BUCKET:-atlas}"

ATLAS_UPSTREAM="${ATLAS_UPSTREAM#http://}"; ATLAS_UPSTREAM="${ATLAS_UPSTREAM%/}"
GIT_GATEWAY_UPSTREAM="${GIT_GATEWAY_UPSTREAM#http://}"; GIT_GATEWAY_UPSTREAM="${GIT_GATEWAY_UPSTREAM%/}"
PI_RUNNER_UPSTREAM="${PI_RUNNER_UPSTREAM#http://}"; PI_RUNNER_UPSTREAM="${PI_RUNNER_UPSTREAM%/}"
S3_UPSTREAM="${S3_UPSTREAM#http://}"; S3_UPSTREAM="${S3_UPSTREAM%/}"

sed \
  -e "s|__ATLAS_UPSTREAM__|${ATLAS_UPSTREAM}|g" \
  -e "s|__GIT_GATEWAY_UPSTREAM__|${GIT_GATEWAY_UPSTREAM}|g" \
  -e "s|__PI_RUNNER_UPSTREAM__|${PI_RUNNER_UPSTREAM}|g" \
  -e "s|__S3_UPSTREAM__|${S3_UPSTREAM}|g" \
  -e "s|__GIT_OWNER__|${GIT_OWNER}|g" \
  -e "s|__S3_BUCKET__|${S3_BUCKET}|g" \
  /etc/nginx/nginx.conf.template > /tmp/nginx.conf

if [ "${ATLAS_DISABLE_RATE_LIMIT:-0}" = "1" ]; then
  sed -i '/limit_req /d' /tmp/nginx.conf
fi

exec nginx -c /tmp/nginx.conf -g 'daemon off;'
