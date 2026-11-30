#!/usr/bin/env bash
#
# scripts/run-boundaries.sh — 跑全栈边界测试，自动解决两个常见坑。
#
# 为什么需要这个脚本：
#   tests/boundaries.test.mjs 需要真实容器栈在线，但有两个参数陷阱会让
#   「测试全红」看起来像服务端故障：
#
#   1. 端口。脚本默认 ATLAS_BASE_URL=http://127.0.0.1:8080，但很多开发机上
#      8080 被别的服务占着（本机是知识库 kb-server-new）。全部用例会在
#      before 钩子里被取消，报 0/20 cancelled，极易误判。
#   2. git-gateway admin token。本机 .env 里是
#      change-me-git-gateway-admin-token，跟直觉上的 change-me-git-admin-token
#      不一样。用错会得到 401，而 UC-GIT-03 期望 403（token 有效但 repo
#      不在白名单），表现为「代码 bug」，实则是凭据错误。
#
# 本脚本的做法：从 .env 读密钥，自动探测哪个端口真的有 atlas 在跑。
#
# 用法：
#   ./scripts/run-boundaries.sh                 # 自动探测
#   ./scripts/run-boundaries.sh 8099            # 指定端口
#   ATLAS_BASE_URL=http://host:8080 ./scripts/run-boundaries.sh
#
set -uo pipefail

cd "$(dirname "$0")/.." || exit 1

# ---------- 读取 .env（不 source，避免执行任意代码） ----------
env_get() {
  [ -f .env ] || return 0
  # 取最后一个匹配行的值，去掉可能的引号
  grep -E "^${1}=" .env 2>/dev/null | tail -1 | cut -d= -f2- \
    | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
}

BLUEPRINT_SAVE_KEY="$(env_get BLUEPRINT_SAVE_KEY)"
AGENT_API_KEY="$(env_get AGENT_API_KEY)"
ELYFN_ADMIN_KEY="$(env_get ELYFN_ADMIN_KEY)"
GIT_GATEWAY_ADMIN_TOKEN="$(env_get GIT_GATEWAY_ADMIN_TOKEN)"

# ---------- 解析基础 URL ----------
if [ -n "${ATLAS_BASE_URL:-}" ]; then
  BASE_URL="${ATLAS_BASE_URL%/}"
  echo "[boundaries] 使用显式 ATLAS_BASE_URL=$BASE_URL"
elif [ -n "${1:-}" ]; then
  BASE_URL="http://127.0.0.1:$1"
  echo "[boundaries] 使用指定端口 $1"
else
  # 自动探测：在常见端口里找第一个 /api/health 为 200 的
  BASE_URL=""
  for port in 8099 8080 8787 3000 9000; do
    code=$(curl -s -o /dev/null -w '%{http_code}' -m 2 "http://127.0.0.1:$port/api/health" 2>/dev/null)
    if [ "$code" = "200" ]; then
      BASE_URL="http://127.0.0.1:$port"
      echo "[boundaries] 自动探测到 atlas 在 :$port"
      break
    fi
  done
  if [ -z "$BASE_URL" ]; then
    echo "[boundaries] ✗ 没找到运行中的 atlas 服务（试过 8099/8080/8787/3000/9000）" >&2
    echo "[boundaries]   启动容器栈：docker compose -f docker-compose.yml up -d" >&2
    echo "[boundaries]   或显式指定：ATLAS_BASE_URL=http://host:port $0" >&2
    exit 1
  fi
fi

# ---------- 预检：四个服务都要健康，否则给明确提示而不是让测试全红 ----------
echo "[boundaries] 预检各服务健康状态…"
fail=0
check() {
  local label=$1 url=$2
  local code
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 5 "$url" 2>/dev/null)
  if [ "$code" = "200" ]; then
    echo "  ✓ $label ($url)"
  else
    echo "  ✗ $label ($url) → HTTP $code" >&2
    fail=1
  fi
}
check "atlas      " "$BASE_URL/api/health"
check "git-gateway" "$BASE_URL/health"
check "elyfn      " "$BASE_URL/catalog"
check "pi-runner  " "$BASE_URL/pi/health"

