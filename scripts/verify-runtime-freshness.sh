#!/usr/bin/env bash
#
# scripts/verify-runtime-freshness.sh — 检查运行中的服务是否真的是「当前代码」。
#
# 为什么需要这个：
#   本项目已经两次踩到「代码改了、也提交了、CI 也绿了，但运行环境没更新」：
#
#   1. pages.yml 写了 _site/ staging，但 build_type=legacy 让它从未执行
#      → 整个仓库根目录被当静态站点发布
#   2. nginx 的 /pi/ 头修复提交了，但镜像没重建
#      → 线上 /pi/health 一直带着不该有的 X-Frame-Options（晚了 28 小时）
#
#   更严重的一次是宿主机服务：pi-runner 跑着修复前的旧进程，
#   实测伪造 X-Forwarded-For 10 次全部 401、0 次锁定 —— 高危漏洞
#   在线上真实可利用，而代码里"已修复"。
#
#   代码改动的完成态不是「git push」，是「运行中的进程用上了它」。
#   本脚本把这个检查自动化。
#
# 用法：
#   ./scripts/verify-runtime-freshness.sh
# 退出码：0 = 全部新鲜；1 = 有服务在跑旧代码
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

fail=0

echo "=== 运行态新鲜度检查 ==="
echo

# ---------- 1. 容器镜像 vs 仓库代码 ----------
echo "[1] 容器镜像"
# 判据用**内容比对**而不是时间戳。
# 时间戳判据会产生假阳性：git commit 时间晚于文件真实修改时间，
# 且 Docker 会复用未变的层（镜像 Created 时间不更新）。只有内容才是真相。
if docker inspect atlas-workshop >/dev/null 2>&1; then
  echo "    镜像构建: $(docker image inspect atlas-workshop:latest --format '{{.Created}}' 2>/dev/null)"
  # 逐个比对「会被 COPY 进镜像」的构建输入
  stale=0
  while IFS='|' read -r local dest; do
    [ -f "$local" ] || continue
    img_content=$(docker exec atlas-workshop cat "$dest" 2>/dev/null)
    local_content=$(cat "$local")
    if [ "$img_content" != "$local_content" ]; then
      echo "    ✗ $local 与镜像内 $dest 不一致（镜像未含最新内容）"
      stale=1
    fi
  done <<'PAIRS'
config/nginx.conf|/etc/nginx/nginx.conf
scripts/launcher.js|/usr/local/bin/launcher.js
scripts/entrypoint.sh|/usr/local/bin/entrypoint.sh
PAIRS
  if [ "$stale" -eq 0 ]; then
    echo "    ✓ 镜像内的构建输入与本地文件内容一致"
  else
    echo "      修复: docker compose -f docker-compose.yml build --no-cache && up -d"
    fail=1
  fi
else
  echo "    ! 容器 atlas-workshop 不存在"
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
  local cmd
  cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | cut -c1-50)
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
check_proc elyfn 3000 ../elyfn
check_proc pi-runner 4000 ../pi-runner
echo

# ---------- 2b. 持久化管理方式 ----------
echo "[2b] 持久化管理"
# 服务若是手工 nohup/setsid 起的，机器重启就没了 —— 比「跑旧代码」更严重：
# 直接变成服务不存在，整个栈 degraded 且没人知道为什么。
for unit in atlas-host-elyfn atlas-host-pi-runner atlas-stack-compose atlas-stack-health.timer; do
  # 用 `systemctl cat` 判断单元是否存在：它不受管道/pipefail 影响，
  # 且对 mask 的单元也返回非 0，语义更准确。
  # 注意：列表里的项可能自带后缀（如 xxx.timer），不能无条件拼 .service。
  case "$unit" in
    *.*) unit_name="$unit" ;;
    *)   unit_name="${unit}.service" ;;
  esac
  if systemctl cat "$unit_name" >/dev/null 2>&1; then
    act=$(systemctl is-active "$unit_name" 2>/dev/null)
    en=$(systemctl is-enabled "$unit_name" 2>/dev/null)
    if [ "$act" = "active" ] && [ "$en" = "enabled" ]; then
      case "$unit_name" in
        *.timer) echo "    ✓ $unit_name: active + enabled（周期触发）" ;;
        *)       echo "    ✓ $unit_name: active + enabled（开机自启，崩溃自动重启）" ;;
      esac
    else
      echo "    ✗ $unit_name: active=$act enabled=$en"
      echo "      修复: sudo systemctl enable --now $unit_name"
      fail=1
    fi
  else
    echo "    ✗ $unit 未安装（服务可能是手工启动的，重启后会消失）"
    echo "      修复: sudo cp deploy/systemd/*.service /etc/systemd/system/ && \\"
    echo "            sudo systemctl daemon-reload && \\"
    echo "            sudo systemctl enable --now atlas-stack.target"
    fail=1
  fi
