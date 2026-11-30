#!/usr/bin/env bash
#
# scripts/install-systemd-units.sh — 安装宿主机服务的 systemd 单元。
#
# 为什么需要：
#   elyfn / pi-runner 跑在宿主机上（为了用宿主机的 CLI 工具），但此前
#   没有任何持久化机制。手工 `nohup node ...` 启动的进程：
#     · 机器重启后消失
#     · 崩溃后不会自己回来
#     · 没人知道它跑的是哪个版本的代码
#
#   本项目实际踩过的坑：pi-runner 跑着修复前的旧进程，XFF 伪造漏洞在线上
#   真实可利用（10 次暴力尝试 0 次锁定），而代码里"已修复"。
#
# 用法：
#   ./scripts/install-systemd-units.sh          # 安装 + 启用 + 启动
#   ./scripts/install-systemd-units.sh --dry    # 只检查，不安装
#
# 需要 sudo（写 /etc/systemd/system）。脚本会先做预检，全部通过才动系统。
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

DRY=0
[ "${1:-}" = "--dry" ] && DRY=1

REPO=$(pwd)
NODE_BIN=$(command -v node)
UNITS=(atlas-host-elyfn.service atlas-host-pi-runner.service atlas-stack-compose.service atlas-stack-health.service atlas-stack-health.timer atlas-stack.target)

echo "=== 安装 systemd 单元 ==="
echo "  仓库: $REPO"
echo "  node: $NODE_BIN"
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

CUR_USER=$(whoami)
if id "$CUR_USER" >/dev/null 2>&1; then
  echo "  ✓ 用户 $CUR_USER"
else
  echo "  ✗ 用户 $CUR_USER 不存在"
  exit 1
fi

# 单元文件里写死的 node 路径必须存在
if [ -x "$NODE_BIN" ]; then
  echo "  ✓ node 可执行: $NODE_BIN"
else
  echo "  ✗ node 不可执行: $NODE_BIN"
  exit 1
fi

# 启动脚本必须存在
for s in scripts/start-host-elyfn.mjs scripts/start-host-pi-runner.mjs scripts/ensure-container-healthy.sh; do
  if [ -f "$s" ]; then
    echo "  ✓ $s"
  else
    echo "  ✗ $s 缺失"
    fail=1
  fi
done

# .env 必须存在且无占位密钥
if [ -f .env ]; then
  ph=$(grep -cE '^[A-Z_]+=change-me-' .env 2>/dev/null | head -1); ph=${ph:-0}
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

# systemd 单元里写死的路径要和当前仓库一致
for u in deploy/systemd/*.service; do
  if grep -q "WorkingDirectory=$REPO" "$u"; then
    echo "  ✓ $(basename "$u") 的 WorkingDirectory 指向本仓库"
  else
    echo "  ✗ $(basename "$u") 的 WorkingDirectory 不是 $REPO"
    echo "      （可能是仓库被移动过；需手动改单元文件）"
    fail=1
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

# ---------- 安装 ----------
echo "[安装]"
sudo cp deploy/systemd/*.service deploy/systemd/*.target /etc/systemd/system/ || exit 1
echo "  ✓ 已复制单元文件到 /etc/systemd/system/"

sudo systemctl daemon-reload || exit 1
echo "  ✓ daemon-reload"

# 先停掉可能存在的同端口手工进程，否则 systemd 启动会 EADDRINUSE
for port in 3000 4000; do
  pids=$(ss -ltnp 2>/dev/null | grep ":$port " | grep -oP 'pid=\K[0-9]+' | sort -u)
  for pid in $pids; do
    # 只看是不是 atlas 相关，别误杀别的服务
    cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null)
    case "$cmd" in
      *elyfn*|*pi-runner*)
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
sudo systemctl enable --now atlas-host-elyfn.service || { echo "  ✗ elyfn 启动失败"; sudo journalctl -u atlas-host-elyfn -n 15 --no-pager; exit 1; }
echo "  ✓ atlas-host-elyfn"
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
sleep 12
ok=1
for u in atlas-host-elyfn atlas-host-pi-runner atlas-stack-compose atlas-stack-health.timer; do
  act=$(systemctl is-active "$u" 2>/dev/null)
  en=$(systemctl is-enabled "$u" 2>/dev/null)
  if [ "$act" = "active" ] && [ "$en" = "enabled" ]; then
    echo "  ✓ $u: active + enabled"
  else
    echo "  ✗ $u: active=$act enabled=$en"
    ok=0
  fi
done

# 容器必须 healthy —— 否则「安装成功」是假的
ch=$(docker inspect atlas-workshop --format '{{.State.Health.Status}}' 2>/dev/null || echo "missing")
if [ "$ch" = "healthy" ]; then
  echo "  ✓ 容器 healthy"
else
  echo "  ✗ 容器状态: $ch"
  ok=0
fi

for p in /catalog /pi/health; do
  base=http://127.0.0.1:8099
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 8 "$base$p" 2>/dev/null)
  if [ "$code" = "200" ]; then
    echo "  ✓ $p → 200"
  else
    echo "  ✗ $p → $code"
    ok=0
  fi
done

echo
if [ "$ok" -eq 1 ]; then
  echo "✓ 安装完成。服务已开机自启，崩溃自动重启。"
  echo "  查看日志: journalctl -u atlas-host-elyfn -f"
  echo "  体检:     ./scripts/verify-runtime-freshness.sh"
else
  echo "✗ 安装后验收未通过，见上面的错误。"
  exit 1
fi
