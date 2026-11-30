# Atlas Workshop — Single-Container, Single-Port Suite

Single Docker image & container bundling all three services behind an internal Nginx reverse proxy exposing **only port `8080`**, preserving each service's **original unprefixed URL paths** (plus optional subdomain virtual-host routing on the same port).

| Service | Original Paths on Port `8080` | Optional Virtual Host (`Host:`) | Internal Bind | Persistent Data (`/data`) |
| --- | --- | --- | --- | --- |
| [**atlas-hybrid-canvas**](https://github.com/Hana-ame/atlas-hybrid-canvas) | `/`, `/assets/*`, `/api/*`, `/ws*`, `/room/*`, `/r/*` | default host | `127.0.0.1:8787` | `/data/atlas` |
| [**elyfn**](https://github.com/Hana-ame/elyfn) | `/catalog`, `/jobs`, `/jobs/*`, `/manage`, `/manage/*`, `PUT/GET /:folder/:file.{js,ts}`, `POST /:folder/:fn` | `fn.*` / `elyfn.*` (incl. `/`) | `127.0.0.1:3000` (or `ELYFN_UPSTREAM`) | `/data/elyfn` |
| [**git-gateway**](https://github.com/Hana-ame/git-gateway) | `/health`, `/repos`, `/admin`, `/admin/*`, `/<owner>/<repo>`, `/<repo>/todo`, `/<repo>.git/*`, `/<repo>/patches`, `/<repo>/prs/*` | `git.*` / `git-gateway.*` (incl. `/`) | `127.0.0.1:8000` | `/data/git-gateway` |
| [**pi-runner**](https://github.com/Hana-ame/pi-runner) | `/pi/health`, `/pi/public/:room/:nodeId/run`, `/pi/runs/:runId/stream`, `/pi/admin/*` | `pi.*` / `pi-runner.*` (incl. `/`) | `127.0.0.1:4000` (or `PI_RUNNER_UPSTREAM`) | `/data/pi-runner` |

---

## Quick Start

```bash
cp .env.example .env
# Edit secrets in .env (BLUEPRINT_SAVE_KEY, AGENT_API_KEY, ELYFN_ADMIN_KEY, GIT_GATEWAY_ADMIN_TOKEN, etc.)

docker compose up -d --build
```

Verify all three services through the single exposed port:

```bash
./scripts/smoke-test.sh http://127.0.0.1:8080
```

> **Health probe needs auth.** `GET /catalog` requires
> `Authorization: Bearer <ELYFN_EXEC_KEY>` (see the path reference below), so the
> compose healthcheck sends that header — a bare `curl /catalog` answers `401` and
> makes the container look `unhealthy` while every real endpoint is fine.
>
> **`extra_hosts` is required on Linux.** `elyfn` and `pi-runner` run on the host
> and the container reaches them as `host.docker.internal:<port>`. That name is
> built into Docker Desktop but not into Linux Docker, so `docker-compose.yml`
> declares `extra_hosts: ["host.docker.internal:host-gateway"]`. Before v1.5.9 the
> mapping lived only in the two host-mode override files, so recreating the stack
> from the main compose file silently lost it (`/catalog` → `504`).
>
> **Never let two `elyfn` processes share port 3000.** An orphaned `nohup` instance
> keeps the port, `systemd`'s process fails to bind and restarts forever, while
> `systemctl is-active` still reports `active` — the surviving old process runs old
> code with a stale `ELYFN_EXEC_KEY`. Check with `ss -ltnp | grep ':3000 '` and
> compare the PID with `systemctl show atlas-host-elyfn -p MainPID`.

---

## 功能总览（已测试）

> 下表只列 **CI 实际执行并通过** 的能力；「测试层」对应单元测试、`tests/boundaries.test.mjs`、Playwright UI。

### 1. 统一入口与路由

| 功能 | 已验证行为 | 测试层 |
| --- | --- | --- |
| 单端口两段路径分流 | `/room/*` 与 `/<repo>/...` 共存，`/room` 逃逸被拦截 | boundaries UC-GW-01 |
| Host 虚拟主机 | `elyfn.localhost` / `git.localhost` 正确分发，`GET /` 不冲突 | boundaries UC-GW-01 |
| 静态资源与 SPA | 不可变缓存、安全头、HTTPS 协议头透传、未知路由 SPA 兜底 | boundaries UC-GW-02 |
| 管理页 | `/manage`、`/admin` 直出 HTML 外壳且零密钥泄露，API 仍受保护 | boundaries UC-GW-03 + Playwright |

### 2. Atlas 画布（`atlas-hybrid-canvas`）

| 功能 | 已验证行为 | 测试层 |
| --- | --- | --- |
| 多房间隔离 | 房间间数据互不可见，畸形房间路径拦截，管理员发布鉴权 | boundaries UC-ATLAS-01 |
| Agent ops | 鉴权、乐观锁 409、`dryRun`、单次 50 条上限、沙箱原子回滚、连线样式钳位 | boundaries UC-ATLAS-02 |
| 历史与回档 | 单组件 `?nodeId=` 精准过滤、管理员回档、版本边界 | boundaries UC-ATLAS-03 |
| WebSocket | 握手校验 400、二进制帧拒绝、同房广播、跨房隔离 | boundaries UC-ATLAS-04 |
| SSRF / 方法边界 | SSRF 拦截、405 方法边界、安全代理、PDF 文件头 | boundaries UC-ATLAS-05 |
| Agent 协作 | schema 自省、模板实例化、注释 URL 拦截、级联删节点/边 | boundaries UC-ATLAS-06 |
| CRDT | `(rev, cid)` LWW 确定性裁决，新成员全量快照 | boundaries UC-ATLAS-07 |
| stdio MCP | JSON-RPC 2.0 闭环、乐观锁冲突、`-32601/-32700` | boundaries UC-ATLAS-08（三拓扑均实跑） |
| 前端交互 | 拖节点、点选、拖画布、滚轮缩放、主题切换、`Ctrl+K` 搜索、导出下载、导入文件选择 | Playwright 13 项 |

### 3. elyfn 函数服务

| 功能 | 已验证行为 | 测试层 |
| --- | --- | --- |
| 读写分离 | Admin 管理面 vs 只读目录/调用面严格隔离 | boundaries UC-ELYFN-01 |
| 上传与回滚 | 扩展名/标识符校验、`testCases` 失败原子回滚、TypeScript 上传编译 | boundaries UC-ELYFN-02 |
| Worker 隔离 | 环境变量白名单、空体兜底、404、运行时异常不崩服 | boundaries UC-ELYFN-03 |
| 异步任务 | `?async=1` / `X-Elyfn-Async: 1` 提交、`/jobs/:id` 轮询边界 | boundaries UC-ELYFN-04 |
| 路由边界 | OPTIONS 分发、空表单 4xx、非法标识符 400、删除即时下线 | boundaries UC-ELYFN-05 |

### 4. git-gateway

| 功能 | 已验证行为 | 测试层 |
| --- | --- | --- |
| 只读 Git | Smart-HTTP clone、HPP 参数污染拦截、直接 Push 403 | boundaries UC-GIT-01 |
| Patch 防投毒 | 保留昵称 400、明文/八进制路径绕过 403、符号链接二层拦截 403、越权仓库 403 | boundaries UC-GIT-02 |
| 公开页与鉴权 | 引导页/TODO 公开读、查询越界 400、`/admin/*` 鉴权与恢复清理 | boundaries UC-GIT-03 |
| Prompt 管理 | 动态覆盖/删除、方法边界 400/404/405 | boundaries UC-GIT-04 |

### 5. 出站代理与 PDF

| 场景 | 已验证行为 | 测试层 |
| --- | --- | --- |
| 代理关闭（默认） | `/api/proxy/status.enabled=false`，`/api/proxy/binary` 一律 403 | boundaries（All-in-One 第一遍 / Native / Hybrid） |
| 代理开启 | `file://` → 400、内嵌凭据 → 400、localhost/元数据 → 403 | boundaries（All-in-One 重启后第二遍） |
| PDF | 空体/伪文件头 400、合法 PDF 200、缺失 404、两页 unpack、越界页 404 | boundaries UC-ATLAS-05 |

### 6. 部署形态

| 形态 | 已验证内容 |
| --- | --- |
| All-in-One Container | 全栈健康、smoke、20 项 boundaries（代理关/开各一遍）、MCP、UI |
| Hybrid（容器 + 宿主 elyfn/pi-runner） | 宿主服务 `0.0.0.0` 可达、`host.docker.internal` 上游、20 项 boundaries |
| Native（无 Docker） | 5 服务 + nginx 原生启动、stdio MCP、20 项 boundaries |

### 当前未覆盖

- **S3 功能级**：Atlas E2E 只验配置与 9000 端口，未跑上传/预签名/webhook（在 `s3proxy` 仓库自身测试中）
- **pi-runner 真实 Agent**：单测使用模拟后端，未接真实 `pi/claude/codex`；pi-runner 的 Web UI 暂无 Playwright
- **跨浏览器 / 移动端 / a11y / 压测**：目前仅 Chromium、桌面视口

### 每条测试的目的

#### HTTP / WS 边界（20 项）

| 用例 | 目的（防什么回归） |
| --- | --- |
| UC-GW-01 | 保证单端口多路径与 Host 虚拟主机分流正确，防止 `/room` 逃逸串到仓库路由。 |
| UC-GW-02 | 保证静态缓存、安全头、HTTPS 协议头与 SPA 兜底不回归，避免刷新 404 或混合内容。 |
| UC-GW-03 | 保证管理页只返回 HTML 外壳、不泄露密钥，同时 API 仍受鉴权保护。 |
| UC-ATLAS-01 | 防止跨房间数据泄露、畸形房间路径与未授权发布。 |
| UC-ATLAS-02 | 守住 Agent 写操作的鉴权、并发冲突 409、批量上限与失败原子回滚。 |
| UC-ATLAS-03 | 保证历史按节点精准过滤，且只有管理员能回档。 |
| UC-ATLAS-04 | 防止非法 WS 握手、二进制帧与跨房广播造成串房或服务崩溃。 |
| UC-ATLAS-05 | 防止 SSRF、错误 HTTP 方法与恶意 PDF 头绕过安全边界。 |
| UC-ATLAS-06 | 保证 Agent 自省、模板实例化、注释 URL 校验与级联删除行为一致。 |
| UC-ATLAS-07 | 保证并发 CRDT 以 `(rev, cid)` 确定性收敛，新成员能拿到全量快照。 |
| UC-ATLAS-08 | 保证内置 stdio MCP 的 JSON-RPC 闭环与错误码（-32601/-32700）正确。 |
| UC-ELYFN-01 | 防止只读调用面越权访问 Admin 管理面。 |
| UC-ELYFN-02 | 防止非法扩展名/标识符与失败上传留下脏数据。 |
| UC-ELYFN-03 | 防止 Worker 读到宿主敏感环境变量，或异常请求拖垮服务。 |
| UC-ELYFN-04 | 保证异步任务提交、状态流转与 `/jobs/:id` 轮询边界正确。 |
| UC-ELYFN-05 | 保证 OPTIONS、空表单、非法标识符、删除下线等路由边界一致。 |
| UC-GIT-01 | 防止写权限缺失与 HPP 参数污染导致仓库被直接 Push。 |
| UC-GIT-02 | 防止 patch 通过路径编码、符号链接或越权仓库向 CI 投毒。 |
| UC-GIT-03 | 保证引导页/TODO 可公开读，但 `/admin` 必须鉴权。 |
| UC-GIT-04 | 保证仓库级 Prompt 的动态覆盖、删除与方法边界正确。 |

#### 浏览器 UI / HTTP / WS（Playwright，13 项）

| 用例 | 目的（防什么回归） |
| --- | --- |
| loads canvas with seed nodes | 确认画布与种子数据能渲染，作为所有前端交互的基线。 |
| drags a node and its transform changes | 验证真实鼠标拖拽会改变节点位置，而不是只更新内部状态。 |
| clicking a node selects it | 验证点击能进入选中态，保证后续编辑/删除有正确目标。 |
| pans the canvas | 验证拖动画布可平移视口，确保大画布可导航。 |
| zooms with the mouse wheel | 验证滚轮缩放生效，防止视图控制失效。 |
| theme toggle reacts to click | 验证主题按钮能切换，保证明暗模式可用。 |
| Ctrl+K opens the search palette | 验证快捷搜索面板能打开，保证节点/坐标跳转入口可用。 |
| export blueprint triggers a JSON download | 验证导出会真正触发 JSON 下载，保证蓝图可备份。 |
| import button opens a file chooser | 验证导入会弹出文件选择器，保证蓝图可恢复。 |
| elyfn manage page renders | 验证 elyfn 管理页可访问并渲染，保证运维入口可用。 |
| health and agent schema respond | 验证探活与 Agent 契约接口公开可用。 |
| agent ops without key is rejected | 验证无密钥的写操作被拒，防止匿名改图。 |
| websocket handshake opens and closes cleanly | 验证 WS 握手成功，保证实时协作链路可用。 |

---

## Routing Overview (Zero Prefix Modification)

All traffic enters container port `8080` (`nginx`, running rootless as UID `1000` / `node`):

* **Single-host mode** (`default_server` — works on `localhost:8080` or single-hostname proxies like Cloud Shell Web Preview):
  Routes by exact path, prefix (`^~`), regex, HTTP method, `?format=`, and `Accept` header.
* **Subdomain virtual-host mode** (same port `8080`, zero path collisions including `GET /`):
  * `Host: fn.*` or `elyfn.*` → **all paths** go directly to `elyfn` (`127.0.0.1:3000`).
  * `Host: git.*` or `git-gateway.*` → **all paths** go directly to `git-gateway` (`127.0.0.1:8000`).

![Atlas Workshop Path Ownership Diagram](docs/path-ownership.svg)

---

## Complete Legal Path Reference

### 1. `atlas-hybrid-canvas` (`127.0.0.1:8787`)

#### Frontend, Rooms & Real-Time Sync

| Method / Protocol | Legal Path Set | Routing Condition (Nginx) | What It Serves |
| --- | --- | --- | --- |
| `GET` | `/` | Default host (`= /`) | Atlas Hybrid Canvas web app (`dist/index.html`, default room `atlas-main`). |
| `GET` | `/assets/*` | Default host (`^~ /assets/`) | Vite-built static JS/CSS chunks. |
| `GET` | `/room/<roomPath>`, `/r/<roomPath>` | Default host (`^~ /room/`, `^~ /r/`) | Atlas SPA routed to `<roomPath>` (e.g. `/room/team/design`). |
| `GET` | `/<seg1>` (not `/health`), `/<seg1>/<seg2>` (HTML), `/<seg1>/<seg2>/<seg3>...` (non-git suffix) | Default host fallback / 2-seg `Accept: text/html` without `?format=` | Atlas SPA room URLs (e.g. `/alpha`, `/team/design` opened in a browser). |
| `WS` | `/ws`, `/ws/<roomPath>` | Default host (`^~ /ws`, HTTP `101` Upgrade) | Real-time CRDT room collaboration (`/ws/<room>?cid=<id>` or `?room=`) and WS RPC tunnel. |

#### REST, Agent, Proxy & PDF APIs (`/api/*`, all under `^~ /api/`)

| Method | Legal Path Set | Auth Header / Cookie | What It Serves |
| --- | --- | --- | --- |
| `GET` | `/api/health` | None | Liveness probe (`{ ok, status, uptimeSec, authMode }`). |
| `POST` | `/api/auth/session` | Same-origin / CORS `Origin` | Issues signed 1h HMAC session token & `HttpOnly` cookie (`atlas_session`) when `AUTH_SESSION_SECRET` is set. |
| `GET` | `/api/room/stats` | Session auth (if enabled) | Active WS room count, member count, and RPC forward count. |
| `GET` | `/api/rooms` | Session auth (if enabled) | Lists active WS rooms and persisted room files under `/data/atlas`. |
| `GET` | `/api/blueprint`, `/api/rooms/<roomPath>/blueprint` | Session auth (if enabled) | Reads authoritative saved room blueprint & `serverRevision`. |
| `POST` | `/api/blueprint/publish`, `/api/rooms/<roomPath>/blueprint/publish` | `X-Blueprint-Save-Key` (+ session) | Publishes room blueprint baseline, writes history entry, and syncs live WS room peers. |
| `GET` | `/api/history`, `/api/rooms/<roomPath>/history` | Session auth (if enabled) | Lists saved revision history entries for a room. |
| `POST` | `/api/rollback`, `/api/rooms/<roomPath>/rollback` | `X-Blueprint-Save-Key` or `X-Agent-Api-Key` | Rolls back a room to a target `version` and broadcasts the restored blueprint to WS peers. |
| `GET` | `/api/agent/schema` | None | Self-describing JSON tool schemas and built-in widget/annotation template catalog for AI agents. |
| `GET` | `/api/agent/state`, `/api/rooms/<roomPath>/agent/state` | `X-Agent-Api-Key` (or `X-Blueprint-Save-Key`) | Flushes pending WS edits and returns compact room summary + `revision` (`?full=1` includes full blueprint). |
| `POST` | `/api/ops`, `/api/rooms/<roomPath>/ops` | `X-Agent-Api-Key` (or `X-Blueprint-Save-Key`) | Atomic batch ops (`create_from_template`, `create_widget`, `update_widget`, `delete_widget`, `create_annotation`, `update_annotation`, `delete_annotation`, `connect_edge`, `delete_edge`) with `expectedRevision` & `dryRun`. |
| `GET` | `/api/proxy/status` | Session auth (if enabled) | Reports outbound proxy allowlist, rate limit, and whether an upstream secret is configured. |
| `POST` | `/api/proxy` | `X-Proxy-Access-Key` / `X-Blueprint-Save-Key` / session | SSRF-hardened outbound HTTP proxy (DNS pinning, blocks private/metadata IPs, optional secret injection). |
| `GET` | `/api/proxy/binary` | Rate-limited (SSRF-hardened) | Proxies remote binary responses (up to 50 MB, `nosniff` content-type sanitization). |
| `POST` | `/api/pdf/upload` | Session auth (if enabled) | Uploads raw `application/pdf` binary (up to 50 MB) and returns `/api/pdf/<id>`. |
| `POST` | `/api/pdf/unpack` | Session auth (if enabled) | Fetches a remote PDF URL (SSRF-checked) and unpacks pages via `pdftoppm`. |
| `POST` | `/api/pdf/unpack-upload` | Session auth (if enabled) | Uploads raw `application/pdf` binary and unpacks pages to PNG via `pdftoppm`. |
| `GET` | `/api/pdf/:id/meta` | Session auth (if enabled) | Returns unpacked PDF metadata (`totalPages`, etc.). |
| `GET` | `/api/pdf/:id/page/:page` | Session auth (if enabled) | Renders/serves PNG image for PDF page `:page` (supports `?dpi=150\|220\|300\|400`). |
| `GET` | `/api/pdf/:id` | Session auth (if enabled) | Serves raw uploaded PDF file. |

---

### 2. `elyfn` (`127.0.0.1:3000`)

Folder and function/file identifiers match `[a-zA-Z0-9_-]+` (source uploads require `.js` or `.ts` extension).

| Method | Legal Path Set | Routing Condition (Nginx) | Auth Header | What It Serves |
| --- | --- | --- | --- | --- |
| `GET` | `/` | `Host: fn.*` or `elyfn.*` only | None | Engine status JSON (`{ "message": "elyfn FaaS Engine is Running" }`). |
| `GET` | `/catalog` | Exact `= /catalog` (or `Host: fn.*`) | `Authorization: Bearer <ELYFN_EXEC_KEY>` (open if unset) | Read-only catalog of deployed callable functions (no source code), used by Atlas `elyfn` card. |
| `GET` | `/jobs`, `/jobs/:id` | Exact `= /jobs` / `^~ /jobs/` (or `Host: fn.*`) | `Authorization: Bearer <ELYFN_EXEC_KEY>` (open if unset) | Lists recent async jobs or polls a background job's status (`running`/`completed`/`failed`) and result. |
| `GET` | `/manage`, `/manage/` | `= /manage`, `^~ /manage/` (or `Host: fn.*`) | None (UI shell only) | Visual Developer Console for uploading/editing/testing JS/TS/agy/pi/gh functions (browser enters `ELYFN_ADMIN_KEY`). |
| `GET` | `/manage/list` | `^~ /manage/` (or `Host: fn.*`) | `Authorization: Bearer <ELYFN_ADMIN_KEY>` | Lists all deployed function folders and `.js` modules in `/data/elyfn`. |
| `DELETE` | `/manage/<folder>/<filename>` | `^~ /manage/` (or `Host: fn.*`) | `Authorization: Bearer <ELYFN_ADMIN_KEY>` | Atomically deletes compiled `.js` and `.ts` source for `<folder>/<filename>`. |
| `PUT` | `/<folder>/<filename>.js`, `/<folder>/<filename>.ts` | Regex `^/[a-zA-Z0-9_-]+/[a-zA-Z0-9_-]+\.(js\|ts)$` (or `Host: fn.*`) | `Authorization: Bearer <ELYFN_ADMIN_KEY>` | Uploads multipart `file`, compiles `.ts` via `esbuild`, runs `testCases` in isolated test pool, and atomically activates function. |
| `GET` | `/<folder>/<filename>.js`, `/<folder>/<filename>.ts` | Regex `^/[a-zA-Z0-9_-]+/[a-zA-Z0-9_-]+\.(js\|ts)$` (or `Host: fn.*`) | `Authorization: Bearer <ELYFN_ADMIN_KEY>` | Downloads stored `.js` or `.ts` source file as attachment. |
| `POST` | `/<folder>/<filename>` (with or without `.js`/`.ts`) | Regex `.js\|.ts` or 2-segment `POST` `$two_seg_upstream` (or `Host: fn.*`) | `Authorization: Bearer <ELYFN_EXEC_KEY>` (open if unset) | Executes exported `main(payload)` in a memory/timeout-bounded Node `worker_threads` pool and returns JSON output. |

---

### 3. `git-gateway` (`127.0.0.1:8000`)

`<repo_path>` resolves to either `<owner>/<repo>` (default allowed repos in [config/repos.txt](config/repos.txt)) or a configured `REPO_ALIASES` mapping.

| Method | Legal Path Set | Routing Condition (Nginx) | Auth Header | What It Serves |
| --- | --- | --- | --- | --- |
| `GET` | `/` | `Host: git.*` or `git-gateway.*` only | None | Gateway discovery JSON (active rules count, aliases, and endpoint templates). |
| `GET` | `/repos` | Exact `= /repos` (or `Host: git.*`) | None | Read-only catalog of allowed repositories & aliases, used by Atlas `git-gateway` board card. |
| `GET` | `/health` | Exact `= /health` (or `Host: git.*`) | None | Gateway health, GitHub token source (`gh_hosts_yml` / `gh_cli` / `env`), `github_token_hint`, `content_store` persistence mode, and rule count. |
| `GET` | `/admin`, `/admin/` | `= /admin`, `^~ /admin/` (`Accept: text/html`, no `?format=json`) | None (UI shell only) | Visual Admin Console for prompts, repo TODOs, repo discovery, and GitHub auth diagnostics (zero secrets embedded). |
| `GET`, `PUT` | `/admin/prompt` | `^~ /admin/` (or `Host: git.*`) | `Authorization: Bearer <ADMIN_TOKEN>` (or `X-Admin-Token`) | Reads or updates the persistent global agent onboarding prompt. |
| `GET`, `PUT`, `DELETE` | `/admin/<repo_path>/prompt` | `^~ /admin/` (or `Host: git.*`) | `Authorization: Bearer <ADMIN_TOKEN>` | Reads, overrides, or deletes a repository-specific agent prompt. |
| `GET`, `PUT` | `/admin/<repo_path>/todo` | `^~ /admin/` (or `Host: git.*`) | `Authorization: Bearer <ADMIN_TOKEN>` | Reads or updates a repository's persistent TODO Markdown list. |
| `GET` | `/<owner>/<repo>` (any `<repo_path>` on `Host: git.*`) | 2-segment `GET` when `Accept` lacks `text/html` or `?format=` is set (or `Host: git.*`) | None | Rendered agent instructions + TODO snapshot (`text/markdown`, or JSON via `?format=json` / `Accept: application/json`). |
| `GET` | `/<repo_path>/todo` | Suffix regex `^/.+/todo$` (or `Host: git.*`) | None | Live repository TODO list (`text/markdown`, or JSON via `?format=json`). |
| `GET`, `POST` | `/<repo_path>(.git)/info/refs`, `/<repo_path>(.git)/git-upload-pack` | Suffix regex (or `Host: git.*`) | None (`git-receive-pack` always `403`) | Read-only Git Smart-HTTP `git clone` / `git fetch` proxy (`git push` strictly blocked). |
| `POST` | `/<repo_path>/patches` | Suffix regex `^/.+/patches$` (or `Host: git.*`) | None (`nickname` + `base_branch` in query/JSON) | Validates patch (blocks `.github/workflows/*` & `.github/actions/*`), applies in isolated worktree, pushes `<nickname>/<base_branch>`, and opens/reuses a GitHub PR. |
| `GET` | `/<repo_path>/prs` | Suffix regex `^/.+/prs$` (or `Host: git.*`) | None | Lists PRs for the repository (supports `?state=`, `?nickname=`, `?base_branch=`, `?limit=`). |
| `GET` | `/<repo_path>/prs/<n>/ci` | Suffix regex `^/.+/prs/[0-9]+/ci$` (or `Host: git.*`) | None | Returns aggregated CI/CD status (`passed`/`failed`/`running`/`none`) and failed job list for PR `#<n>`. |
| `GET` | `/<repo_path>/prs/<n>/logs` | Suffix regex `^/.+/prs/[0-9]+/logs$` (or `Host: git.*`) | None | Streams sanitized failed CI job logs for PR `#<n>` (`?tail=`, `?all=1`, `?format=json`). |
| `GET` | `/<repo_path>/actions/jobs/<job_id>/logs` | Suffix regex `^/.+/actions/jobs/[0-9]+/logs$` (or `Host: git.*`) | None | Fetches sanitized log output for a specific GitHub Actions job ID. |

### Single-Host Disambiguation Notes
1. **`GET /`**: Always served by **Atlas Hybrid Canvas** on a single hostname; use `Host: fn.*` or `Host: git.*` to hit `elyfn` or `git-gateway` root `/`.
2. **2-segment `GET /<seg1>/<seg2>` (without `.js`/`.ts`)**:
   * Browser page load (`Accept: text/html` and no `?format=` query param) → **Atlas Hybrid Canvas** room `/<seg1>/<seg2>`.
   * CLI / API / Agent (`Accept: */*`, `application/json`, `text/markdown`) or browser with `?format=md` / `?format=json` → **git-gateway** repo landing page.
   * To open an Atlas room whose path matches a repository name in a browser, prefix with `/room/` (e.g. `/room/Hana-ame/elyfn`).
3. **1-segment or 3+-segment `git-gateway` custom aliases (`REPO_ALIASES`)**:
   * Sub-endpoints (`/<alias>/todo`, `/<alias>/patches`, `/<alias>.git/...`, `/<alias>/prs/...`) work on a single host; the bare `GET /<alias>` landing page requires `Host: git.*` if `<alias>` is not 2 segments (`<owner>/<repo>`).
4. **Reserved single-host prefixes**: Atlas rooms cannot start with `/manage/` or `/admin/`, and Atlas does not reserve `/health`.

---

## Configuration Notes

* **Atlas Frontend Backend Mode (`VITE_BACKEND_WS_URL`) & Direct CORS (`VITE_FORCE_BACKEND_PROXY`)**:
  * `VITE_BACKEND_WS_URL` defaults to `/ws` (auto-resolving `ws(s)://<current-host>/ws` at runtime), so the same Docker image works across `localhost`, LAN IPs, HTTPS reverse proxies, and Cloud Shell without rebuilding.
  * `VITE_FORCE_BACKEND_PROXY` defaults to `false` in Docker so Atlas HTTP buttons and `ApiPollerBlock` fetch same-origin paths (such as `elyfn` and `git-gateway`) and CORS-enabled URLs directly from the browser instead of forcing `/api/proxy` (`PROXY_ALLOWED_HOSTS` defaults to `httpbin.org,api.github.com` in `.env.example`; Nginx preserves upstream `X-Forwarded-Proto` for external TLS proxies, and `entrypoint.sh` warns if default `change-me-*` keys are still in use).
  * When exposing via HTTPS or a non-localhost domain (e.g. reverse proxy or Cloud Shell Web Preview), set `VITE_BACKEND_WS_URL` in `.env` and rebuild:
    ```bash
    VITE_BACKEND_WS_URL=wss://your-domain.example/ws docker compose up -d --build
    ```
* **`git-gateway` Base URL & Repo Rules**:
  Leave `GIT_GATEWAY_PUBLIC_URL` empty to auto-infer the scheme & host from request headers (`TRUST_PROXY_HEADERS=true`), or set it explicitly (without any `/git` suffix).
  Default repo rules are seeded from [config/repos.txt](config/repos.txt) to `/data/git-gateway/repos.txt` on first boot.
* **GitHub Auth Borrowing for `git-gateway` (Zero `gh` Package Installed in Docker)**:
  The Docker image intentionally omits `gh` (`apt` GitHub CLI) and resolves GitHub credentials cleanly in priority order:
  * **Option 1 (Host `gh` `hosts.yml` mount)**: [docker-compose.yml](docker-compose.yml) mounts `${GH_HOST_CONFIG_DIR:-${HOME:-${USERPROFILE:-.}}/.config/gh}:/home/node/.config/gh:ro` (`git-gateway` parses `hosts.yml` in pure Node, reporting `github_token_source: "gh_hosts_yml"`). On Windows where native `gh` stores auth in `%APPDATA%\GitHub CLI`, set `GH_HOST_CONFIG_DIR=C:/Users/<you>/AppData/Roaming/GitHub CLI` in `.env` (or use `GH_TOKEN`).
  * **Option 2 (Host `gh` binary via `GH_CLI_PATH`)**: Bind/point `GH_CLI_PATH` to host `gh` if needed.
  * **Option 3 (Token env var)**: Set `GH_TOKEN` or `GITHUB_TOKEN` in `.env`. If none are configured, `/health` reports a clear `github_token_hint` and [scripts/entrypoint.sh](scripts/entrypoint.sh) prints a startup warning.
* **Optional Host-Deployed `elyfn` Mode (`docker-compose.host-elyfn.yml` + `scripts/start-host-elyfn.*`)**:
  Run `elyfn` directly on **Linux, macOS, or Windows** while keeping `:8080` single-port Nginx ingress inside Docker — letting uploaded `elyfn` functions invoke host Node.js and host CLIs (`agy`, `pi`, `gh` / `.exe` / `.cmd`) cleanly without baking them into the container:
  ```bash
  # Linux / macOS
  ./scripts/start-host-elyfn.sh        # or: node scripts/start-host-elyfn.mjs
  # Windows (PS)
  ./scripts/start-host-elyfn.ps1       # or: node scripts/start-host-elyfn.mjs
  # Windows (cmd)
  scripts\start-host-elyfn.cmd

  docker compose -f docker-compose.yml -f docker-compose.host-elyfn.yml up -d
  ```
  `start-host-elyfn.sh` binds to the Docker bridge IP (`docker0`, or `ELYFN_SOCKET` Unix domain socket); `start-host-elyfn.mjs` binds `docker0` on Linux or `0.0.0.0:3000` on Windows/macOS (for `host.docker.internal:3000`). All variants auto-detect `AGY_PATH` / `PI_PATH` / `GH_CLI_PATH` (preferring `.exe` before `.cmd` on Windows). To allow `elyfn` functions to run authenticated host CLIs (e.g. `gh`), opt in explicitly via `ELYFN_WORKER_ENV_ALLOW=HOME,GH_CONFIG_DIR` on Linux/macOS or `ELYFN_WORKER_ENV_ALLOW=USERPROFILE,APPDATA,LOCALAPPDATA` on Windows (or `ELYFN_FN_*` API keys).
* **Optional 4-Container Isolated Deployment (`docker-compose.isolated.yml`)**:
  While default single-container deployment assumes an Admin trust domain (`elyfn` never stores untrusted code and isolates worker env vars via allowlist), multi-admin or defense-in-depth deployments can isolate processes, volumes, secrets, and `~/.config/gh` into 4 read-only containers (`atlas`, `elyfn`, `git-gateway`, `nginx`) reusing the exact same image and zero-prefix routing:
  ```bash
  docker compose build
  docker compose -f docker-compose.isolated.yml up -d
  ```
* **Atlas MCP Server (stdio)**:
  Run the bundled MCP server inside the running container:
  ```bash
  docker exec -i atlas-workshop \
    env ATLAS_BASE_URL=http://127.0.0.1:8787 \
        AGENT_API_KEY=change-me-agent-key \
        ATLAS_DEFAULT_ROOM=atlas-main \
    node /app/atlas/dist-server/mcp-server.mjs
  ```


## 4. `pi-runner`（宿主机 Pi Coding Agent 桥接 + 单会话控制台 + Monaco 编辑器）

* **路由入口**（经由 `:8080` 零前缀透传，同时支持虚拟主机 `Host: pi.*` / `pi-runner.*` / `editor.*`）：
  * `GET /pi/health`：健康检查与宿主机 `pi` CLI 安装状态探测。
  * `GET /pi/ui/:room/:nodeId`（别名 `/pi/session/:room/:nodeId`）：单会话独立 Harness HTML 控制台。
  * `GET /pi/editor/:room/:nodeId`：独立代码编辑器与 Diff 站点（L1 一键唤起本机/SSH VS Code + L2 真 Monaco Editor & DiffEditor，支持 `?file=` 与 `?tab=diff`）。
  * `POST /pi/public/:room/:nodeId/run`：访客受限模式（校验 Atlas 权威底座白名单，工具集锁死只读）。
  * `/pi/admin/:room/:nodeId/*`：管理员高权限模式（`PI_ADMIN_KEY` 与 `AGENT_API_KEY` 严格分离，内置验证码式渐进 IP 防爆破锁定）。
* **推荐混合启动方式**（Docker 跑 `canvas + git-gateway + nginx`，宿主机跑 `host-elyfn + host-pi-runner + pi`）：
  ```bash
  # Linux / macOS
  ./scripts/start-host-elyfn.sh &
  ./scripts/start-host-pi-runner.sh &

  # Windows（分别开两个窗口，任意一种即可）
  node scripts/start-host-elyfn.mjs
  node scripts/start-host-pi-runner.mjs
  # 或： .\scripts\start-host-elyfn.ps1   /   .\scripts\start-host-pi-runner.ps1
  # 或： .\scripts\start-host-elyfn.cmd   /   .\scripts\start-host-pi-runner.cmd

  docker compose -f docker-compose.yml -f docker-compose.host-elyfn.yml -f docker-compose.host-pi-runner.yml up -d
  ```


---

## CI 自动化测试与镜像构建说明

### 测试分层

| 层 | 入口 | 覆盖内容 |
| --- | --- | --- |
| 单元 / 语法 | `npm run test:unit`、`node --check`、`bash -n` | Node 18/20/22 矩阵；全部 JS 与 shell 语法 |
| HTTP / WS 边界 | [`tests/boundaries.test.mjs`](tests/boundaries.test.mjs)（20 项） | 网关路由、Atlas Agent/WS CRDT、elyfn 读写隔离与异步 Job、git-gateway 克隆/防投毒/权限，含真实 WebSocket 握手、二进制帧拒绝、跨房隔离 |
| 浏览器 UI | [`tests/ui/canvas.spec.ts`](tests/ui/canvas.spec.ts)、[`tests/ui/http-ws.spec.ts`](tests/ui/http-ws.spec.ts) | Playwright 真实鼠标操作：拖节点、点选、拖画布、滚轮缩放、主题切换；HTTP health/schema、未授权 401、WS 握手 |
| 安全变异 | `scripts/security-mutations.mjs` | 把安全/配置防线逐个改回漏洞版本，测试必须变红 |

### 并行端到端测试矩阵（[`.github/workflows/ci.yml`](.github/workflows/ci.yml)）

每次向 `main` 推送代码、提交 PR 或手动触发 `workflow_dispatch` 时，在基础单元测试与语法检查通过后，CI 会**并行**验证以下三种部署形态（均执行 `scripts/smoke-test.sh` 与 20 项 `scripts/run-boundaries.sh`）：

| Job | 部署形态 | 说明 |
| --- | --- | --- |
| `ui-playwright` | **独立浏览器 Job** | Chromium + Playwright：拖节点、点选、拖画布、滚轮缩放、主题切换、Ctrl+K 搜索、导出下载、导入文件选择、HTTP/WS 断言（13 项） |
| `e2e-all-in-one` | **全在一个容器** | `atlas`、`git-gateway`、`s3proxy`、`elyfn`、`pi-runner`、`nginx` 全部内置于单容器；额外跑“代理关闭 / 开启”两态边界 |
| `e2e-hybrid` | **容器 + 宿主机混合** | 容器内置 `atlas`、`git-gateway`、`s3proxy`、`nginx`，宿主机外置 `elyfn`（`:3000`）与 `pi-runner`（`:4000`） |
| `e2e-native` | **不在容器（纯宿主机原生）** | 通过 [`scripts/ci-host-stack.sh`](scripts/ci-host-stack.sh) 在宿主机原生构建并启动全部 5 服务 + `nginx`（含 stdio MCP 闭环） |

#### 第三方代理：默认关闭，两态都测

`ENABLE_THIRD_PARTY_PROXY` 默认保持 `false`，CI 不默认打开：

1. 第一遍 boundaries 在**关闭态**运行：断言 `/api/proxy/status.enabled === false`，`/api/proxy/binary` 返回 **403**。
2. `e2e-all-in-one` 随后 `docker compose down -v`，向 `.env` 追加 `ENABLE_THIRD_PARTY_PROXY=true` 重启，再跑一遍 boundaries：此时才断言 SSRF 细节（`file://` / 内嵌凭据 → 400，localhost / 元数据 → 403）。

#### CI 专用环境变量

以下值只写在 GitHub Actions 的 `.env` 里，不改变本地默认：

| 变量 | CI 值 | 作用 |
| --- | --- | --- |
| `PROXY_RATE_LIMIT_PER_MIN` | `100000` | 边界套件高频请求，避免 Atlas 应用层 429 |
| `ATLAS_DISABLE_RATE_LIMIT` | `1` | 启动时删除 nginx `limit_req`（elyfn 30r/m、git 10r/m），仅测试栈 |
| `ENABLE_THIRD_PARTY_PROXY` | 先 `false`，重启阶段 `true` | 覆盖代理关闭 / 开启两种行为 |
| `ELYFN_ADDR` / `PI_RUNNER_ADDR` | `0.0.0.0:3000` / `0.0.0.0:4000` | Hybrid 模式下宿主机服务必须对 host-gateway 可达（`*_ADDR` 优先级高于 `*_HOST`） |
| `ELYFN_UPSTREAM` / `PI_RUNNER_UPSTREAM` | `host.docker.internal:3000/4000` | 覆盖 `.env.example` 里的 `127.0.0.1`，让容器 nginx 指向宿主机 |

> Playwright 只在 GitHub Actions runner 上 `npm install --no-save @playwright/test` + `npx playwright install --with-deps chromium`，本地/WSL 不需要安装浏览器。

### 注意事项与边界

1. **上游仓库实时拉取策略**：两个 Docker job 在构建前会自动执行 `git ls-remote` 获取 5 个上游仓库的最新 commit SHA 并注入 `*_CACHEBUST`——上游有新提交时实时失效重拉对应阶段，无变动时直接命中 Buildx GHA 缓存。如需绕过缓存强制全量重编，可在 Actions 页面手动触发时勾选 `cachebust`。
2. **`Dockerfile` 极简层数与 BuildKit 要求**：`Dockerfile` 通过 `rootfs` 聚合阶段（`RUN --mount=type=bind,from=...`）一次性完成文件拷贝、`chmod` 与 `chown -R node:node`，将 `runtime` 新增层数压缩至 **2 层**（1 层系统包 + 1 层 `COPY --from=rootfs /rootfs/ /`），避免了末尾 `chown -R /app` 的写时复制体积膨胀。
   * **前置条件**：需要启用 BuildKit（Docker 23+ 与 GitHub Actions 默认开启；老版本 Docker 手动构建请加 `DOCKER_BUILDKIT=1`）。
   * **缓存粒度权衡**：前 5 个上游构建阶段依然各自独立缓存，但任意一个上游有更新都会触发最后 1 层 `rootfs` 重新打包（仅多耗时几秒拷贝，不会重复编译未变动的服务）。
3. **CI 脚本使用边界**：
   * `scripts/test-cold-start.sh` 依赖宿主机 `systemd` 单元，仅用于真实 Linux/WSL 服务器，不在 GitHub-hosted runner 上运行。
   * `scripts/smoke-test.sh` 不自动加载 `.env`，单独执行前需先导出环境变量（`set -a && source .env && set +a`）。
   * Linux 下混合模式运行宿主机 `elyfn` / `pi-runner` 时，若容器使用 `docker compose` 自定义网桥，请将 `ELYFN_ADDR=0.0.0.0:3000`、`PI_RUNNER_ADDR=0.0.0.0:4000`（`*_ADDR` 优先于 `*_HOST`，也可显式绑定到对应网桥网关），确保 `host.docker.internal` 可达。
