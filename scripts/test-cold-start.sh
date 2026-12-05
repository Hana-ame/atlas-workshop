#!/usr/bin/env bash
#
# scripts/test-cold-start.sh — 冷启动全链路验证（可重复执行，覆盖 v1.6.0 Core 4 容器）。
#
# 用法：
#   ./scripts/test-cold-start.sh          # 跑全部 4 个场景
#   ./scripts/test-cold-start.sh --quick  # 跳过 B（不删容器）
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

QUICK=0
[ "${1:-}" = "--quick" ] && QUICK=1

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
GIT_OWNER_VAL="${NGINX_GIT_OWNER:-$(env_get NGINX_GIT_OWNER)}"
GIT_OWNER_VAL="${GIT_OWNER_VAL:-${GITGW_OWNER:-$(env_get GITGW_OWNER)}}"
GIT_OWNER_VAL="${GIT_OWNER_VAL:-Hana-ame}"

CORE_CONTAINERS=(atlas-nginx atlas-canvas atlas-git-gateway atlas-s3proxy)

fail=0

log()  { echo "[cold-start] $*"; }
ok()   { echo "[cold-start]   ✓ $*"; }
bad()  { echo "[cold-start]   ✗ $*"; fail=1; }

all_core_healthy() {
  for c in "${CORE_CONTAINERS[@]}"; do
    if [ "$(docker inspect "$c" --format '{{.State.Health.Status}}' 2>/dev/null)" != "healthy" ]; then
      return 1
    fi
  done
  return 0
}

wait_healthy() {
  local max=${1:-180} i=0
  while [ "$i" -lt "$max" ]; do
    if all_core_healthy; then
      return 0
    fi
    sleep 2
    i=$((i + 2))
  done
  return 1
}

check_endpoints() {
  local n=0
  for p in /api/health "/${GIT_OWNER_VAL}/health" /fn/health /pi/health; do
    local c
    c=$(curl -s -o /dev/null -w '%{http_code}' -m 8 "$BASE$p" 2>/dev/null)
    [ "$c" = "200" ] && n=$((n + 1))
  done
  echo "$n"
}

stop_all() {
  # 必须先停 target 本身：三个成员单元都声明了 PartOf=atlas-stack.target，
  # 停 target 才会连带停它们。反过来只停成员时 target 仍是 active，
  # 后续 `systemctl start atlas-stack.target` 就是空操作（已激活的 target
  # 不会重新拉起 Wants），场景 A/D 在第二次及以后运行必然误报"未恢复"。
  sudo systemctl stop atlas-stack.target >/dev/null 2>&1 || true
  sudo systemctl stop atlas-stack-compose >/dev/null 2>&1 || true
  sudo systemctl stop atlas-host-pi-runner >/dev/null 2>&1 || true
}

ensure_systemd_units() {
  for u in atlas-host-pi-runner atlas-stack-compose; do
    if ! systemctl cat "$u.service" >/dev/null 2>&1; then
      echo "[cold-start] ✗ 缺少 systemd 单元 $u，先跑 ./scripts/install-systemd-units.sh"
      exit 1
    fi
  done
}

echo "=== 冷启动全链路验证 (${BASE}) ==="
ensure_systemd_units
echo

# ---------- 记录基线（数据完整性用） ----------
baseline_nodes=$(curl -s -m 10 "$BASE/api/rooms/snake-3d-frenzy/blueprint" 2>/dev/null \
  | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const j=JSON.parse(d);console.log(Object.keys(j.blueprint?.nodes||{}).length)}catch(e){console.log(-1)}});' 2>/dev/null)
log "基线：画布节点数 = ${baseline_nodes:-未知}"
echo

# ========== 场景 A：普通全停 → start target ==========
log "场景 A：普通全停 → systemctl start atlas-stack.target"
stop_all
docker stop "${CORE_CONTAINERS[@]}" >/dev/null 2>&1 || true
sleep 3
if [ "$(systemctl is-active atlas-host-pi-runner 2>/dev/null)" = "active" ]; then
  bad "宿主服务停止失败"
fi

start_ts=$(date +%s)
sudo systemctl start atlas-stack.target >/dev/null 2>&1
if [ "$(systemctl is-active atlas-host-pi-runner 2>/dev/null)" = "active" ]; then
  ok "宿主 pi-runner 服务已恢复"
