#!/usr/bin/env bash
#
# scripts/install-systemd-units.sh — 渲染并安装宿主机服务的 systemd 单元（含 *.service / *.timer / *.target）。
#
# 用法：
#   ./scripts/install-systemd-units.sh          # 渲染 + 安装 + 启用 + 启动
#   ./scripts/install-systemd-units.sh --dry    # 只检查，不安装
#
# 需要 sudo（写 /etc/systemd/system）。脚本会先做预检，全部通过才动系统。
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

DRY=0
[ "${1:-}" = "--dry" ] && DRY=1

REPO="$(pwd)"
NODE_BIN="$(command -v node || true)"
NODE_BIN_DIR="$(dirname "${NODE_BIN:-/usr/bin/node}")"
ATLAS_USER="${ATLAS_USER:-$(whoami)}"
ATLAS_GROUP="${ATLAS_GROUP:-$(id -gn "${ATLAS_USER}" 2>/dev/null || echo "${ATLAS_USER}")}"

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
BASE_URL="${BASE_URL:-http://127.0.0.1:${HOST_PORT_VAL}}"
BASE_URL="${BASE_URL%/}"
FN_EXEC_KEY_VAL="${PI_FN_EXEC_KEY:-$(env_get PI_FN_EXEC_KEY)}"
CORE_CONTAINERS=(atlas-nginx atlas-canvas atlas-git-gateway atlas-s3proxy)

echo "=== 安装 systemd 单元 ==="
echo "  仓库: ${REPO}"
echo "  用户: ${ATLAS_USER}:${ATLAS_GROUP}"
echo "  node: ${NODE_BIN:-<missing>}"
echo "  地址: ${BASE_URL}"
echo

fail=0

# ---------- 预检 ----------
echo "[预检]"
if systemctl --version >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  echo "  ✓ systemd 可用 ($(systemctl --version | head -1))"
else
  echo "  ✗ systemd 不可用 —— 本脚本要求 systemd（WSL 需在 /etc/wsl.conf 开启 systemd=true）"
  exit 1
fi

if id "${ATLAS_USER}" >/dev/null 2>&1; then
  echo "  ✓ 用户 ${ATLAS_USER}:${ATLAS_GROUP}"
else
  echo "  ✗ 用户 ${ATLAS_USER} 不存在"
  exit 1
fi

if [ -n "${NODE_BIN}" ] && [ -x "${NODE_BIN}" ]; then
  echo "  ✓ node 可执行: ${NODE_BIN}"
else
  echo "  ✗ node 不可执行: ${NODE_BIN:-<not found>}"
  exit 1
fi

for s in scripts/start-host-pi-runner.mjs scripts/ensure-container-healthy.sh; do
  if [ -f "$s" ]; then
    echo "  ✓ $s"
  else
    echo "  ✗ $s 缺失"
    fail=1
  fi
done

if [ -f .env ]; then
  ph=$(grep -cE '^[A-Z0-9_]+=change-me-' .env 2>/dev/null | head -1); ph=${ph:-0}
  if [ "${ph:-0}" -gt 0 ] 2>/dev/null; then
    echo "  ✗ .env 里有 $ph 处 change-me-* 占位密钥，先轮换再部署"
    echo "      （占位密钥是公开已知口令，等于没有鉴权）"
    fail=1
  else
    echo "  ✓ .env 无占位密钥"
  fi
else
  echo "  ✗ 缺 .env（cp .env.example .env 并填写密钥）"
  fail=1
fi

