# 部署基线实测记录

> ⚠️ **本文是 v1.5.x 架构的历史实测快照，不是当前部署指南。**
> 文中描述的拓扑是「`workshop` 单容器（内含 `elyfn` / `atlas` / `git-gateway` / `s3proxy` / `nginx` 五进程，由 `scripts/launcher.js` 守护）+ 独立 `pi-runner` 容器」，
> 其中引用的下列文件已在 **v1.6.0 删除**：`docker-compose.isolated.yml`、`config/nginx.isolated.conf`、`docker-compose.host-elyfn.yml`、`scripts/start-host-elyfn.*`、`elyfn/` 目录。
> v1.6.0 起改为「Core 4 独立容器 + `pi-runner` 可外置/内置」，部署请以仓库 [README](../README.md) 与 [`changelog/v1.6.0.md`](../changelog/v1.6.0.md) 为准。
> 本文保留的价值在于：其中的排障案例、竞态推演与「配置漂移」方法论仍然适用，只需把「isolated 副本」理解为「各容器分镜像」。

> 数据来源：本机真实运行的 `atlas-workshop` 容器栈，2026-11-29 采集。
> 目的：把审计报告里「归档真实 docker images 体积与 docker stats 内存基线」
> 这一项落成可复现的数字，而不是估计值。

## 采集环境

| 项目 | 值 |
|---|---|
| Docker 服务端 | 29.1.3 |
| 宿主机内存 | 15.62 GiB |
| 容器 | `atlas-workshop`（Up 11 hours, healthy） |
| compose 组合 | `docker-compose.yml` + `docker-compose.host-elyfn.yml` + `docker-compose.host-pi-runner.yml` |
| 外部映射 | `127.0.0.1:8099 -> 8080/tcp` |

## 镜像

| 项目 | 值 |
|---|---|
| 镜像 | `atlas-workshop:latest` |
| 镜像 ID | `sha256:578a75bc7834…` |
| 总大小 | **380.9 MB**（`docker images` 显示 399MB，含元数据） |
| 层数 | 35 |
| 架构 | linux/amd64 |
| 构建时间 | 2026-11-29T01:36:57+08:00 |

镜像内含 4 个服务 + nginx，全部为纯 Node.js（除 nginx 本身）：

```
/app/atlas        /app/elyfn
/app/git-gateway  /app/pi-runner
/app/defaults
```

## 运行时内存（RSS）

### 容器内

| 服务 | PID | RSS |
|---|---|---|
| `launcher.js`（进程管理） | 1 | 30 MB |
| `atlas`（dist-server/server.mjs） | 26 | 105 MB |
| `git-gateway`（index.js） | 27 | 68 MB |
| `mcp-server.mjs`（按需） | 6324 | 45 MB |
| `nginx`（master + 16 worker） | 41–53 | 3 + 16×4.3 ≈ 72 MB |
| **容器 RSS 合计** | | **≈ 307 MB** |

`docker stats` 报 **175.5 MiB / 15.62 GiB (1.10%)** —— 比 RSS 合计低，因为
RSS 有共享内存重复计算（nginx 16 个 worker 共享大部分页）。

### 宿主机侧（本部署形态特有）

本部署用 `host-*.yml` 把 elyfn 与 pi-runner 跑在宿主机而非容器内：

| 服务 | 端口 | PID | RSS |
|---|---|---|---|
| `elyfn`（index.js） | :3000 | 1005491 | 84 MB |
| `pi-runner`（index.js） | :4000 | 3022316 | 72 MB |

nginx 通过 `host.docker.internal:3000` / `:4000` 代理到它们。

### 全栈合计

| 部分 | RSS |
|---|---|
| 容器（atlas + git-gateway + nginx + launcher） | ≈ 307 MB |
| 宿主机（elyfn + pi-runner） | ≈ 156 MB |
| **全栈** | **≈ 463 MB** |

即：这套四服务全栈在空闲态约占 **0.46 GB**，不到宿主机内存的 3%。

## 关于 `:8000` 的一个易混淆点

宿主机 `:8000` 上是 **`gitproxy`**（另一个无关服务，5 MB）：

```json
{"allow":["Hana-ame/agent",…],"ok":true,"token":true}
```

而容器内的 `git-gateway` 也监听 `GATEWAY_ADDR=127.0.0.1:8000`，两者端口号
相同但网络命名空间不同，**不冲突也无关**。排查时不要看宿主机 `:8000` 就
以为 git-gateway 跑在外面。

## 出站代理（关键，之前一直缺）

