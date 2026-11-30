#!/usr/bin/env bash
#
# scripts/test-cold-start.sh — 冷启动全链路验证（可重复执行）。
#
# 为什么需要：
#   "开机自启"是个容易声称但很难验证的承诺。本项目前几轮已经把部署层的坑
#   踩了个遍（代码改了没部署、配置没写下来、target 不含容器……），
#   但从来没有真正验证过「全停之后能不能一键恢复」。
#
#   本脚本把冷启动拆成 4 个递进场景，每个都必须恢复成功：
#     A. 普通全停     → start target → 宿主 + 容器全回来
#     B. 容器被删除   → start target → compose 重建容器 + healthy
#     C. 数据完整性   → 重建后画布节点数不变（命名卷生效）
#     D. 手动 stop 过 → start target → ensure 脚本把容器拉起来
#        （D 最容易被忽略：`restart: unless-stopped` 在手动 stop 后，
#         开机时 Docker **不会**自动启动该容器，必须靠 ensure 脚本兜底）
#
# 用法：
#   ./scripts/test-cold-start.sh          # 跑全部 4 个场景
#   ./scripts/test-cold-start.sh --quick  # 跳过 B（不删容器）
#
# 警告：会停掉服务并可能删除容器，仅在可接受的维护窗口运行。
#       数据在命名卷里，删容器不丢数据（脚本 C 会验证这一点）。
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

QUICK=0
[ "${1:-}" = "--quick" ] && QUICK=1

BASE=http://127.0.0.1:8099
fail=0

log()  { echo "[cold-start] $*"; }
ok()   { echo "[cold-start]   ✓ $*"; }
bad()  { echo "[cold-start]   ✗ $*"; fail=1; }

wait_healthy() {
  local max=${1:-180} i=0
  while [ "$i" -lt "$max" ]; do
    if [ "$(docker inspect atlas-workshop --format '{{.State.Health.Status}}' 2>/dev/null)" = "healthy" ]; then
      return 0
    fi
    sleep 2
    i=$((i + 2))
  done
  return 1
}

check_endpoints() {
  local n=0
  for p in /api/health /health /catalog /pi/health; do
    local c
    c=$(curl -s -o /dev/null -w '%{http_code}' -m 8 "$BASE$p" 2>/dev/null)
    [ "$c" = "200" ] && n=$((n + 1))
  done
  echo "$n"
}

stop_all() {
  sudo systemctl stop atlas-stack-compose >/dev/null 2>&1 || true
  sudo systemctl stop atlas-host-elyfn atlas-host-pi-runner >/dev/null 2>&1 || true
}

ensure_systemd_units() {
  # 若机器没装 systemd 单元，冷启动无从谈起
  for u in atlas-host-elyfn atlas-host-pi-runner atlas-stack-compose; do
    if ! systemctl cat "$u.service" >/dev/null 2>&1; then
      echo "[cold-start] ✗ 缺少 systemd 单元 $u，先跑 ./scripts/install-systemd-units.sh"
      exit 1
    fi
  done
}

echo "=== 冷启动全链路验证 ==="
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
docker stop atlas-workshop >/dev/null 2>&1 || true
sleep 3
if [ "$(systemctl is-active atlas-host-elyfn 2>/dev/null)" = "active" ]; then
  bad "宿主服务停止失败"
fi

start_ts=$(date +%s)
sudo systemctl start atlas-stack.target >/dev/null 2>&1
if [ "$(systemctl is-active atlas-host-elyfn 2>/dev/null)" = "active" ] \
   && [ "$(systemctl is-active atlas-host-pi-runner 2>/dev/null)" = "active" ]; then
  ok "宿主服务已恢复"
else
  bad "宿主服务未恢复"
fi

if wait_healthy 180; then
  ok "容器 healthy（耗时 $(( $(date +%s) - start_ts ))s）"
else
  bad "容器未在 180s 内 healthy"
fi

eps=$(check_endpoints)
[ "$eps" = "4" ] && ok "四端点全 200" || bad "仅 $eps/4 端点返回 200"
echo

# ========== 场景 B：容量删除 → 重建 ==========
if [ "$QUICK" -eq 0 ]; then
  log "场景 B：删除容器 → start target → compose 重建"
  sudo systemctl stop atlas-stack-compose >/dev/null 2>&1 || true
  old_id=$(docker inspect atlas-workshop --format '{{.Id}}' 2>/dev/null)
  docker rm -f atlas-workshop >/dev/null 2>&1 || true
  # 注意：不能用「docker inspect 是否存在」判断删除成功。
  # compose 的 restart: unless-stopped 会让 daemon 立刻重建容器，
  # 此时 inspect 能查到的是**新容器**，看起来像"删除失败"。
  # 正确做法：比对容器 ID。
  new_id=$(docker inspect atlas-workshop --format '{{.Id}}' 2>/dev/null)
  if [ -n "$old_id" ] && [ "$old_id" = "$new_id" ]; then
    bad "容器删除失败（ID 未变）"
  elif [ -z "$new_id" ]; then
    ok "容器已删除（无重建）"
  else
    ok "容器已删除并被 restart 策略重建（ID 变化）"
  fi

  start_ts=$(date +%s)
  sudo systemctl start atlas-stack-compose >/dev/null 2>&1
  sudo systemctl start atlas-stack.target >/dev/null 2>&1
  if wait_healthy 240; then
    ok "容器被重建且 healthy（耗时 $(( $(date +%s) - start_ts ))s）"
  else
    bad "容器未在 240s 内重建并 healthy"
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
# 这一步针对 `restart: unless-stopped` 的语义陷阱：
# 用户手动 stop 过的容器，Docker 在 daemon 重启后**不会**自动启动它。
docker stop atlas-workshop >/dev/null 2>&1 || true
if [ "$(docker inspect atlas-workshop --format '{{.State.Status}}' 2>/dev/null)" != "exited" ]; then
  bad "容器未处于 exited 状态"
fi
stop_all
sleep 2

sudo systemctl start atlas-stack.target >/dev/null 2>&1
if wait_healthy 240; then
  ok "手动 stop 过的容器被 ensure 脚本拉起并 healthy"
else
  bad "手动 stop 的容器未恢复（ensure 脚本第 2 步失效？）"
  echo "[cold-start]     检查：systemctl status atlas-stack-compose"
  echo "[cold-start]           journalctl -u atlas-stack-compose -n 30"
fi
eps=$(check_endpoints)
[ "$eps" = "4" ] && ok "四端点全 200" || bad "仅 $eps/4 端点返回 200"
echo

# ---------- 汇总 ----------
if [ "$fail" -ne 0 ]; then
  echo "✗ 冷启动验证未通过，见上面的 ✗ 项。"
  exit 1
fi
echo "✓ 冷启动全链路验证通过。"
echo "  手动复跑：./scripts/test-cold-start.sh"
