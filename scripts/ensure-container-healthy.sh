#!/usr/bin/env bash
#
# scripts/ensure-container-healthy.sh — 确保容器在宿主服务就绪后达到 healthy。
#
# 本脚本由 atlas-stack-compose.service 与 atlas-stack-health.timer 调用：
#   - 使用 flock 互斥锁避免定时任务与开机启动并发重入
#   - 总等待预算控制在 240s 内（匹配 systemd TimeoutStartSec=300）
#   - 幂等：容器已经 healthy 时立即返回 0
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

LOCK_FILE="${ATLAS_HEALTH_LOCK:-/tmp/atlas-ensure-container-healthy.lock}"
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

HOST_PORT_VAL="${HOST_PORT:-$(env_get HOST_PORT)}"
HOST_PORT_VAL="${HOST_PORT_VAL:-8080}"
BASE="${ATLAS_BASE_URL:-http://127.0.0.1:${HOST_PORT_VAL}}"
BASE="${BASE%/}"
ELYFN_EXEC_KEY_VAL="${ELYFN_EXEC_KEY:-$(env_get ELYFN_EXEC_KEY)}"

COMPOSE_ARGS=(-f docker-compose.yml -f docker-compose.host-elyfn.yml -f docker-compose.host-pi-runner.yml)
# 总等待预算 <= 240s（60 + 90 + 80 = 230s < TimeoutStartSec=300s）
WAIT_HOST_SECS=${WAIT_HOST_SECS:-60}
WAIT_HEALTHY_SECS=${WAIT_HEALTHY_SECS:-90}
WAIT_RESTART_SECS=${WAIT_RESTART_SECS:-80}

log() { echo "[ensure-container] $*"; }

auth_hdr=()
if [ -n "${ELYFN_EXEC_KEY_VAL}" ]; then
  auth_hdr=(-H "Authorization: Bearer ${ELYFN_EXEC_KEY_VAL}")
fi

# ---------- 1. 等宿主服务端口就绪 ----------
log "等待宿主服务就绪（最多 ${WAIT_HOST_SECS}s）…"
deadline=$(( $(date +%s) + WAIT_HOST_SECS ))
host_ok=0
while [ "$(date +%s)" -lt "$deadline" ]; do
  elyfn_ok=0; pi_ok=0
  curl -fsS -o /dev/null -m 2 "${auth_hdr[@]}" http://127.0.0.1:3000/catalog 2>/dev/null && elyfn_ok=1
  curl -fsS -o /dev/null -m 2 http://127.0.0.1:4000/pi/health 2>/dev/null && pi_ok=1
  if [ "$elyfn_ok" = "1" ] && [ "$pi_ok" = "1" ]; then
    host_ok=1
    break
  fi
  sleep 2
done
if [ "$host_ok" != "1" ]; then
  log "✗ 宿主服务未在 ${WAIT_HOST_SECS}s 内就绪"
  log "  elyfn(:3000): $(curl -s -o /dev/null -w '%{http_code}' -m 2 "${auth_hdr[@]}" http://127.0.0.1:3000/catalog 2>/dev/null)"
  log "  pi-runner(:4000): $(curl -s -o /dev/null -w '%{http_code}' -m 2 http://127.0.0.1:4000/pi/health 2>/dev/null)"
  log "  检查: systemctl status atlas-host-elyfn atlas-host-pi-runner"
  exit 1
fi
log "✓ 宿主服务就绪"

# ---------- 2. 确保容器在运行 ----------
state=$(docker inspect atlas-workshop --format '{{.State.Status}}' 2>/dev/null || echo "missing")
if [ "$state" = "missing" ]; then
  log "容器不存在，用 compose 创建…"
  docker compose "${COMPOSE_ARGS[@]}" up -d || { log "✗ compose up 失败"; exit 1; }
elif [ "$state" != "running" ]; then
  log "容器状态=$state，启动它…"
  docker start atlas-workshop >/dev/null 2>&1 || {
    log "docker start 失败，改用 compose up -d"
    docker compose "${COMPOSE_ARGS[@]}" up -d || { log "✗ compose up 失败"; exit 1; }
  }
else
  log "✓ 容器在运行"
fi

# ---------- 3. 等 healthy；若已 unhealthy 则重启容器重走 start_period ----------
log "等待容器 healthy（首次预算 ${WAIT_HEALTHY_SECS}s，重启预算 ${WAIT_RESTART_SECS}s，入口 ${BASE}）…"
deadline=$(( $(date +%s) + WAIT_HEALTHY_SECS ))
restarted=0
while :; do
  h=$(docker inspect atlas-workshop --format '{{.State.Health.Status}}' 2>/dev/null || echo "none")
  if [ "$h" = "healthy" ]; then
    log "✓ 容器 healthy"
    exit 0
  fi
  if [ "$(date +%s)" -ge "$deadline" ]; then
    if [ "$restarted" = "0" ]; then
      log "首次预算用完（当前: $h），重启容器重走 start_period…"
      docker restart atlas-workshop >/dev/null 2>&1 || true
      restarted=1
      deadline=$(( $(date +%s) + WAIT_RESTART_SECS ))
      continue
    fi
    h=$(docker inspect atlas-workshop --format '{{.State.Health.Status}}' 2>/dev/null || echo "none")
    if [ "$h" = "healthy" ]; then
      log "✓ 容器 healthy（边界确认）"
      exit 0
    fi
    log "✗ 容器在两段预算内未达到 healthy（当前: $h）"
    break
  fi
  sleep 3
done
docker inspect atlas-workshop --format '{{json .State.Health}}' 2>/dev/null \
  | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const h=JSON.parse(d);console.log("  FailingStreak:",h.FailingStreak);(h.Log||[]).slice(-3).forEach(l=>console.log("  -",String(l.Output||"").trim().slice(0,120)))}catch(e){}});' 2>/dev/null
exit 1