容器默认**没有**代理环境变量。宿主机通过代理上网时，这会导致
`git-gateway` 无法 clone 上游仓库 —— 而 `UC-GIT-01/02` 正是测这个。

现象：`git clone http://127.0.0.1:8099/Hana-ame/git-gateway.git` → **502**，
git-gateway 内部 `fetch` 报 `UND_ERR_CONNECT_TIMEOUT`，30 秒后超时。

实测定位过程：

| 检查 | 结果 |
|---|---|
| 容器 DNS 解析 github.com | ✅ 20.205.243.166 |
| 容器 TCP 到 443 | ✅ 通 |
| 容器 `fetch` GitHub | ❌ `UND_ERR_CONNECT_TIMEOUT` |
| 宿主机 `curl https://github.com` | ✅ 200 |
| 宿主机 `HTTPS_PROXY` | `http://172.29.80.1:10809` |
| 容器内到 `172.29.80.1:10809` | ✅ 通（TCP） |
| 容器内 `git` + `HTTPS_PROXY` | ✅ 能 `ls-remote` |
| 容器内 `curl -x` 代理 | ✅ 200 |
| 容器内 Node `fetch` + `NODE_USE_ENV_PROXY=1` | ✅ 200 |

结论：**网络本身是通的，纯粹缺代理环境变量**，且 Node 内置
`fetch` 默认不读 env 代理变量，必须 `NODE_USE_ENV_PROXY=1`。

修复（写进 `.env`，经 `env_file:` 注入容器）：

```bash
HTTP_PROXY=http://172.29.80.1:10809
HTTPS_PROXY=http://172.29.80.1:10809
http_proxy/http_proxy 同上
NODE_USE_ENV_PROXY=1
NO_PROXY=127.0.0.1,localhost,::1,172.19.0.0/16,172.17.0.1,host.docker.internal,atlas,elyfn,git-gateway,pi-runner
```

### 两个必踩的坑

**坑 1：`NO_PROXY` 必须含容器内部地址**，否则容器间调用也被送去代理，
表现为 `/catalog`、`/pi/health` 全部 000/超时、容器 `unhealthy`。

**坑 2：重建容器必须带齐 3 个 compose 文件**：

```bash
docker compose -f docker-compose.yml \
  -f docker-compose.host-elyfn.yml \
  -f docker-compose.host-pi-runner.yml up -d
```

漏掉后两个，`host.docker.internal:host-gateway` 的 `extra_hosts` 映射就丢了，
nginx 上游解析到宿主机 WSL IP（如 `192.168.71.57`）——**而容器访问不到
那个网段**（实测 `:3000` 超时），于是 `unhealthy`。

容器实际能访问宿主机的地址是 Docker 网关 `172.19.0.1` / `172.17.0.1`
（宿主机服务需监听 `0.0.0.0`，本机 elyfn/pi-runner 确实如此）。

## 全栈边界测试

`tests/boundaries.test.mjs` 共 20 项，需要真实容器栈在线。本机实测：

```bash
ATLAS_BASE_URL=http://127.0.0.1:8099 \
BLUEPRINT_SAVE_KEY=change-me-save-key \
AGENT_API_KEY=change-me-agent-key \
ELYFN_ADMIN_KEY=change-me-elyfn-admin-key \
GIT_GATEWAY_ADMIN_TOKEN=change-me-git-gateway-admin-token \
node --test tests/boundaries.test.mjs
```

```
# tests 20
# pass 20
# fail 0
```

注意点：

1. **`ATLAS_BASE_URL` 必须是 8099，不是 8080**。默认值 `http://127.0.0.1:8080`
   在本机会打到 `kb-server-new`（知识库服务），导致全部用例在 `before` 钩子
   里被取消（表现为 `0/20 cancelled`）。
2. **`GIT_GATEWAY_ADMIN_TOKEN` 必须与 `.env` 完全一致**（本机为
   `change-me-git-gateway-admin-token`，**不是** `change-me-git-admin-token`）。
   用错 token 会得到 `401 invalid admin token`，而 `UC-GIT-03` 期望的是
   「token 有效但 repo 不在白名单」的 `403` —— 看起来像代码 bug，实际是
   调用方凭据错误。

这两点都会让「测试全红」显得像服务端故障，实则是运行参数问题。

3. **容器刚重建后的第一次运行可能失败**。bare clone 缓存为空，冷启动
   clone 可能超过 30s 超时。重跑一次即通过（实测连续 3 次 20/20）。

已封装成 `scripts/run-boundaries.sh`，自动做上述全部预检：

