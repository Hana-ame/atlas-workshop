# Atlas Workshop 使用手册（`v1.8.13`）

本手册面向日常部署、联调与运维人员，说明如何在本地或服务器上启动、验证、备份与排查 Atlas Workshop。架构全景与完整路径权限表见 [README.md](README.md)。

---

## 1. 三种部署模式怎么选

| 模式 | 组成 | 推荐场景 | 启动命令 |
| --- | --- | --- | --- |
| **Hybrid 混合（默认）** | Core 4 容器（`nginx` / `atlas` / `git-gateway` / `s3proxy`）+ **宿主机** `pi-runner` | 日常开发与生产推荐；Agent CLI 与 `gh` 直接复用宿主机凭据 | 先 `./scripts/start-host-pi-runner.sh`，再 `docker compose up -d` |
| **Full-Docker 全容器** | Core 4 容器 + `atlas-pi-runner` 容器（可选叠加沙箱） | 宿主机不装 Node/Agent；CI 与快速全栈验证 | `NGINX_UPSTREAM_PI=pi-runner:4000 docker compose --profile full-docker up -d --build` |
| **Native 纯宿主机** | 5 个服务全部原生运行 | 无 Docker 环境 / 本地联调 | `./scripts/start-native-mvp.sh start`（免鉴权 `127.0.0.1` 联调）或 `./scripts/ci-host-stack.sh start`（CI 全栈） |

> 可选沙箱与只读工具链 profile：`experimental-sandbox`、`sandbox-py`、`sandbox-js`、`toolchain-init`（需与 `--profile full-docker` 按需叠加；停止清理时也必须带上同样的 `--profile`）。

---

## 2. 首次配置与启动

### 2.1 准备 `.env`（严格 6 前缀）

只允许 `NGINX_`、`ATLAS_`、`S3_`、`GITGW_`、`PI_`、`SANDBOX_` 六个前缀（严禁继续使用 v1.5 的 `HOST_PORT`、`BLUEPRINT_SAVE_KEY`、`AGENT_API_KEY`、`ELYFN_*`、`GIT_GATEWAY_*` 等无前缀旧变量）。

```bash
cp .env.example .env
node scripts/workshop.mjs keygen
```

将 `keygen` 输出的随机密钥贴入 `.env` 并覆盖默认的 `change-me-*` 占位值，然后执行静态体检与契约检查：

```bash
node scripts/workshop.mjs doctor --env .env --strict
node scripts/workshop.mjs contract
```

**几个容易踩坑的配置项：**

- **`GITGW_PATCH_KEYS`**：必须是 JSON（如 `{"alice":"..."}`）或逗号分隔的 `nickname:key` / `nickname=key`（如 `contributor:<64位hex>`），**不能填裸字符串**，否则 `atlas-git-gateway` 会启动即崩溃（`v1.8.13` 起 `keygen` 已自动按 `contributor:<hex>` 生成，`gate-doctor` 也会以 `CRITICAL` 拦截错误格式）。不需要多贡献者补丁密钥时留空即可。
- **`PI_BIND_ADDR` 与 `PI_RUNNER_HOST`**：`.env.example` 已将两者默认留空：
  - **Hybrid 宿主机模式**：Linux 上自动探测 `docker0` 网桥 IP（如 `172.17.0.1:4000`；无 `docker0` 时回退 `127.0.0.1:4000`），Windows/macOS 回退 `0.0.0.0:4000`。**不要**在 `.env` 里填 `PI_RUNNER_HOST=0.0.0.0`，否则会绕过自动探测。
  - **Full-Docker 容器模式**：`docker-compose.yml` 内部自带 `${PI_RUNNER_HOST:-0.0.0.0}`，容器内仍监听 `0.0.0.0:4000`。
- **可选鉴权开关（按需启用）**：
  - `ATLAS_SESSION_SECRET`：公网/多人部署务必配置 32 位以上随机串；启用后若未配 `ATLAS_ACCESS_PASSWORD` 且未显式设 `ATLAS_ALLOW_ANONYMOUS_SESSION=true`，签发会话接口会拒绝。
  - `ATLAS_PUBLIC_READONLY`：`atlas-hybrid-canvas` 上游默认值为 `true`（未设 `false` 时 `/api/history` 可匿名只读返回空列表）；若希望未登录或失效成员 Cookie 无法读取房间历史，请在对应环境显式设为 `false`。
  - `GITGW_PATCH_API_KEY` / `GITGW_PATCH_KEYS`：启用后 `POST /<owner>/<repo>/patches` 必须携带有效 `X-Patch-Key`。
