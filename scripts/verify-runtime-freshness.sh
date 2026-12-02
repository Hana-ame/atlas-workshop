#!/usr/bin/env bash
#
# scripts/verify-runtime-freshness.sh — 检查运行中的服务是否真的是「当前代码」。
#
# 用法：
#   ./scripts/verify-runtime-freshness.sh
# 退出码：0 = 全部新鲜；1 = 有服务在跑旧代码
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

env_get() {
  [ -f .env ] || return 0
  grep -E "^${1}=" .env 2>/dev/null | tail -1 | cut -d= -f2- \
    | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
}

# 6 前缀重构：对外入口由 NGINX_BIND_ADDR 推导，owner 取 NGINX_GIT_OWNER。
NGINX_BIND_VAL="${NGINX_BIND_ADDR:-$(env_get NGINX_BIND_ADDR)}"
NGINX_BIND_VAL="${NGINX_BIND_VAL:-127.0.0.1:8080}"
HOST_PORT_VAL="${HOST_PORT:-${NGINX_BIND_VAL##*:}}"
BASE="${BASE_URL:-http://127.0.0.1:${HOST_PORT_VAL}}"
BASE="${BASE%/}"
GIT_OWNER_VAL="${NGINX_GIT_OWNER:-$(env_get NGINX_GIT_OWNER)}"
GIT_OWNER_VAL="${GIT_OWNER_VAL:-${GITGW_OWNER:-$(env_get GITGW_OWNER)}}"
GIT_OWNER_VAL="${GIT_OWNER_VAL:-Hana-ame}"
FN_EXEC_KEY_VAL="${PI_FN_EXEC_KEY:-$(env_get PI_FN_EXEC_KEY)}"

fail=0

echo "=== 运行态新鲜度检查 (${BASE}) ==="
echo

# ---------- 1. 容器镜像 vs 仓库代码 ----------
# v1.6 Full-Split 后是 Core 4 分容器（atlas-nginx / atlas-canvas / atlas-git-gateway /
# atlas-s3proxy），每个容器只含自己那份构建输入。旧版的单一 `atlas-workshop` 容器已不存在，
# v1.5 的容器内启动器（`launcher.js` / `entrypoint.sh`）也已从仓库删除，
# 所以这里按容器逐个比对，而不是探一个总容器。
echo "[1] 容器镜像（构建输入 vs 镜像内文件）"
if docker ps -q --filter name=^/atlas-nginx$ | grep -q .; then
  stale=0
  checked=0
  skipped=""
  while IFS='|' read -r cname local dest; do
    [ -f "$local" ] || continue
    if ! docker ps -q --filter "name=^/${cname}$" | grep -q .; then
      skipped="$skipped $cname"
      continue
    fi
    img_content=$(docker exec "$cname" cat "$dest" 2>/dev/null)
    local_content=$(cat "$local")
    checked=$((checked + 1))
    if [ "$img_content" != "$local_content" ]; then
      echo "    ✗ $local ≠ ${cname}:${dest}（镜像未含最新内容）"
      stale=1
    fi
  done <<'PAIRS'
atlas-nginx|config/nginx.conf|/etc/nginx/nginx.conf.template
atlas-nginx|scripts/nginx-entrypoint.sh|/usr/local/bin/nginx-entrypoint.sh
atlas-s3proxy|scripts/s3-entrypoint.sh|/usr/local/bin/s3-entrypoint.sh
atlas-pi-runner|scripts/seed-elyfn-defaults.sh|/usr/local/bin/seed-elyfn-defaults.sh
PAIRS
  if [ "$stale" -eq 0 ]; then
    echo "    ✓ 已比对 ${checked} 个构建输入，与镜像内内容一致"
    [ -n "$skipped" ] && echo "    · 跳过未运行的容器:${skipped}"
  else
    echo "      修复: docker compose --profile full-docker build --no-cache && docker compose --profile full-docker up -d"
    fail=1
  fi
else
  echo "    ! 未发现 Core 4 容器（atlas-nginx 未运行）——当前可能是 Native 模式，跳过"
fi
echo

# ---------- 2. 宿主机服务进程启动时间 vs 代码提交 ----------
echo "[2] 宿主机服务进程"
check_proc() {
  local name=$1 port=$2 repo=$3
  local pid
  pid=$(ss -ltnp 2>/dev/null | grep ":$port " | grep -oP 'pid=\K[0-9]+' | head -1)
  if [ -z "$pid" ]; then
    echo "    $name (:$port) ✗ 未运行"
    fail=1
    return
  fi
  local started
  started=$(stat -c %Y "/proc/$pid" 2>/dev/null || echo 0)
  local last_commit
  last_commit=$(git -C "$repo" log -1 --format=%ct 2>/dev/null || echo 0)
  echo "    $name (:$port) pid=$pid"
  echo "      启动于: $(date -d "@$started" 2>/dev/null)"
  echo "      代码末次提交: $(date -d "@$last_commit" 2>/dev/null)"
  if [ "$started" -lt "$last_commit" ]; then
    echo "      ✗ 进程比代码旧（跑的是旧代码）"
    echo "      修复: node scripts/start-host-$name.mjs"
    fail=1
  else
    echo "      ✓ 进程不旧于代码"
  fi
}
check_proc pi-runner 4000 ../pi-runner
echo