if [ "$fail" -ne 0 ]; then
  echo "[boundaries] ✗ 有服务不健康，测试会被 before 钩子整体取消，先修服务。" >&2
  exit 1
fi

# ---------- 代理预检：容器无外网时 UC-GIT-01/02 必然失败 ----------
# git-gateway 需要真实 clone 上游仓库来跑 Smart-HTTP 与防投毒用例。
# 容器若缺少代理变量，会在 30s 后以 502 / UND_ERR_CONNECT_TIMEOUT 失败，
# 看起来像代码 bug，实际是网络配置问题。
proxy_probe=$(
  curl -s -o /dev/null -w '%{http_code}' -m 30 \
    "$BASE_URL/Hana-ame/git-gateway.git/info/refs?service=git-upload-pack" 2>/dev/null
)
if [ "$proxy_probe" = "200" ] || [ "$proxy_probe" = "403" ]; then
  # 200 = 能克隆；403 = 能连上游但被只读/白名单逻辑拒绝（也算连通）
  echo "  ✓ git-gateway 能连上游 GitHub（HTTP $proxy_probe）"
else
  echo "  ✗ git-gateway 无法连上游 GitHub（HTTP $proxy_probe）" >&2
  echo "    这会让 UC-GIT-01/02 失败，报 'Command failed: git clone' 或 502。" >&2
  echo "    排查：容器内是否缺 HTTPS_PROXY / NODE_USE_ENV_PROXY？" >&2
  echo "      docker exec atlas-workshop env | grep -i proxy" >&2
  echo "    本机（WSL）宿主机代理为 http://172.29.80.1:10809，" >&2
  echo "    但容器需经 Docker 网关访问，且 NO_PROXY 要含容器内部地址。" >&2
  echo "    参考 docs/deployment-baseline.md 的「出站代理」一节。" >&2
  exit 1
fi

# ---------- 凭据预检：admin token 错会让 UC-GIT-03 显得像 403 bug ----------
if [ -n "$GIT_GATEWAY_ADMIN_TOKEN" ]; then
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 5 \
    -H "Authorization: Bearer $GIT_GATEWAY_ADMIN_TOKEN" "$BASE_URL/admin/prompt" 2>/dev/null)
  if [ "$code" = "200" ]; then
    echo "  ✓ GIT_GATEWAY_ADMIN_TOKEN 有效"
  else
    echo "  ✗ GIT_GATEWAY_ADMIN_TOKEN 无效（/admin/prompt → HTTP $code）" >&2
    echo "    当前值来自 .env：${GIT_GATEWAY_ADMIN_TOKEN:0:12}…" >&2
    echo "    常见错写：change-me-git-admin-token" >&2
    echo "    正确形如：change-me-git-gateway-admin-token" >&2
    exit 1
  fi
else
  echo "  ! .env 里没有 GIT_GATEWAY_ADMIN_TOKEN，UC-GIT-03/04 会失败" >&2
fi

# ---------- 跑测试 ----------
# 注意：容器刚重建后的**第一次**运行可能失败（bare clone 缓存为空，
# 冷启动 clone 超 30s 默认超时）。这不是代码缺陷，重跑即可通过。
echo "[boundaries] 开始跑 20 项边界用例…"
echo "[boundaries] 提示：容器刚重建时首次运行可能因冷启动 clone 超时失败，重跑一次即可"
ATLAS_BASE_URL="$BASE_URL" \
BLUEPRINT_SAVE_KEY="$BLUEPRINT_SAVE_KEY" \
AGENT_API_KEY="$AGENT_API_KEY" \
ELYFN_ADMIN_KEY="$ELYFN_ADMIN_KEY" \
GIT_GATEWAY_ADMIN_TOKEN="$GIT_GATEWAY_ADMIN_TOKEN" \
node --test tests/boundaries.test.mjs