- **上游代码缓存失效**：四个子仓默认构建 `main`。若远端 `main` 更新但本地未改 `Dockerfile`，请修改 `.env` 中对应的 `ATLAS_CACHEBUST` / `GITGW_CACHEBUST` / `S3_CACHEBUST` / `PI_CACHEBUST`（推荐写目标 tag）后再 `build`。
- **受限网络代理**：按服务前缀单独配置（如 `GITGW_HTTPS_PROXY`、`GITGW_NODE_USE_ENV_PROXY=1`），并在 `*_NO_PROXY` 中保留 `127.0.0.1,localhost,::1,host.docker.internal,nginx,atlas,git-gateway,pi-runner,s3proxy`。

### 2.2 初始化宿主机数据目录

```bash
# Full-Docker 全容器模式：所有 bind-mount 目录 chown 给容器 UID
./scripts/init-host-dirs.sh

# Hybrid 宿主机 pi-runner 模式：必须跳过 pi 与 sandbox，避免宿主 runner 写 /fn 目录报 EACCES
./scripts/init-host-dirs.sh --skip pi,sandbox
```

> `init-host-dirs.sh` 会白名单解析 `.env`（不再 `source` 执行），并拒绝系统目录、含 `..` 的路径及非数字 UID/GID。如需挂载仓库根目录外的路径，须显式传 `INIT_HOST_DIRS_ALLOW_EXTERNAL=1`。

### 2.3 启动服务

**Full-Docker 模式（推荐先跑通验证）：**

```bash
NGINX_UPSTREAM_PI=pi-runner:4000 docker compose --profile full-docker up -d --build
docker compose --profile full-docker ps
```

**Hybrid 模式（宿主机跑 `pi-runner`）：**

```bash
# 1. 先起宿主机 pi-runner（必须先于 nginx，否则 nginx healthcheck 一直 unhealthy）
./scripts/start-host-pi-runner.sh
#    Windows PowerShell: .\scripts\start-host-pi-runner.ps1
#    Windows CMD:        scripts\start-host-pi-runner.cmd
#    跨平台通用:         node scripts/start-host-pi-runner.mjs

# 2. 再起 Core 4 容器
docker compose up -d
docker compose ps
```

`docker-compose.yml` 已在 `nginx` 上声明 `depends_on: [atlas, git-gateway, s3proxy]`，避免 Core 4 启动竞态；Full-Docker 模式下 `pi-runner` 属可选 profile，首次启动若偶发 `host not found in upstream "pi-runner:4000"`，容器会通过 `restart: unless-stopped` 自动重试就绪。

**Native 全原生本地免鉴权 MVP（直接跑同级 5 仓，0 Docker）：**

```bash
# 仅限本地 127.0.0.1 开发调试：启用 *_NO_AUTH=true、关 CSP、放开 CORS/frame-ancestors、去 Nginx 限流
./scripts/start-native-mvp.sh start          # 缺构建产物时会自动构建 canvas 与 s3proxy
./scripts/start-native-mvp.sh status         # 查看 5 进程状态
./scripts/start-native-mvp.sh logs           # 查看 5 服务日志
./scripts/start-native-mvp.sh restart --build
./scripts/start-native-mvp.sh stop

# 如需前端 Vite HMR：ATLAS_DEV=1 ./scripts/start-native-mvp.sh restart
# 注意：本机未安装 pi CLI 时会自动切到已安装的 agy；PiAgentBlock 卡片内仍需填任意非空占位串作为 PI_ADMIN_KEY。
```

**停止与清理：**

```bash
# Full-Docker（--profile 必须成对，否则 atlas-pi-runner 会残留）
docker compose --profile full-docker down

# Hybrid
docker compose down
```

---

## 3. 访问入口速查（默认 `http://127.0.0.1:8080`）

### 单域名零前缀路径

| 路径前缀 | 上游服务 | 典型地址 |
| --- | --- | --- |
| `/`、`/assets/*`、`/api/*`、`/ws`、`/room/*` | `atlas` | `GET /api/health`、`GET /api/agent/schema` |
| `/fn`、`/fn/*` | `pi-runner` 函数引擎 | `GET /fn/health`、`GET /fn/manage`、`GET /fn/catalog`（需 `PI_FN_EXEC_KEY`） |
| `/pi/*` | `pi-runner` 会话网关 | `GET /pi/health`、`GET /pi/admin-ui`、`GET /pi/overview` |
| `/<NGINX_GIT_OWNER>/*` | `git-gateway` | `GET /Hana-ame/health`、`GET /Hana-ame/repos`、`GET /Hana-ame/admin` |
| `/<NGINX_S3_BUCKET>/*` | `s3proxy` | `GET /atlas/<key>`（未签名返回 `403`） |