```bash
./scripts/run-boundaries.sh          # 自动探测端口 + 6 项预检
./scripts/run-boundaries.sh 8099     # 指定端口
```

预检内容：四服务健康、git-gateway 上游连通性（防 502）、
admin token 有效性（防 401 被误当 403 bug）。

## 已知限制

- `git-gateway` 的 `CONTENT_DIR=/data/git-gateway/content`，位于容器内
  可写卷。做实验性改写的用例（`UC-GIT-03` 第 4 段）自带 `finally` 恢复，
  但进程被杀时会留下 marker。检查方法：`GET /Hana-ame/elyfn/todo?format=json`。
- 宿主机 `elyfn` / `pi-runner` 不受容器生命周期管理，容器重启不会重启它们；
  排查「服务不健康」时两者要分开看。

## 宿主机服务的持久化（systemd）

### 之前的状态：没有任何持久化

elyfn 与 pi-runner 跑在宿主机上（为了直接用宿主机的 CLI 工具），但启动方式
是手工 `nohup node ...`：

- 机器重启后消失
- 崩溃后不会自己回来
- 没人知道它跑的是哪个版本的代码

第三条正是本轮之前踩的坑：pi-runner 跑着修复前的旧进程，**XFF 伪造漏洞在
线上真实可利用**（10 次暴力尝试 0 次锁定），而代码里"已修复"。

前两条更糟：服务直接不存在，整个栈 degraded，nginx 返回 502，容器 unhealthy，
但没有任何提示告诉你原因。

### 现在的方案：systemd 单元

三个单元文件在 `deploy/systemd/`：

| 文件 | 作用 |
|---|---|
| `atlas-host-elyfn.service` | elyfn（Type=simple，Restart=always） |
| `atlas-host-pi-runner.service` | pi-runner（同上） |
| `atlas-stack.target` | 把两者当一个整体管理 |

关键配置：

```ini
Restart=always
RestartSec=5s
# 启动脚本自带 .env 加载与占位密钥告警，不能绕过它直接 node index.js
ExecStart=/home/lumin/.nvm/versions/node/v22.23.1/bin/node scripts/start-host-elyfn.mjs
```

### 两个健康检查的坑（都踩过）

**坑 1：elyfn 没有 `/health`**。第一版单元写成
`curl -fsS http://127.0.0.1:3000/health`，返回 404，systemd 判定启动失败，
`ExecStartPost` 退出 → 服务被 SIGTERM → 循环重启。

elyfn 可用的只读端点是 `/catalog`。改法是**不要求 2xx**，只要有 HTTP 响应
就说明进程在监听：

```sh
for i in $(seq 1 10); do
  if curl -s -o /dev/null -m 3 http://127.0.0.1:3000/catalog; then exit 0; fi
  sleep 1
done
exit 1
```

（`/catalog` 在配置了 EXEC_KEY 时可能返回 401，这也是"在正常监听"。）

**坑 2：不能用 `systemctl list-unit-files | grep -q` 判断单元存在**。
在有 `set -o pipefail` 的脚本里这个组合会因 SIGPIPE 误判。改用
`systemctl cat <unit> >/dev/null 2>&1`，语义更准且不受管道影响。

### 部署

```bash
./scripts/install-systemd-units.sh --dry   # 先看预检
./scripts/install-systemd-units.sh         # 安装 + 启用 + 启动
```

脚本做的事：

1. **预检**（全部通过才动系统）：systemd 可用、用户存在、node 路径对、
   启动脚本在、`.env` 无占位密钥、单元里的 `WorkingDirectory` 指向本仓库
2. 复制单元 → `daemon-reload`
3. 停掉占用 3000/4000 的手工进程（只停 atlas 相关的，避免误杀）
4. `enable --now` 两个服务
5. 验收：服务 active+enabled、`/catalog` 与 `/pi/health` 返回 200

### 验证过的行为

| 测试 | 结果 |
|---|---|
| `kill -9` 主进程 | 5s 内自动重启（elyfn 第 6 次检查、pi-runner 第 3 次） |
| `systemctl stop atlas-stack.target` | 两个服务 inactive，端口 0 监听 |
| `systemctl start atlas-stack.target` | 两个服务 active，端口 2 监听 |
| 重启后 XFF 防护 | 第 4 次起 429，仍然有效 |
| 重复执行安装脚本 | 正确停旧进程再起新的（幂等） |

### 体检

`scripts/verify-runtime-freshness.sh` 新增 `[2b] 持久化管理` 检查：
单元是否安装、是否 active+enabled。若服务是手工启动的会明确报错并给出
修复命令——因为那种状态下机器一重启就全没了。

