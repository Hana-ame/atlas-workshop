#!/usr/bin/env bash
#
# scripts/ensure-container-healthy.sh — 确保容器在宿主服务就绪后达到 healthy。
#
# 背景：容器（docker.service 启动）与宿主服务（各自 systemd 单元启动）之间
# 没有依赖关系。开机时若 docker 先起，容器会在宿主服务就绪前就开始 healthcheck，
# 90s 启动窗过后被判 unhealthy。虽然之后会自愈，但那个窗口会触发告警。
#
# 本脚本由 atlas-stack-compose.service 调用，保证顺序正确。
# 幂等：容器已经 healthy 时立即返回 0。
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

BASE=http://127.0.0.1:8099
COMPOSE_ARGS=(-f docker-compose.yml -f docker-compose.host-elyfn.yml -f docker-compose.host-pi-runner.yml)
WAIT_HOST_SECS=${WAIT_HOST_SECS:-120}
WAIT_HEALTHY_SECS=${WAIT_HEALTHY_SECS:-180}

log() { echo "[ensure-container] $*"; }

# ---------- 1. 等宿主服务端口就绪 ----------
log "等待宿主服务就绪（最多 ${WAIT_HOST_SECS}s）…"
deadline=$(( $(date +%s) + WAIT_HOST_SECS ))
host_ok=0
while [ "$(date +%s)" -lt "$deadline" ]; do
  # 直连宿主端口，不经过 nginx（nginx 在容器里，容器可能还没起）
  elyfn_ok=0; pi_ok=0
  curl -s -o /dev/null -m 2 http://127.0.0.1:3000/catalog 2>/dev/null && elyfn_ok=1
  curl -fsS -o /dev/null -m 2 http://127.0.0.1:4000/pi/health 2>/dev/null && pi_ok=1
  if [ "$elyfn_ok" = "1" ] && [ "$pi_ok" = "1" ]; then
    host_ok=1
    break
  fi
  sleep 2
done
if [ "$host_ok" != "1" ]; then
  log "✗ 宿主服务未在 ${WAIT_HOST_SECS}s 内就绪"
  log "  elyfn(:3000): $(curl -s -o /dev/null -w '%{http_code}' -m 2 http://127.0.0.1:3000/catalog 2>/dev/null)"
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
log "等待容器 healthy（最多 ${WAIT_HEALTHY_SECS}s）…"
deadline=$(( $(date +%s) + WAIT_HEALTHY_SECS ))
restarted=0
while [ "$(date +%s)" -lt "$deadline" ]; do
  h=$(docker inspect atlas-workshop --format '{{.State.Health.Status}}' 2>/dev/null || echo "none")
  case "$h" in
    healthy) log "✓ 容器 healthy"; exit 0 ;;
    unhealthy)
      if [ "$restarted" = "0" ]; then
        # 已经判死：靠自愈要等下一轮 interval，重启一次更快且能清掉误判状态
        log "容器已 unhealthy，重启一次以重走 start_period…"
        docker restart atlas-workshop >/dev/null 2>&1 || true
        restarted=1
      fi
      ;;
    *) : ;;  # starting / none: 继续等
  esac
  sleep 5
done

log "✗ 容器在 ${WAIT_HEALTHY_SECS}s 内未达到 healthy（当前: $(docker inspect atlas-workshop --format '{{.State.Health.Status}}' 2>/dev/null)）"
docker inspect atlas-workshop --format '{{json .State.Health}}' 2>/dev/null \
  | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const h=JSON.parse(d);console.log("  FailingStreak:",h.FailingStreak);(h.Log||[]).slice(-3).forEach(l=>console.log("  -",String(l.Output||"").trim().slice(0,120)))}catch(e){}});' 2>/dev/null
exit 1
