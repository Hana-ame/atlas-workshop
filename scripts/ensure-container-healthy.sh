#!/usr/bin/env bash
#
# scripts/ensure-container-healthy.sh — 确保 v1.6.0 Core 4 容器在宿主 pi-runner 就绪后达到 healthy。
#
# 本脚本由 atlas-stack-compose.service 与 atlas-stack-health.timer 调用：
#   - 使用 flock 互斥锁避免定时任务与开机启动并发重入
#   - 总等待预算控制在 240s 内（匹配 systemd TimeoutStartSec=300）
#   - 幂等：全部 Core 4 容器已经 healthy 时立即返回 0
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

# 锁文件不能放在 /tmp：本脚本的调用方 atlas-stack-compose.service 与
# atlas-stack-health.service 都带 PrivateTmp=yes，systemd 会给每个单元各自挂一个
# 私有 /tmp 命名空间，同一个 /tmp 路径在两单元之间并不互通 —— 锁等于没加，
# 开机启动与定时看护会同时 docker compose up。放到仓库的 data/ 下才是共享路径。
REPO_DIR="$(pwd)"
LOCK_FILE="${ATLAS_HEALTH_LOCK:-${REPO_DIR}/data/.atlas-ensure-container-healthy.lock}"
mkdir -p "$(dirname "${LOCK_FILE}")" 2>/dev/null || true
if command -v flock >/dev/null 2>&1; then
  exec 9>"${LOCK_FILE}"
  if ! flock -n 9; then
    echo "[ensure-container] 已有并发实例在运行（lock=${LOCK_FILE}），跳过本次执行"
    exit 0
  fi
fi

env_get() {
  [ -f .env ] || return 0
  grep -E "^${1}=" .env 2>/dev/null | tail -1 | cut -d= -f2- \
    | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
}

NGINX_BIND_VAL="${NGINX_BIND_ADDR:-$(env_get NGINX_BIND_ADDR)}"
NGINX_BIND_VAL="${NGINX_BIND_VAL:-127.0.0.1:8080}"
# HOST_PORT 仅作本地临时覆盖；对外端口唯一权威是 NGINX_BIND_ADDR。
HOST_PORT_VAL="${HOST_PORT:-${NGINX_BIND_VAL##*:}}"
HOST_PORT_VAL="${HOST_PORT_VAL:-8080}"
BASE="${BASE_URL:-http://127.0.0.1:${HOST_PORT_VAL}}"
BASE="${BASE%/}"

COMPOSE_ARGS=(-f docker-compose.yml -f docker-compose.host-pi-runner.yml)
CORE_CONTAINERS=(atlas-nginx atlas-canvas atlas-git-gateway atlas-s3proxy)
WAIT_HOST_SECS=${WAIT_HOST_SECS:-60}
WAIT_HEALTHY_SECS=${WAIT_HEALTHY_SECS:-90}
WAIT_RESTART_SECS=${WAIT_RESTART_SECS:-80}

log() { echo "[ensure-container] $*"; }

# ---------- 1. 等宿主 pi-runner 服务端口就绪 ----------
log "等待宿主 pi-runner 服务就绪（最多 ${WAIT_HOST_SECS}s）…"
deadline=$(( $(date +%s) + WAIT_HOST_SECS ))
host_ok=0
while [ "$(date +%s)" -lt "$deadline" ]; do
  pi_ok=0; fn_ok=0
  curl -fsS -o /dev/null -m 2 http://127.0.0.1:4000/pi/health 2>/dev/null && pi_ok=1
  curl -fsS -o /dev/null -m 2 http://127.0.0.1:4000/fn/health 2>/dev/null && fn_ok=1
  if [ "$pi_ok" = "1" ] && [ "$fn_ok" = "1" ]; then
    host_ok=1
    break
  fi
  sleep 2
done
if [ "$host_ok" != "1" ]; then
  log "✗ 宿主 pi-runner 未在 ${WAIT_HOST_SECS}s 内就绪"
  log "  pi-runner(/pi/health): $(curl -s -o /dev/null -w '%{http_code}' -m 2 http://127.0.0.1:4000/pi/health 2>/dev/null)"
  log "  pi-runner(/fn/health): $(curl -s -o /dev/null -w '%{http_code}' -m 2 http://127.0.0.1:4000/fn/health 2>/dev/null)"
  log "  检查: systemctl status atlas-host-pi-runner"
  exit 1
fi
log "✓ 宿主 pi-runner 服务就绪"

# ---------- 2. 确保 Core 4 容器全部在运行 ----------
need_up=0
for c in "${CORE_CONTAINERS[@]}"; do
  st=$(docker inspect "$c" --format '{{.State.Status}}' 2>/dev/null || echo "missing")
  if [ "$st" != "running" ]; then
    log "容器 $c 状态=$st，准备通过 compose 拉起 Core 4…"
    need_up=1
    break
  fi
done
if [ "$need_up" = "1" ]; then
  docker compose "${COMPOSE_ARGS[@]}" up -d nginx atlas git-gateway s3proxy || { log "✗ compose up 失败"; exit 1; }
else
  log "✓ Core 4 容器均在运行"
fi

# ---------- 3. 等全部 Core 4 容器达到 healthy ----------
all_healthy() {
  for c in "${CORE_CONTAINERS[@]}"; do
    h=$(docker inspect "$c" --format '{{.State.Health.Status}}' 2>/dev/null || echo "none")
    if [ "$h" != "healthy" ]; then
      return 1
    fi
  done
  return 0
}

log "等待 Core 4 容器 healthy（首次预算 ${WAIT_HEALTHY_SECS}s，重启预算 ${WAIT_RESTART_SECS}s，入口 ${BASE}）…"
deadline=$(( $(date +%s) + WAIT_HEALTHY_SECS ))
restarted=0
while :; do
  if all_healthy; then
    log "✓ Core 4 容器全部 healthy"
    exit 0
  fi
  if [ "$(date +%s)" -ge "$deadline" ]; then
    if [ "$restarted" = "0" ]; then
      log "首次预算用完，重启未就绪容器重走 start_period…"
      for c in "${CORE_CONTAINERS[@]}"; do
        h=$(docker inspect "$c" --format '{{.State.Health.Status}}' 2>/dev/null || echo "none")
        if [ "$h" != "healthy" ]; then
          log "  restart $c (当前: $h)"
          docker restart "$c" >/dev/null 2>&1 || true
        fi
      done
      restarted=1
      deadline=$(( $(date +%s) + WAIT_RESTART_SECS ))
      continue
    fi
    if all_healthy; then
      log "✓ Core 4 容器全部 healthy（边界确认）"
      exit 0
    fi
    log "✗ Core 4 容器在两段预算内未全部达到 healthy"
    break
  fi
  sleep 3
done

for c in "${CORE_CONTAINERS[@]}"; do
  h=$(docker inspect "$c" --format '{{.State.Health.Status}}' 2>/dev/null || echo "none")
  log "  $c: $h"
done
exit 1