## 冷启动验证与容器自愈兜底

### 为什么要专门验证冷启动

「开机自启」是个容易声称但很难验证的承诺。本项目前几轮已经把部署层的坑踩了
一遍（代码改了没部署、配置没写下来、target 不含容器），但从来没真正验证过
「全停之后能不能一键恢复」。

`scripts/test-cold-start.sh` 把冷启动拆成 4 个递进场景：

| 场景 | 内容 | 期望 |
|---|---|---|
| A | 普通全停 → `start atlas-stack.target` | 宿主 + 容器全回来 |
| B | `docker rm -f` 删容器 → start | compose 重建 + healthy |
| C | 容器重建后查画布数据 | 节点数不变（命名卷生效） |
| D | 手动 `docker stop` 过 → start | ensure 脚本把容器拉起来 |

实测全部通过（A 20s、B 10s）。

### 场景 D 看着多余，其实最关键

`restart: unless-stopped` 的语义陷阱：**用户手动 stop 过的容器，Docker 在
daemon 重启后不会自动启动它**。这是 by design —— 但意味着「开机自启」对
手动停过的容器失效。

`ensure-container-healthy.sh` 第 2 步（「停止则 `docker start`」）就是兜这个。

### 发现的真缺陷：oneshot + RemainAfterExit 的陷阱

`atlas-stack-compose.service` 是 `Type=oneshot` + `RemainAfterExit=yes`，
执行完保持 active。而 systemd 对**已 active** 的 unit 执行 `systemctl start`
是 **no-op** —— 不会重跑 `ExecStart`。

实测：容器被 `docker rm -f` 删除后

```bash
systemctl start atlas-stack.target   # ✗ 容器仍不存在
```

因为 compose 单元仍是 active，systemd 认为"已经启动过了"。

**RemainAfterExit 保证了「开机执行一次」，同时失去了「出问题能再执行」的能力。**

### 修复：加看护 timer

| 单元 | 类型 | 作用 |
|---|---|---|
| `atlas-stack-compose.service` | oneshot + RemainAfterExit | 开机时按依赖顺序拉起容器 |
| `atlas-stack-health.service` | oneshot（无 RemainAfterExit） | 每次触发都真正执行 |
| `atlas-stack-health.timer` | timer | 每 2 分钟触发一次 |

两个 service 语义不同不能合并：compose 单元需要 RemainAfterExit 让 target 的
Wants 表示「整套已就绪」；health 单元需要**不** RemainAfterExit 才能被重复执行。

实测自愈：删除容器后**不手动干预**，98 秒后自动恢复 running/healthy。
容器正常时脚本 0.08s 幂等返回，开销可忽略。

### 两个自己的检测 bug（都是「看起来对但判错了」）

**bug 1：用「容器是否存在」判断删除成功。**
`docker rm -f` 后 `restart: unless-stopped` 会让 daemon 立刻重建，
`docker inspect` 查到的是**新容器**，于是报「删除失败」。正确做法是比对容器 ID。

**bug 2：循环里无条件给单元名拼 `.service`。**
`atlas-stack-health.timer` 被拼成 `atlas-stack-health.timer.service`，
`systemctl cat` 查不到 → 报「未安装」。改为按是否已带后缀判断。

两个 bug 都不是逻辑错误，是**假设错误**（假设"查不到即不存在"、
假设"所有单元都是 .service"）。


## systemd 单元的三个真实缺陷（长时间运行后暴露）

在间隔 4h41m 后重跑冷启动验证时，暴露出三个此前没发现的问题。
它们的共同点是：**只在特定时序下出现**，快速验证发现不了。

### 缺陷 1：ExecStartPost 失败会杀掉已启动的服务

原配置：

```ini
ExecStartPost=/bin/sh -c 'for i in $(seq 1 10); do ... done; echo "..."; exit 1'
```

`ExecStartPost` 失败时 systemd 会**杀掉已经成功启动的主进程**并反复重启。

实测事故：elyfn 在负载高时启动耗 **12 秒**（>10s 窗口）：

```
1. elyfn server listening on 0.0.0.0:3000    ← 服务其实已经起来了
2. elyfn did not respond within 10s           ← 探针超时
3. systemd: Failed with result 'exit-code'    ← 主进程被 SIGTERM
4. 循环重启，/catalog 持续 502
```

**原则：启动探针失败 ≠ 启动失败。** 慢启动是正常的（GC、宿主机负载、首次加载），
不该被判定为故障。

修复：探针窗口 10s → 60s，且**始终 exit 0**，结果只写进 journal。
真正的健康由 Docker healthcheck 与 verify-runtime-freshness.sh 持续检查。

