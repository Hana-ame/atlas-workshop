# Atlas Workshop

单端口（`:8080`）自托管工作台套件。**一个 Nginx 入口 + 四个核心容器**（`atlas` / `git-gateway` / `s3proxy` / `nginx`），每个进程独占一个只读容器；第五个服务 `pi-runner`（内含函数执行引擎 `/fn`）可以**跑在宿主机**（默认，直接调度本机 12 大 Coding Agent CLI 与 `gh`），也可以**跑成独立容器**（`--profile full-docker`）。

所有服务在 `:8080` 上保持**原始零前缀路径**，不做 `rewrite`；同时支持同端口 `Host:` 子域名分流。

```text
                       ┌──────────────────────────────┐
   浏览器 / CLI / S3 ──▶│  atlas-nginx  :8080（唯一入口）│
                       └───────┬──────────┬───────────┘
              ┌────────────────┤          ├───────────────────┐
              ▼                ▼          ▼                   ▼
      atlas-canvas      atlas-git-gateway  atlas-s3proxy   pi-runner
        :8787                :8000            :9000        :4000 + /fn
     （画布/房间/API）    （只读 Git 代理）  （S3 兼容存储）  ├─ 宿主机（默认）
              │                │          │                └─ atlas-pi-runner 容器
              └────────────────┴──────────┘                      （full-docker）
                          front-net                          front-net / control-net / pi-cage
```

## 目录