for u in deploy/systemd/*.service deploy/systemd/*.timer deploy/systemd/*.target; do
  if [ -f "$u" ]; then
    echo "  ✓ 单元模板: $(basename "$u")"
  fi
done

if [ "$fail" -ne 0 ]; then
  echo
  echo "✗ 预检未通过，未做任何改动。"
  exit 1
fi
echo

if [ "$DRY" -eq 1 ]; then
  echo "[--dry] 预检全部通过，未安装。"
  exit 0
fi

# ---------- 渲染并安装 ----------
echo "[安装]"
STAGE_DIR="$(mktemp -d /tmp/atlas-systemd-render.XXXXXX)"
trap 'rm -rf "${STAGE_DIR}"' EXIT

render_unit() {
  local src="$1"
  local dst="${STAGE_DIR}/$(basename "$src")"
  sed \
    -e "s|@ATLAS_USER@|${ATLAS_USER}|g" \
    -e "s|@ATLAS_GROUP@|${ATLAS_GROUP}|g" \
    -e "s|@ATLAS_WORKDIR@|${REPO}|g" \
    -e "s|@NODE_BIN@|${NODE_BIN}|g" \
    -e "s|@NODE_BIN_DIR@|${NODE_BIN_DIR}|g" \
    "${src}" > "${dst}"
}

for u in deploy/systemd/*.service deploy/systemd/*.timer deploy/systemd/*.target; do
  [ -f "$u" ] || continue
  render_unit "$u"
done

sudo install -m 0644 "${STAGE_DIR}"/*.service "${STAGE_DIR}"/*.timer "${STAGE_DIR}"/*.target /etc/systemd/system/ || exit 1
echo "  ✓ 已渲染并安装 *.service / *.timer / *.target 到 /etc/systemd/system/"

sudo systemctl daemon-reload || exit 1
echo "  ✓ daemon-reload"

# 先停掉可能存在的同端口手工进程，否则 systemd 启动会 EADDRINUSE
for port in 4000; do
  pids=$(ss -ltnp 2>/dev/null | grep ":$port " | grep -oP 'pid=\K[0-9]+' | sort -u)
  for pid in $pids; do
    cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null)
    case "$cmd" in
      *pi-runner*)
        echo "  停掉占用 :$port 的手工进程 pid=$pid"
        kill "$pid" 2>/dev/null
        ;;
      *)
        echo "  ! :$port 被非 atlas 进程占用（$cmd），跳过"
        ;;
    esac
  done
done
sleep 3

# ---------- 启用并启动 ----------
echo "[启动]"
sudo systemctl enable --now atlas-host-pi-runner.service || { echo "  ✗ pi-runner 启动失败"; sudo journalctl -u atlas-host-pi-runner -n 15 --no-pager; exit 1; }
echo "  ✓ atlas-host-pi-runner"
sudo systemctl enable --now atlas-stack-compose.service || {
  echo "  ✗ atlas-stack-compose 启动失败"
  sudo journalctl -u atlas-stack-compose -n 15 --no-pager
  exit 1
}
echo "  ✓ atlas-stack-compose（等宿主服务就绪后把容器拉齐到 healthy）"
sudo systemctl enable --now atlas-stack-health.timer || {
  echo "  ✗ atlas-stack-health.timer 启动失败"
  sudo journalctl -u atlas-stack-health.timer -n 15 --no-pager
  exit 1
}
echo "  ✓ atlas-stack-health.timer（每 2 分钟看护容器，意外消失后自动恢复）"
sudo systemctl enable atlas-stack.target >/dev/null 2>&1
echo "  ✓ atlas-stack.target（起整套 = 宿主服务 + 容器）"
echo

# ---------- 验收 ----------
echo "[验收]"
# 冷机器上 ensure-container-healthy.sh 要先等宿主 pi-runner 就绪（预算 60s）才拉起
# 容器，容器自身还有 healthy 预算 90s（失败重试再加 80s）。原来固定 sleep 12 在同一
# 次安装里几乎必然误判成"安装失败"。改成有界等待，超时后再进入下面的逐项断言，
# 具体失败项仍由那些断言给出。
wait_deadline=$(( $(date +%s) + ${ATLAS_INSTALL_WAIT_SECS:-240} ))
while [ "$(date +%s)" -lt "$wait_deadline" ]; do
  compose_state="$(systemctl is-active atlas-stack-compose.service 2>/dev/null)"
  [ "$compose_state" = "failed" ] && break
  if [ "$compose_state" = "active" ]; then
    all_core_healthy=1
    for c in "${CORE_CONTAINERS[@]}"; do
      if [ "$(docker inspect "$c" --format '{{.State.Health.Status}}' 2>/dev/null || echo missing)" != "healthy" ]; then
        all_core_healthy=0
        break
      fi
    done
    [ "$all_core_healthy" = "1" ] && break
  fi
  sleep 3
done
ok=1
for u in atlas-host-pi-runner atlas-stack-compose atlas-stack-health.timer; do
  act=$(systemctl is-active "$u" 2>/dev/null)
  en=$(systemctl is-enabled "$u" 2>/dev/null)
  if [ "$act" = "active" ] && [ "$en" = "enabled" ]; then
    echo "  ✓ $u: active + enabled"
  else
    echo "  ✗ $u: active=$act enabled=$en"
    ok=0
  fi
done

for c in "${CORE_CONTAINERS[@]}"; do
  ch=$(docker inspect "$c" --format '{{.State.Health.Status}}' 2>/dev/null || echo "missing")
  if [ "$ch" = "healthy" ]; then
    echo "  ✓ 容器 $c healthy"
  else
    echo "  ✗ 容器 $c 状态: $ch"
    ok=0
  fi
done

auth_hdr=()
if [ -n "${FN_EXEC_KEY_VAL}" ]; then
  auth_hdr=(-H "Authorization: Bearer ${FN_EXEC_KEY_VAL}")
else
  echo "  ! PI_FN_EXEC_KEY 为空：/fn/catalog 属于执行面（fail-closed），下面大概率是 403 而不是 200"
fi

code=$(curl -s -o /dev/null -w '%{http_code}' -m 8 "${auth_hdr[@]}" "${BASE_URL}/fn/catalog" 2>/dev/null)
if [ "$code" = "200" ]; then
  echo "  ✓ /fn/catalog → 200"
else
  echo "  ✗ /fn/catalog → $code"
  ok=0
fi

code=$(curl -s -o /dev/null -w '%{http_code}' -m 8 "${BASE_URL}/pi/health" 2>/dev/null)
if [ "$code" = "200" ]; then
  echo "  ✓ /pi/health → 200"
else
  echo "  ✗ /pi/health → $code"
  ok=0
fi

echo
if [ "$ok" -eq 1 ]; then
  echo "✓ 安装完成。服务已开机自启，崩溃自动重启。"
  echo "  查看日志: journalctl -u atlas-host-pi-runner -f"
  echo "  体检:     ./scripts/verify-runtime-freshness.sh"
else
  echo "✗ 安装后验收未通过，见上面的错误。"
  exit 1
fi
