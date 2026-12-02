#!/usr/bin/env sh
# Initialize host bind-mount data directories (zero Docker named volumes, read-only containers).
# Reads *_HOST_*_DIR overrides from .env if present; defaults to ./data/*.
#
# 为什么还要 chown：容器以非 root 的 <PREFIX>_RUN_UID/<PREFIX>_RUN_GID 运行（见 compose 的
# user: 覆盖）。目录不存在时 docker 会以 root 代建，容器随后 mkdir 子目录就 EACCES，CI 上
# 表现为 "container ... is unhealthy"。所以建目录的同时把属主交给容器 UID。
# 必须在 `docker compose up` 之前执行；可重复执行，不会动已有数据。
set -eu

if [ -f .env ]; then
  # shellcheck disable=SC1091
  set -a
  . ./.env 2>/dev/null || true
  set +a
fi

chown_to() {
  d="$1"
  uid="$2"
  gid="$3"
  if [ "$(id -u)" = "$uid" ]; then
    chown -R "$uid:$gid" "$d" 2>/dev/null || true
    return 0
  fi
  if command -v sudo >/dev/null 2>&1; then
    # -n：CI 的 sudo 免密，直接成功；本地需要密码时退回普通 sudo，仍失败只告警不中断
    sudo -n chown -R "$uid:$gid" "$d" 2>/dev/null \
      || sudo chown -R "$uid:$gid" "$d" 2>/dev/null \
      || echo "WARN: 无法把 $d 的属主改为 $uid:$gid，容器可能因 EACCES 起不来" >&2
    return 0
  fi
  echo "WARN: 当前环境没有 sudo，无法把 $d 的属主改为 $uid:$gid" >&2
}

init_dir() {
  d="$1"
  mkdir -p "${d}"
  chmod 0775 "${d}" 2>/dev/null || true
  chown_to "${d}" "$2" "$3"
}

init_dir "${ATLAS_HOST_DATA_DIR:-./data/atlas}" \
  "${ATLAS_RUN_UID:-1000}" "${ATLAS_RUN_GID:-1000}"
init_dir "${GITGW_HOST_DATA_DIR:-./data/git-gateway}" \
  "${GITGW_RUN_UID:-1000}" "${GITGW_RUN_GID:-1000}"
init_dir "${S3_HOST_DATA_DIR:-./data/s3}" \
  "${S3_RUN_UID:-1000}" "${S3_RUN_GID:-1000}"
init_dir "${PI_HOST_DATA_DIR:-./data/pi-runner}" \
  "${PI_RUN_UID:-1000}" "${PI_RUN_GID:-1000}"
init_dir "${PI_HOST_WORKSPACES_DIR:-./data/pi-workspaces}" \
  "${PI_RUN_UID:-1000}" "${PI_RUN_GID:-1000}"
init_dir "${SANDBOX_HOST_WORKSPACES_DIR:-./data/pi-workspaces}" \
  "${SANDBOX_RUN_UID:-1000}" "${SANDBOX_RUN_GID:-1000}"
init_dir "${SANDBOX_HOST_TOOL_CACHE_DIR:-./data/pi-tool-cache}" \
  "${SANDBOX_RUN_UID:-1000}" "${SANDBOX_RUN_GID:-1000}"
init_dir "${SANDBOX_HOST_AGENT_HOME_DIR:-./data/pi-agent-home}" \
  "${SANDBOX_RUN_UID:-1000}" "${SANDBOX_RUN_GID:-1000}"

echo "Initialized host data directories cleanly."