else
  bad "宿主 pi-runner 服务未恢复"
fi

if wait_healthy 180; then
  ok "Core 4 容器全部 healthy（耗时 $(( $(date +%s) - start_ts ))s）"
else
  bad "Core 4 容器未在 180s 内全部 healthy"
fi

eps=$(check_endpoints)
[ "$eps" = "4" ] && ok "四端点全 200" || bad "仅 $eps/4 端点返回 200"
echo

# ========== 场景 B：容器删除 → 重建 ==========
if [ "$QUICK" -eq 0 ]; then
  log "场景 B：删除 Core 4 容器 → start target → compose 重建"
  sudo systemctl stop atlas-stack-compose >/dev/null 2>&1 || true
  old_ids=""
  for c in "${CORE_CONTAINERS[@]}"; do
    old_ids="${old_ids}$(docker inspect "$c" --format '{{.Id}}' 2>/dev/null || true),"
  done
  docker rm -f "${CORE_CONTAINERS[@]}" >/dev/null 2>&1 || true
  new_ids=""
  for c in "${CORE_CONTAINERS[@]}"; do
    new_ids="${new_ids}$(docker inspect "$c" --format '{{.Id}}' 2>/dev/null || true),"
  done
  if [ "$old_ids" != ",,,," ] && [ "$old_ids" = "$new_ids" ]; then
    bad "Core 4 容器删除失败（ID 未变）"
  elif [ "$new_ids" = ",,,," ]; then
    ok "Core 4 容器已全部删除（无重建）"
  else
    ok "Core 4 容器已删除并被 restart 策略重建（ID 变化）"
  fi

  start_ts=$(date +%s)
  sudo systemctl start atlas-stack-compose >/dev/null 2>&1
  sudo systemctl start atlas-stack.target >/dev/null 2>&1
  if wait_healthy 240; then
    ok "Core 4 容器被重建且全部 healthy（耗时 $(( $(date +%s) - start_ts ))s）"
  else
    bad "Core 4 容器未在 240s 内重建并全部 healthy"
  fi
  echo

  # ========== 场景 C：数据完整性 ==========
  log "场景 C：容器重建后画布数据完整性"
  after_nodes=$(curl -s -m 10 "$BASE/api/rooms/snake-3d-frenzy/blueprint" 2>/dev/null \
    | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const j=JSON.parse(d);console.log(Object.keys(j.blueprint?.nodes||{}).length)}catch(e){console.log(-1)}});' 2>/dev/null)
  if [ "${baseline_nodes:-0}" -gt 0 ] && [ "${after_nodes:-0}" = "${baseline_nodes:-0}" ]; then
    ok "节点数不变：$baseline_nodes（命名卷生效）"
  else
    bad "节点数从 $baseline_nodes 变成 $after_nodes —— 数据卷可能没生效"
  fi
  echo
fi

# ========== 场景 D：手动 stop 过 + 开机 ==========
log "场景 D：手动 docker stop 过 → 开机 → ensure 脚本兜底"
docker stop "${CORE_CONTAINERS[@]}" >/dev/null 2>&1 || true
for c in "${CORE_CONTAINERS[@]}"; do
  if [ "$(docker inspect "$c" --format '{{.State.Status}}' 2>/dev/null)" != "exited" ]; then
    bad "容器 $c 未处于 exited 状态"
  fi
done
stop_all
sleep 2

sudo systemctl start atlas-stack.target >/dev/null 2>&1
if wait_healthy 240; then
  ok "手动 stop 过的 Core 4 容器被 ensure 脚本拉起并全部 healthy"
else
  bad "手动 stop 的 Core 4 容器未恢复（ensure 脚本第 2 步失效？）"
  echo "[cold-start]     检查：systemctl status atlas-stack-compose"
  echo "[cold-start]           journalctl -u atlas-stack-compose -n 30"
fi
eps=$(check_endpoints)
[ "$eps" = "4" ] && ok "四端点全 200" || bad "仅 $eps/4 端点返回 200"
echo

if [ "$fail" -ne 0 ]; then
  echo "✗ 冷启动验证未通过，见上面的 ✗ 项。"
  exit 1
fi
echo "✓ 冷启动全链路验证通过。"
echo "  手动复跑：./scripts/test-cold-start.sh"
