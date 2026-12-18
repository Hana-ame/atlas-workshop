# Atlas Workshop (`v1.8.15`)

单端口（`:8787`）自托管 AI 工作台编排套件。**已移除 Nginx**——由 [**atlas-hybrid-canvas**](https://github.com/Hana-ame/atlas-hybrid-canvas)（`:8787`）内置零依赖反向代理（`server/upstreamProxy.ts`）作为唯一入口，配合核心服务 `git-gateway`、`s3proxy` 以及可宿主机原生运行或容器化的 `pi-runner`（含 `/fn/*` 函数引擎）。

```text
                       ┌───────────────────────────────────────────┐
   浏览器 / CLI / S3 ──▶│  atlas-canvas  :8787（唯一入口 + 内置反代）│
                       └───────────┬───────────────┬───────────────┘
                 ┌─────────────────┤               ├─────────────────┐
                 ▼                 ▼               ▼                 ▼
         画布 / WS / API    atlas-git-gateway  atlas-s3proxy     pi-runner
         （本进程直出）         :8000             :9000          :4000 + /fn
                 │                 │               │            ├─ 宿主机（默认）
                 └─────────────────┴───────────────┘            └─ atlas-pi-runner 容器
                               front-net                            （full-docker）
```

## 五仓生态与架构图

- [**atlas-hybrid-canvas**](https://github.com/Hana-ame/atlas-hybrid-canvas)（`v0.143.0`）：协作无限画布、WS CRDT、stdio MCP、内置反向代理（`:8787`）、全信任自定义 JS 运行时。
- [**pi-runner**](https://github.com/Hana-ame/pi-runner)（`v1.5.13`）：12 大 Coding Agent CLI 统一网关 + `/fn/*` FaaS 函数引擎。
- [**git-gateway**](https://github.com/Hana-ame/git-gateway)（`v3.4.10`）：只读 Git Smart-HTTP 克隆代理、防 CI 投毒 Patch 提交与 `/admin` 控制台。
- [**s3proxy**](https://github.com/Hana-ame/s3proxy)（`v1.0.7`）：纯 Go 冷热分层去重 S3 兼容对象存储网关。

![Atlas 五仓业务条线全景图](docs/atlas-business-lines.svg)
![Atlas 五仓模块分层与协议拓扑图](docs/atlas-module-architecture.svg)
![Atlas 五仓测试防线与 CI 验证矩阵](docs/atlas-test-ci-matrix.svg)

## 部署模式

| 模式 | 组成 | 适用场景 | 启动命令 |
| --- | --- | --- | --- |
| **Hybrid 混合（默认）** | Core 3 容器 + **宿主机** `pi-runner` | 生产推荐；直接复用宿主机 Agent CLI 与 `gh` 凭据 | 先 `./scripts/start-host-pi-runner.sh`，再 `docker compose up -d` |
| **Full-Docker 全容器** | Core 3 容器 + `atlas-pi-runner` 容器（可选叠加沙箱） | 无需宿主机装 Node/Agent；CI 全容器验证 | `ATLAS_PI_UPSTREAM=http://pi-runner:4000 docker compose --profile full-docker up -d` |
| **Native 纯宿主机** | 4 个进程原生运行，**0 Docker / 0 Nginx** | 本地开发调试与无容器环境 | `./scripts/start-native-mvp.sh start`（`NO_AUTH=true`）或 `./scripts/ci-host-stack.sh start` |

> 可选 profile：`full-docker`、`experimental-sandbox`、`sandbox-py`、`sandbox-js`、`toolchain-init`（停止清理时 `--profile` 须成对）。完整中文使用与排障手册见 [`USAGE.md`](USAGE.md)。

## 快速开始

### 1. 生成 `.env`（严格 5 前缀）

仅允许 `ATLAS_`、`S3_`、`GITGW_`、`PI_`、`SANDBOX_` 五个前缀（已移除 `NGINX_` 与 `ATLAS_CSP_*`）：

```bash
cp .env.example .env
node scripts/workshop.mjs keygen   # 将随机密钥填入 .env（GITGW_PATCH_KEYS 自动按 contributor:<hex> 生成）
node scripts/workshop.mjs doctor --env .env --strict
node scripts/workshop.mjs contract
```

### 2A. Native 本地免鉴权 4 进程 MVP（推荐本地调试）

```bash
./scripts/start-native-mvp.sh start     # 监听 http://127.0.0.1:8787（缺产物会自动构建）
./scripts/start-native-mvp.sh status
./scripts/start-native-mvp.sh logs
./scripts/start-native-mvp.sh stop
```

### 2B. Hybrid / Full-Docker 容器模式

```bash
# Hybrid（先起宿主机 pi-runner，跳过 pi/sandbox 避免宿主目录属主被改成容器 UID）
./scripts/init-host-dirs.sh --skip pi,sandbox
./scripts/start-host-pi-runner.sh
docker compose up -d

# Full-Docker（切换上游为容器名 http://pi-runner:4000）
./scripts/init-host-dirs.sh
ATLAS_PI_UPSTREAM=http://pi-runner:4000 docker compose --profile full-docker up -d --build
```

> `atlas` 的 healthcheck 会同时探 `/api/health`、`/<ATLAS_GIT_OWNER>/health`、`/pi/health`、`/fn/health` 与 `/<ATLAS_S3_BUCKET>/`；Hybrid 模式下须先起宿主机 `pi-runner`。

## 服务、镜像与数据卷

| 容器 | 服务 | 监听 | 镜像 | profile | 网络 | 数据卷 |
| --- | --- | --- | --- | --- | --- | --- |
| `atlas-canvas` | [atlas-hybrid-canvas](https://github.com/Hana-ame/atlas-hybrid-canvas)（唯一入口 + 内置反代） | `:8787`（唯一对外端口） | `atlas-workshop-atlas:latest` | 无（常驻） | `front-net` | `${ATLAS_HOST_DATA_DIR}` → `/data/atlas`（bind-mount） |
| `atlas-git-gateway` | [git-gateway](https://github.com/Hana-ame/git-gateway) | `:8000` | `atlas-workshop-git-gateway:latest` | 无（常驻） | `front-net` | `${GITGW_HOST_DATA_DIR}` → `/data/git-gateway`（bind-mount） |
| `atlas-s3proxy` | [s3proxy](https://github.com/Hana-ame/s3proxy) | `:9000` | `atlas-workshop-s3proxy:latest` | 无（常驻） | `front-net` | `${S3_HOST_DATA_DIR}` → `/data/s3`（bind-mount） |
| `atlas-pi-runner` | [pi-runner](https://github.com/Hana-ame/pi-runner)（含 `/fn`） | `:4000` | `atlas-workshop-pi-runner:latest` | `full-docker` | `front-net` + `control-net` + `pi-cage` | `${PI_HOST_DATA_DIR}`、`${PI_HOST_WORKSPACES_DIR}`（bind-mount） |
| `atlas-pi-sandbox-polyglot` | 多语言沙箱 | — | `atlas-workshop-pi-sandbox-polyglot:latest` | `experimental-sandbox` | `pi-cage` | `${SANDBOX_HOST_TOOL_CACHE_DIR}`、`${SANDBOX_HOST_AGENT_HOME_DIR}`（bind-mount） |
| `atlas-pi-sandbox-py` / `-js` | 单语言沙箱 | — | `atlas-workshop-pi-sandbox-{py,js}:latest` | `sandbox-py` / `sandbox-js` | `pi-cage` | `${SANDBOX_HOST_TOOL_CACHE_DIR}`、`${SANDBOX_HOST_AGENT_HOME_DIR}`（bind-mount） |
| `atlas-toolchain-{py312,node22,go126}` | 只读语言工具链 | — | `atlas-toolchain-*:latest` | `toolchain-init` | — | `toolchain_*` → `/opt/{py,node,go}`（`ro`） |

**网络隔离**：`front-net`（服务互通）、`control-net`（`internal: true`）、`pi-cage`（沙箱出网，与 `front-net` 隔离）。所有对外核心容器均为 `read_only: true` + `cap_drop: [ALL]` + `no-new-privileges`。

## 路由总览（单域名零前缀，`http://127.0.0.1:8787`）

| 匹配 | 上游 | 说明 |
| --- | --- | --- |
| `/`、`/assets/*`、`/api/*`、`/ws`、`/room/*`、`/r/*`、`/auth` | `atlas`（本进程） | 画布、REST/Agent API、WS CRDT、Key 兑换页 |
| `/pi`、`/pi/*` | `ATLAS_PI_UPSTREAM` | 会话、编辑器、管理台、终端、SSE |
| `/fn`、`/fn/*` | `ATLAS_FN_UPSTREAM`（默认复用 `ATLAS_PI_UPSTREAM`） | 函数目录、管理、执行与异步任务 |
| `/<ATLAS_GIT_OWNER>`、`/<ATLAS_GIT_OWNER>/*` | `ATLAS_GITGW_UPSTREAM` | Git 只读克隆、Patch 提交、`/admin` 控制台 |
| `/<ATLAS_S3_BUCKET>`、`/<ATLAS_S3_BUCKET>/*` | `ATLAS_S3_ENDPOINT`（`ATLAS_S3_PROXY_ENABLED=true`） | 单桶零前缀 S3 访问（保留 `Host` 头） |

## 关键配置

完整模板见 [`.env.example`](.env.example)（160 个键，`node scripts/ci-env-contract.mjs` 强制校验 5 前缀隔离、0 `env_file`、配对字段一致与 4 个 `*_BUILD_REF` 三处一致）。

- **对外端口与上游**：`ATLAS_BIND_ADDR`（默认 `127.0.0.1:8787`）、`ATLAS_PI_UPSTREAM`（默认 `http://host.docker.internal:4000`；Full-Docker 设 `http://pi-runner:4000`）、`ATLAS_FN_UPSTREAM`、`ATLAS_GITGW_UPSTREAM`、`ATLAS_GIT_OWNER`、`ATLAS_S3_PROXY_ENABLED`、`ATLAS_S3_BUCKET`。
- **总闸与密钥隔离**：`ATLAS_NO_AUTH` / `PI_NO_AUTH` / `GITGW_NO_AUTH` / `S3_NO_AUTH` 默认均须为 `false`；`ATLAS_SAVE_KEY`、`ATLAS_AGENT_API_KEY`、`PI_ADMIN_KEY`、`PI_FN_ADMIN_KEY`、`PI_FN_EXEC_KEY`、`GITGW_ADMIN_TOKEN` 严格分离。
- **宿主机 `pi-runner` 绑定**：`.env` 中 `PI_BIND_ADDR` 与 `PI_RUNNER_HOST` 留空，Linux 自动探测 `docker0`（无 `docker0` 回退 `127.0.0.1`），容器内由 Compose 默认为 `0.0.0.0`。

## 验证与门禁

```bash
# 离线单测与门禁
npm test                                                       # hostLauncher 单元测试
npm run test:gate                                              # gate-manifest / doctor / keygen / live-verify
node --test tests/v4Locks.test.mjs tests/auditLocks.test.mjs tests/readme-facts.test.mjs
npm run test:contract                                          # 5 前缀与 compose/Dockerfile 契约检查
npm run test:mutation                                          # 静态变异校验（isolated-required-secrets）
node scripts/ci-architecture-orthogonality.mjs                 # 五仓正交性门禁
node --test tests/protocolContract.test.mjs tests/crossRepoGateContract.test.mjs

# 在线校验（服务运行中）
./scripts/smoke-test.sh
./scripts/run-boundaries.sh
node scripts/workshop.mjs verify --gateway http://127.0.0.1:8787
```

## 边界说明

- 移除 Nginx 后不再有边缘层 `limit_req`（`/patches`）、全局 `client_max_body_size` 与统一 `nosniff`/`X-Frame-Options`/`immutable` 响应头；公网部署请在 `:8787` 前外挂 Caddy / Cloudflare 等 TLS 代理。
- 变更日志与审查记录见 [`changelog/`](changelog/)，协作约定见 [`AGENTS.md`](AGENTS.md)。