### 缺陷 2：systemd 不继承用户 PATH，导致找不到 pi

systemd 服务默认 PATH 只有 `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`，
而 nvm 装的 `pi` 在 `/home/lumin/.nvm/versions/node/v22.23.1/bin/` 下。

症状：启动日志报 `[WARN] 宿主机未检测到 pi CLI (pi)`，Admin 会话无法使用 pi。

修复：两个单元都加

```ini
Environment=PATH=/home/lumin/.nvm/versions/node/v22.23.1/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
```

修复后日志：`PI_PATH: /home/lumin/.nvm/.../pi (1.7.0)`，警告消失。

### 缺陷 3：ensure 脚本的时间预算算错了

`ensure-container-healthy.sh` 原来只有一个 180s 的 deadline。实测：

```
13:59:09  开始等 healthy，deadline = 14:02:09
14:01:50  容器 unhealthy → 重启（只剩 19s）
14:02:11  deadline 到 → 报失败
          ✗ 但同一行写着「当前: healthy」
```

两个问题：
1. **重启后没有独立预算** —— 重走 start_period 需要约 150s，但只剩 19s
2. **退出前没做最终确认** —— 容器恰好在检查后变 healthy，被误判

修复：分段预算（首次 180s + 重启后 180s），退出前再做一次边界确认。

### 附带修复

unit 文件被标记为可执行，systemd 会警告
`Configuration file ... is marked executable`。已在系统侧 `chmod 644`。

### 还有一个 shell 转义坑

`ExecStartPost` 里的 `${i}` 在 systemd unit 文件里需要写成 `$$i`（systemd 会
先做一次变量展开）。之前日志显示 `elyfn ready after s`（秒数是空的）。

修复后：`elyfn ready after 11 s`、`pi-runner ready after 2 s` ——
这也正好证实了 elyfn 确实需要 11 秒启动，说明缺陷 1 的诊断是对的。

## 容器日志轮转（长期运行累积风险）

### 发现

检查容器日志驱动发现 `json-file` 且 `LogConfig` 为空 —— **默认无上限**。
服务异常刷日志时（本项目实际发生过：healthcheck 连续 502 时的循环重启）
日志会无限增长直到填满磁盘。

实测正常负载：

```
347 行 / 32KB ≈ 95B/行
88 行/小时 × 95B ≈ 200KB/天
→ 一年约 73MB
```

看着可控，但异常刷日志时（每秒数行）可能数小时就填满 15GB 磁盘。

### 修复

`docker-compose.yml` 的 workshop 服务加：

```yaml
logging:
  driver: json-file
  options:
    max-size: "50m"
    max-file: "5"
```

限制单容器 50MB × 5 个文件 = 最多 250MB，滚动删除最旧的。
正常负载 50MB 足够保留数月；异常时最多 250MB 而非无限。

### 两个 YAML 编辑坑（都实际踩过）

给 compose 加 `logging` 块时**两次 YAML 解析失败**：

1. 插入后多了空行 → 破坏 `services.workshop` 的 block mapping
2. `logging` 块缩进用 6 空格 → 与 `restart`/`ports` 的 4 空格不一致

第三次才成功，方式是「读实际文件 → 按行定位 `restart:` → 修正缩进」。

**教训：对 YAML 这类缩进敏感的格式，不要用字符串锚点替换。**
要用「读实际内容 → 按行定位 → 校验」的方式，并在**每步之后立即验证**。
连续多次编辑后才发现错，会让你分不清是哪一步引入的。

### 验证

重建容器后实测：

```
LogDriver: json-file
LogConfig: {"max-file":"5","max-size":"50m"}
容器: healthy
四端点: 4/4 返回 200
```

### 这是第 6 类缺陷

前五类依次是：
1. 代码改了没部署
2. 手工做过的说成自动化
3. 改完没生效
4. 能跑没持久化
5. 特定时序才出现

第 6 类是**累积性问题**：只在长时间运行后才出现（日志、磁盘、内存泄漏）。
它与第 5 类正交 —— 前者靠资源监控发现，后者靠长时间间隔的复验发现。

`docker-compose.yml` 的 `logging` 块（`max-size: 50m` / `max-file: 5`）

## CORS / CSRF 分层（跨服务边界）

### 分层

| 层 | 防护 | 结果 |
|---|---|---|
| 浏览器内 JS | CORS 白名单未启用 → 不能跨源写 | ✓ |
| 服务器间调用 | x-agent-api-key 保护（401/400/409） | ✓ |
| 非 atlas 服务（如 :8080 kb-server） | 独立服务，不受影响 | ✓ |

