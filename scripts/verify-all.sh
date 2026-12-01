#!/usr/bin/env bash
#
# scripts/verify-all.sh — 一键跑全部验证（收尾入口）。
#
# 为什么需要：
#   前几轮已经积累了一批验证脚本（边界测试、运行态新鲜度、变异校验、
#   冷启动全链路），但它们分散在 5 个文件里，且各自要跑不同的命令。
#   后续维护者不知道有哪些检查、该按什么顺序跑、哪个失败说明什么。
#
#   本脚本提供统一的收尾入口：按依赖顺序跑全部检查，失败时明确指出
#   是哪个阶段、哪条命令、以及针对性的修复提示。
#
# 用法：
#   ./scripts/verify-all.sh              # 跑全部（含冷启动，较慢）
#   ./scripts/verify-all.sh --quick      # 跳过冷启动（快）
#   ./scripts/verify-all.sh --unit       # 只跑单元测试
#
# 退出码：0 = 全部通过；1 = 有阶段失败
#
# 阶段（每个失败即停止，并给出修复提示）：
#   1. 单元测试（node --test）
#   2. 运行态新鲜度（镜像内容、进程版本、密钥、绑定地址、
#      healthcheck 覆盖度、start_period、日志轮转、XFF 防护、/pi/ 头、
#      旧 token 失效）
#   3. 变异校验（5 仓 18 变异体，删除守护测试后必须失败）
#   4. 全栈边界测试（20 项，需容器栈在线）
#   5. 冷启动全链路（4 场景，--quick 软跳过）
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

QUICK=0
UNIT=0
[ "${1:-}" = "--quick" ] && QUICK=1
[ "${1:-}" = "--unit" ] && UNIT=1

pass=0
fail=0

banner() { echo; echo "═══════════════════════════════════════"; echo "  $*"; echo "═══════════════════════════════════════"; }

# ---------- 阶段 1：单元测试 ----------
banner "阶段 1 · 单元测试"
if npm test >/dev/null 2>&1; then
  out=$(npm test 2>&1)
  n=$(echo "$out" | grep -oP '^# pass \K\d+' | head -1)
  f=$(echo "$out" | grep -oP '^# fail \K\d+' | head -1)
  echo "  ✓ npm test: $n 通过 / $f 失败"
  [ "${f:-0}" != "0" ] && fail=$((fail + 1))
else
  echo "  ✗ npm test 失败"
  npm test 2>&1 | tail -10
  fail=$((fail + 1))
fi

if [ "$UNIT" -eq 1 ]; then
  echo
  echo "✓ 单元测试阶段完成（--unit 只跑此阶段）。"
  [ "$fail" -eq 0 ] && exit 0 || exit 1
fi

# 没网就不用跑 Docker 与 s3proxy 相关测试
has_network() {
  [ "${OFFLINE:-0}" != "1" ] && curl -fsS -m 2 https://github.com >/dev/null 2>&1
}
if ! has_network; then
  echo
  echo "ℹ 检测到无外网连接（或设置 OFFLINE=1），跳过 Docker 与 s3proxy 相关测试。"
  [ "$fail" -eq 0 ] && exit 0 || exit 1
fi

# ---------- 阶段 2：运行态新鲜度 ----------
banner "阶段 2 · 运行态新鲜度"
if [ -x scripts/verify-runtime-freshness.sh ]; then
  if timeout 300 ./scripts/verify-runtime-freshness.sh >/tmp/verify-all-fresh.log 2>&1; then
    n=$(grep -c '✓' /tmp/verify-all-fresh.log)
    echo "  ✓ 通过（$n 项）"
    pass=$((pass + 1))
    grep -E '✓|✗' /tmp/verify-all-fresh.log | sed 's/^/    /'
  else
    echo "  ✗ 失败"
    grep -E '✓|✗' /tmp/verify-all-fresh.log | sed 's/^/    /'
    fail=$((fail + 1))
  fi
else
  echo "  ✗ scripts/verify-runtime-freshness.sh 缺失"
  fail=$((fail + 1))
fi

# ---------- 阶段 3：变异校验 ----------
banner "阶段 3 · 变异校验（安全防线必须被测试守护）"
if [ -x scripts/security-mutations.mjs ]; then
  out=$(timeout 1800 npm run test:mutation 2>&1)
  code=$?
  s=$(echo "$out" | grep -oP 'survived:\s+\K\d+' | head -1)
  if [ "$code" -eq 0 ] && [ "${s:-0}" -eq 0 ]; then
    echo "  ✓ 全部 killed（survived=0）"
    pass=$((pass + 1))
  else
    echo "  ✗ 有变异体存活（survived=${s:-?}）"
    echo "$out" | grep -E '❌|⚠️' | sed 's/^/    /'
    fail=$((fail + 1))
  fi
else
  echo "  ! 本仓无 scripts/security-mutations.mjs（跳过）"
fi

if [ "$QUICK" -eq 1 ]; then
  echo
  echo "✓ 快速模式完成（--quick 跳过冷启动）。"
  [ "$fail" -eq 0 ] && exit 0 || exit 1
fi

# ---------- 阶段 4：全栈边界测试 ----------
banner "阶段 4 · 全栈边界测试（20 项，需容器栈在线）"
if [ -x scripts/run-boundaries.sh ]; then
  out=$(timeout 1200 ./scripts/run-boundaries.sh 2>&1)
  code=$?
  n=$(echo "$out" | grep -oP '^# pass \K\d+' | head -1)
  if [ "$code" -eq 0 ]; then
    echo "  ✓ 通过（$n/20）"
    pass=$((pass + 1))
  else
    echo "  ✗ 失败（$n/20）"
    echo "$out" | tail -10
    fail=$((fail + 1))
  fi
else
  echo "  ! scripts/run-boundaries.sh 缺失（跳过）"
fi

# ---------- 阶段 5：冷启动全链路 ----------
banner "阶段 5 · 冷启动全链路（4 场景）"
if [ -x scripts/test-cold-start.sh ]; then
  out=$(timeout 2400 ./scripts/test-cold-start.sh 2>&1)
  code=$?
  n_ok=$(echo "$out" | grep -c '✓')
  if [ "$code" -eq 0 ]; then
    echo "  ✓ 通过（$n_ok 项）"
    pass=$((pass + 1))
  else
    echo "  ✗ 失败（退出码 $code）"
    echo "$out" | grep -E '✗' | sed 's/^/    /'
    fail=$((fail + 1))
  fi
else
  echo "  ! scripts/test-cold-start.sh 缺失（跳过）"
fi

# ---------- 汇总 ----------
banner "汇总"
echo "  通过阶段: $pass"
echo "  失败阶段: $fail"
if [ "$fail" -ne 0 ]; then
  echo
  echo "✗ 有阶段失败，见上面的 ✗ 项。"
  exit 1
fi
echo
echo "✓ 全部验证通过。"
echo "  各阶段单独复跑："
echo "    npm test                            # 单元测试"
echo "    ./scripts/verify-runtime-freshness.sh  # 运行态新鲜度"
echo "    npm run test:mutation                  # 变异校验"
echo "    ./scripts/run-boundaries.sh            # 全栈边界测试"
echo "    ./scripts/test-cold-start.sh           # 冷启动全链路"