# ---------- 2b. 持久化管理方式 ----------
echo "[2b] 持久化管理"
for unit in atlas-host-pi-runner atlas-stack-compose atlas-stack-health.timer; do
  case "$unit" in
    *.*) unit_name="$unit" ;;
    *)   unit_name="${unit}.service" ;;
  esac
  if systemctl cat "$unit_name" >/dev/null 2>&1; then
    act=$(systemctl is-active "$unit_name" 2>/dev/null)
    en=$(systemctl is-enabled "$unit_name" 2>/dev/null)
    if [ "$act" = "active" ] && [ "$en" = "enabled" ]; then
      case "$unit_name" in
        *.timer) echo "    ✓ $unit_name: active + enabled（容器意外消失后 2 分钟内自愈）" ;;
        *)       echo "    ✓ $unit_name: active + enabled（开机自启，崩溃自动重启）" ;;
      esac
    else
      echo "    ✗ $unit_name: active=$act enabled=$en"
      echo "      修复: sudo systemctl enable --now $unit_name"
      fail=1
    fi
  else
    echo "    ✗ $unit_name 未安装（服务可能是手工启动的，重启后会消失）"
    echo "      修复: ./scripts/install-systemd-units.sh"
    fail=1
  fi
done

if systemctl cat atlas-stack.target >/dev/null 2>&1; then
  wants=$(systemctl show atlas-stack.target -p Wants --value 2>/dev/null)
  case "$wants" in
    *atlas-stack-compose.service*)
      echo "    ✓ atlas-stack.target 包含容器单元（起整套 = 宿主服务 + 容器）" ;;
    *)
      echo "    ✗ atlas-stack.target 未包含 atlas-stack-compose.service"
      echo "      \"systemctl start atlas-stack.target\" 不会启动容器"
      fail=1 ;;
  esac
fi
echo