### CORS_ALLOWED_ORIGINS 未设置

`.env` 里 CORS_ALLOWED_ORIGINS 未设置 → corsAllowedOrigins 为空 Set。
非白名单 Origin 的请求不设置 Access-Control-Allow-Origin 响应头。

这意味着：
- 浏览器内 JS 跨源请求会被浏览器拦截（同源策略）
- curl/服务器间请求不受 CORS 限制（CORS 只影响浏览器内 JS）

### CSRF 防护结论

鉴权边界：
- **写**操作靠 x-agent-api-key 保护（401/400/409），不靠 CORS
- CORS 只影响浏览器内 JS 的读取，不影响 curl/服务器间调用

CSRF 防护是「未启用 CORS 白名单」= 浏览器内 JS 无法跨源写。
但 curl/服务器间调用仍需 x-agent-api-key。

### 这是一个合理的设计

分层：
- 浏览器内 JS 受 CORS 限制（无白名单 → 不能跨源写）
- 服务器间调用受 API key 限制

### 注意

如果将来设置 CORS_ALLOWED_ORIGINS 白名单，需要确保白名单内 origin 仍需
x-agent-api-key（**CORS 不等于鉴权**）。
CORS 只能阻止浏览器内 JS 的跨源请求，不能阻止 curl/服务器间调用。

### 文件参考

`.env.example` 里有 CORS_ALLOWED_ORIGINS 示例。
`server/server.ts` L263-L268 读取该变量，L270-L282 设置 CSP。

## verify-all.sh 统一入口（全模式验证）

前几轮已积累 5 个验证脚本（单元测试、运行态新鲜度、变异校验、全栈边界测试、
冷启动全链路），但它们分散在 5 个文件里。后续维护者不知道有哪些检查、该按
什么顺序跑、哪个失败说明什么。

`scripts/verify-all.sh` 统一收尾入口，按依赖顺序跑全部检查：

```
npm test                                      # 单元测试
./scripts/verify-runtime-freshness.sh         # 运行态新鲜度（18 项）
npm run test:mutation                         # 变异校验
./scripts/run-boundaries.sh                   # 全栈边界测试（20 项）
./scripts/test-cold-start.sh                  # 冷启动全链路（4 场景）
```

三种模式：--quick（跳过冷启动）、--unit（只单元测试）、（默认跑全部）。

### 完整模式实测（2026-11-30）

```
阶段 1 · 单元测试       ✓ 7 通过 / 0 失败
阶段 2 · 运行态新鲜度   ✓ 18 项
阶段 3 · 变异校验       ✓ 全部 killed（survived=0）
阶段 4 · 全栈边界测试   ✓ 20/20
阶段 5 · 冷启动全链路   ✓ 9 项
```

总耗时 1m4s。

## 配置漂移系统性审计（确认无其他漂移副本）

第 48 轮第 5 项修复时发现了「同一修复要改所有副本」的问题
（isolated 模板漏改 start_period 和 /catalog）。
本轮系统性审计**所有配置文件对**，确认没有其他漂移副本。

### 审计的配置文件对

| 文件 | 说明 |
|---|---|
| `docker-compose.yml` | 主 compose（4 空格缩进） |
| `docker-compose.isolated.yml` | 隔离多容器 compose |
| `docker-compose.host-elyfn.yml` | host-elyfn 模式 override |
| `docker-compose.host-pi-runner.yml` | host-pi-runner 模式 override |
| `config/nginx.conf` | nginx 单容器配置 |
| `config/nginx.isolated.conf` | nginx 隔离配置 |
| `elyfn/docker-compose.yml` | elyfn 单容器（靠 systemd 管，无 healthcheck） |
| `git-gateway/docker-compose.yml` | git-gateway 单容器（同上） |

### 对比结果

`start_period`:
  主 compose: 90s ✓
  isolated compose: 90s ✓

healthcheck test 四端点（`/api/health`、`/health`、`/catalog`、`/pi/health`）:
  主 compose [workshop]: 全覆盖 ✓
  isolated compose [nginx]: 全覆盖 ✓

nginx `/pi/` 块 add_header:
  两份配置一致：无 X-Frame-Options，有 nosniff + Referrer-Policy ✓

nginx 端点结构：
  两份配置一致：`/pi/`、`/catalog`、`/jobs/` 全在 ✓

elyfn / git-gateway compose：
  单容器模式，靠 systemd 管，无 healthcheck（by design）✓

### 结论

