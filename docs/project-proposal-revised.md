# 项目立项申报报告（修订版）· 轻量级人机协同研发基础设施

> ⚠️ **本文是立项阶段的方案快照，描述的「单容器 + 宿主 elyfn」形态已不是当前实现。**
> v1.6.0 起改为「Nginx 入口 + Core 4 独立容器 + `pi-runner`（含内置函数引擎 `/fn`）可外置/内置」，
> 文中提到的 `docker-compose.isolated.yml` 与 `elyfn` 独立服务已删除（前者想解决的「按服务拆分只读容器」现已是默认形态，用 `docker compose --profile full-docker`）。
> 当前实现以 [README](../README.md) 与 [`changelog/v1.6.0.md`](../changelog/v1.6.0.md) 为准。

# Atlas Workshop：面向零凭据 AI Agent 安全协作的轻量级可视化工作台

> 基于混合渲染无限画布、零凭据 Git 补丁安全网关与轻量函数托管的纯 Node.js 协同方案

| 基本信息项 | 内容 |
| --- | --- |
| **项目名称** | Atlas Workshop 协同工作台 |
| **申报单位 / 团队** | **[待填：申报单位 / 团队名称]** |
| **项目负责人** | **[待填：负责人姓名及联系方式]** |
| **当前版本基线** | Canvas `v108` / `elyfn` `v2.3.4` / `git-gateway` `v3.0.1` / Workshop `v1.3.2` |
| **技术栈与形态** | 纯 Node.js（零外部数据库，零 Python 依赖；支持单容器单端口 `8080` 及可选 4 容器强隔离模式） |
| **计划实施周期** | **[待填：如 6 个月]** |
| **申请经费 / 资源** | **[待填：预算总额或算力资源需求]** |
| **项目代码仓库** | [atlas-workshop](https://github.com/Hana-ame/atlas-workshop) · [atlas-hybrid-canvas](https://github.com/Hana-ame/atlas-hybrid-canvas) · [elyfn](https://github.com/Hana-ame/elyfn) · [git-gateway](https://github.com/Hana-ame/git-gateway) |
| **修订日期** | 2026 年 11 月 27 日 |

---

## 项目摘要

本项目构建了一套**本地极轻、重资产托管于 GitHub**的人机协同研发工作台：通过混合渲染无限画布（`atlas-hybrid-canvas`）统一承载可视化编排、控件级历史回溯、多样式拓扑连线与 MCP 协议交互；通过零凭据 Git 补丁网关（`git-gateway`）在封禁 `git push`、限制分支命名空间并与上游最小权限 CI 形成纵深防御的前提下引入外部 AI Agent 众包协作；并通过管理员可信函数引擎（`elyfn`，支持 `?async=1` 后台挂起与 `/jobs/:id` 状态轮询）按需扩展后端算力。整套系统以纯 Node.js 单容器单端口（`8080`）交付，零外部数据库与 Python 依赖（镜像 `597MB`、冷启动 `1.55s`），并同步提供复用同一镜像的 4 容器只读强隔离部署模板，适用于个人开发者、科研课题组与中小研发团队低成本私有化部署。

---

## 一、立项背景与行业痛点

随着 AI 编程 Agent（如 Claude Code、Cursor、Gemini CLI 等）广泛进入软件工程与知识协作流程，中小型研发团队与科研小组在实际落地时面临三类突出矛盾：

1. **外部 AI Agent 协作的凭据外泄与 CI 供应链投毒风险**：Cloud Security Alliance（CSA）在 2026 年 4 月发布的专题研究 *Comment and Control: GitHub AI Agents as Credential Exfiltrators* 指出，直接向 AI Agent 授予 GitHub Token 或写权限，极易在提示词注入场景下引发凭据外泄与恶意篡改 `.github/workflows` 投毒。现有开源凭据代理（如 `gap`、`AgentSecrets`）仅覆盖通用 HTTP API 注入，缺乏面向 Git 协议、分支命名空间隔离与 CI 失败日志回传的闭环防线。
2. **主流无限画布商用授权收紧与大数据量渲染瓶颈**：代表性画布 SDK tldraw SDK 4.0 自 2025 年 9 月起在生产环境强制校验 License Key，非商用需保留水印，商业授权据社区报道约 `$6,000/年`；而纯 DOM 节点库 React Flow 在千级节点全景缩放时易出现重排卡顿，且不包含协同后端、安全脚本沙箱与连线语义状态。
3. **重型自托管平台运维门槛高**：成熟的自托管脚本与工作流平台（如 Windmill）依赖 PostgreSQL 与多容器编排，对边缘节点、个人服务器与课题组环境而言资源开销偏重。

---

## 二、系统总体架构、信任边界与核心子系统

项目采用“**本地极轻状态 + 重资产托管 GitHub**”的设计哲学：本地容器仅保存画布 JSON 蓝图、管理员函数脚本及少量规则配置（统一落盘于 `/data`），代码版本、分支审计与 CI 算力全部依托上游 GitHub 免费基础设施。整套系统由 Nginx 单端口（`8080`）零前缀反代统一接入，核心运行进程全为纯 Node.js 22（`scripts/launcher.js` 替代旧版 `supervisord`，容器内 Python 安装包实测为 `0`）。

### 安全信任边界设计（内外双层 + 可选多容器强隔离）

1. **外部访客 / AI Agent（不可信边界 — 零凭据、只读与分支隔离）**：
   - 无法获取任何 GitHub / 管理员密钥，**没有向 `elyfn` 上传、修改或存储任何代码文件的权限**，仅能调用只读目录 `GET /catalog`、提交既定函数执行、轮询 `GET /jobs/:id`，或通过 `git-gateway` 执行只读 `git clone` 与限定分支提交 Patch。
2. **内部管理员（可信边界 + 白名单防误泄）**：
   - `elyfn` **仅存放并执行管理员凭 `ELYFN_ADMIN_KEY` 部署的可信代码**；同时 Worker 启动时通过 `buildWorkerEnv()` 实施严格环境变量白名单（仅放行基础系统变量、`ELYFN_FN_*` 及显式配置的 `ELYFN_WORKER_ENV_ALLOW`），防止可信函数因调试打印或第三方依赖意外泄漏宿主密钥。
3. **可选 4 容器强隔离模式（`docker-compose.isolated.yml`）**：
   - 在共享管理员或多租户安全加固场景下，可直接启用 `docker-compose.isolated.yml` 复用同一镜像拆分为 `atlas`、`elyfn`、`git-gateway`、`nginx` 四个只读容器（`read_only: true`、`cap_drop: [ALL]`、`no-new-privileges: true`），`elyfn` 容器完全不挂载 `~/.config/gh`、数据卷与其它服务密钥，外层 Nginx 零前缀路由保持 100% 不变。

```text
浏览器 / 协作者                    外部零凭据 AI Agent                 管理员 (Admin Key)
画布交互 · WS 协同                 只读克隆 · 提 Patch · MCP           发布底座 · 上传函数 · 改 TODO
        │                                  │                                  │
        └──────────────────────────────────┼──────────────────────────────────┘
                                           ▼
                                  Nginx (单端口 8080)
                    零前缀路由 · gzip · POST 限流 · HTTPS 头透传
          ┌────────────────────────────────┼────────────────────────────────┐
          ▼                                ▼                                ▼
atlas-hybrid-canvas (:8787)          elyfn (:3000)                  git-gateway (:8000)
DOM+瓦片 LOD · CRDT · 沙箱 · MCP     Admin 可信 JS/TS FaaS          零依赖 Node · /repos · 只读代理
控件常驻历史浮窗 · 多样式连线          ?async=1 + /jobs/:id 轮询      双层路径核查 · 隔离 Worktree 推 PR
elyfn/git-gateway 内置看板           环境变量白名单隔离              (纵深防御 + 上游最小权限 CI)
          │                                │                                │
          ▼                                ▼                                ▼
     /data/atlas                      /data/elyfn                  /data/git-gateway
     (蓝图 & 历史)                    (可信函数模块)               (repos.txt & Prompt/TODO)
                                                                            │
                                                                            ▼
                                                                      上游 GitHub
                                                            (PR 审核 & Actions 最小权限 CI)
```

### 1. 混合渲染无限画布工作台（`atlas-hybrid-canvas v108`）

- **DOM + 离屏瓦片迟滞 LOD 渲染**：将无限画布按 `512×512` 哈希分区；近景与中景仅挂载视口三环裁剪区（`domPreloadBounds`）内控件，缩远至 `< 32%` 时自动清空 DOM（**0 挂载**）并由离屏 Canvas 瓦片接管（放大 `> 38%` 切回），单帧瓦片烘焙预算 6 块 / 6ms。
- **权威底座 + 个人本地叠加层与 CRDT 协同**：公共蓝图由管理员凭 `X-Blueprint-Save-Key` 发布，个人调整以字段级稀疏补丁存于浏览器 IndexedDB；多人协同采用 WebSocket + 字段级确定性 `(rev, cid)` LWW-CRDT（WebRTC P2P 网格保留为可选开关且 Docker 默认关闭）。
- **第一屏可触达控件历史与多样式拓扑连线**：每个控件卡片右上角提供首屏常驻「查看控件版本历史」按钮与 `WidgetHistoryPopover` 浮窗；连线支持 `pathType`（平滑曲线 / 直线 / 直角折线）、`strokeStyle`（实线 / 虚线 / 点线）、`strokeWidth`、`animated` 与双向（`<——>`），均可通过右侧 `EdgeInspectorPanel` 与 Agent `connect_edge` 统一设置并纳入撤销栈。
- **沙箱积木与原生 MCP 闭环**：内置一次性 Blob Web Worker 沙箱（静/动态拦截危险全局与动态 `import()`，5 秒超时强杀）；按 `React.lazy` 注册 PDF 逐页查看、API 轮询、`elyfn` 函数调用卡与 `git-gateway` 仓库看板卡；内置零依赖 stdio MCP Server 支持乐观锁原子批处理操作。

### 2. 零凭据 AI Agent 安全协作网关（`git-gateway v3.0.1`）

- **零外部依赖纯 Node.js 实现**：彻底剥离 Python/FastAPI/Pydantic 依赖，仅用 Node 原生模块实现全套接口，提供 `GET /repos` 只读仓库目录（基于 `repos.txt` 默认拒绝白名单）与动态渲染的 Agent 引导页及 TODO 端点。
- **纵深防御防 CI 投毒与隔离推送**：
  - **网关层防线**：只读克隆代理彻底封禁 `git-receive-pack`（403）与参数污染（HPP）；Patch 提交前先解码 C 风格引号与八进制转义路径，应用后推送前再用 `git diff-tree -r --raw -z` 对最终树做二次核查，阻断 `.github/workflows/*`、`.github/actions/*` 修改与 `mode 120000` 符号链接，并将提交锁定在 `<nickname>/<base_branch>` 命名空间且仅以 `git commit-tree` 执行严格 fast-forward（永不 force-push）。
  - **上游 GitHub 最小权限策略**：配合上游仓库默认只读 `GITHUB_TOKEN`、不在 `pull_request` 工作流注入生产部署 Secret 以及外部协作者审批合并机制，构成完整纵深防御，将普通代码/测试脚本改动的风险严格隔离在无敏感凭据的 PR 沙箱中。
- **去噪 CI 日志闭环**：拉取失败 Job 日志时在 302 跳转处剥离 `Authorization` 头并清除 ANSI 转义符，支持 `?tail=200` 供 Agent 定向修复重提。

### 3. 轻量函数引擎（`elyfn v2.3.4`）与装配集成（`atlas-workshop v1.3.1`）

- **严格读写分离、白名单环境隔离与长耗时异步轮询**：仅管理员凭 `ELYFN_ADMIN_KEY` 可上传/删除/下载函数源码（支持 `.ts` 编译与 `testCases` 跑通后原子热更新）；普通用户与画布访客仅可访问 `GET /catalog`、`POST /:folder/:fn` 与 `GET /jobs/:id`。新增 `?async=1`（及 `X-Elyfn-Async: 1` / `Prefer: respond-async`）后台异步执行（`202` + `jobId`）与 `/jobs/:id` 状态轮询，突破短连接超时限制（默认 `ELYFN_ASYNC_TIMEOUT_MS=300000` ms）。
- **单容器与多容器双模交付**：默认单容器由零依赖 `scripts/launcher.js` 守护进程，支持 `VITE_FORCE_BACKEND_PROXY=false` 同源直连、`/ws` 相对路径自适应、Nginx `gzip` / 安全响应头 / 仅限 POST 限流与 `backup.sh` 热备份；需要服务间物理文件隔离时无缝切换 `docker-compose.isolated.yml`。

---

## 三、创新点与国内外同类方案对比

| 对比方案 | 核心定位与优势 | 主要局限 / 门槛 | 本项目差异化优势 |
| --- | --- | --- | --- |
| **tldraw + tldraw-mcp** | 成熟 React 白板 SDK，手绘与图形交互生态丰富 | SDK 4.0 生产环境需 License Key，商业授权高；社区 MCP 侧重本地 `.tldr` 文件 | 零外部画布商业授权费与水印；DOM+瓦片 LOD 适配千级控件；MCP 直连在线协同房间并带乐观锁 |
| **React Flow（上游库）** | MIT 开源，React 节点流生态成熟 | 仅前端 UI 库，缺全景瓦片降级、协同后端、沙箱与 Agent 工具链 | 在其 MIT 底座上补齐混合瓦片引擎、双层状态、CRDT 房间、安全沙箱、连线多样式与全栈部署 |
| **Windmill** | 功能全面的自托管脚本、工作流与内部应用平台 | 依赖 PostgreSQL 与多进程栈，体量与运维成本偏重，无无限空间画布 | 纯 Node 零数据库，镜像 `597MB`、空闲内存 `70.5–113.7 MiB`、`1.55s` 冷启动；画布与函数天然一体 |
| **gap / AgentSecrets** | 面向 AI Agent 的通用 HTTP API 零知识凭据代理 | 停留在通用 API 注入层，不理解 Git 协议、分支隔离与 CI 日志闭环 | 深入 Git Smart-HTTP 与 Worktree，构建“只读克隆―防工作流篡改 Patch―隔离 PR―去噪日志”纵深防线 |

---

## 四、已完成的工程验证、实测指标与实施计划

### 1. 自动化测试与 CI 实测结果（全部已闭环通过）

| 仓库 | 测试套件与范围 | 验证方式与真实结果 |
| --- | --- | --- |
| `atlas-hybrid-canvas` (`v108`) | 类型检查、服务端/MCP 打包、前端生产构建、206 条单测与 E2E（含 CRDT、Worker 沙箱、Agent Ops、PDF 解包、`serverIntegration`、控件级独立历史 diff、连线多样式与异步轮询） | GitHub Actions `CI` 全绿通过：**`206/206`** |
| `elyfn` (`v2.3.4`) | `node:test` 9 条测试（含 env 白名单隔离、chunked 413、HTTP 路由+鉴权分离、`?async=1` + `/jobs/:id` 成/败路径与并发满载 `429` 淘汰保护）+ 容器构建冒烟 | GitHub Actions `CI` Node 18 / Node 22 / Docker Smoke 全绿：**`9/9`** |
| `git-gateway` (`v3.0.1`) | 零依赖检查 + 本地裸库 & Mock GitHub E2E + `--read-only` 容器持久化降级测试 | GitHub Actions `CI` 全绿通过（`Node 20/22` + Docker） |
| `atlas-workshop` (`v1.3.1`) | 单容器与 4 容器强隔离模式全量 `scripts/smoke-test.sh`（Atlas UI/Ops/WS、`elyfn` JS/TS 同步+异步轮询、`git-gateway /repos`） | 本地实机全量通过；且 `elyfn` 容器内验证无 `~/.config/gh` 与宿主敏感密钥 |

### 2. 资源占用与画布核心引擎实测数据（同机可复现）

**（1）Docker 交付与运行时开销实测（`atlas-workshop:latest`）**

| 部署形态 | 镜像大小 | 容器内 Python 包 | 冷启动耗时（全服务 `200 OK`） | 运行内存占用（`docker stats`） |
| --- | --- | --- | --- | --- |
| 默认单容器（`docker-compose.yml`） | **`597 MB`** | **`0`** | **`1,550 ms`**（约 1.55s） | 初启空闲 **`70.47 MiB`**；运行冒烟含 esbuild 服务后 **`113.7 MiB`** |
| 4 容器只读强隔离（`docker-compose.isolated.yml`） | 复用同镜像（0 重复构建） | **`0`** | **`3,791 ms`**（约 3.79s） | 合计 **`~84.1 MiB`**（`atlas` 29.18 + `elyfn` 29.59 + `git-gateway` 21.95 + `nginx` 3.39 MiB） |

**（2）混合画布空间索引与三环裁剪基准实测（`npm run bench` → `scripts/benchmark.ts`）**
在 `1920×1080` 近景视口（`zoom = 1.0`）与缩远全览（`macro LOD < 32%`）口径下实测：

| 蓝图规模（节点 / 连线） | 空间分区数（512²） | 近景挂载 DOM 节点 | 全览挂载 DOM 节点 | `ChunkManager` 全量 / 增量重建 | 单次视口+连线裁剪均耗 | JSON 快照 / Agent 摘要体积 |
| --- | --- | --- | --- | --- | --- | --- |
| **1,000** 节点 / 968 边 | 345 | **81**（仅视口三环） | **0**（Canvas 瓦片接管） | 13.59 ms / 4.60 ms | **0.411 ms** | 391.2 KB / 274.2 KB |
| **3,000** 节点 / 2,945 边 | 1,014 | **81** | **0** | 33.15 ms / 13.41 ms | **1.128 ms** | 1201.5 KB / 839.8 KB |
| **5,000** 节点 / 4,929 边 | 1,671 | **81** | **0** | 40.80 ms / 29.40 ms | **2.220 ms** | 2014.0 KB / 1407.1 KB |

*(注：以上为 Node 环境空间哈希、裁剪与摘要引擎实测耗时，不直接等同于浏览器 GPU 渲染 FPS；真实无头浏览器帧率监测纳入阶段一扩展指标。)*

### 3. 开源组件合规清单与当前边界

- **核心依赖合规**：`@xyflow/react`（MIT）、`elysia`（MIT）、`esbuild`（MIT）、`lucide-react`（ISC）、`express`（MIT）、`ws`（MIT）、`nginx`（2-clause BSD）；项目自研组件中 `elyfn` 与 `git-gateway` 的 `package.json` 已声明 `MIT` 协议（`atlas-hybrid-canvas` 与 `atlas-workshop` 仓内未额外放置根级 `LICENSE` 文件，待立项前按组织规范统一确定开源/私有授权条款）。
- **系统已知边界**：系统定位为个人及中小团队轻量级工作台，不追求重型企业多租户 RBAC 或专业手绘矢量白板能力；`atlas-workshop` 集成 CI 工作流已备妥测试脚本 `scripts/smoke-test.sh`，待仓储管理员授予 `workflow` 权限后挂载自动定时构建。

### 4. 后续实施计划与验收指标

| 实施阶段 | 时间节点 | 核心交付物与可量化验收指标 |
| --- | --- | --- |
| **阶段一：浏览器端真实帧率与压测闭环** | **[第 1–2 月]** | 接入无头 Chromium/Playwright 实测 1,000 / 3,000 / 5,000 节点缩放拖拽端到端 P95 帧率；补充多并发 Agent Patch 压测报告，并接入 `atlas-workshop` 集成仓库 CI。 |
| **阶段二：真实研发仓库试点与演示交付** | **[第 3–4 月]** | 接入 2–3 个真实业务仓库运行外部零凭据 AI Agent 协同试点（看板 TODO → 只读克隆 → 防篡改 Patch → PR CI 日志回传 → `elyfn` 异步汇总回填画布），产出 3 分钟端到端演示录屏与用户手册。 |
| **阶段三：安全审计日志与规模化演进** | **[第 5–6 月]** | 补充浏览器端严格 CSP 策略、统一操作审计日志检索与多房间增量存储演进，明确授权协议并完成项目结题验收。 |

---

## 五、参考来源（Sources）

1. Cloud Security Alliance (2026-04-17), *Comment and Control: GitHub AI Agents as Credential Exfiltrators*: https://labs.cloudsecurityalliance.org/research/csa-research-note-comment-control-github-prompt-injection-20/
2. tldraw SDK 4.0 Release & License Documentation: https://tldraw.dev/blog/tldraw-sdk-4-0 · https://tldraw.dev/community/license
3. BigGo Finance (2025-09-18), *tldraw SDK 4.0 Licensing Changes Spark Community Debate Over $6,000 Annual Fee*: https://finance.biggo.com/news/202509190115_tldraw_SDK_4.0_Licensing_Debate
4. Quickdraw (2026-08-01), *Open-source tldraw alternatives in 2026*: https://tryquickdraw.com/blog/open-source-tldraw-alternatives/
5. tldraw & Community MCP Repositories: https://github.com/tldraw/tldraw · https://github.com/talhaorak/tldraw-mcp
6. xyflow / React Flow (MIT): https://github.com/xyflow/xyflow · https://github.com/xyflow/xyflow/discussions/3397
7. Windmill Self-Hostable Workflow & App Platform: https://github.com/windmill-labs/windmill
8. AI Agent Credential Gateways: https://github.com/mikekelly/gap · https://github.com/the-17/agentsecrets