done

# timer 必须 enabled：它是容器意外消失后的唯一兜底。
# compose 单元是 oneshot + RemainAfterExit=yes，执行完保持 active，
# 对 active 的 unit 执行 systemctl start 是 no-op —— 容器被删后
# "start atlas-stack.target" 不会重建它（实测确认）。
if systemctl cat atlas-stack-health.timer >/dev/null 2>&1; then
  ten=$(systemctl is-enabled atlas-stack-health.timer 2>/dev/null)
  tack=$(systemctl is-active atlas-stack-health.timer 2>/dev/null)
  if [ "$ten" = "enabled" ] && [ "$tack" = "active" ]; then
    echo "    ✓ atlas-stack-health.timer: active + enabled（容器意外消失后 2 分钟内自愈）"
  else
    echo "    ✗ atlas-stack-health.timer: active=$tack enabled=$ten"
    echo "      修复: sudo systemctl enable --now atlas-stack-health.timer"
    fail=1
  fi
else
  echo "    ✗ atlas-stack-health.timer 未安装（容器消失后无人恢复）"
  fail=1
fi

# atlas-stack.target 的 Wants 必须包含容器单元。
# 曾经的 bug：target 只 Wants 两个宿主服务，且注释里写着「容器不纳入本 target」，
# 结果 `systemctl start atlas-stack.target` 只起了宿主服务，容器仍是 exited ——
# 「启动整套」并没有真的起整套。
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
echo "[2c] healthcheck 覆盖度"
# 只看容器有没有 healthcheck 不够 —— 要看它检查了**哪些**端点。
# 本项目踩过：健康检查只 curl /api/health，而 elyfn / pi-runner 跑在宿主机上，
# 它们挂掉时 atlas 自己照样 200 → 容器显示 healthy，但 /catalog 与 /pi/health
# 已经 502。监控说没事，功能全废。
if docker inspect atlas-workshop >/dev/null 2>&1; then
  test_cmd=$(docker inspect atlas-workshop --format '{{json .Config.Healthcheck.Test}}' 2>/dev/null)
  missing=""
  for ep in /api/health /catalog /pi/health; do
    case "$test_cmd" in
      *"$ep"*) ;;
      *) missing="$missing $ep" ;;
    esac
  done
  if [ -z "$missing" ]; then
    echo "    ✓ healthcheck 覆盖 /api/health + /catalog + /pi/health"
  else
    echo "    ✗ healthcheck 未覆盖:$missing"
    echo "      后果：这些上游挂掉时容器仍显示 healthy（假绿）"
    echo "      修复: 在 docker-compose.yml 的 healthcheck.test 里补上这些端点"
    fail=1
  fi

  # start_period 必须够长，否则开机时宿主服务未就绪就被判 unhealthy。
  # Docker 会把 90s 规范化成 "1m30s"，所以不能只剥掉末尾的 s 当秒数。
  sp=$(docker inspect atlas-workshop --format '{{.Config.Healthcheck.StartPeriod}}' 2>/dev/null)
  secs=$(node -e '
    const raw = process.argv[1] || "";
    // 解析 Go duration: 支持 30s / 1m30s / 1h2m3s / 500ms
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
  if [ "${secs:-0}" -ge 60 ] 2>/dev/null; then
    echo "    ✓ start_period=${sp}（约 ${secs}s，够覆盖宿主服务启动）"
  else
    echo "    ✗ start_period=${sp}（约 ${secs:-0}s）偏短，开机时可能在宿主服务就绪前就判 unhealthy"
    fail=1
  fi
else
  echo "    ! 容器不存在，跳过"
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
    echo "      这些是公开已知口令，任何能访问端口的人都能冒充管理员"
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
# 容器走 host.docker.internal → Docker 网关 IP（如 172.17.0.1）
for pair in "ELYFN_ADDR:3000:elyfn" "PI_RUNNER_ADDR:4000:pi-runner"; do
  var=${pair%%:*}; rest=${pair#*:}; port=${rest%%:*}; name=${rest#*:}
  val=$(grep -E "^${var}=" .env 2>/dev/null | cut -d= -f2-)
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
BASE=http://127.0.0.1:8099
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
  -H "Authorization: Bearer change-me-git-gateway-admin-token" "$BASE/admin/prompt" 2>/dev/null)
if [ "$old" = "401" ] || [ "$old" = "403" ]; then
  echo "    ✓ 旧占位 token 已失效（HTTP $old）"
else
  echo "    ✗ 旧占位 token 仍可用（HTTP $old）—— 密钥轮换未生效"
  fail=1
fi
echo

if [ "$fail" -ne 0 ]; then
  echo "✗ 有服务在跑旧代码/旧配置，修复后再继续。"
  exit 1
fi
echo "✓ 运行态与代码一致。"
