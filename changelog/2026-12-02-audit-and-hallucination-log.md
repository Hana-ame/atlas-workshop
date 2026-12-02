# 2026-12-02 五仓库代码审查与 AI 整改过程幻觉/失误复盘记录

> 目的：如实记录本轮 AI 辅助审查与批量拆分重构过程中出现的所有**幻觉、漏做、半成品接线与机械拆分失误**，避免同类问题在后续迭代中复现，并为宿主机合入提供透明的核验清单。

## 一、本轮审查与重构中真实发生的 9 处幻觉/失误及修复记录

| # | 阶段 | 幻觉/失误现象（如实记录） | 根因 | 发现方式 | 当前状态 |
| --- | --- | --- | --- | --- | --- |
| **H-01** | 首轮整改建议 | 曾建议为 `/fn` 再造第三把新密钥（`PI_FN_ATLAS_READ_KEY`）来修 `watch-canvas-tasks.js` 的 401 问题 | 误把历史遗留的后端 `/fn/pi/*` 巡检脚本主权当成既定架构，忽略了“编排归前端、`/fn` 仅作纯工具箱”的设计定位 | 用户直接指正 | **已纠正**：彻底删除 `elyfn-functions/pi/*`，将 3 个编排能力迁至前端 `src/core/piWorkflowTemplates.ts` |
| **H-02** | 首轮大文件拆分 | 拆分 `pi-runner/public/overview.html` 为外链 CSS/JS 后，**未同步在 `src/server.js` 增加静态资源路由** | 只拆了 HTML 文件，忘了 `overviewUi.js` 只返回单个 HTML 字符串，导致外链资源 404 白屏 | 二次复审脚本检出（R-01） | **已修复**：在 `src/server.js` 补齐 `/pi/overview/assets/*` 白名单路由并经 `traceOverview.test.mjs` 2/2 实测通过 |
| **H-03** | 首轮大文件拆分 | 拆分 `atlas-hybrid-canvas/src/App.tsx` 与 `server/server.ts` 时，**只抽出文件壳，未声明 `canvasCtx`、未解构 `ctx`、且在 `server.ts` 传入了不存在的占位函数名（`isHttpsRequest`、`handleAgentStateRequest` 等）** | 无 `tsc` 环境下做草率脚手架切割并过早汇报“拆完” | 二次复审检出（R-02）+ 用户追责 | **已修复**：从干净源码重拆，按精确引用扫描补齐 `canvasCtx`（58 项）、`edgeCtx`（9 项）与 3 个路由注册器的真实依赖 |
| **H-04** | 首轮大文件拆分 | 删除 `git-gateway/tests/gateway.test.js` 拆成 3 个文件后，**漏改 `package.json` 的 `"test"` 脚本** | 只顾拆测试文件，未同步检查 `package.json` | 二次复审检出（R-03） | **已修复**：改为 `"node --test tests/*.test.js"` |
| **H-05** | 拆分 `pi-runner` | 抽出 `src/workdirGuard.js` 时**漏导 `resolveSafeWorkspacePath`**，导致 `securityHardening.test.mjs` 第 3 例 `PI-P0-1` 失败 | 正则切块只导了 `node:path`，漏掉跨模块函数依赖 | 实跑 `node --test tests/securityHardening.test.mjs` 抓出 | **已修复**：补齐导入后 `securityHardening.test.mjs` **20/20 全绿** |
| **H-06** | 清理 `atlas-workshop` | 删除 `elyfn-functions/pi/*` 后**漏掉将 3 个工作流真正迁入前端**，且**漏清理 `docker-compose.yml` 中的 `"sandbox-ephemeral-token"`（F-04）** | 执行不彻底，把“待办”当成“可延后” | 用户直接质问 | **已修复**：新建 `src/core/piWorkflowTemplates.ts` 接入前端，清理 `docker-compose.yml` 占位 token 并补齐 `.env.example` |
| **H-07** | 迁入前端模板 | 初版 `piWorkflowTemplates.ts` **凭记忆幻觉了不存在的 `WidgetTemplate` 接口（`category` / `node` 字段）**，且向 `widgetTemplates.ts` 插入展开语法时**误插到了模板字符串内部（第 297 行）与 `loadCustomTemplates()` 的 `return []` 里** | 未先读取 `src/core/types.ts` 的真实 `BlueprintTemplate` 定义，且用了粗暴的 `rfind("];")` | 第三轮复审脚本抓出 | **已修复**：严格对齐 `BlueprintTemplate`（`group: '工程与运维'`、`color`、`nodePreset`），准确插在 `BUILTIN_TEMPLATES` 真实闭合行（第 1317 行） |
| **H-08** | 拆分前端 Hook | 4 个新建 Hook（`useCanvasDragDrop.ts` 等）**缺少 `import type` 声明**（`BlueprintEdge`、`EffectiveBlueprintNode` 等） | 抽出时只导了 React `useCallback`，漏了 TS 类型导入 | 第三轮复审脚本抓出 | **已修复**：4 个 Hook 全部补齐 `import type` |
| **H-09** | 拆分后端路由 | `atlas-hybrid-canvas/server/server.ts` 传入 `registerAgentRoutes` 的 `verifySaveKey` 存在 TDZ / 未前置声明风险 | 路由注册位置提前到 `verifySaveKey` 定义之前 | 第四轮 TDZ 扫描脚本抓出 | **已修复**：在 `registerAgentRoutes` 调用前显式声明 `verifySaveKey`（复用 `verifyTimingSafeKey`） |
| **H-10** | 拆分后端路由 | `roomRoutes.ts` 漏传 4 个助手函数（`handleApiRequest`、`resolveRoomApiDeps`、`runSerializedForRoom`、`writeApiResult`），`agentRoutes.ts` 漏传 4 个（`getAgentToolSchema`、`listAgentTemplates`、`runSerializedForRoom`、`summarizeBlueprintForAgent`） | `server_scope_vars` 依赖表为手工枚举而非全量扫描 | 第五轮全量未绑定函数调用扫描抓出 | **已修复**：全部补齐透传与解构，静态复检 **0 未绑定调用、0 TDZ** |
| **H-11** | 清理退役脚本 | 删除 `elyfn-functions/pi/*` 后遗漏了仍引用这 3 个文件的 `atlas-workshop/scripts/deploy-elyfn-pi-scripts.sh` | 未对全仓脚本做反向引用扫描 | 第五轮跨仓残留引用扫描抓出 | **已修复**：已删除废弃脚本 `scripts/deploy-elyfn-pi-scripts.sh` |
| **H-12** | 宿主机 `tsc` 实测（`atlas-hybrid-canvas`） | 初版拆出的 4 个 Hook 与 3 个后端路由缺少直接模块 `import` 且使用 `Record<string, any>`、`EffectiveBlueprintNode` 路径误写为 `../core/layeredStore`、`canvasCtx` 混入嵌套回调局部变量、误删仍被 `tests/pdfUnpack.test.ts` 引用的 `server/pdfUnpack.ts`，导致宿主机 `tsc` 报 275 个类型错误 | 离线沙箱无 `tsc` 校验下做了粗放切片 | 用户宿主机实跑 `npm run typecheck` 发现 | **已修复**：全部路由改为直接模块导入 + 强类型 `AuthRoutesDeps`/`RoomRoutesDeps`/`AgentRoutesDeps`；4 个 Hook 补齐直接导入与正确类型路径；`canvasCtx` 严格收敛为 31 项顶层组件绑定；恢复 `server/pdfUnpack.ts`；`EsmPluginBlock.tsx` 收紧为 `import type` |
| **H-13** | 交付方式（ZIP 覆盖） | 通过 ZIP 覆盖宿主机仓库时，解压只会新增/覆盖文件而不会删除宿主机已存在的旧文件，导致 `atlas-workshop` 的 `hostLauncher.test.mjs` / `v4Locks.test.mjs` 断言文件已退役失败 | 忽略了 ZIP 解压无法表达文件删除语义 | 用户宿主机实跑 `atlas-workshop` 测试发现 | **已修复**：在压缩包根目录新增 `apply-deletions.sh`，显式 `rm -f` 全部 7 个退役文件（`atlas-workshop` 6 个 + `git-gateway/tests/gateway.test.js`） |

## 二、当前环境无法在本地跑通、必须由宿主机最终验证的硬边界（不做虚假绿灯承诺）

1. **`atlas-hybrid-canvas`（无 `node_modules` / `tsc`）**：虽然已完成 TDZ、类型导入与 `BlueprintTemplate` 字段静态核验，但离线沙箱未实际跑 `tsc` 与 Vitest/Node 单测，合入宿主机后必须执行 `npm ci && npm run typecheck && npm test`。
2. **`s3proxy`（无 Go 编译器）**：虽然已完成 8 个 `tier*.go` 文件的括号平衡、零重复声明、最小化 import 静态核验，但未实际跑 `go build` / `go test -race`，合入宿主机后必须执行 `go vet ./... && go test -race -count=1 ./...`。
3. **`git-gateway/tests/authAndSecurity.test.js` & `pi-runner` 变异测试**：当前沙箱为 Node 18.20，部分多连接 HTTP 测试运行超时或挂起；合入 Node 22 宿主机后必须执行 `npm test && npm run test:mutation`（`git-gateway`）与 `node --test tests/*.test.mjs && node scripts/security-mutations.mjs`（`pi-runner`）。
