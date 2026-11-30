#!/usr/bin/env bash
#
# scripts/run-boundaries.sh — 跑全栈边界测试，自动从 .env 读取端口与密钥。
#
# 用法：
#   ./scripts/run-boundaries.sh                 # 自动探测（优先 .env HOST_PORT / 8080）
#   ./scripts/run-boundaries.sh 8080            # 指定端口
#   ATLAS_BASE_URL=http://host:8080 ./scripts/run-boundaries.sh
set -uo pipefail

cd "$(dirname "$0")/.." || exit 1

# ---------- 读取 .env（不 source，避免执行任意代码） ----------
env_get() {
  [ -f .env ] || return 0
  grep -E "^${1}=" .env 2>/dev/null | tail -1 | cut -d= -f2- \
    | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
}

BLUEPRINT_SAVE_KEY="${BLUEPRINT_SAVE_KEY:-$(env_get BLUEPRINT_SAVE_KEY)}"
AGENT_API_KEY="${AGENT_API_KEY:-$(env_get AGENT_API_KEY)}"
PI_ADMIN_KEY="${PI_ADMIN_KEY:-$(env_get PI_ADMIN_KEY)}"
PI_FN_ADMIN_KEY="${PI_FN_ADMIN_KEY:-$(env_get PI_FN_ADMIN_KEY)}"
ELYFN_ADMIN_KEY="${ELYFN_ADMIN_KEY:-${PI_FN_ADMIN_KEY:-${PI_ADMIN_KEY:-$(env_get ELYFN_ADMIN_KEY)}}}"
PI_FN_EXEC_KEY="${PI_FN_EXEC_KEY:-$(env_get PI_FN_EXEC_KEY)}"
ELYFN_EXEC_KEY="${ELYFN_EXEC_KEY:-${PI_FN_EXEC_KEY:-$(env_get ELYFN_EXEC_KEY)}}"
GIT_GATEWAY_ADMIN_TOKEN="${GIT_GATEWAY_ADMIN_TOKEN:-$(env_get GIT_GATEWAY_ADMIN_TOKEN)}"
GIT_OWNER_VAL="${GIT_OWNER:-$(env_get GIT_OWNER)}"
GIT_OWNER_VAL="${GIT_OWNER_VAL:-Hana-ame}"
S3_BUCKET_VAL="${S3_BUCKET:-$(env_get S3_BUCKET)}"
S3_BUCKET_VAL="${S3_BUCKET_VAL:-atlas}"
HOST_PORT_ENV="${HOST_PORT:-$(env_get HOST_PORT)}"

# ---------- 解析基础 URL ----------
if [ -n "${ATLAS_BASE_URL:-}" ]; then
  BASE_URL="${ATLAS_BASE_URL%/}"
  echo "[boundaries] 使用显式 ATLAS_BASE_URL=$BASE_URL"
elif [ -n "${1:-}" ]; then
  BASE_URL="http://127.0.0.1:$1"
  echo "[boundaries] 使用指定端口 $1"
else
  BASE_URL=""
  probe_ports=()
  [ -n "${HOST_PORT_ENV}" ] && probe_ports+=("${HOST_PORT_ENV}")
  probe_ports+=(8080 8787 4000 9000)
  for port in "${probe_ports[@]}"; do
    code=$(curl -s -o /dev/null -w '%{http_code}' -m 2 "http://127.0.0.1:$port/api/health" 2>/dev/null)
    if [ "$code" = "200" ]; then
      BASE_URL="http://127.0.0.1:$port"
      echo "[boundaries] 自动探测到 atlas 在 :$port"
      break
    fi
  done
  if [ -z "$BASE_URL" ]; then
    echo "[boundaries] ✗ 没找到运行中的 atlas 服务（试过 ${probe_ports[*]}）" >&2
    echo "[boundaries]   启动容器栈：docker compose -f docker-compose.yml up -d" >&2
    echo "[boundaries]   或显式指定：ATLAS_BASE_URL=http://host:port $0" >&2
    exit 1
  fi
fi

# ---------- 预检：各服务都要健康 ----------
echo "[boundaries] 预检各服务健康状态…"
fail=0
check() {
  local label=$1 url=$2
  shift 2
  local code
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 5 "$@" "$url" 2>/dev/null)
  if [ "$code" = "200" ]; then
    echo "  ✓ $label ($url)"
  else
    echo "  ✗ $label ($url) → HTTP $code" >&2
    fail=1
  fi
}

check "atlas       " "$BASE_URL/api/health"
check "git-gateway " "$BASE_URL/${GIT_OWNER_VAL}/health"
check "pi-runner   " "$BASE_URL/pi/health"
check "pi-runner fn" "$BASE_URL/fn/health"

if [ "$fail" -ne 0 ]; then
  echo "[boundaries] ✗ 有服务不健康，测试会被 before 钩子整体取消，先修服务。" >&2
  exit 1
fi

# ---------- 代理预检 ----------
proxy_probe=$(
  curl -s -o /dev/null -w '%{http_code}' -m 30 \
    "$BASE_URL/${GIT_OWNER_VAL}/git-gateway.git/info/refs?service=git-upload-pack" 2>/dev/null
)
if [ "$proxy_probe" = "200" ] || [ "$proxy_probe" = "403" ]; then
  echo "  ✓ git-gateway 能连上游 GitHub（HTTP $proxy_probe）"
else
  echo "  ✗ git-gateway 无法连上游 GitHub（HTTP $proxy_probe）" >&2
  echo "    排查：容器内是否缺 HTTPS_PROXY / NODE_USE_ENV_PROXY？" >&2
  echo "    参考 docs/deployment-baseline.md 的「出站代理」一节。" >&2
  exit 1
fi

# ---------- 凭据预检 ----------
if [ -n "$GIT_GATEWAY_ADMIN_TOKEN" ]; then
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 5 \
    -H "Authorization: Bearer $GIT_GATEWAY_ADMIN_TOKEN" "$BASE_URL/${GIT_OWNER_VAL}/admin/prompt" 2>/dev/null)
  if [ "$code" = "200" ]; then
    echo "  ✓ GIT_GATEWAY_ADMIN_TOKEN 有效"
  else
    echo "  ✗ GIT_GATEWAY_ADMIN_TOKEN 无效（/${GIT_OWNER_VAL}/admin/prompt → HTTP $code）" >&2
    exit 1
  fi
else
  echo "  ! .env 里没有 GIT_GATEWAY_ADMIN_TOKEN，UC-GIT-03/04 会失败" >&2
fi

# ---------- 跑测试 ----------
echo "[boundaries] 开始跑边界用例…"
ATLAS_BASE_URL="$BASE_URL" \
BLUEPRINT_SAVE_KEY="$BLUEPRINT_SAVE_KEY" \
AGENT_API_KEY="$AGENT_API_KEY" \
PI_ADMIN_KEY="$PI_ADMIN_KEY" \
PI_FN_ADMIN_KEY="$PI_FN_ADMIN_KEY" \
PI_FN_EXEC_KEY="$PI_FN_EXEC_KEY" \
ELYFN_ADMIN_KEY="$ELYFN_ADMIN_KEY" \
ELYFN_EXEC_KEY="$ELYFN_EXEC_KEY" \
GIT_GATEWAY_ADMIN_TOKEN="$GIT_GATEWAY_ADMIN_TOKEN" \
GIT_OWNER="$GIT_OWNER_VAL" \
S3_BUCKET="$S3_BUCKET_VAL" \
node --test tests/boundaries.test.mjs
