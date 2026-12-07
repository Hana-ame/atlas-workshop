#!/bin/sh
set -eu

mkdir -p \
  /tmp/nginx_client_temp \
  /tmp/nginx_proxy_temp \
  /tmp/nginx_fastcgi_temp \
  /tmp/nginx_uwsgi_temp \
  /tmp/nginx_scgi_temp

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

# Helper: validate NGINX_GIT_OWNER and NGINX_S3_BUCKET before sed substitution into nginx.conf
is_reserved_prefix() {
  lower_val=$(printf '%s' "$1" | tr 'A-Z' 'a-z')
  case "${lower_val}" in
    api|ws|room|r|assets|pi|fn|admin) return 0 ;;
    *) return 1 ;;
  esac
}

validate_git_owner() {
  val="$1"
  if ! printf '%s\n' "${val}" | grep -Eq '^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$'; then
    echo "[ERROR] Invalid NGINX_GIT_OWNER: '${val}' (must match ^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$)" >&2
    exit 1
  fi
  if is_reserved_prefix "${val}"; then
    echo "[ERROR] NGINX_GIT_OWNER '${val}' conflicts with reserved system prefix (api|ws|room|r|assets|pi|fn|admin)" >&2
    exit 1
  fi
}

validate_s3_bucket() {
  val="$1"
  owner="$2"
  if ! printf '%s\n' "${val}" | grep -Eq '^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$'; then
    echo "[ERROR] Invalid NGINX_S3_BUCKET: '${val}' (must match ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$)" >&2
    exit 1
  fi
  if is_reserved_prefix "${val}"; then
    echo "[ERROR] NGINX_S3_BUCKET '${val}' conflicts with reserved system prefix (api|ws|room|r|assets|pi|fn|admin)" >&2
    exit 1
  fi
  owner_lower=$(printf '%s' "${owner}" | tr 'A-Z' 'a-z')
  if [ "${val}" = "${owner_lower}" ]; then
    echo "[ERROR] NGINX_S3_BUCKET '${val}' conflicts with NGINX_GIT_OWNER '${owner}'" >&2
    exit 1
  fi
}

NGINX_UPSTREAM_ATLAS="${NGINX_UPSTREAM_ATLAS:-atlas:8787}"
NGINX_UPSTREAM_GITGW="${NGINX_UPSTREAM_GITGW:-git-gateway:8000}"
NGINX_UPSTREAM_PI="${NGINX_UPSTREAM_PI:-host.docker.internal:4000}"
NGINX_UPSTREAM_S3="${NGINX_UPSTREAM_S3:-s3proxy:9000}"
NGINX_GIT_OWNER="${NGINX_GIT_OWNER:-Hana-ame}"
NGINX_S3_BUCKET="${NGINX_S3_BUCKET:-atlas}"
NGINX_DISABLE_RATE_LIMIT="${NGINX_DISABLE_RATE_LIMIT:-0}"

NGINX_UPSTREAM_ATLAS="${NGINX_UPSTREAM_ATLAS#http://}"; NGINX_UPSTREAM_ATLAS="${NGINX_UPSTREAM_ATLAS%/}"
NGINX_UPSTREAM_GITGW="${NGINX_UPSTREAM_GITGW#http://}"; NGINX_UPSTREAM_GITGW="${NGINX_UPSTREAM_GITGW%/}"
NGINX_UPSTREAM_PI="${NGINX_UPSTREAM_PI#http://}"; NGINX_UPSTREAM_PI="${NGINX_UPSTREAM_PI%/}"
NGINX_UPSTREAM_S3="${NGINX_UPSTREAM_S3#http://}"; NGINX_UPSTREAM_S3="${NGINX_UPSTREAM_S3%/}"

validate_upstream "NGINX_UPSTREAM_ATLAS" "${NGINX_UPSTREAM_ATLAS}"
validate_upstream "NGINX_UPSTREAM_GITGW" "${NGINX_UPSTREAM_GITGW}"
validate_upstream "NGINX_UPSTREAM_PI" "${NGINX_UPSTREAM_PI}"
validate_upstream "NGINX_UPSTREAM_S3" "${NGINX_UPSTREAM_S3}"
validate_git_owner "${NGINX_GIT_OWNER}"
validate_s3_bucket "${NGINX_S3_BUCKET}" "${NGINX_GIT_OWNER}"

sed \
  -e "s|__ATLAS_UPSTREAM__|${NGINX_UPSTREAM_ATLAS}|g" \
  -e "s|__GIT_GATEWAY_UPSTREAM__|${NGINX_UPSTREAM_GITGW}|g" \
  -e "s|__PI_RUNNER_UPSTREAM__|${NGINX_UPSTREAM_PI}|g" \
  -e "s|__S3_UPSTREAM__|${NGINX_UPSTREAM_S3}|g" \
  -e "s|__GIT_OWNER__|${NGINX_GIT_OWNER}|g" \
  -e "s|__S3_BUCKET__|${NGINX_S3_BUCKET}|g" \
  /etc/nginx/nginx.conf.template > /tmp/nginx.conf

if [ "${NGINX_DISABLE_RATE_LIMIT}" = "1" ] || [ "${NGINX_DISABLE_RATE_LIMIT}" = "true" ]; then
  sed -i '/limit_req /d' /tmp/nginx.conf
fi

exec nginx -c /tmp/nginx.conf -g 'daemon off;'
