# Atlas Workshop 全套安全加固与门控契约发布说明（2026-12-13）

本说明汇总 5 个仓库（`atlas-hybrid-canvas`、`atlas-workshop`、`pi-runner`、`git-gateway`、`s3proxy`）的本轮安全审计修复、默认行为变更、门控架构契约、升级检查清单与有意全权限设计白名单。

## 1. 门控架构总览（总闸 + 分 Key + Endpoint 开关）

各业务服务均采用统一的两级门控模型：**总闸**为各仓 `gate/` 下的 `*_NO_AUTH`（默认 `false`，fail-closed）；**分闸**为按功能独立隔离的密钥；不需要的集成功能只需不配置对应 endpoint/key 即可关闭。

| 服务 | 仓库与门控目录 | 总闸（默认 `false`） | 独立分闸 Key | 不配即关闭的 Endpoint |
| :--- | :--- | :--- | :--- | :--- |
| Atlas | `atlas-hybrid-canvas/server/gate/` | `ATLAS_NO_AUTH` | `ATLAS_SAVE_KEY`、`ATLAS_AGENT_API_KEY`、`ATLAS_SESSION_SECRET`、`ATLAS_ACCESS_PASSWORD`、`ATLAS_PROXY_ACCESS_KEY`、`ATLAS_STORAGE_FETCH_KEY` | `ATLAS_S3_ENDPOINT`、`ATLAS_PROXY_UPSTREAM` |
| pi-runner | `pi-runner/src/gate/` | `PI_NO_AUTH` | `PI_ADMIN_KEY`、`PI_FN_ADMIN_KEY`（禁止回落 `PI_ADMIN_KEY`）、`PI_FN_EXEC_KEY`、`PI_FN_TRIGGER_KEY` | `PI_ATLAS_BASE_URL`、`PI_FN_ATLAS_URL`、`PI_FN_GITGW_URL` |
| git-gateway | `git-gateway/src/gate/` | `GITGW_NO_AUTH` | `GITGW_ADMIN_TOKEN`、`GITGW_PATCH_API_KEY`、`GITGW_PATCH_KEYS` | `GITGW_PUBLIC_URL` |
| s3proxy | `s3proxy/internal/gate/` | `S3_NO_AUTH` | `S3_ACCESS_KEY` / `S3_SECRET_KEY`、`client_creds` 逐凭据 `CredPolicy`、`S3_WEBHOOK_SECRET` | `S3_COLD_ENDPOINT`、`S3_WEBHOOK_URL` |

单一事实源清单位于 `atlas-workshop/config/gate-manifest.json`。

## 2. 破坏性默认变更对照表（旧默认 → 新默认）

| 仓库 | 变更项 | 旧默认 | 新默认 | 如需旧行为的显式开关 |
| :--- | :--- | :--- | :--- | :--- |
| `atlas-hybrid-canvas` | 画布脚本执行模式 | `'unrestricted'` | `'sandbox'` | `VITE_ATLAS_CANVAS_JS_MODE=worker` 或 `unrestricted` |
| `atlas-hybrid-canvas` | 响应头 CSP | 关闭（`null`） | 强制执行 `Content-Security-Policy` | `ATLAS_CSP_MODE=off` |
| `atlas-hybrid-canvas` | WS 成员吊销回退 | 允许回落无状态 `atlas_session` 写权限 | 禁止回落写权限（仅 `publicReadOnly` 降级只读，否则 403/401） | 无（安全修复） |
| `atlas-workshop` | 宿主机 `pi-runner` 默认监听 | `0.0.0.0:4000` | 自动检测 `docker0` 网桥 IP（回退 `127.0.0.1`） | 显式设置 `PI_BIND_ADDR` |
| `pi-runner` | HTTP API 修改 `binPath` | 允许 | 拒绝并返回 `403` | `PI_ALLOW_HTTP_BINPATH_EDIT=true` |
| `pi-runner` / `git-gateway` | 采信 `CF-Connecting-IP` | 默认优先读取 | 默认关闭（`false`） | `PI_TRUST_CF_CONNECTING_IP=true` / `GITGW_TRUST_CF_CONNECTING_IP=true` |
| `s3proxy` | 损坏索引启动行为 | 直接删库重建 | 仅对明确 SQLite 损坏执行 `os.Rename` 隔离（`.corrupt.*`）后再重建 | 无（数据保护修复） |

## 3. 新增统一运维与安全验证工具（`atlas-workshop`）