# ---------- 2c. healthcheck 覆盖度 ----------
# v1.6 起对外的 healthcheck 挂在 atlas-nginx 上（Core 4 的其余容器各查自己的端口）。
# 注意 healthcheck 里 owner 段是未展开的 `${NGINX_GIT_OWNER:-...}/health`，用 `}/health` 特征匹配。
echo "[2c] healthcheck 覆盖度（atlas-nginx）"
if docker ps -q --filter name=^/atlas-nginx$ | grep -q .; then
  test_cmd=$(docker inspect atlas-nginx --format '{{json .Config.Healthcheck.Test}}' 2>/dev/null)
  missing=""
  for ep in /api/health '}/health' /pi/health /fn/health; do
    case "$test_cmd" in
      *"$ep"*) ;;
      *) missing="$missing $ep" ;;
    esac
  done
  if [ -z "$missing" ]; then
    echo "    ✓ healthcheck 覆盖 /api/health + /${GIT_OWNER_VAL}/health + /pi/health + /fn/health"
  else
    echo "    ✗ healthcheck 未覆盖:$missing"
    echo "      修复: 在 docker-compose.yml 的 nginx.healthcheck.test 里补上这些端点"
    fail=1
  fi

  sp=$(docker inspect atlas-nginx --format '{{.Config.Healthcheck.StartPeriod}}' 2>/dev/null)
  secs=$(node -e '
    const raw = process.argv[1] || "";
    let total = 0;
    const re = /(\d+(?:\.\d+)?)(h|m|s|ms|us|ns)/g;
    let m, matched = false;
    while ((m = re.exec(raw)) !== null) {
      matched = true;
      const v = parseFloat(m[1]);
      switch (m[2]) {
        case "h": total += v * 3600; break;
        case "m": total += v * 60; break;
        case "s": total += v; break;
        case "ms": total += v / 1000; break;
        case "us": total += v / 1e6; break;
        case "ns": total += v / 1e9; break;
      }
    }
    console.log(matched ? Math.round(total) : 0);
  ' "$sp" 2>/dev/null)
  # nginx 自身启动很快，30s 的 start_period 足够；阈值从旧版的 60s 下调到 30s。
  if [ "${secs:-0}" -ge 30 ] 2>/dev/null; then
    echo "    ✓ start_period=${sp}（约 ${secs}s）"
  else
    echo "    ✗ start_period=${sp}（约 ${secs:-0}s）偏短，宿主 pi-runner 慢启动时可能提前判 unhealthy"
    fail=1
  fi
else
  echo "    ! atlas-nginx 未运行，跳过"
fi
echo

# ---------- 3. 占位密钥检查 ----------
echo "[3] 密钥强度"
if [ -f .env ]; then
  placeholders=$(grep -cE '^[A-Z_]+=change-me-' .env 2>/dev/null | head -1)
  placeholders=${placeholders:-0}
  if [ "$placeholders" -gt 0 ] 2>/dev/null; then
    echo "    ✗ .env 里有 $placeholders 处 change-me-* 占位密钥"
    grep -nE '^[A-Z_]+=change-me-' .env 2>/dev/null | sed 's/=.*/=<placeholder>/' | sed 's/^/      /'
    fail=1
  else
    echo "    ✓ .env 无占位密钥"
  fi
else
  echo "    ! 无 .env"
fi
echo

# ---------- 4. 绑定地址是否对容器可达 ----------
echo "[4] 绑定地址可容器访问"
for pair in "PI_BIND_ADDR:4000:pi-runner"; do
  var=${pair%%:*}; rest=${pair#*:}; port=${rest%%:*}; name=${rest#*:}
  val=$(env_get "$var")
  if [ -z "$val" ]; then
    echo "    $var 未设置（用代码默认值）"
    continue
  fi
  host=${val%%:*}
  if [ "$host" = "0.0.0.0" ] || [ "$host" = "::" ]; then
    echo "    ✓ $var=$val（容器可达）"
  else
    echo "    ✗ $var=$val 只绑 $host，容器访问不到（nginx 会 502）"
    echo "      修复: $var=0.0.0.0:$port"
    fail=1
  fi
done
echo

# ---------- 5. 关键安全行为的在线实测 ----------
echo "[5] 关键安全行为在线验证"
# 5a. XFF 伪造不能绕过锁定
codes=""
for i in 1 2 3 4 5 6; do
  c=$(curl -s -o /dev/null -w "%{http_code}" -m 8 \
    -H "X-Forwarded-For: 10.6.6.$i" -H "X-Pi-Admin-Key: wrong-freshness-$i" \
    "$BASE/pi/admin/fresh$i/y" 2>/dev/null)
  codes="$codes $c"
done
if echo "$codes" | grep -q 429; then
  echo "    ✓ XFF 伪造仍触发锁定（防爆破有效）"
else
  echo "    ✗ 伪造 XFF 6 次未触发 429：$codes"
  echo "      高危：X-Forwarded-For 伪造可绕过 IP 锁定，检查 pi-runner 是否跑新代码"
  fail=1
fi

# 5b. /pi/ 不应带 X-Frame-Options
hdr=$(curl -s -D - -o /dev/null -m 8 "$BASE/pi/health" 2>/dev/null | grep -ci '^x-frame-options')
if [ "$hdr" -eq 0 ]; then
  echo "    ✓ /pi/ 不带 X-Frame-Options（pi-runner 自己掌控 frame 策略）"
else
  echo "    ✗ /pi/ 仍带 X-Frame-Options：nginx 在覆盖 pi-runner 的 CSP"
  fail=1
fi

# 5c. 旧占位密钥必须失效
old=$(curl -s -o /dev/null -w "%{http_code}" -m 8 \
  -H "Authorization: Bearer change-me-git-gateway-admin-token" "$BASE/${GIT_OWNER_VAL}/admin/prompt" 2>/dev/null)
if [ "$old" = "401" ] || [ "$old" = "403" ]; then
  echo "    ✓ 旧占位 token 已失效（HTTP $old）"
else
  echo "    ✗ 旧占位 token 仍可用（HTTP $old）—— 密钥轮换未生效"
  fail=1
fi

# 5d. /fn/health 与 /fn/catalog 在线可达性
#     /fn/catalog 自 pi-runner v1.4.0 起属于「执行面」，fail-closed：没有
#     PI_FN_EXEC_KEY 时是 403（不是"未配置就公开"），所以空密钥要单独提示一句，
#     免得把"没配密钥"误读成"服务挂了"。
auth_hdr=()
if [ -n "${FN_EXEC_KEY_VAL}" ]; then
  auth_hdr=(-H "Authorization: Bearer ${FN_EXEC_KEY_VAL}")
else
  echo "    ! PI_FN_EXEC_KEY 为空，/fn/catalog 预期为 403（执行面 fail-closed）"
fi
fn_health_code=$(curl -s -o /dev/null -w "%{http_code}" -m 8 "$BASE/fn/health" 2>/dev/null)
cat_code=$(curl -s -o /dev/null -w "%{http_code}" -m 8 "${auth_hdr[@]}" "$BASE/fn/catalog" 2>/dev/null)
if [ "$fn_health_code" = "200" ] && [ "$cat_code" = "200" ]; then
  echo "    ✓ /fn/health 与 /fn/catalog 可达（HTTP 200）"
else
  echo "    ✗ /fn/health=${fn_health_code}, /fn/catalog=${cat_code}"
  fail=1
fi
echo

if [ "$fail" -ne 0 ]; then
  echo "✗ 有服务在跑旧代码/旧配置，修复后再继续。"
  exit 1
fi
echo "✓ 运行态与代码一致。"
