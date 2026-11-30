# Atlas Workshop

单镜像、单端口（`:8080`）自托管工作台套件：通过内置无 root 权限的 Nginx 反向代理（UID `1000` / `node`）与纯 Node.js 进程管理器（`scripts/launcher.js`，零 Python 依赖），在一个容器内集成 **5 个核心服务**，并完整保留各服务**原始无前缀 URL 路径**（同时支持同端口子域名虚拟主机分流）。

## 包含服务

| 服务 | `:8080` 原始路径 | 可选虚拟主机（`Host:`） | 内部监听 / 上游 | 持久化目录（`/data`） |
| --- | --- | --- | --- | --- |
| [**atlas-hybrid-canvas**](https://github.com/Hana-ame/atlas-hybrid-canvas) | `/`、`/assets/*`、`/api/*`、`/ws*`、`/room/*`、`/r/*` | 默认主机 | `127.0.0.1:8787` | `/data/atlas` |
| [**elyfn**](https://github.com/Hana-ame/elyfn) | `/catalog`、`/jobs`、`/jobs/*`、`/manage`、`/manage/*`、`PUT/GET /:folder/:file.{js,ts}`、`POST /:folder/:fn` | `fn.*`、`elyfn.*`（含 `/`） | `127.0.0.1:3000`（或 `ELYFN_UPSTREAM`） | `/data/elyfn` |
| [**git-gateway**](https://github.com/Hana-ame/git-gateway) | `/health`、`/repos`、`/admin`、`/admin/*`、`/<owner>/<repo>`、`/<repo>/todo`、`/<repo>.git/*`、`/<repo>/patches`、`/<repo>/prs/*` | `git.*`、`git-gateway.*`（含 `/`） | `127.0.0.1:8000` | `/data/git-gateway` |
| [**pi-runner**](https://github.com/Hana-ame/pi-runner) | `/pi/health`、`/pi/ui/:room/:nodeId`、`/pi/editor/:room/:nodeId`、`/pi/admin-ui`、`/pi/overview`、`/pi/terminal/:room/:nodeId`、`/pi/public/:room/:nodeId/run`、`/pi/runs/:runId/stream`、`/pi/admin/*` | `pi.*`、`pi-runner.*`、`editor.*`（含 `/`） | `127.0.0.1:4000`（或 `PI_RUNNER_UPSTREAM`） | `/data/pi-runner` |
| [**s3proxy**](https://github.com/Hana-ame/s3proxy) | —（仅 `Host: s3.*`；路径同独立部署：`/<bucket>/<key>`） | `s3.*`、`s3proxy.*`（含 `/`） | `127.0.0.1:9000`（默认开启） | `/data/s3` |

## 快速开始

> **构建前置条件**：[`Dockerfile`](Dockerfile) 使用 BuildKit `--mount=type=bind` 聚合阶段将运行层压至 2 层。Docker 23+ 与 Compose v2 默认开启 BuildKit；旧版本 Docker 请先导出 `DOCKER_BUILDKIT=1`。

1. 复制并修改环境变量（务必替换所有 `change-me-*` 占位密钥）：

```bash
cp .env.example .env
# 编辑 .env：设置 BLUEPRINT_SAVE_KEY、AGENT_API_KEY、ELYFN_ADMIN_KEY、
# GIT_GATEWAY_ADMIN_TOKEN、PI_ADMIN_KEY、S3_SECRET_KEY，以及可选的 AUTH_SESSION_SECRET / ELYFN_EXEC_KEY
```

2. 构建并启动单容器全栈：

```bash
docker compose up -d --build
```

3. 运行冒烟与边界验证（`smoke-test.sh` 不自动读取 `.env`，需先导入变量）：

```bash
set -a && source .env && set +a
./scripts/smoke-test.sh http://127.0.0.1:8080
./scripts/run-boundaries.sh 8080
```

## 部署形态

| 形态 | 适用场景 | 启动方式 |
| --- | --- | --- |
| **All-in-One 单容器（默认）** | 本地体验、单机快速部署、CI 验证 | `docker compose up -d --build` |
| **Hybrid 混合模式（推荐生产）** | 容器跑 `atlas` + `git-gateway` + `s3proxy` + `nginx`，宿主机跑 `elyfn` + `pi-runner` 以直接调用宿主机 12 大 Coding Agent CLI 及 `gh` CLI | 先启动宿主机服务，再叠加 `docker-compose.host-*.yml` |
| **Isolated 5 容器隔离** | 多管理员或纵深防御：按服务拆分只读容器、独立卷与密钥（含 `atlas`、`elyfn`、`git-gateway`、`pi-runner`、`nginx`，不含 `s3proxy`） | `docker compose build && docker compose -f docker-compose.isolated.yml up -d` |
| **Native 纯宿主机** | 无 Docker 环境与 CI 原生全栈验证 | [`scripts/ci-host-stack.sh`](scripts/ci-host-stack.sh) |

### Hybrid 混合模式（推荐）

将 `elyfn` 和/或 `pi-runner` 运行在宿主机（支持 Linux / macOS / Windows），Docker 继续通过 `:8080` 统一对外提供零前缀反代：

```bash
# 1. 启动宿主机服务（按需启动一个或两个）
# Linux / macOS
./scripts/start-host-elyfn.sh &
./scripts/start-host-pi-runner.sh &

# Windows（任选一种，分别在两个终端运行）
node scripts/start-host-elyfn.mjs
node scripts/start-host-pi-runner.mjs
# 或 PowerShell: .\scripts\start-host-elyfn.ps1  /  .\scripts\start-host-pi-runner.ps1
# 或 CMD:        scripts\start-host-elyfn.cmd     /  scripts\start-host-pi-runner.cmd

# 2. 启动容器（禁用容器内置对应服务并反代到 host.docker.internal）
docker compose \
  -f docker-compose.yml \
  -f docker-compose.host-elyfn.yml \
  -f docker-compose.host-pi-runner.yml \
  up -d
```

* 启动脚本会自动探测宿主机 `AGY_PATH` / `PI_PATH` / `GH_CLI_PATH`（Windows 下优先 `.exe` 再 `.cmd`）。
* Linux 下若容器使用 Compose 自定义网桥，建议在 `.env` 中设置 `ELYFN_ADDR=0.0.0.0:3000`、`PI_RUNNER_ADDR=0.0.0.0:4000`（`*_ADDR` 优先级高于 `*_HOST`），确保容器经 `host.docker.internal` 可达。
* 如需让 `elyfn` Worker 调用带鉴权的宿主机 CLI（如 `gh`），请在 `.env` 显式放行白名单：Linux/macOS 设置 `ELYFN_WORKER_ENV_ALLOW=HOME,GH_CONFIG_DIR`，Windows 设置 `ELYFN_WORKER_ENV_ALLOW=USERPROFILE,APPDATA,LOCALAPPDATA`。

### Linux 宿主机 `systemd` 持久化

生产 Linux / WSL 主机可使用 [`deploy/systemd/`](deploy/systemd/) 中的单元文件（含宿主机服务守护与 2 分钟自愈看护 timer），避免手工 `nohup` 进程重启丢失：

```bash
./scripts/install-systemd-units.sh --dry   # 仅执行预检
./scripts/install-systemd-units.sh         # 安装、启用并启动 atlas-stack.target
```

更多实测数据、排障记录与冷启动验证见 [`docs/deployment-baseline.md`](docs/deployment-baseline.md)。

## 路由总览（路径与独立部署完全一致，零前缀透传）

> **硬约束**：nginx 不新增、不剥离任何服务前缀，也不做 `rewrite`。每个服务在 `:8080` 的路径必须与它单独部署时完全一致；因此 s3proxy 只能通过 `Host: s3.*` 以 `/<bucket>/<key>` 访问，单域名下没有 `/s3` 前缀。

所有外部流量统一进入容器 `:8080`（配置文件 [`config/nginx.conf`](config/nginx.conf)）：

* **单域名模式（`default_server`）**：适配 `localhost:8080` 或单域名反向代理，按精确路径、前缀（`^~`）、正则、HTTP 方法、`?format=` 与 `Accept` 请求头无损分流。
* **子域名虚拟主机模式（同端口 `:8080`，完全消除 `GET /` 等路径歧义）**：
  * `Host: fn.*` 或 `elyfn.*` → 全路径直达 `elyfn`
  * `Host: git.*` 或 `git-gateway.*` → 全路径直达 `git-gateway`
  * `Host: pi.*`、`pi-runner.*` 或 `editor.*` → 全路径直达 `pi-runner`
  * `Host: s3.*` 或 `s3proxy.*` → 全路径直达 `s3proxy`（SigV4 / 公共读桶，零前缀）

![Atlas Workshop Path Ownership Diagram](docs/path-ownership.svg)

### 单端口 `:8080` location 映射（与 [`config/nginx.conf`](config/nginx.conf) 一致）

| nginx 匹配 | 上游 | 说明 |
| --- | --- | --- |
| `= /`、`^~ /assets/`、`^~ /api/`、`^~ /ws`、`^~ /room/`、`^~ /r/`、`/` 兜底 | `atlas` | 画布、REST/Agent API、PDF、storage、proxy、WebSocket |
| `^~ /pi/` | `pi-runner` | 会话、编辑器、管理台、终端、SSE |
| `= /catalog`、`= /jobs`、`^~ /jobs/`、`= /manage`、`^~ /manage/`、`~ ^/<folder>/<file>.(js\|ts)$` | `elyfn` | 函数目录、异步 Job、管理页、函数读写 |
| `= /health`、`= /repos`、`= /admin`、`^~ /admin/`、`~ ^/.+/patches$`、`~ ^/.+/(info/refs\|git-upload-pack\|git-receive-pack\|todo\|prs\|prs/<n>/(ci\|logs)\|actions/jobs/<id>/logs)$` | `git-gateway` | 健康、仓库列表、管理、Patch、Smart-HTTP、PR/CI |
| `~ ^/<owner>/<repo>$` | `git-gateway` 或 `atlas` | 浏览器 `Accept: text/html` → Atlas 房间；CLI/API → 仓库引导页 |
| `Host: fn.*` / `elyfn.*` 的 `location /` | `elyfn` | 零前缀 vhost |
| `Host: git.*` / `git-gateway.*` 的 `location /` | `git-gateway` | 零前缀 vhost |
| `Host: pi.*` / `pi-runner.*` / `editor.*` 的 `location /` | `pi-runner` | 零前缀 vhost |
| `Host: s3.*` / `s3proxy.*` 的 `location /` | `s3proxy` | 零前缀 vhost |

> `/api/storage/*`、`/api/pdf/*`、`/api/proxy/*`、`/api/agent/*`、`/api/rooms/*` 都先落到 `^~ /api/` → Atlas，再由 Atlas 内部路由；它们不是独立的 nginx location。

### 单域名路径消歧规则

1. **`GET /`**：单域名下始终由 **Atlas Hybrid Canvas** 提供；访问 `elyfn` 或 `git-gateway` 根路径请使用 `Host: fn.*` / `Host: git.*`。
2. **两段路径 `GET /<seg1>/<seg2>`（不含 `.js`/`.ts` 后缀）**：
   * 浏览器请求（`Accept` 含 `text/html` 且未带 `?format=`）→ **Atlas** 房间 `/<seg1>/<seg2>`。
   * CLI / API / Agent（`Accept: */*`、`application/json`、`text/markdown`）或带 `?format=md` / `?format=json` → **git-gateway** 仓库引导页。
   * 若 Atlas 房间名与仓库名重合，可在浏览器中使用 `/room/<owner>/<repo>` 显式访问画布。
3. **两段路径 `POST` / `OPTIONS /<seg1>/<seg2>`**：统一分发到 **elyfn** 函数调用面。
4. **`git-gateway` 自定义别名（`REPO_ALIASES`）**：子端点（`/<alias>/todo`、`/<alias>/patches`、`/<alias>.git/*`、`/<alias>/prs/*`）在单域名下直接可用；非两段格式的裸路径 `GET /<alias>` 需通过 `Host: git.*` 访问。
5. **保留前缀**：单域名下 Atlas 房间不能以 `/manage/`、`/admin/`、`/pi/` 开头，且不占用 `/health`、`/catalog`、`/jobs`、`/repos`。

## 完整合法路径与访问权限参考

所有服务在单端口 `:8080` 下均按统一的三档权限模型标注：**匿名 Client**（无需凭据）、**带 Auth**（需执行/会话/贡献者 Key，部分开关默认匿名或关闭）、**Admin**（管理员专属高权限 Key）。

### 1. `atlas-hybrid-canvas`（`127.0.0.1:8787`）

#### 前端页面、房间与实时协作

| 方法 / 协议 | 合法路径 | Nginx 匹配条件 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/` | 默认主机（`= /`） | Atlas Hybrid Canvas 前端入口（默认房间 `atlas-main`）。 |
| `GET` | `/assets/*` | 默认主机（`^~ /assets/`） | Vite 构建的不可变静态资源（1 年缓存 + 安全头）。 |
| `GET` | `/room/<roomPath>`、`/r/<roomPath>` | 默认主机（`^~ /room/`、`^~ /r/`） | 显式房间路由（如 `/room/team/design`）。 |
| `GET` | `/<seg1>`（非保留路径）、`/<seg1>/<seg2>`（HTML）、多段非 git 路径 | 默认主机兜底 / 两段 `Accept: text/html` 无 `?format=` | Atlas SPA 房间 URL。 |
| `WS` | `/ws`、`/ws/<roomPath>` | 默认主机（`^~ /ws`，HTTP `101` Upgrade） | CRDT 实时房间协作（`/ws/<room>?cid=<id>` 或 `?room=`）与 WS RPC 通道。 |

#### REST、Agent、存储、代理与 PDF 接口（`^~ /api/`）

| 方法 | 合法路径 | 访问权限 | 鉴权方式 | 说明 |
| --- | --- | --- | --- | --- |
| `GET` | `/api/health` | **匿名 Client** | 无 | 存活探针（`{ ok, status, uptimeSec, authMode }`）。 |
| `GET` | `/api/agent/schema` | **匿名 Client** | 无 | 面向 AI Agent 的自描述工具 Schema 与内置模板目录。 |
| `GET` | `/api/storage/status`、`/api/storage/files/*` | **匿名 Client** | 无 | 查询存储状态与读取已上传对象文件。 |
| `POST` | `/api/auth/session` | **带 Auth** | 同源 / CORS `Origin` | 当配置 `AUTH_SESSION_SECRET` 时签发 1 小时 HMAC 会话令牌与 Cookie。 |
| `GET` | `/api/room/stats`、`/api/rooms` | **带 Auth**（未设 secret 时匿名） | `atlas_session` | 查询活跃 WS 房间统计与持久化房间列表。 |
| `GET` | `/api/blueprint`、`/api/rooms/<roomPath>/blueprint` | **带 Auth**（未设 secret 时匿名） | `atlas_session` | 读取房间权威蓝图与 `serverRevision`。 |
| `GET` | `/api/history`、`/api/rooms/<roomPath>/history` | **带 Auth**（未设 secret 时匿名） | `atlas_session` | 查询房间版本历史（支持 `?nodeId=` 单组件过滤）。 |
| `GET` | `/api/agent/state`、`/api/rooms/<roomPath>/agent/state` | **带 Auth / Admin** | `X-Agent-Api-Key` / `X-Blueprint-Save-Key` | 刷盘待处理 WS 编辑并返回紧凑房间状态（`?full=1` 返回完整蓝图）。 |
| `POST` | `/api/ops`、`/api/rooms/<roomPath>/ops` | **带 Auth / Admin** | `X-Agent-Api-Key` / `X-Blueprint-Save-Key` | 原子批量操作（单次最多 50 条，`expectedRevision` 乐观锁与 `dryRun`）。 |
| `POST` | `/api/rollback`、`/api/rooms/<roomPath>/rollback` | **带 Auth / Admin** | `atlas_session` / `X-Agent-Api-Key` / `X-Blueprint-Save-Key` | 回档至指定 `version` 并向 WS 成员广播。 |
| `POST` | `/api/storage/upload`、`/api/storage/fetch-url` | **带 Auth** | `atlas_session` / `STORAGE_FETCH_KEY` | 上传对象到 `s3proxy` 或拉取外链转存（`fetch-url` 需开启第三方代理）。 |
| `GET` / `POST` | `/api/proxy/status`、`/api/proxy`、`/api/proxy/binary` | **带 Auth / Admin** | `atlas_session` / `X-Proxy-Access-Key` / `X-Blueprint-Save-Key` | 防 SSRF 出站代理（`ENABLE_THIRD_PARTY_PROXY` 默认关闭返回 `403`）。 |
| `POST` / `GET` | `/api/pdf/upload`、`/unpack*`、`/:id`、`/:id/meta`、`/:id/page/:page` | **带 Auth**（未设 secret 时匿名） | `atlas_session` | 上传/拉取 PDF（上限 50 MB）并用 `pdftoppm` 拆页渲染 PNG。 |
| `POST` | `/api/blueprint/publish`、`/api/rooms/<roomPath>/blueprint/publish` | **Admin** | `X-Blueprint-Save-Key`（+ 会话） | 发布房间蓝图基线、写入历史并同步在线 WS 成员。 |

### 2. `elyfn`（`127.0.0.1:3000` 或 `ELYFN_UPSTREAM`）

目录名与函数/文件名仅允许 `[a-zA-Z0-9_-]+`，源码上传支持 `.js` / `.ts`。

| 方法 | 合法路径 | Nginx 匹配条件 | 鉴权头 | 说明 |
| --- | --- | --- | --- | --- |
| `GET` | `/` | 仅 `Host: fn.*` / `elyfn.*` | 无 | 引擎状态 JSON。 |
| `GET` | `/catalog` | `= /catalog`（或 `Host: fn.*`） | `Authorization: Bearer <ELYFN_EXEC_KEY>`（未配置则公开） | 已部署可调用函数只读目录（不含源码）。 |
| `GET` | `/jobs`、`/jobs/:id` | `= /jobs`、`^~ /jobs/`（或 `Host: fn.*`） | `Authorization: Bearer <ELYFN_EXEC_KEY>`（未配置则公开） | 查询最近异步任务列表或轮询单个后台任务状态与结果。 |
| `GET` | `/manage`、`/manage/` | `= /manage`、`^~ /manage/`（或 `Host: fn.*`） | 无（仅 HTML 外壳） | 可视化开发控制台（在浏览器中输入 `ELYFN_ADMIN_KEY`）。 |
| `GET` | `/manage/list` | `^~ /manage/`（或 `Host: fn.*`） | `Authorization: Bearer <ELYFN_ADMIN_KEY>` | 列出 `/data/elyfn` 下所有目录与 `.js` 模块。 |
| `DELETE` | `/manage/<folder>/<filename>` | `^~ /manage/`（或 `Host: fn.*`） | `Authorization: Bearer <ELYFN_ADMIN_KEY>` | 原子删除对应编译产物与源码并即时下线。 |
| `PUT` | `/<folder>/<filename>.js`、`.ts` | 正则 `^/[a-zA-Z0-9_-]+/[a-zA-Z0-9_-]+\.(js\|ts)$` | `Authorization: Bearer <ELYFN_ADMIN_KEY>` | 上传 multipart `file`，编译 `.ts` 并在隔离测试池运行 `testCases`，失败自动回滚。 |
| `GET` | `/<folder>/<filename>.js`、`.ts` | 同上 | `Authorization: Bearer <ELYFN_ADMIN_KEY>` | 下载已存储的 `.js` / `.ts` 源码。 |
| `POST` | `/<folder>/<filename>`（可带或不带 `.js`/`.ts`） | 正则或两段 `POST` 分流 | `Authorization: Bearer <ELYFN_EXEC_KEY>`（未配置则公开） | 在受内存/超时限制的 `worker_threads` 池中执行 `main(payload)`（支持 `?async=1` / `X-Elyfn-Async: 1`）。 |

### 3. `git-gateway`（`127.0.0.1:8000`）

`<repo_path>` 对应白名单中的 `<owner>/<repo>`（默认规则见 [`config/repos.txt`](config/repos.txt)）或 `REPO_ALIASES` 别名。

| 方法 | 合法路径 | Nginx 匹配条件 | 鉴权头 | 说明 |
| --- | --- | --- | --- | --- |
| `GET` | `/` | 仅 `Host: git.*` / `git-gateway.*` | 无 | 网关发现信息 JSON。 |
| `GET` | `/repos` | `= /repos`（或 `Host: git.*`） | 无 | 白名单仓库与别名只读目录。 |
| `GET` | `/health` | `= /health`（或 `Host: git.*`） | 无 | 健康状态、GitHub 凭据来源（`gh_hosts_yml` / `gh_cli` / `env`）与规则计数。 |
| `GET` | `/admin`、`/admin/` | `= /admin`、`^~ /admin/` | 无（仅 HTML 外壳） | Prompt、TODO、仓库发现与 GitHub 鉴权诊断控制台（零密钥泄露）。 |
| `GET`、`PUT` | `/admin/prompt` | `^~ /admin/`（或 `Host: git.*`） | `Authorization: Bearer <ADMIN_TOKEN>`（或 `X-Admin-Token`） | 读写全局 Agent 引导 Prompt。 |
| `GET`、`PUT`、`DELETE` | `/admin/<repo_path>/prompt` | `^~ /admin/`（或 `Host: git.*`） | `Authorization: Bearer <ADMIN_TOKEN>` | 读写或删除单仓库 Prompt 覆盖。 |
| `GET`、`PUT` | `/admin/<repo_path>/todo` | `^~ /admin/`（或 `Host: git.*`） | `Authorization: Bearer <ADMIN_TOKEN>` | 读写仓库持久化 TODO Markdown。 |
| `GET` | `/<owner>/<repo>` | 两段 `GET` 非 HTML 或带 `?format=`（或 `Host: git.*`） | 无 | 渲染 Agent 引导说明与 TODO 快照（默认 Markdown，支持 `?format=json`）。 |
| `GET` | `/<repo_path>/todo` | 正则 `^/.+/todo$` | 无 | 读取仓库实时 TODO（Markdown / JSON）。 |
| `GET`、`POST` | `/<repo_path>(.git)/info/refs`、`git-upload-pack` | 后缀正则 | 无（`git-receive-pack` 恒 `403`） | 只读 Git Smart-HTTP `clone` / `fetch` 代理，严格禁止直接 `git push`。 |
| `POST` | `/<repo_path>/patches` | 正则 `^/.+/patches$` | **默认匿名 Client；配 `PATCH_KEYS`/`PATCH_API_KEY` 后需带 Auth**（`ADMIN_TOKEN` 放行） | 校验权限与补丁黑名单，隔离 worktree 应用并自动创建/复用 GitHub PR。 |
| `GET` | `/<repo_path>/prs`、`prs/<n>/ci`、`prs/<n>/logs`、`actions/jobs/<job_id>/logs` | 后缀正则 | 无 | 查询 PR 列表、聚合 CI 状态与脱敏后的失败 Job 日志。 |

### 4. `pi-runner`（`127.0.0.1:4000` 或 `PI_RUNNER_UPSTREAM`）

统一接入 12 大 Coding Agent CLI，经由 `:8080` 的 `^~ /pi/` 前缀零前缀透传（同时支持虚拟主机 `Host: pi.*`、`pi-runner.*`、`editor.*`），由 `pi-runner` 自行控制 `PI_FRAME_ANCESTORS` CSP 嵌入策略：

| 方法 | 合法路径 | 鉴权与权限边界 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/pi/health` | 无 | 健康检查与宿主机各 Agent CLI 安装状态探测。 |
| `GET` | `/pi/ui/:room/:nodeId`（别名 `/pi/session/:room/:nodeId`） | UI 外壳公开 | 单会话独立 Harness HTML 控制台。 |
| `GET` | `/pi/editor/:room/:nodeId` | UI 外壳公开 | 独立代码编辑器与 Diff 站点（L1 一键唤起本机/SSH VS Code + L2 Monaco Editor & DiffEditor，支持 `?file=` 与 `?tab=diff`）。 |
| `GET` | `/pi/admin-ui`（别名 `/pi/backends`） | UI 外壳公开 | 12 大 Agent 网关探知、协议切换与在线联调控制台。 |
| `GET` | `/pi/overview`（别名 `/pi/timeline`、`/pi/traces`） | UI 外壳公开 | 多会话总览与多泳道时间线控制台。 |
| `GET` | `/pi/terminal/:room/:nodeId` | UI 外壳公开 | 独立 Web 终端透传页（配套 `protocol: "terminal"`）。 |
| `POST` | `/pi/public/:room/:nodeId/run` | 访客受限模式 | 校验 Atlas 权威底座白名单，工具集锁定只读。 |
| `GET` | `/pi/runs/:runId/stream` | 按会话鉴权 | 实时 SSE 事件流（Nginx 关闭缓冲，超时 3600s）。 |
| `*` | `/pi/admin/*` | `PI_ADMIN_KEY`（与 `AGENT_API_KEY` 严格分离） | 管理员高权限接口（含全局多路复用 SSE `/pi/admin/events/stream`、会话控制与文件/Git 操作），内置渐进式 IP 防爆破锁定。 |

### 5. `s3proxy`（`127.0.0.1:9000`；仅 `Host: s3.*` vhost，单域名不加前缀）

默认开启（`ENABLE_S3_STORAGE=true`），首次启动根据 `.env` 自动生成 `/data/s3/config.json`（权限 `0600`），为 atlas 提供 S3 兼容对象存储与本地热池（`/data/s3/hot`）。填写 `S3_COLD_ENDPOINT` 与 `S3_COLD_BUCKET` 后自动启用远程 S3/R2 冷池分层代理。

**文件怎么上传 / 下载**

* **应用层（带登录态，推荐）**：`POST /api/storage/upload` 上传对象；`GET /api/storage/files/<key>` 下载；`POST /api/storage/fetch-url` 由服务端拉取外链后转存（需开启第三方代理）。
* **S3 客户端（AWS SigV4）**：请求 `http://<host>:8080/<bucket>/<key>`，并带 `Host: s3.<host>`；路径与独立部署一致，不做前缀剥离。适合 AWS CLI / rclone / 预签名 URL。
* **不提供 `/s3/` 前缀**：打包 `:8080` 的路径必须与单服务独立部署完全一致，s3proxy 独立部署的路径就是 `/<bucket>/<key>`，因此只能在 `Host: s3.*` 下访问。
* **不把 9000 直接映射到宿主机**：保持单一入口，由 nginx 统一处理 TLS、请求体大小、超时与缓冲。

## 关键配置与运维注意事项

### 环境变量要点（完整模板见 [`.env.example`](.env.example)）

* **Atlas 前端与代理**：
  * `VITE_BACKEND_WS_URL` 默认 `/ws`，运行时自动解析为 `ws(s)://<current-host>/ws`，同一镜像无需重编即可用于 `localhost`、局域网 IP 或外部 HTTPS 反代；如需指定固定外部 WS 地址，修改后执行 `docker compose up -d --build`。
  * `VITE_FORCE_BACKEND_PROXY` 默认 `false`，浏览器直连同源 `elyfn` / `git-gateway`；`ENABLE_THIRD_PARTY_PROXY` 默认 `false`（`.env.example` 中 `PROXY_ALLOWED_HOSTS` 默认仅放行 `api.github.com`）。
  * `AUTH_SESSION_SECRET` 留空时会跳过 WebSocket 会话校验；公网或多人环境务必配置 32 位以上随机密钥。
* **GitHub 凭据借用（容器内零 `gh` 包）**：`git-gateway` 按以下优先级读取 GitHub 凭据：
  1. **环境变量 Token**：在 `.env` 设置 `GH_TOKEN` 或 `GITHUB_TOKEN`。
  2. **宿主机 `gh` OAuth 配置挂载**：`docker-compose.yml` 默认只读挂载 `${GH_HOST_CONFIG_DIR:-${HOME}/.config/gh}:/home/node/.config/gh:ro`（纯 Node 解析 `hosts.yml`；Windows 可设 `GH_HOST_CONFIG_DIR=C:/Users/<you>/AppData/Roaming/GitHub CLI`）。
  3. **宿主机 `gh` 可执行文件**：通过 `GH_CLI_PATH` 指定。
* **受限网络 / 代理上网**：若容器内 `git-gateway` 访问 GitHub 超时（`502`），请在 `.env` 配置 `HTTP_PROXY`、`HTTPS_PROXY`、**`NODE_USE_ENV_PROXY=1`**（Node 内置 `fetch` 默认不读代理变量）以及包含容器内网与服务名的 `NO_PROXY`。
* **内置 Atlas MCP Server（stdio）**：

```bash
docker exec -i atlas-workshop \
  env ATLAS_BASE_URL=http://127.0.0.1:8787 \
      AGENT_API_KEY=<your-agent-api-key> \
      ATLAS_DEFAULT_ROOM=atlas-main \
  node /app/atlas/dist-server/mcp-server.mjs
```

### 生产运维常见陷阱

* **Healthcheck 与 `/catalog` 鉴权**：当配置了 `ELYFN_EXEC_KEY` 时，`GET /catalog` 无鉴权头会返回 `401`。[`docker-compose.yml`](docker-compose.yml) 已在 healthcheck 中使用容器内展开的 `-H "Authorization: Bearer $$ELYFN_EXEC_KEY"`（避免 `docker compose config` 泄露明文密钥），并设置 `start_period: 90s` 覆盖宿主机服务慢启动。
* **Linux 下的 `host.docker.internal`**：主 [`docker-compose.yml`](docker-compose.yml) 已内置 `extra_hosts: ["host.docker.internal:host-gateway"]`，确保无论单独使用主 compose 还是叠加 `host-*.yml` 重建，容器都能解析宿主机网关。
* **避免端口 `:3000` 孤儿进程抢占**：切换到 `systemd` 管理宿主机 `elyfn` 时，务必清理旧的手工 `nohup` 进程；否则 `systemd` 新进程抢不到端口会反复重启但状态仍显示 `active`，实际响应的是旧密钥旧代码。可用 `ss -ltnp | grep ':3000 '` 核对真实 PID 与 `systemctl show atlas-host-elyfn -p MainPID`。

## 验证、测试与 CI

### 本地一键验收（[`scripts/verify-all.sh`](scripts/verify-all.sh)）

```bash
./scripts/verify-all.sh --unit    # 仅运行单元测试
./scripts/verify-all.sh --quick   # 单元测试 + 运行态新鲜度（18 项）+ 变异校验
./scripts/verify-all.sh           # 完整 5 阶段：另加 20 项边界测试 + 4 场景冷启动（需宿主机 systemd）
```

### 测试分层与 CI 矩阵（[`.github/workflows/ci.yml`](.github/workflows/ci.yml)）

每次推送 `main`、提交 PR 或手动触发 `workflow_dispatch` 时，基础单元测试与语法检查通过后，CI 会并行运行以下校验：

| Job / 测试层 | 入口 | 覆盖范围 |
| --- | --- | --- |
| `test`（单元与语法） | `npm run test:unit`、`node --check`、`bash -n` | Node 18 / 20 / 22 矩阵，覆盖全仓 JS 与 Shell 语法 |
| `mutation`（安全变异） | `npm run test:mutation`（[`scripts/security-mutations.mjs`](scripts/security-mutations.mjs)） | 将安全与配置防线逐项改回漏洞版本，验证守护测试必红（`survived=0`） |
| `ui-playwright`（浏览器 UI） | [`tests/ui/canvas.spec.ts`](tests/ui/canvas.spec.ts)、[`tests/ui/http-ws.spec.ts`](tests/ui/http-ws.spec.ts) | Chromium + Playwright 13 项：种子节点加载、拖拽/点选节点、平移缩放、主题切换、`Ctrl+K` 搜索、导出下载、导入文件选择、elyfn 管理页、health/schema、未授权 401 与 WS 握手 |
| `e2e-all-in-one` | `smoke-test.sh` + 20 项 [`tests/boundaries.test.mjs`](tests/boundaries.test.mjs) | 5 服务 + Nginx 全内置单容器；依次测试 `ENABLE_THIRD_PARTY_PROXY=false`（默认关闭）与 `true`（SSRF 拦截）两态 |
| `e2e-hybrid` | `smoke-test.sh` + 20 项 boundaries | 容器内置 `atlas` / `git-gateway` / `s3proxy` / `nginx`，宿主机外置 `elyfn`（`:3000`）与 `pi-runner`（`:4000`） |
| `e2e-native` | [`scripts/ci-host-stack.sh`](scripts/ci-host-stack.sh) + 20 项 boundaries | 无 Docker，宿主机原生构建并启动全部 5 服务 + Nginx，含 stdio MCP 闭环 |

### 已验证能力摘要（20 项 HTTP/WS 边界）

| 模块 | 用例编号 | 已验证核心边界 |
| --- | --- | --- |
| 统一入口与路由 | `UC-GW-01` ~ `03` | 两段路径分流、`/room` 逃逸拦截、虚拟主机分发、静态不可变缓存与安全头、管理页零密钥泄露 |
| Atlas 画布 | `UC-ATLAS-01` ~ `08` | 多房间隔离、Agent Ops 鉴权/409 乐观锁/50 条上限/原子回滚、单节点历史与管理员回档、WS 握手与跨房隔离、SSRF/PDF 边界、schema/模板/级联删除、CRDT LWW 收敛、stdio MCP JSON-RPC 闭环 |
| elyfn 函数引擎 | `UC-ELYFN-01` ~ `05` | Admin 与只读调用面隔离、TS 编译与 `testCases` 失败原子回滚、Worker 环境变量白名单隔离、异步任务 `/jobs/:id`、OPTIONS/删除即时下线 |
| git-gateway | `UC-GIT-01` ~ `04` | 只读 Smart-HTTP clone、HPP 与直接 Push 403、Patch 路径编码/符号链接/越权防投毒、公开页与 `/admin/*` 鉴权、仓库级 Prompt 覆盖与清理 |

### 当前未覆盖范围与构建说明

* **未覆盖项**：`s3proxy` 仅验证配置与 `:9000` 端口监听（对象上传/预签名/webhook 在 `s3proxy` 上游仓库测试）；`pi-runner` 单测使用模拟后端且暂无 Playwright UI 测试；浏览器测试目前仅覆盖桌面端 Chromium。
* **上游实时缓存失效**：CI Docker 构建前会通过 `git ls-remote` 获取 5 个上游仓库最新 commit SHA 注入 `*_CACHEBUST`，上游无变动时直接命中 Buildx GHA 缓存；手动触发 `workflow_dispatch` 时可勾选 `cachebust` 强制全量重编。
* **CI 专用变量**：CI 中会设置 `ATLAS_DISABLE_RATE_LIMIT=1` 与 `PROXY_RATE_LIMIT_PER_MIN=100000` 以适配高频边界测试，本地默认不关闭限流。Playwright 仅在 GitHub Actions 中按需安装，本地无需预装浏览器。