- `config/gate-manifest.json`：跨 5 仓总闸、分闸、配对密钥与跨通道隔离约束的单一事实源。
- `scripts/gate-doctor.mjs`：启动前静态体检（检查 `*_NO_AUTH`、占位符/弱密钥、跨通道密钥复用、配对字段不一致、`0.0.0.0` 暴露与 `0.0.0.0/0` 代理信任）。
- `scripts/live-verify.mjs`：针对运行中栈的无破坏在线黑盒安全冒烟（验证匿名 401/403、失效 Cookie 不回退、默认 CSP、`binPath` 403、`/fn/catalog` fail-closed、`s3proxy` `max-keys=0` 与未签名 `x-amz-copy-source` 拦截）。
- `scripts/workshop.mjs`：统一零依赖 CLI 入口（`doctor` / `verify` / `keygen` / `contract` / `init` / `start-pi` / `backup` / `restore`）。

- **全链路 `X-Atlas-Request-Id` 与同构 Gate 决策日志**：4 个业务仓（`atlas-hybrid-canvas/server/gate/requestId.ts`、`pi-runner/src/gate/requestId.js`、`git-gateway/src/gate/requestId.js`、`s3proxy/internal/api/api.go`）统一校验/透传并回写 `X-Atlas-Request-Id`，在 `401`/`403`/`429` 拒绝响应时输出同构 `[gate-audit]` JSONL 日志。
- **`s3proxy` 离线/编程式分层一致性巡检**：新增 `internal/tier/tier_consistency.go`（`VerifyConsistency`）与单元测试，非破坏对账 SQLite 索引与冷/热盘实体对象（检出缺失对象、孤儿对象与引用计数漂移）。
- **契约守卫第 10 项**：`atlas-workshop/scripts/ci-env-contract.mjs` 新增 `[10]` 自动校验 `config/gate-manifest.json` 与 `.env.example` / 6 前缀白名单对齐。

- **跨 4 仓 `gate/` 契约红线与 CI 门禁**：新增 `tests/crossRepoGateContract.test.mjs` 并接入 `.github/workflows/ci.yml`（`test` 与 `config-contract` job 自动执行 `npm run test:gate`、`gate-doctor.mjs` 与跨仓 `CROSS-REPO-GATE-1~5` 校验）。

## 4. 有意全权限设计白名单（`[AUDIT-NOTE / INTENTIONAL DESIGN]` 索引）

以下设计均已在源码中标注 `[AUDIT-NOTE / INTENTIONAL DESIGN]`，属于可信单主自托管场景下的刻意能力保留，**不是安全漏洞，后续审计请勿误报或擅自削减**：

1. **`atlas-hybrid-canvas/src/core/runtime/runtimeConfig.ts`**（`parseCanvasJsMode`）与 **`src/core/runtime/scriptExecutors.ts`**（`executeBootstrapInDirectWorker`）：`VITE_ATLAS_CANVAS_JS_MODE=worker` 为刻意保留的非沙箱同源多线程 `blob:` Worker 通道，保留原生 `fetch`/`IndexedDB` 能力；默认仍为 `sandbox`。
2. **`atlas-workshop/docker-compose.yml`**（`networks.pi-cage`、`services.pi-runner.networks`、`pi-sandbox-*`）：`pi-cage` 网络拓扑、`pi-runner` 跨网段桥接与 `pi-sandbox-polyglot`/`py`/`js` 全权限编码代理工具箱均为有意配置。
3. **`pi-runner/src/config.js`**（`fnExecMode`）与 **`src/fnWorkerPool.js`**（`FnWorkerPool`）：默认 `fnExecMode='fork'`、常驻 Worker 池复用及 `PI_FN_TRIGGER_KEY` 注入为全权限易用性设计，`bwrap` 为可选隔离档位。

## 5. 升级检查清单与全仓验证命令

```bash
# 1. 生成强随机独立密钥（可选，输出可直接贴入 .env）
cd atlas-workshop && node scripts/workshop.mjs keygen

# 2. 启动前门控与拓扑静态体检 + 6 前缀契约守卫
node scripts/workshop.mjs doctor --env .env --strict
node scripts/workshop.mjs contract

# 3. 各仓离线回归测试
(cd atlas-workshop      && node --test tests/auditLocks.test.mjs tests/hostLauncher.test.mjs tests/gateSuite.test.mjs)
(cd atlas-hybrid-canvas && npm run typecheck && npm test)
(cd pi-runner           && npm test)
(cd git-gateway         && npm test)
(cd s3proxy             && go test ./...)

# 4. 服务拉起后执行在线安全接缝冒烟
cd atlas-workshop && node scripts/workshop.mjs verify \
  --atlas http://127.0.0.1:8787 \
  --pi    http://127.0.0.1:4000 \
  --gitgw http://127.0.0.1:8000 \
  --s3    http://127.0.0.1:9000
```