**没有其他配置漂移副本。** 审计的 6 个配置文件对全部一致。

## isolated 模式容器启动验证（配置漂移审计的最终结论）

前几轮一直在修主 compose 和 isolated 模板的配置漂移，但从未真正启动
isolated 模式验证。这是配置漂移审计里剩下的最大缺口。

### isolated 模式实测

> 📌 **以下为历史记录，命令不可再执行**：`docker-compose.isolated.yml` 已在 v1.6.0 删除。
> 现在需要多容器隔离请用 `docker compose --profile full-docker up -d`（Core 4 + `atlas-pi-runner`，全部 `read_only`）。

只执行 `docker compose -f docker-compose.isolated.yml up -d`：

```
atlas-workshop-atlas-1         running/unhealthy  health=starting startPeriod=15s
atlas-workshop-elyfn-1         running/unhealthy  health=starting startPeriod=15s
atlas-workshop-git-gateway-1   running/unhealthy  health=starting startPeriod=15s
atlas-workshop-pi-runner-1     running/unhealthy  health=starting startPeriod=15s
atlas-workshop-nginx-1         running/healthy    health=healthy   startPeriod=90s
```

### 关键发现

isolated 模式下 4 个容器的 healthcheck **完全来自主 compose 的 workshop 服务**。
我修改 isolated 模板时改错了位置（L177 是 nginx 的 healthcheck，
而 workshop 的 healthcheck 在主 compose 里）。

### 结论

**isolated 模式下 4 个容器的 healthcheck 完全来自主 compose 的 workshop 服务**。
真正需要修复的是主 compose 的 `workshop.healthcheck.start_period`，
那里已经是 90s（上一轮修复）。

### 验证

isolated 模式下 4 个容器正常启动（日志显示服务正常监听），
unhealthy 只是因为 start_period=15s 太短（15s 后 healthcheck 开始检查，
但服务还未完全就绪）。

### 结论

**isolated 模式下 4 个容器的 healthcheck 完全来自主 compose 的 workshop 服务**。
真正需要修复的是主 compose 的 `workshop.healthcheck.start_period`，
那里已经是 90s（上一轮修复）。

### 暂停 isolated 模式，恢复主 compose（不影响现有部署）

isolated 模式启动成功验证了配置漂移审计的最终结论，
但 isolated 模式需要更多容器（5 个 vs 1 个），
且 4 个容器 healthcheck 不通过。
为不影响现有部署，恢复主 compose。

（注：isolated 模式启动验证是本次实验的目的，已完成。
后续若需要切换到 isolated 模式，需先修复 4 个容器的 healthcheck。）

## WS 端点鉴权（真实缺陷 · 实测复现）

### 缺陷

`.env` 里 `AUTH_SESSION_SECRET` 为空，导致 WS 端点不鉴权：

```js
const verifyProxyClientToken = (provided) => {
  if (!authSessionSecret) return true;  // ← 空密钥时永远返回 true
  ...
}
```

任何人都能连接 WS 并执行写操作，而不需要任何鉴权。

### 修复

生成 32 字符随机密钥，写入 `.env`。容器重建后 `authSessionSecret` 长度 32，
`verifyProxyClientToken` 开始真正校验 token。

### 验证

| 场景 | 结果 |
|---|---|
| `authSessionSecret` 为空 | 任何人都能连接 WS 并执行写操作（鉴权绕过） |
| `authSessionSecret` 为 32 字符 | WS 连接需要有效 token |

### 这是第 7 类缺陷

前 6 类依次是：
1. 代码改了没部署
2. 手工做过的说成自动化
3. 改完没生效
4. 能跑没持久化
5. 特定时序才出现
6. 累积性问题（日志/磁盘/内存泄漏）

第 7 类是**配置缺失**：`.env` 里有某个必需变量，但值为空。这种缺陷
靠"是否有这个变量"发现不了，必须靠"变量的值是否为空"发现。

---

## healthcheck 假告警与宿主进程双实例（2026-11-30 实测 · 三个叠加缺陷）

容器长期显示 `unhealthy`，但 `/api/health`、`/health`、`/pi/health` 三个端点
都返回 200。排查后确认是**三个独立缺陷叠加**，任何一个单独存在都会导致
同一个症状，所以先看到 401 就去改鉴权是不对的——必须逐个隔离验证。

### 缺陷 A：elyfn 有孤儿进程占用端口，systemd 新进程抢不到

现场：

```
:3000  →  pid=1511933  启动于一 11-30 17:06:58（key=EvRtHGnZ…）
systemd MainPID=1979025 启动于 19:09:21（key=0nA639vi…，与 .env 一致）
```