> 单域名下没有裸 `/catalog`、`/jobs`、`/repos`、`/admin`；裸 `/admin/*` 由 Nginx 直接返回 `410 Gone`，请使用 `/<GIT_OWNER>/admin` 或 `Host: git.localhost`。

### 同端口 `Host:` 子域名 vhost

| `Host:` 头 | 上游服务 | 示例 |
| --- | --- | --- |
| `fn.*` / `elyfn.*` | `pi-runner` (`/fn/*`) | `curl -H "Host: fn.localhost" http://127.0.0.1:8080/health` |
| `git.*` / `git-gateway.*` | `git-gateway` | `curl -H "Host: git.localhost" http://127.0.0.1:8080/admin/status` |
| `pi.*` / `pi-runner.*` / `editor.*` | `pi-runner` | `curl -H "Host: pi.localhost" http://127.0.0.1:8080/pi/health` |
| `s3.*` / `s3proxy.*` | `s3proxy` | `curl -H "Host: s3.localhost" http://127.0.0.1:8080/atlas/` |

---

## 4. 日常运维 CLI（`scripts/workshop.mjs`）

| 命令 | 说明 |
| --- | --- |
| `node scripts/workshop.mjs doctor [--env .env] [--strict] [--json]` | 启动前静态体检：总闸 `*_NO_AUTH`、弱/占位密钥、跨通道复用、配对一致性、`GITGW_PATCH_KEYS` 格式、`0.0.0.0` 暴露与 `0.0.0.0/0` 代理信任 |
| `node scripts/workshop.mjs keygen` | 生成独立强随机密钥（自动对齐配对键，`GITGW_PATCH_KEYS` 自动按 `contributor:<hex>` 格式化） |
| `node scripts/workshop.mjs contract` | 6 前缀契约与 `gate-manifest.json` 一致性检查（`scripts/ci-env-contract.mjs`） |
| `node scripts/workshop.mjs verify --gateway http://127.0.0.1:8080` | 通过统一入口 `:8080` 做无破坏在线安全冒烟（支持 `Host: git.localhost` / `s3.localhost` vhost；也可分别传 `--atlas` / `--pi` / `--gitgw` / `--s3`） |
| `node scripts/workshop.mjs init [--skip pi,sandbox]` | 调用 `scripts/init-host-dirs.sh` |
| `node scripts/workshop.mjs start-pi` | 调用 `scripts/start-host-pi-runner.mjs`（自动剔除非 `PI_*` 密钥） |
| `node scripts/workshop.mjs backup [out_dir]` | 调用 `scripts/backup.sh`（支持 `tier.db` SQLite WAL 在线 `.backup` 快照） |
| `node scripts/workshop.mjs restore <archive.tar.gz> <target_dir> [--dry-run] [--force]` | 调用 `scripts/restore.sh`（校验逃逸软链/硬链、使用 `--no-same-owner`） |

### 备份与恢复演练

```bash
# 备份单个宿主数据目录（以 s3proxy 含 tier.db 为例，需确保环境装有 sqlite3，不要挂载为 :ro）
DATA_DIR=./data/s3 ./scripts/backup.sh ./backups

# 先 dry-run 演练，再恢复到空目录
./scripts/restore.sh ./backups/atlas-workshop-data-YYYYMMDD-HHMMSS.tar.gz /tmp/restore-drill --dry-run
./scripts/restore.sh ./backups/atlas-workshop-data-YYYYMMDD-HHMMSS.tar.gz /tmp/restore-drill
```

### Linux `systemd` 持久化

```bash
./scripts/install-systemd-units.sh --dry   # 预检
./scripts/install-systemd-units.sh         # 安装并启动 atlas-stack.target
```

---

## 5. 验证与测试

### 离线单测与安全门禁（无需启动容器）

```bash
npm ci --no-audit --no-fund                # 安装 ws（供边界套件 WS 用例使用）
npm test                                   # hostLauncher 单元测试
npm run test:gate                          # gate-manifest / doctor / keygen / live-verify 单测
node --test tests/v4Locks.test.mjs tests/auditLocks.test.mjs tests/readme-facts.test.mjs
npm run test:contract                      # 6 前缀与 compose/Dockerfile 契约检查
npm run test:mutation                      # 静态安全变异校验（需 survived=0）
node scripts/ci-architecture-orthogonality.mjs --profile atlas-workshop --root .
```

### 跨仓契约检查（需在同级目录检出最新 5 仓或设置 `*_DIR`）