- [五仓架构与业务全景](#五仓架构与业务全景)
- [部署模式](#部署模式)
- [快速开始](#快速开始)
- [服务、镜像与数据卷](#服务镜像与数据卷)
- [路由总览](#路由总览)
- [完整路径与访问权限](#完整路径与访问权限)
- [关键配置](#关键配置)
- [生产运维陷阱](#生产运维陷阱)
- [验证、测试与 CI](#验证测试与-ci)
- [已知限制](#已知限制)

## 五仓架构与业务全景

以下三张图汇总了 Atlas 五仓生态（`atlas-hybrid-canvas` / `pi-runner` / `git-gateway` / `s3proxy` / `atlas-workshop`）的业务条线、模块分层与测试防线，均为当前定型版本的实测基线。

### 1. 业务条线与核心功能

![Atlas 五仓业务条线全景图](docs/atlas-business-lines.svg)

五条端到端业务线中，**4 条边界清晰，1 条存在职责跨界**：

- **协作空间画布与实时白板**（`atlas-hybrid-canvas`）：无限画布、3-Ring 视口裁剪 + 512px 分块离屏缓存、字段级 LWW CRDT 多人协作、版本快照与回滚、多类型积木卡片（文本/待办、Slider/2D Pad、音视频、PDF 拆页）、可控 Catmull-Rom 语义连线与纯静态 IndexedDB 演示模式。
- **AI Agent 编排与多后端会话网关**（`atlas-hybrid-canvas` + `pi-runner`）：画布侧 `PiAgentBlock` 与 MCP（`agentOps` 乐观锁/回滚）驱动，后端统一适配 12 种 AI CLI，支持多会话隔离、LRU 驱逐、联邦 `remote-runner`、SSE 断线续传与独立 Web 终端/编辑器/时间线控制台。
- **无服务器函数（FaaS）与画布内脚本/插件**（`pi-runner /fn/*` + `atlas-hybrid-canvas`）：后端 `/fn/*` Worker 池、`bwrap` 沙箱与异步 Job，前端 Web Worker 沙箱、CSP 兜底与 Cordis 插件宿主。*（注：这是唯一明显的职责跨界点——`pi-runner` 同时承载了长连接 Agent 网关、无状态 FaaS 与多套独立 HTML 控制台。）*
- **受控 Git 补丁提交与仓库托管网关**（`git-gateway`）：按贡献者/仓库细粒度鉴权的 `X-Patch-Key`、Bare 裸仓缓存与并发引用计数、防 CI 投毒禁改路径表、安全 `git clone/fetch` 代理与 Admin 原子锁持久化。
- **冷热分层对象存储与统一安全交付底座**（`s3proxy` + `atlas-workshop`）：Go 实现的 S3 SigV4 / Chunked / Multipart 冷热分层存储与故障恢复，配合 `atlas-workshop` 的单入口 Nginx、8 服务单前缀零 `env_file` 隔离与 3 模式 Compose 编排。

### 2. 模块分层与协议拓扑

![Atlas 五仓模块分层与协议拓扑图](docs/atlas-module-architecture.svg)

全生态五仓均受 `scripts/ci-architecture-orthogonality.mjs` 机械门禁守护：**0 循环依赖、0 门禁违规、非路由器扇出 `cap <= 3`、路由器文件软上限 `<= 1,200` 行**（`atlas-hybrid-canvas` `w=8`、`pi-runner` `w=4`、`git-gateway` `w=3`、`s3proxy` `w=3`、`atlas-workshop` `w=1`）。

### 3. 测试防线与 CI 验证矩阵

![Atlas 五仓测试防线与 CI 验证矩阵](docs/atlas-test-ci-matrix.svg)

### 4. 架构复盘（若从零重写）

当前版本已定型稳定运行；若未来启动下一代重写，可优先采用以下简化手段消除历史演进带来的摩擦：

1. **拆分 `/fn/*` FaaS 与 Agent 网关**：将无状态短时函数运行时从有状态长连接 `pi-runner` 中剥离。
2. **协作同步直接采用成熟 CRDT（如 Yjs）**：替代手写字段级 LWW、rev 钳位与墓碑合并逻辑。
3. **画布前端用外部原子 Store（Zustand / Jotai）分离高频画布态与低频壳层态**：避免顶层 `App.tsx` 膨胀。
4. **抽取跨仓零依赖安全原语包**：统一维护 `trustedProxy`（IPv6 CIDR）、渐进 IP 锁定、SSRF 过滤与 CSP nonce。
5. **用共享 Schema（JSON Schema / TypeBox）作为跨仓协议单一事实源**：由契约直接生成 TS 类型与校验器。
6. **统一前端控制台工程**：将 `pi-runner` 内的 5 套服务端模板 HTML 控制台收拢到统一多入口 SPA。

## 部署模式

| 模式 | 组成 | 适用场景 | 启动方式 |
| --- | --- | --- | --- |
| **Hybrid 混合（默认）** | Core 4 容器 + **宿主机** `pi-runner` | 生产推荐。Agent CLI、`gh`、`git` 直接用宿主机已登录的凭据与工具链 | 先起宿主机 runner，再 `docker compose up -d` |
| **Full-Docker 全容器** | Core 4 + `atlas-pi-runner` 容器（可再加沙箱） | 无需宿主机装 Node/Agent；CI 端到端 | `docker compose --profile full-docker up -d` |
| **Native 纯宿主机** | 5 个进程全部原生运行，无 Docker | 无 Docker 环境；CI 原生全栈验证 | `./scripts/ci-host-stack.sh` |

> **默认不再是「单容器 All-in-One」。** v1.5 的 `workshop` 单容器（容器内由 `scripts/launcher.js` 守护 4 个进程，`scripts/entrypoint.sh` 做入口）已拆除，改为一个进程一个容器。这两个文件连同只服务它们的代码路径已删除；`tests/hostLauncher.test.mjs` 仍在，但它测的是宿主机启动器（`scripts/lib/host-launcher-utils.mjs` 与 `scripts/start-host-pi-runner.mjs`），与已删除的容器内启动器无关。

`pi-runner` 与三个沙箱都挂在 compose profile 上，**不带 `--profile` 不会启动**。

## 快速开始

### 1. 准备环境变量

```bash
cp .env.example .env
```

至少替换这五个占位密钥（`.env.example` 里是 `change-me-*`，各容器启动期都会做「非空 / 非 `change-me-*` / 长度 ≥ 16」校验，不合格直接 fail-closed 退出）：

| 变量 | 用途 |
| --- | --- |
| `ATLAS_SAVE_KEY` | Atlas 蓝图发布/回档管理员密钥 |
| `ATLAS_AGENT_API_KEY` | Atlas Agent API 密钥（`PI_ATLAS_AGENT_API_KEY` 必须与它一致） |
| `GITGW_ADMIN_TOKEN` | git-gateway `/admin/*` 管理员令牌 |
| `PI_ADMIN_KEY` | pi-runner `/pi/admin/*` 管理员密钥（与 `ATLAS_AGENT_API_KEY` 严格分离） |
| `S3_SECRET_KEY` | s3proxy 的 S3 Secret（`s3-entrypoint.sh` 缺它直接 fail-closed 退出；`ATLAS_S3_SECRET_KEY` 必须与它一致） |

> `.env.example` 只允许 `NGINX_` / `ATLAS_` / `GITGW_` / `S3_` / `PI_` / `SANDBOX_` 六个前缀，`node scripts/ci-env-contract.mjs` 会强制校验（含 compose 引用完整性、跨容器配对字段一致性、四个 `*_BUILD_REF` 三处一致）。

### 2A. Hybrid 模式（默认，推荐）

```bash
# ① 宿主机起 pi-runner（:4000，同时提供 /fn 函数引擎）
./scripts/start-host-pi-runner.sh          # Linux / macOS
# Windows PowerShell: .\scripts\start-host-pi-runner.ps1
# Windows CMD:        scripts\start-host-pi-runner.cmd
# 任意平台也可:       node scripts/start-host-pi-runner.mjs

# ② 起 Core 4 容器
docker compose up -d
```

> **顺序不能反。** `atlas-nginx` 的 healthcheck 会同时探 `/api/health`、`/<GIT_OWNER>/health`、`/pi/health`、`/fn/health` 与 `/<S3_BUCKET>/`。宿主机 `pi-runner` 没起来时 nginx 永远 `unhealthy`，`docker compose up -d --wait` 会直接超时失败。

`docker-compose.host-pi-runner.yml` 是这一步的**显式声明式别名**（`extra_hosts: host.docker.internal:host-gateway` 已内置在主 compose 的 `nginx` 服务上），保留它是为了兼容旧脚本：

```bash
docker compose -f docker-compose.yml -f docker-compose.host-pi-runner.yml up -d
```

### 2B. Full-Docker 模式（一条命令，无需宿主机 Node）

```bash
# 切到容器内 pi-runner 时，需在 .env 中设置 NGINX_UPSTREAM_PI=pi-runner:4000（默认指向宿主机 host.docker.internal:4000）
NGINX_UPSTREAM_PI=pi-runner:4000 docker compose --profile full-docker up -d
```

需要沙箱隔离时再显式叠加 profile。`full-docker` **只**带 `atlas-pi-runner`；沙箱全部是 opt-in：

```bash
# 全容器 + 多语言沙箱 + 单语言沙箱
docker compose --profile full-docker --profile experimental-sandbox \
               --profile sandbox-py --profile sandbox-js up -d
```

| profile | 启动的服务 |
| --- | --- |
| `full-docker` | `atlas-pi-runner`（控制面） |
| `experimental-sandbox` | 追加 `atlas-pi-sandbox-polyglot`（py + js + 常用 CLI） |
| `sandbox-py` | 追加 `atlas-pi-sandbox-py`（仅 Python） |
| `sandbox-js` | 追加 `atlas-pi-sandbox-js`（仅 Node） |
| `toolchain-init` | 一次性构建只读语言工具链镜像/卷（见 [只读工具链](#只读语言工具链)） |

沙箱只接 `pi-cage` 出网网桥，**不接** `front-net` / `control-net`。

### 只读语言工具链

房间里的 Agent 经常要 `python` / `node` / `go`，但每给一个容器装一套就是一份 overlay2 层。`docker-compose.toolchains.yml` 把工具链做成**只读卷**，多个房间共享同一份字节（页缓存也共享）：

```bash
# 1. 一次性把工具链灌进命名卷（--profile toolchain-init）
docker compose -f docker-compose.yml -f docker-compose.toolchains.yml \
  --profile toolchain-init up --build

# 2. 起栈时挂载（pi-runner 以 ro 方式拿到 /opt/py、/opt/node、/opt/go）
docker compose -f docker-compose.yml -f docker-compose.toolchains.yml \
  --profile full-docker up -d

# 3. 或者只为某个房间生成 docker run 参数（支持 Docker 28+ Image Volume）
./scripts/mount-room-toolchains.sh --room my-room --langs py,node,go --mode image --dry-run
./scripts/mount-room-toolchains.sh --room my-room --langs py,go --mode volume --dry-run
```

`--mode image` 用 Docker 28+ 的 `--mount type=image,source=...,destination=...,readonly`，连卷都不用建；`--mode volume` 兼容所有版本，首次使用时自动建卷并从镜像灌数据。


### 3. 验证

```bash
./scripts/smoke-test.sh              # 冒烟：自动读取 .env 里的端口与密钥
./scripts/run-boundaries.sh          # 20 项全栈边界测试
```

两个脚本都会自动从 `.env` 取 `NGINX_BIND_ADDR` / `NGINX_GIT_OWNER` / `NGINX_S3_BUCKET` 与各密钥，**不需要**再手工 `source .env`。

### 构建前置条件

[`Dockerfile`](Dockerfile) 按变更频率排布多 target 分层：`COPY --chown` / `--chmod` 省掉 `chown` / `chmod` 层，npm 与 Go 依赖走 BuildKit `--mount=type=cache`，改业务代码不会重下依赖。Docker 23+ 与 Compose v2 默认开启 BuildKit；旧版本请 `export DOCKER_BUILDKIT=1`。

当前处于活跃开发期，四个子仓库（`ATLAS_BUILD_REF` / `GITGW_BUILD_REF` / `PI_BUILD_REF` / `S3_BUILD_REF`）默认均指向 **`main`**。

需要可复现的固定版本构建时，把这四项在 **`.env` 里改为指定 commit SHA 或 tag** 即可覆盖，不必改 Dockerfile。这几个值同时写在 `.env.example`、`docker-compose.yml` 的 `${X:-默认值}`、`Dockerfile` 的 `ARG` 默认值三处；`node scripts/ci-env-contract.mjs` 会校验三处一致，漂移直接让 CI 的 `Config contract` job 变红。

## 服务、镜像与数据卷

| 容器 | 服务 | 监听 | 镜像 | profile | 网络 | 数据卷 |
| --- | --- | --- | --- | --- | --- | --- |
| `atlas-nginx` | Nginx 反向代理 | `:8080`（唯一对外端口） | `atlas-workshop-nginx:latest` | 无（常驻） | `front-net` | —（`tmpfs` 渲染配置） |
| `atlas-canvas` | [atlas-hybrid-canvas](https://github.com/Hana-ame/atlas-hybrid-canvas) | `:8787` | `atlas-workshop-atlas:latest` | 无（常驻） | `front-net` | `${ATLAS_HOST_DATA_DIR}` → `/data/atlas`（宿主机 bind-mount） |
| `atlas-git-gateway` | [git-gateway](https://github.com/Hana-ame/git-gateway) | `:8000` | `atlas-workshop-git-gateway:latest` | 无（常驻） | `front-net` | `${GITGW_HOST_DATA_DIR}` → `/data/git-gateway`（宿主机 bind-mount） |
| `atlas-s3proxy` | [s3proxy](https://github.com/Hana-ame/s3proxy) | `:9000` | `atlas-workshop-s3proxy:latest` | 无（常驻） | `front-net` | `${S3_HOST_DATA_DIR}` → `/data/s3`（宿主机 bind-mount） |
| `atlas-pi-runner` | [pi-runner](https://github.com/Hana-ame/pi-runner)（含 `/fn` 函数引擎） | `:4000` | `atlas-workshop-pi-runner:latest` | `full-docker` | `front-net` + `control-net` + `pi-cage` | `${PI_HOST_DATA_DIR}`、`${PI_HOST_WORKSPACES_DIR}`（宿主机 bind-mount） |
| `atlas-pi-sandbox-polyglot` | 多语言沙箱 | — | `atlas-workshop-pi-sandbox-polyglot:latest` | `experimental-sandbox` | `pi-cage` | `${SANDBOX_HOST_TOOL_CACHE_DIR}`、`${SANDBOX_HOST_AGENT_HOME_DIR}`（宿主机 bind-mount） |
| `atlas-pi-sandbox-py` / `-js` | 单语言沙箱 | — | `atlas-workshop-pi-sandbox-{py,js}:latest` | `sandbox-py` / `sandbox-js` | `pi-cage` | `${SANDBOX_HOST_TOOL_CACHE_DIR}`、`${SANDBOX_HOST_AGENT_HOME_DIR}`（宿主机 bind-mount） |
| `atlas-toolchain-{py312,node22,go126}` | 只读语言工具链 | — | `atlas-toolchain-*:latest` | `toolchain-init` | —（仅构建/灌卷） | `toolchain_*` → `/opt/{py,node,go}`（`ro`） |

**网络隔离**

| 网络 | 驱动 | 成员 | 用途 |
| --- | --- | --- | --- |
| `front-net` | bridge | nginx / atlas / git-gateway / s3proxy / pi-runner | 对外服务互通 |
| `control-net` | bridge, `internal: true` | pi-runner | 控制面，无外网出口 |
| `pi-cage` | bridge | pi-runner / 全部沙箱 | 沙箱出网（`uv` / `pnpm` / `npm` / `git` 安装依赖与调 API），与 `front-net` 物理隔离 |

> 所有面向外部的容器都是 `read_only: true` + `cap_drop: [ALL]` + `no-new-privileges`，只有 `/tmp`（`tmpfs`）和数据卷可写。这也是 `nginx` / `s3proxy` 两个容器必须用 entrypoint 生成配置到 `tmpfs` 而不是 `/etc/nginx` 的原因。

## 路由总览

**硬约束**：Nginx 不新增、不剥离任何服务前缀，也不做 `rewrite`。每个服务在 `:8080` 的路径与它单独部署时一致。

配置是**模板**（[`config/nginx.conf`](config/nginx.conf)），由 [`scripts/nginx-entrypoint.sh`](scripts/nginx-entrypoint.sh) 在容器启动时把 `__ATLAS_UPSTREAM__` / `__GIT_GATEWAY_UPSTREAM__` / `__PI_RUNNER_UPSTREAM__` / `__S3_UPSTREAM__` / `__GIT_OWNER__` / `__S3_BUCKET__` 替换为环境变量值，渲染到 `/tmp/nginx.conf`。所以下表的 `<GIT_OWNER>` 与 `<S3_BUCKET>` 分别取自 `.env` 的 `NGINX_GIT_OWNER`（默认 `Hana-ame`）与 `NGINX_S3_BUCKET`（默认 `atlas`）。

### 子域名虚拟主机（`Host:` 头，同端口 `:8080`）

| `Host:` | 上游 | 路径映射 |
| --- | --- | --- |
| `fn.*`、`elyfn.*` | pi-runner | `location /` → `http://pi_runner_backend/fn/`（**加 `/fn` 前缀**：`GET /catalog` 变成 `/fn/catalog`） |
| `git.*`、`git-gateway.*` | git-gateway | 零前缀全路径 |
| `pi.*`、`pi-runner.*`、`editor.*` | pi-runner | 零前缀全路径（`/fn`、`/fn/*`、`/pi/*` 均可直达） |
| `s3.*`、`s3proxy.*` | s3proxy | 零前缀全路径（SigV4、公共读桶） |

### 单域名 `default_server`（`localhost:8080` 或单个反代域名）

| 匹配 | 上游 | 说明 |
| --- | --- | --- |
| `= /`、`^~ /assets/`、`^~ /api/`、`^~ /ws`、`^~ /room/`、`^~ /r/` | `atlas` | 画布、REST/Agent API、WebSocket、房间路由 |
| `= /fn`、`^~ /fn/` | `pi-runner` | 内置函数引擎（原 `elyfn`）：catalog、jobs、manage、函数读写与执行 |
| `^~ /pi/` | `pi-runner` | 会话、编辑器、管理台、终端、SSE |
| `= /<GIT_OWNER>`、`^~ /<GIT_OWNER>/` | `git-gateway` | 单 owner 命名空间：`/<GIT_OWNER>/repos`、`/<GIT_OWNER>/health`、`/<GIT_OWNER>/admin/*`、`/<GIT_OWNER>/<repo>/...` |
| `= /<S3_BUCKET>`、`^~ /<S3_BUCKET>/` | `s3proxy` | 单桶零前缀：`GET /<S3_BUCKET>/<key>`（默认 `/atlas/<key>`） |
| `/` 兜底 | `atlas` | Atlas SPA 房间 URL |

> **单域名下没有裸的 `/catalog`、`/jobs`、`/manage`、`/health`、`/repos`、`/admin`。**
> v1.6 把函数引擎收进 `/fn/*`、把 git-gateway 收进单 owner 命名空间，这些裸路径现在会落到 Atlas SPA 的兜底。要么加前缀（`/fn/catalog`、`/<GIT_OWNER>/repos`），要么用对应 `Host:` vhost。

### 路径消歧

1. **`GET /`** 单域名下始终是 Atlas 画布；要访问函数引擎或 git-gateway 根请用 `Host: fn.*` / `Host: git.*`。
2. **`/<GIT_OWNER>/...` 优先匹配命名空间端点**：`/<owner>` 本身（HTML 返回管理页，JSON 返回服务描述）、`/<owner>/health`、`/<owner>/repos`、`/<owner>/admin/*` 会被**先**匹配，所以仓库名不可能是 `health` / `repos` / `admin`。
3. **残留前缀**：Atlas 房间名不能以 `/pi/`、`/fn/` 开头，也不能等于 `GIT_OWNER` 或 `S3_BUCKET`。
4. **注**：当前五仓路由与模块拓扑图见 [`docs/atlas-module-architecture.svg`](docs/atlas-module-architecture.svg)。

## 完整路径与访问权限

三档权限模型：**匿名 Client**（无需凭据）、**带 Auth**（执行/会话/贡献者 Key）、**Admin**（管理员专属）。

### 1. `atlas-hybrid-canvas`（`:8787`）

| 方法 | 路径 | 权限 | 鉴权 | 说明 |
| --- | --- | --- | --- | --- |
| `GET` | `/` | 匿名 | — | 前端入口（默认房间 `atlas-main`） |
| `GET` | `/assets/*` | 匿名 | — | 不可变静态资源（1 年缓存 + 安全头） |
| `GET` | `/room/<path>`、`/r/<path>` | 匿名 | — | 显式房间路由 |
| `WS` | `/ws`、`/ws/<room>` | 带 Auth（未设 `ATLAS_SESSION_SECRET` 时匿名） | `atlas_session` | CRDT 实时协作与 WS RPC |
| `GET` | `/api/health` | 匿名 | — | 存活探针 |
| `GET` | `/api/agent/schema` | 匿名 | — | Agent 工具 Schema 与模板目录 |
| `GET` | `/api/storage/status`、`/api/storage/files/*` | 匿名 | — | 存储状态与对象下载 |
| `POST` | `/api/auth/session` | 带 Auth | 同源 / CORS `Origin` | 签发 1 小时 HMAC 会话令牌 |
| `GET` | `/api/blueprint`、`/api/rooms/<room>/blueprint` | 带 Auth | `atlas_session` | 房间权威蓝图 + `serverRevision` |
| `GET` | `/api/history`、`/api/rooms/<room>/history` | 带 Auth | `atlas_session` | 版本历史（`?nodeId=` 过滤） |
| `GET` | `/api/agent/state`、`/api/rooms/<room>/agent/state` | 带 Auth / Admin | `X-Agent-Api-Key` / `X-Blueprint-Save-Key` | 刷盘并返回紧凑状态 |
| `POST` | `/api/ops`、`/api/rooms/<room>/ops` | 带 Auth / Admin | 同上 | 原子批量操作（≤50 条，乐观锁 + `dryRun`） |
| `POST` | `/api/rollback`、`/api/rooms/<room>/rollback` | 带 Auth / Admin | 同上 | 回档并广播 WS |
| `POST` | `/api/storage/upload`、`/api/storage/fetch-url` | 带 Auth | `atlas_session` / `STORAGE_FETCH_KEY` | 上传到 s3proxy / 拉外链转存 |
| `*` | `/api/proxy`、`/api/proxy/binary`、`/api/proxy/status` | 带 Auth / Admin | `atlas_session` / `X-Proxy-Access-Key` | 防 SSRF 出站代理（`ATLAS_ENABLE_PROXY=false` 时 `403`） |
| `*` | `/api/pdf/*`（`upload` / `unpack*` / `:id*`） | — | — | **已退役**：canvas v116 起统一 `410 Gone`（`deprecated: true`），PDF 解包改在前端 `unpackPdfBytesInBrowser()` 完成，镜像不再装 `pdftoppm` |
| `POST` | `/api/blueprint/publish`、`/api/rooms/<room>/blueprint/publish` | **Admin** | `X-Blueprint-Save-Key` | 发布基线、写历史、同步在线成员 |

### 2. pi-runner 内置函数引擎（`/fn`，`:4000`）

目录名与函数名仅允许 `[a-zA-Z0-9_-]+`，源码支持 `.js` / `.ts`（TS 编译失败自动回滚）。

| 方法 | 路径 | 权限 | 鉴权头 |
| --- | --- | --- | --- |
| `GET` | `/fn`、`/fn/health` | 匿名 | — |
| `GET` | `/fn/stats` | 带 Auth | `Bearer <PI_FN_EXEC_KEY>` |
| `GET` | `/fn/manage`、`/fn/admin` | 匿名（仅 HTML 外壳） | — |
| `GET` | `/fn/catalog` | 带 Auth | `Bearer <PI_FN_EXEC_KEY>` |
| `GET` | `/fn/jobs` | **Admin** | `Bearer <PI_FN_ADMIN_KEY>`（严禁回退 `PI_ADMIN_KEY`，未配返回 `403`） |
| `GET` | `/fn/jobs/:id` | 带 Auth | `Bearer <PI_FN_EXEC_KEY>` |
| `GET` | `/fn/manage/list` | **Admin** | 同上 |
| `DELETE` | `/fn/manage/<folder>/<file>` | **Admin** | 同上 |
| `PUT` / `GET` | `/<folder>/<file>.js`、`.ts`（在 `/fn` 下） | **Admin** | 同上 |
| `POST` | `/fn/<folder>/<fn>` | 带 Auth | `Bearer <PI_FN_EXEC_KEY>`，支持 `?async=1` / `X-Elyfn-Async: 1` |
| `OPTIONS` | 同上 | — | CORS 预检 |

> `/fn/*` 的**执行面**（`/fn/catalog`、`/fn/jobs/:id`、`/fn/stats`、`POST /fn/<folder>/<fn>`）
> 自 pi-runner v1.4.0 起是 **fail-closed**：`PI_FN_EXEC_KEY` 没配时整条执行面返回 `403`
> （`Forbidden: PI_FN_EXEC_KEY is not configured`），**不再是"没配就公开"**；配了则必须带
> `Authorization: Bearer <PI_FN_EXEC_KEY>`，`PI_ADMIN_KEY` / `PI_FN_ADMIN_KEY` 送到执行面一律 `401`
> （执行面与管理面刻意不共享密钥）。`GET /fn/health` 是唯一保持匿名的探活路由。
> 生产环境务必设置；画布里的「elyfn 函数调用卡」同样要在卡片里填这个执行密钥才能拉到目录。

### 3. `git-gateway`（`:8000`）

`<repo_path>` = `<owner>/<repo>`（白名单见 [`config/repos.txt`](config/repos.txt)）或 `GITGW_REPO_ALIASES` 别名。单域名下走 `/<GIT_OWNER>/...` 命名空间。

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/<GIT_OWNER>` | 匿名 | 浏览器返回管理页，`Accept: json` 返回服务描述与用法 |
| `GET` | `/<GIT_OWNER>/health` | 匿名 | 健康状态 + GitHub 凭据来源（`gh_hosts_yml` / `gh_cli` / `env`） |
| `GET` | `/<GIT_OWNER>/repos` | 匿名 | 白名单仓库与别名目录 |
| `GET` | `/<GIT_OWNER>/admin` | 匿名（HTML 外壳） | Prompt / TODO / 诊断控制台（零密钥泄露） |
| `GET`/`PUT` | `/<GIT_OWNER>/admin/prompt` | Admin | 全局 Agent 引导 Prompt |
| `GET`/`PUT`/`DELETE` | `/<GIT_OWNER>/admin/<repo>/prompt` | Admin | 单仓库 Prompt 覆盖 |
| `GET`/`PUT` | `/<GIT_OWNER>/admin/<repo>/todo` | Admin | 仓库 TODO Markdown |
| `GET` | `/<repo_path>` | 匿名 | Agent 引导页 + TODO 快照（Markdown，`?format=json`） |
| `GET` | `/<repo_path>/todo` | 匿名 | 实时 TODO |
| `GET`/`POST` | `/<repo_path>(.git)/info/refs`、`git-upload-pack` | 匿名 | 只读 Smart-HTTP `clone` / `fetch`；`git-receive-pack` **恒 403** |
| `POST` | `/<repo_path>/patches` | 默认匿名；配 `PATCH_KEYS`/`PATCH_API_KEY` 后需 Auth | 校验补丁黑名单，隔离 worktree 应用并建/复用 PR |
| `GET` | `/<repo_path>/prs`、`prs/<n>/ci`、`prs/<n>/logs`、`actions/jobs/<id>/logs` | 匿名 | PR 列表、CI 状态、脱敏失败日志 |

Admin 端点有**渐进式 IP 封禁**：15 分钟窗口内第 4 次失败锁 60s、第 5 次 300s、第 6 次起 900s，锁定期内正确 token 也返回 `429`。

### 4. `pi-runner`（`/pi/*`，`:4000`）

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/pi/health` | 匿名 | 健康 + 宿主机各 Agent CLI 安装探测 |
| `GET` | `/pi/ui/:room/:nodeId`（别名 `/pi/session/...`） | 外壳公开 | 单会话 Harness 控制台 |
| `GET` | `/pi/editor/:room/:nodeId` | 外壳公开 | 代码编辑器与 Diff（L1 唤起 VS Code + L2 Monaco） |
| `GET` | `/pi/admin-ui`（别名 `/pi/backends`） | 外壳公开 | 12 大 Agent 网关探知与联调 |
| `GET` | `/pi/overview`（别名 `/pi/timeline`、`/pi/traces`） | 外壳公开 | 多会话总览与时间线 |
| `GET` | `/pi/terminal/:room/:nodeId` | 外壳公开 | Web 终端透传页 |
| `POST` | `/pi/public/:room/:nodeId/run` | 访客受限 | 校验 Atlas 权威白名单，工具集只读 |
| `GET` | `/pi/runs/:runId/stream` | 按会话 | SSE 事件流（Nginx 关缓冲，超时 3600s） |
| `GET` | `/pi/runs/:runId` | 按会话 | 运行状态快照 |
| `*` | `/pi/admin/*` | `PI_ADMIN_KEY` | 后端探知/切换、会话控制、全局 SSE `/pi/admin/events/stream`、宿主机会话 |

`PI_ADMIN_KEY` 与 `PI_ATLAS_AGENT_API_KEY`（即 `ATLAS_AGENT_API_KEY`）严格分离。CSP `frame-ancestors` 由 `PI_FRAME_ANCESTORS` 控制，Nginx 在 `/pi/` 上**故意不发** `X-Frame-Options`，避免覆盖 pi-runner 自己的嵌入策略。

### 5. `s3proxy`（`:9000`）

默认随 Core 4 容器常驻开启。[`scripts/s3-entrypoint.sh`](scripts/s3-entrypoint.sh) **每次启动都重新渲染**配置到 `/tmp/s3-config.json`（tmpfs、`umask 077`，容器 `read_only`，不落盘），`S3_SECRET_KEY` 缺失时**拒绝启动**。

这意味着改 `.env` 里的 `S3_SECRET_KEY` / `S3_COLD_*` / `S3_WEBHOOK_*` 后 `docker compose restart s3proxy` 立刻生效，**不需要**再进容器手改 `/data/s3/config.json`（那份旧文件现在已无人读取）。

| 变量 | 作用 |
| --- | --- |
| `S3_COLD_ENDPOINT` + `S3_COLD_BUCKET` | 启用远程 S3/R2 冷池（`tiering.cold`），热池空闲对象按 `scan_interval` 下沉 |
| `S3_COLD_ACCESS_KEY` / `S3_COLD_SECRET_KEY` | 冷池凭据（与热池分开，可只给冷池写权限） |
| `S3_PUBLIC_READ_BUCKETS` | 逗号分隔的桶名，列进去的桶允许匿名 `GET` |
| `S3_WEBHOOK_URL` / `S3_WEBHOOK_SECRET` | 对象事件回调（`ObjectCreated:*` / `ObjectRemoved:*`），带 `X-S3-Signature: sha256=...` |
| `S3_WEBHOOK_ALLOW_PRIVATE_IPS` | 默认 `0`。接收方在本栈私网容器上时必须置 `1`，否则默认 SSRF 防护会丢弃投递（仍拒绝 metadata 地址） |

**怎么传 / 怎么取**

- **应用层（带登录态，推荐）**：`POST /api/storage/upload` 上传、`GET /api/storage/files/<key>` 下载、`POST /api/storage/fetch-url` 服务端拉外链转存（需开第三方代理）。
- **单域名零前缀**：`GET|PUT http://<host>:8080/<S3_BUCKET>/<key>`（默认 `/atlas/<key>`），配 SigV4 或预签名 URL。
- **vhost**：`Host: s3.<host>` 下路径与独立部署完全一致，适合 AWS CLI / rclone。
- **不要把 `:9000` 映射到宿主机**：保持单一入口，由 Nginx 统一处理 TLS、体积限制、超时与缓冲。

## 关键配置

完整模板见 [`.env.example`](.env.example)（164 个键，`node scripts/ci-env-contract.mjs` 会校验 compose / Dockerfile / workflow 引用的变量都在此声明且符合六前缀白名单）。

### 端口与上游

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `NGINX_BIND_ADDR` | `127.0.0.1:8080` | **唯一对外绑定**（`host:port` 一体）。脚本一律从这里推导对外端口，不再有 `HOST_PORT` |
| `NGINX_UPSTREAM_ATLAS` | `atlas:8787` | 跨机部署时改这里 |
| `NGINX_UPSTREAM_GITGW` | `git-gateway:8000` | 同上 |
| `NGINX_UPSTREAM_S3` | `s3proxy:9000` | 同上 |
| `NGINX_UPSTREAM_PI` | `host.docker.internal:4000` | Hybrid 默认；`--profile full-docker` 时置 `pi-runner:4000` |
| `NGINX_GIT_OWNER` / `NGINX_S3_BUCKET` | `Hana-ame` / `atlas` | 单 owner 命名空间与单桶零前缀路由（须与 `GITGW_OWNER` / `S3_BUCKET` 一致，契约 `[6]` 会校验） |
| `ATLAS_PORT` / `GITGW_PORT` / `PI_BIND_ADDR` / `S3_PORT` | `8787` / `8000` / `0.0.0.0:4000` / `9000` | 各容器内监听端口 |

### 安全与密钥

| 变量 | 说明 |
| --- | --- |
| `ATLAS_NO_AUTH` / `GITGW_NO_AUTH` / `S3_NO_AUTH` / `PI_NO_AUTH` | 必须是显式 `false`（契约 `[3]` 强制）。仅 CI / 本地自测才允许置 `true` 跳过启动期密钥强度校验 |
| `ATLAS_SESSION_SECRET` | 留空则跳过 WS 会话校验。公网/多人环境**必须**配 32 位以上随机串 |
| `PI_FN_EXEC_KEY` | 函数执行密钥（**fail-closed**）：未配置时拒绝 `/fn/*` 执行（仅 `PI_NO_AUTH=true` 可跳过）；且不接受 `PI_ADMIN_KEY` / `PI_FN_ADMIN_KEY` |
| `PI_FN_ADMIN_KEY` | 函数管理密钥（**独立 fail-closed**，见 `AUDIT-LOCK-2`）：不再回退到 `PI_ADMIN_KEY`，未配置时 `/fn/manage/*` 拒绝访问 |
| `PI_TRUST_PROXY_HOPS` / `PI_TRUSTED_PROXIES` | 默认 `1` / `172.16.0.0/12`：修复经 Nginx 后全站共享同一 IP 导致误锁 |
| `PI_TRUST_X_REAL_IP` | 默认 `false`。仅当前置反代确实覆写 `X-Real-IP` 时才置 `true` |
| `GITGW_TRUST_PROXY` / `GITGW_TRUST_X_REAL_IP` | 默认 `false`（v3.3.0 起由 `true` 收紧），前置反代场景需显式打开 |

### 代理上网（受限网络）

容器内 `git-gateway` 克隆上游或查 GitHub 超时（`502` / `UND_ERR_CONNECT_TIMEOUT`）时，**按容器前缀分别配**（`ATLAS_HTTP_PROXY` / `GITGW_HTTP_PROXY` / `PI_HTTP_PROXY` / `S3_HTTP_PROXY`，另有对应的 `*_HTTPS_PROXY` / `*_NO_PROXY` / `*_NODE_USE_ENV_PROXY`）—— 不存在全局无前缀的 `HTTP_PROXY` 开关了：

```bash
ATLAS_HTTPS_PROXY=http://<proxy>:<port>
GITGW_HTTPS_PROXY=http://<proxy>:<port>
GITGW_NODE_USE_ENV_PROXY=1     # 必需：Node 内置 fetch 默认不读 env 代理变量
ATLAS_NO_PROXY=127.0.0.1,localhost,::1,172.16.0.0/12,host.docker.internal,atlas,git-gateway,pi-runner,s3proxy,nginx
```

`NO_PROXY` 漏掉容器名会让容器间调用也走代理并超时。

### GitHub 凭据（容器内零 `gh` 包）

`git-gateway` 按优先级读取：

1. `.env` 里的 `GITGW_GH_TOKEN`（历史无前缀的 `GH_TOKEN` / `GITHUB_TOKEN` 已废弃，不再识别）
2. 只读挂载的宿主机 `hosts.yml`：`${GITGW_GH_HOST_CONFIG_DIR:-${HOME}/.config/gh}:/home/node/.config/gh:ro`（Windows 可设 `GITGW_GH_HOST_CONFIG_DIR=C:/Users/<you>/AppData/Roaming/GitHub CLI`）
3. `GITGW_GH_CLI_PATH` 指定的宿主机 `gh` 可执行文件（需启用 `GITGW_USE_GH_CLI=true`）

### 内置 Atlas MCP Server（stdio）

```bash
docker exec -i atlas-canvas \
  env ATLAS_BASE_URL=http://127.0.0.1:8787 \
      ATLAS_AGENT_API_KEY=<your-agent-api-key> \
      ATLAS_DEFAULT_ROOM=atlas-main \
  node /app/atlas/dist-server/mcp-server.mjs
```

### Linux `systemd` 持久化

[`deploy/systemd/`](deploy/systemd/) 提供五个单元（`atlas-stack.target` / `atlas-stack-compose.service` / `atlas-host-pi-runner.service` / `atlas-stack-health.service` + `.timer`）：

```bash
./scripts/install-systemd-units.sh --dry   # 仅预检
./scripts/install-systemd-units.sh         # 安装、启用并启动 atlas-stack.target
```

更多历史变更与需求基线见 [`changelog/`](changelog/)。

## 生产运维陷阱

- **`--profile` 必须成对**：`pi-runner` 与沙箱是 profile-gated 的。`docker compose down -v` 若不带 `--profile full-docker`，只会清理 Core 4，`atlas-pi-runner` 会残留并占着卷。
- **`atlas-nginx` healthcheck 依赖宿主机 runner**：Hybrid 模式下先起 `pi-runner` 再 `up`，否则 nginx 永远 `unhealthy`。
- **`host.docker.internal` 已内置**：主 compose 的 `nginx` 服务自带 `extra_hosts: host-gateway`，不需要再叠加 override。
- **只读根文件系统**：`atlas-nginx` 与 `atlas-s3proxy` 都是 `read_only: true`。配置文件必须生成到 `/tmp`（`tmpfs`）或数据卷（`/data/s3`），写 `/etc` 会失败。
- **宿主机 `pi-runner` 必须绑 `0.0.0.0`**：只绑 `127.0.0.1:4000` 时容器经 `host.docker.internal` 不可达。用 `PI_RUNNER_HOST=0.0.0.0`（`*_ADDR` 优先级高于 `*_HOST`）。
- **清理 `:4000` 孤儿进程**：从手工 `nohup` 切到 `systemd` 时，旧进程会占住端口，新进程抢不到而反复重启、`systemctl is-active` 仍显示 `active`，实际响应的是旧代码旧密钥。核对：`ss -ltnp | grep ':4000 '` vs `systemctl show atlas-host-pi-runner -p MainPID`。
- **`smoke-test.sh` 会自读 `.env`**：不要再用 `set -a; source .env; set +a`，那会把你 shell 里的旧值覆盖到脚本里。

## 验证、测试与 CI

### 本地一键验收（[`scripts/verify-all.sh`](scripts/verify-all.sh)）

```bash
./scripts/verify-all.sh --unit    # 阶段 1：单元测试
./scripts/verify-all.sh --quick   # 阶段 1–3：单元 + 运行态新鲜度 + 变异校验
./scripts/verify-all.sh           # 全部 5 阶段：另加 20 项边界测试 + 4 场景冷启动（需 systemd）
```

### CI 矩阵（[`.github/workflows/ci.yml`](.github/workflows/ci.yml)）

推送 `main`、提交 PR 或 `workflow_dispatch` 触发。基础单测通过后并行运行：

| Job | 入口 | 覆盖范围 |
| --- | --- | --- |
| `test`（单元与语法） | `npm run test:unit`、`node --check`、`bash -n` | Node 18 / 20 / 22 矩阵，全仓 JS 与 Shell 语法 |
| `orthogonality & protocol`（跨仓正交与协议契约） | [`scripts/ci-architecture-orthogonality.mjs`](scripts/ci-architecture-orthogonality.mjs)、[`tests/protocolContract.test.mjs`](tests/protocolContract.test.mjs) | 五仓静态树宽/扇出/循环依赖与 ≤1,200 行路由器软上限门禁，及 SSE/MCP/S3/Git 黄金协议契约校验 |
| `config-contract`（配置契约） | `npm run test:contract`（[`scripts/ci-env-contract.mjs`](scripts/ci-env-contract.mjs)） | `.env.example` 无重复键、compose 引用的变量均已声明、workflow 引用的文件存在、无真实密钥 |
| `mutation`（安全变异） | `npm run test:mutation`（[`scripts/security-mutations.mjs`](scripts/security-mutations.mjs)） | 把安全防线逐项改回漏洞版本，验证守护测试必红（`survived=0`） |
| `ui-playwright` | [`tests/ui/`](tests/ui/) | Chromium + Playwright 13 项：种子节点、拖拽/点选、平移缩放、主题切换、`Ctrl+K`、导出下载、导入选择、`/fn/manage`、health/schema、401、WS 握手 |
| `e2e-two-containers` | `smoke-test.sh` + 20 项 boundaries | Full-Docker：Core 4 + `atlas-pi-runner`，断言跨容器可达且容器内无 `:9000` / `:4000` 回环；`ATLAS_ENABLE_PROXY` 两态各跑一遍 |
| `e2e-hybrid` | `smoke-test.sh` + 20 项 boundaries | Hybrid：Core 4 容器 + 宿主机 `pi-runner`，断言无 `atlas-pi-runner` 容器、`/pi/health` 与 `/fn/health` 经 Nginx 可达 |
| `e2e-native` | [`scripts/ci-host-stack.sh`](scripts/ci-host-stack.sh) + 20 项 boundaries | 无 Docker，原生构建并启动 5 个进程 + Nginx，含 stdio MCP 闭环 |

### 20 项 HTTP/WS 边界覆盖

| 模块 | 编号 | 核心边界 |
| --- | --- | --- |
| 统一入口与路由 | `UC-GW-01`~`03` | 路径分流、`/room` 逃逸拦截、vhost 分发、静态不可变缓存与安全头、管理页零密钥泄露 |
| Atlas 画布 | `UC-ATLAS-01`~`08` | 多房间隔离、Ops 鉴权/409 乐观锁/50 条上限/原子回滚、历史与回档、WS 握手与跨房隔离、SSRF/PDF 边界、schema/模板/级联删除、CRDT LWW 收敛、stdio MCP JSON-RPC |
| 函数引擎 | `UC-ELYFN-01`~`05` | Admin 与只读面隔离、TS 编译与 `testCases` 失败回滚、Worker 环境变量白名单、异步 `/fn/jobs/:id`、OPTIONS/删除即时下线 |
| git-gateway | `UC-GIT-01`~`04` | 只读 Smart-HTTP clone、HPP 与直接 Push 403、Patch 路径编码/符号链接/越权防投毒、公开页与 `/admin/*` 鉴权、仓库级 Prompt |

### 上游缓存失效

CI 构建前用 `git ls-remote` 取 **4 个上游仓库**（`atlas-hybrid-canvas`、`git-gateway`、`pi-runner`、`s3proxy`）的最新 commit SHA 注入 `ATLAS_BUILD_REF` / `GITGW_BUILD_REF` / `PI_BUILD_REF` / `S3_BUILD_REF`，上游无变动则直接命中 Buildx GHA 缓存；`workflow_dispatch` 可勾选 `cachebust` 强制全量重编。

CI 专用变量：`ATLAS_DISABLE_RATE_LIMIT=1` 与 `PROXY_RATE_LIMIT_PER_MIN=100000` 适配高频边界测试，本地默认不关闭限流。Playwright 仅在 Actions 中安装。

## 已知限制

- **未覆盖的测试面**：`s3proxy` 在此仓库只验证配置与端口存活（对象读写/预签名/webhook 由 s3proxy 上游仓库测试）；`pi-runner` 单测使用模拟后端；浏览器测试仅覆盖桌面 Chromium。
