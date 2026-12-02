#!/usr/bin/env bash
set -euo pipefail

# Deploys the built-in Pi Agent helper functions into pi-runner's embedded function engine
# via PUT /fn/:folder/:file.js (works against both Docker :8080 and host-pi-runner).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKSHOP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${WORKSHOP_DIR}/.env"

env_get() {
  [ -f "${ENV_FILE}" ] || return 0
  grep -E "^${1}=" "${ENV_FILE}" 2>/dev/null | tail -n1 | cut -d= -f2- \
    | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//" || true
}

# 6 前缀重构后：PI_FN_ADMIN_KEY / PI_FN_EXEC_KEY 是唯一权威名，
# ELYFN_* 已从 .env 删除；对外入口改由 NGINX_BIND_ADDR 推导。
FN_ADMIN_KEY="${PI_FN_ADMIN_KEY:-${PI_ADMIN_KEY:-}}"
if [ -z "${FN_ADMIN_KEY}" ]; then
  FN_ADMIN_KEY="$(env_get PI_FN_ADMIN_KEY)"
fi
if [ -z "${FN_ADMIN_KEY}" ]; then
  FN_ADMIN_KEY="$(env_get PI_ADMIN_KEY)"
fi

FN_EXEC_KEY="${PI_FN_EXEC_KEY:-}"
if [ -z "${FN_EXEC_KEY}" ]; then
  FN_EXEC_KEY="$(env_get PI_FN_EXEC_KEY)"
fi

NGINX_BIND_VAL="${NGINX_BIND_ADDR:-$(env_get NGINX_BIND_ADDR)}"
NGINX_BIND_VAL="${NGINX_BIND_VAL:-127.0.0.1:8080}"
HOST_PORT="${HOST_PORT:-${NGINX_BIND_VAL##*:}}"

BASE_URL="${PI_FN_BASE_URL:-http://127.0.0.1:${HOST_PORT}}"
BASE_URL="${BASE_URL%/}"

if [ -z "${FN_ADMIN_KEY}" ]; then
  echo "[ERROR] PI_FN_ADMIN_KEY (or PI_ADMIN_KEY) is required (set in .env or environment)." >&2
  exit 1
fi

upload_fn() {
  local folder="$1"
  local filename="$2"
  local filepath="${WORKSHOP_DIR}/elyfn-functions/${folder}/${filename}"
  echo "[deploy-pi-fn] PUT ${BASE_URL}/fn/${folder}/${filename}"
  curl -fsS -X PUT \
    -H "Authorization: Bearer ${FN_ADMIN_KEY}" \
    -F "file=@${filepath};filename=${filename}" \
    "${BASE_URL}/fn/${folder}/${filename}"
  echo ""
}

upload_fn "setup" "install-pi.js"
upload_fn "setup" "check-pi-env.js"
upload_fn "pi" "trigger-session.js"
upload_fn "pi" "watch-ci-and-dispatch.js"
upload_fn "pi" "watch-canvas-tasks.js"

echo "[deploy-pi-fn] Verifying /fn/catalog:"
# pi-runner v1.4.0 起 /fn/catalog 属于「执行面」，fail-closed：没配 PI_FN_EXEC_KEY 时
# 返回 403，配了则必须带 Bearer。以前这里的 else 分支会匿名 curl —— 那种情况下
# curl -f 会直接失败退出，报错还是 "403"，看不出是缺密钥。所以显式拦在本地。
if [ -z "${FN_EXEC_KEY}" ]; then
  echo "[deploy-pi-fn] ERROR: PI_FN_EXEC_KEY 为空，/fn/catalog 会返回 403（执行面 fail-closed）。" >&2
  echo "[deploy-pi-fn]        请在 .env 设置 PI_FN_EXEC_KEY 后重试。" >&2
  exit 1
fi
curl -fsS -H "Authorization: Bearer ${FN_EXEC_KEY}" "${BASE_URL}/fn/catalog"
echo ""