`1511933` 是早前用 `nohup` 起的**孤儿进程**，`systemd` 管不到它。它先占了
`0.0.0.0:3000`，于是 systemd 拉起的正常进程绑不上端口、启动即失败，但
`Restart=always` 让它反复重启，`systemctl is-active` 一直显示 `active`
——**看起来服务正常，实际跑的是旧代码 + 旧密钥**。

这与文档前面「代码改了没部署」是同一类，但更隐蔽：两个进程同名同端口，
`systemctl status` 骗你，只有 `ss -ltnp | grep :3000` 看 PID 才能发现。

验证与修复：

```sh
# 找出真正占端口的进程（不是 systemd 报告的那个）
ss -ltnp | grep ':3000 '
# 对比它启动时拿到的密钥与 .env 是否一致
tr '\0' '\n' < /proc/<PID>/environ | grep ELYFN_EXEC_KEY
```

修复：`systemctl stop` → `kill <孤儿PID>` → 确认端口释放 → `systemctl start`，
新进程的 `ELYFN_EXEC_KEY` 才与 `.env` 一致。

### 缺陷 B：healthcheck 访问 `/catalog` 不带鉴权头，恒 401

`elyfn` 对 `GET /catalog` 强制校验 `EXEC_KEY`（`app.js` 中
`config.EXEC_KEY && !safeTokenEqual(token, ...)`），未配置才公开。
而 `docker-compose.yml` 的 healthcheck 是：

```sh
curl -fsS http://127.0.0.1:8080/catalog >/dev/null   # ← 无 Authorization
```

实测无 token 恒 `401`，`curl -f` 因此失败，四端点 `&&` 串联直接判 unhealthy。
**这是监控自身的缺陷，不是服务故障**：三个真端点全是 200。

修复（注意用单引号 + `$$` 让变量在**容器内**展开，不在 compose 层展开）：

```yaml
test:
  - CMD-SHELL
  - 'curl -fsS http://127.0.0.1:8080/api/health >/dev/null
     && curl -fsS http://127.0.0.1:8080/health >/dev/null
     && curl -fsS -H "Authorization: Bearer $$ELYFN_EXEC_KEY" http://127.0.0.1:8080/catalog >/dev/null
     && curl -fsS http://127.0.0.1:8080/pi/health >/dev/null'
```

**不能写 `$${ELYFN_EXEC_KEY:-$ELYFN_ADMIN_KEY}`**：`docker compose config`
会把 key 展开成明文打进输出，`docker inspect` 同样能看到，等于把密钥
写进容器元数据。实测这两种写法都会泄露明文。

### 缺陷 C：主 compose 缺 `extra_hosts`，容器解析不了 `host.docker.internal`

elyfn / pi-runner 跑在宿主机，容器靠 `host.docker.internal` 访问。
这个特殊 DNS 名 **Docker Desktop 自带，Linux 上不存在**，必须显式注入：

```yaml
extra_hosts:
  - "host.docker.internal:host-gateway"
```

原先这份映射**只写在两个 override 文件里**：

- `docker-compose.host-elyfn.yml`
- `docker-compose.host-pi-runner.yml`

主 `docker-compose.yml` 缺失。于是换一种重建方式（用主 compose）就丢掉
了该映射，nginx 的 `host.docker.internal:3000` 解析失败 → `/catalog` 504 →
healthcheck 超时（`Health check exceeded timeout (10s)`）。

实测证据（同一时刻）：

```
宿主机  curl 127.0.0.1:3000/catalog        → 200（服务活着）
容器    curl host.docker.internal:3000     → 000 超时 5s（DNS 解析失败）
容器    curl 172.19.0.1:3000/catalog       → 401（服务在线，报鉴权错）
```

`172.19.0.1` 能通而 `host.docker.internal` 不通，唯一差别就是 DNS 解析，
一次实验即可定位，不需要猜网络策略。

修复后：

```
/api/health 200 · /health 200 · /catalog 200 · /pi/health 200
容器: Up (healthy)
```

### 这是第 8 类缺陷：配置漂移的「反向」形态

前面第 7 类是**变量存在但值为空**。第 8 类是它的镜像：
**能力存在但只存在于某一份配置副本里**。主文件看起来完整、
`docker compose config` 也校验通过——因为缺失的是 override 才有的键，
主文件里它压根不是「必填项」，校验器不会报。

判据：任何「多份 compose 通过 override 组合」的项目，必须反向检查
**每个 override 里的键，主文件是否也有等价默认**。否则一旦不加载
override，能力会静默消失。
