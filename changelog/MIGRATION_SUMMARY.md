# Atlas Ecosystem Migrated Summary（确定性零前缀单实例架构 + 主干安全基线）

本压缩包以 5 个留存仓库的**最新主干**为唯一基线完成整体移植、安全修复与测试验证（详细测试结果见同目录 `TEST_REPORT.md`）。

## 最终路由表（100% 确定性，零 `Accept` 嗅探，零路径冲突）

| 路径 / 域名 | 上游服务 | 说明 |
| :--- | :--- | :--- |
| `/`、`/assets/`、`/api/`、`/ws`、`/room/`、`/r/` | `atlas-hybrid-canvas` | 根路径与画布 SPA |
| `/pi/`（及 `pi.*` vhost） | `pi-runner` | Agent / Terminal / Editor / Overview |
| `/fn/`（及 `fn.*` vhost 代理至 `/fn/`） | `pi-runner` | 原 `elyfn` 函数引擎，`/fn/*` 完全自治（含 `/fn/manage`、`/fn/admin`、`/fn/catalog`、`/fn/jobs*`、`/fn/:folder/:fn`） |
| `/<GIT_OWNER>`、`/<GIT_OWNER>/*`（及 `git.*` vhost） | `git-gateway` | 单实例唯一 GitHub 用户名命名空间（含 `/<GIT_OWNER>` Admin UI、`/<GIT_OWNER>/repos`、`/<GIT_OWNER>/health`、`/<GIT_OWNER>/admin/*` 与全仓库路径；补丁提交不再强制要求 `branch`） |
| `/<S3_BUCKET>`、`/<S3_BUCKET>/*`（及 `s3.*` vhost） | `s3proxy` | 单实例仅暴露环境变量 `S3_BUCKET` 指定的唯一存储桶 |

## 各仓库核心改动摘要

1. **`pi-runner`**（22/22 测试通过，3/3 安全变异体 killed）：完整保留主干全部安全加固；全量迁入 `elyfn` 并收口为 `/fn/*` 完全自治（含 `/fn/admin`、`X-Elyfn-Async, Prefer` CORS 头、并发锁修复、符号链接校验、三池隔离 + `stderr` 消费防 64KB 死锁、`fnJobStore` 512KB 截断、10MB TS 编译上限）；移植纯 Node `terminalBridge.js` 与外置 `public/*.html`。
2. **`git-gateway`**（18/18 测试通过，5/5 安全变异体 killed）：完整保留主干全部安全加固；新增 `GIT_OWNER` 单用户隔离、`/<GIT_OWNER>/*` 管理/目录/健康命名空间、`adminUi.js` 自适应前缀、补丁提交 `base_branch` 可选（自动探测远端默认分支）；安全移植持久化 bare 缓存与 worktree（引用计数防驱逐竞态、SHA-256 无碰撞目录键）。
3. **`atlas-workshop`**（6/6 启动器测试通过，13/13 `.sh` 与 5/5 JS/MJS 语法通过，1/1 安全变异体 killed）：完整保留主干安全加固；彻底删除 `elyfn` 独立服务与 `$two_seg_upstream` 嗅探；落地 `/<GIT_OWNER>/`、`/<S3_BUCKET>/` 与 `/fn/` 确定性路由及 `entrypoint.sh` / `docker-compose*.yml` 严格校验；补齐 `launcher.js` 环境变量白名单并抽离 `scripts/lib/host-launcher-utils.mjs`。
4. **`atlas-hybrid-canvas`**（静态不变量与 18 组路由拼接逻辑全通过）：完整保留主干全部安全加固；`ElyfnRunnerBlock` 默认收口至 `/fn`、`GitGatewayBlock` 新增 `buildRepoUrl` 防重复 owner 前缀拼接；安全移植 `POST /api/auth/session`（SHA-256 常量时间校验、禁盲信 `Remote-User`）并彻底退役 WS 自回环 RPC。
5. **`s3proxy`**（36/36 `.go` 文件静态核验通过，25/25 受保护主干文件 SHA-256 零改动）：修复 `admin_uds.go` 编译失败（补齐 `coldAfter()`/`maxHotBytes()`）、新增 `ovMu`、安全升级 `sync.RWMutex` + 内存 `touch()` / `FlushTouches()` + 本地 UDS 控制面与 `s3-admin` 离线自动回退 SQLite。
