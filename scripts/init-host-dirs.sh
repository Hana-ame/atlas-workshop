#!/usr/bin/env sh
# Initialize host bind-mount data directories (zero Docker named volumes, read-only containers).
# Reads *_HOST_*_DIR overrides from .env if present; defaults to ./data/*.
#
# 为什么要 chown：容器以非 root 的 <PREFIX>_RUN_UID/<PREFIX>_RUN_GID 运行（见 compose 的
# user: 覆盖）。目录不存在时 docker 会以 root 代建，容器随后 mkdir 子目录就 EACCES，CI 上
# 表现为 "container ... is unhealthy"。所以建目录的同时把属主交给容器 UID。
#
# 但「宿主机进程」和「容器」不能共用同一个属主：
#   docker-compose 的默认行为（Core 4）里 pi-runner 跑在宿主机上（uid 是当前用户，CI 上
#   通常是 1001 runner），而它要写 ./data/pi-runner/functions 来热更函数。若把该目录 chown
#   给容器 UID 1000，宿主机 runner 就写不进去，表现为 PUT /fn/<folder>/<name>.js 返回 400
#   （EACCES），smoke 的 "Run smoke test" 在第 2 步直接红。
# 因此用 --skip 指定不参与 chown 的组，宿主机模式的组必须跳过。
#
# 用法：
#   ./scripts/init-host-dirs.sh                  # 全容器（full-docker）：全部 chown 给容器 UID
#   ./scripts/init-host-dirs.sh --skip pi,sandbox # 宿主机 pi-runner 模式：容器只占 4 个核心服务
# 必须在对应服务启动之前执行；可重复执行，不会动已有数据。
set -eu

skip=""
usage() {
  cat <<'USAGE'
Usage: init-host-dirs.sh [--skip <groups>]

  --skip <groups>   逗号分隔的组名，跳过我（不建目录、不改属主）。
                    组名：all | atlas | gitgw | s3 | pi | sandbox
                    例：--skip pi,sandbox   （pi-runner 跑在宿主机时）
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --skip) skip="${2:-}"; shift 2 || true ;;
    --skip=*) skip="${1#*=}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *)
      echo "init-host-dirs: unknown argument '$1'" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ -f .env ]; then
  # shellcheck disable=SC1091
  set -a
  . ./.env 2>/dev/null || true
  set +a
fi

should_skip() {
  group="$1"
  [ -n "${skip}" ] || return 1
  case ",${skip}," in
    *,all,*|*,"${group}",*) return 0 ;;
  esac
  return 1
}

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
  group="$1"
  d="$2"
  uid="$3"
  gid="$4"
  if should_skip "${group}"; then
    return 0
  fi
  mkdir -p "${d}"
  chmod 0775 "${d}" 2>/dev/null || true
  chown_to "${d}" "${uid}" "${gid}"
}

init_dir atlas "${ATLAS_HOST_DATA_DIR:-./data/atlas}" \
  "${ATLAS_RUN_UID:-1000}" "${ATLAS_RUN_GID:-1000}"
init_dir gitgw "${GITGW_HOST_DATA_DIR:-./data/git-gateway}" \
  "${GITGW_RUN_UID:-1000}" "${GITGW_RUN_GID:-1000}"
init_dir s3 "${S3_HOST_DATA_DIR:-./data/s3}" \
  "${S3_RUN_UID:-1000}" "${S3_RUN_GID:-1000}"
init_dir pi "${PI_HOST_DATA_DIR:-./data/pi-runner}" \
  "${PI_RUN_UID:-1000}" "${PI_RUN_GID:-1000}"
init_dir pi "${PI_HOST_WORKSPACES_DIR:-./data/pi-workspaces}" \
  "${PI_RUN_UID:-1000}" "${PI_RUN_GID:-1000}"
init_dir sandbox "${SANDBOX_HOST_WORKSPACES_DIR:-./data/pi-workspaces}" \
  "${SANDBOX_RUN_UID:-1000}" "${SANDBOX_RUN_GID:-1000}"
init_dir sandbox "${SANDBOX_HOST_TOOL_CACHE_DIR:-./data/pi-tool-cache}" \
  "${SANDBOX_RUN_UID:-1000}" "${SANDBOX_RUN_GID:-1000}"
init_dir sandbox "${SANDBOX_HOST_AGENT_HOME_DIR:-./data/pi-agent-home}" \
  "${SANDBOX_RUN_UID:-1000}" "${SANDBOX_RUN_GID:-1000}"

if [ -n "${skip}" ]; then
  echo "Initialized host data directories cleanly (skipped: ${skip}); skipped groups keep their current owner."
else
  echo "Initialized host data directories cleanly."
fi