```bash
node scripts/ci-architecture-orthogonality.mjs
node --test tests/protocolContract.test.mjs tests/crossRepoGateContract.test.mjs
```

### 在线冒烟与全栈边界测试（服务运行中）

```bash
./scripts/smoke-test.sh
./scripts/run-boundaries.sh
node scripts/workshop.mjs verify --gateway http://127.0.0.1:8080
./scripts/verify-all.sh --quick            # 一键串联单元 + 新鲜度 + 变异 + 边界
```

> `run-boundaries.sh` 的完整 20 项用例假设与 CI 一致（未开启 `ATLAS_ACCESS_PASSWORD`、`ATLAS_SESSION_SECRET`、`GITGW_PATCH_API_KEY`、`GITGW_PATCH_KEYS`，且已执行 `npm ci` 安装 `ws`、并设 `NGINX_DISABLE_RATE_LIMIT=1`）。若开启了上述可选加固开关，相关匿名/无会话用例会如预期返回 `401` / `403` / `429`。

---

## 6. 常见问题排查

| 现象 | 归属 | 原因与处理 |
| --- | --- | --- |
| `atlas-git-gateway` 不断重启，日志报 `invalid inline PATCH_KEYS entry (missing '=' or ':')` | `[Core]` / `[Gate]` | `GITGW_PATCH_KEYS` 填了裸 token。改为 `contributor:<key>`、JSON，或留空；跑 `node scripts/workshop.mjs doctor --env .env --strict` 可提前拦截。注意 `git-gateway` v3.4.10 的该报错会原样打印条目内容，排查后建议轮换密钥。 |
| `atlas-nginx` 刚启动时日志报 `host not found in upstream` | `[Core]` | 首次启动与后端容器 DNS 注册存在竞态。`v1.8.13` 已为 Core 3 加 `depends_on`；Full-Docker 模式下 `pi-runner` 偶发竞态可等待 `restart: unless-stopped` 自动恢复或 `docker compose --profile full-docker restart nginx`。 |
| `live-verify.mjs` 对 `http://127.0.0.1:8080` 报 `git-gateway 410`、`s3proxy 200/404` | `[Core]` | 未传 `--gateway`。单端口 `:8080` 下必须用 `node scripts/workshop.mjs verify --gateway http://127.0.0.1:8080`（通过 `Host: git.localhost` / `s3.localhost` 走 vhost）。 |
| `live-verify.mjs` 报 `atlas :: history-idor-anon` / `revoked-member-cookie` 返回 `200` | `[Gate]`（上游 `atlas-hybrid-canvas`） | `atlas-hybrid-canvas` 默认 `ATLAS_PUBLIC_READONLY=true`，未登录与失效成员 Cookie 会放行只读 `/api/history`。若需严格拒访，请在 Atlas 侧显式配置 `ATLAS_PUBLIC_READONLY=false`。 |
| `POST /api/rooms/:room/blueprint/publish` 带正确 `X-Blueprint-Save-Key` 仍返回 `401` | `[Gate]`（上游 `atlas-hybrid-canvas`） | `atlas-hybrid-canvas` v0.142.0 中该路由前置 `requireClientAuth`：启用 `ATLAS_SESSION_SECRET` 后必须同时带有效 `atlas_session` Cookie。 |
| `UC-ATLAS-08` MCP 测试报 `X-Agent-Api-Key` 失败 | `[Core]` | `tests/boundaries.test.mjs` 会优先读取同级 `../atlas-hybrid-canvas/dist-server/mcp-server.mjs`；若该文件是旧构建，请重编 `atlas-hybrid-canvas` 或显式设置 `MCP_SERVER_PATH=/app/atlas/dist-server/mcp-server.mjs`（或在容器内运行）。 |
| 宿主机 `pi-runner` 仍绑在 `0.0.0.0:4000` | `[Gate]` | 检查 `.env` 中 `PI_BIND_ADDR` 与 `PI_RUNNER_HOST` 是否误填了 `0.0.0.0`；两项留空后 Linux 会自动绑定 `docker0` IP（无 `docker0` 时回退 `127.0.0.1`）。 |
| `git-gateway` 管理接口连续失败后正确 Token 也返回 `429` | `[Gate]` | 触发渐进式 IP 封禁（15 分钟窗口内第 4 次失败锁 60s，第 5 次 300s，第 6 次起 900s）。等待窗口期结束或重启测试环境容器。 |
| 宿主机 `pi-runner` 写函数报 `EACCES` | `[Core]` | 未跳过宿主目录属主修改；改用 `./scripts/init-host-dirs.sh --skip pi,sandbox`。 |
