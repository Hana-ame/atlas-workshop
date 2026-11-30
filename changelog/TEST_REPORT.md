# Atlas Ecosystem 测试与验证报告（TEST_REPORT）

- **测试时间**：2026-11-30
- **运行环境**：Linux 离线沙盒（`node v18.20.4`、`git 2.39.5`、`python3`、`bash`；无外网、无 `go` 编译器、无 `docker`、无 `nginx` 二进制、未安装 `node_modules`）
- **总体结果**：沙盒内可执行的全部单元、集成、安全变异与静态校验 **100% 通过（0 失败，0 变异体存活）**；受离线环境工具链限制无法执行的 4 项已明确列出并在下方给出目标机一键执行命令。

## 全量测试项目与完成情况总表

| 仓库 | 测试项目 | 执行命令 / 方式 | 完成状态 | 实测结果 / 说明 |
| :--- | :--- | :--- | :---: | :--- |
| **`pi-runner`** | 单元与端到端集成测试（含 `/fn/*` 自治引擎、Worker 池复用/热重载/隔离/超时、`terminal-resize`、全套主干安全回归） | `node --test tests/` | ✅ 已完成 | **22 / 22 通过**（0 失败，耗时 74.6s） |
| **`pi-runner`** | 安全防线变异测试（XFF 伪造、符号链接逃逸、渐进式 IP 锁定） | `node scripts/security-mutations.mjs` | ✅ 已完成 | **3 / 3 变异体 killed**（`survived: 0`） |
| **`git-gateway`** | 单元与端到端集成测试（含 13 组主干安全回归、bare 缓存/并发驱逐/键防碰撞、`GIT_OWNER` 单用户隔离、免 `base_branch` 提交） | `node --test tests/gateway.test.js` | ✅ 已完成 | **18 / 18 通过**（0 失败，耗时 38.1s） |
| **`git-gateway`** | 安全防线变异测试（CI 防投毒、Token 优先级、黑名单 env、Patch Key 鉴权、Nickname 防冒充） | `node scripts/security-mutations.mjs` | ✅ 已完成 | **5 / 5 变异体 killed**（`survived: 0`） |
| **`atlas-workshop`** | 宿主机启动器与种子函数单元测试 | `node --test tests/hostLauncher.test.mjs` | ✅ 已完成 | **6 / 6 通过**（0 失败，耗时 129ms） |
| **`atlas-workshop`** | 全量 Shell 脚本语法检查（13 个 `.sh` + POSIX `entrypoint.sh`） | `bash -n scripts/*.sh && sh -n scripts/entrypoint.sh` | ✅ 已完成 | **13 / 13 通过** |
| **`atlas-workshop`** | JS/MJS 语法与模块导入检查 | `node --check scripts/launcher.js scripts/start-host-pi-runner.mjs scripts/lib/host-launcher-utils.mjs tests/*.mjs` | ✅ 已完成 | **5 / 5 通过** |
| **`atlas-workshop`** | Nginx `/pi/` Frame 策略安全变异测试 | `node scripts/security-mutations.mjs nginx-pi-frame-policy` | ✅ 已完成 | **1 / 1 变异体 killed**（`survived: 0`） |
| **`atlas-workshop`** | 端到端容器冒烟、边界测试、Playwright UI 与 `nginx -t` | `docker compose up -d && ./scripts/smoke-test.sh && ./scripts/run-boundaries.sh` | ⏸️ 受环境限制 | 沙盒无 `docker` / `nginx` / Playwright 依赖，需在构建机运行 |
| **`atlas-hybrid-canvas`** | 安全不变量、导入完整性、SHA-256 常量时间比较、`normalizeBaseUrl`、18 组 `buildRepoUrl` 防重复前缀逻辑测试 | 离线 Node/Python 校验脚本 | ✅ 已完成 | **全部通过**（零主干安全回退，18/18 路由拼接用例通过） |
| **`atlas-hybrid-canvas`** | TypeScript 类型检查、服务端构建与 Vitest 全套测试（含 `serverIntegration.test.ts`） | `npm ci && npm run typecheck && npm run build:server && npm test` | ⏸️ 受环境限制 | 沙盒离线未安装 `node_modules` / `tsc` / `vitest`，需在构建机运行 |
| **`s3proxy`** | 36 个 `.go` 文件包声明/括号/import/锁序人工与脚本静态审计 + 25 个受保护主干文件 SHA-256 零改动校验 | 离线静态审计脚本 | ✅ 已完成 | **36/36 文件通过，25/25 主干文件 SHA-256 一致** |
| **`s3proxy`** | Go 编译与竞态检测单元测试 | `go build ./... && go test -race ./...` | ⏸️ 受环境限制 | 沙盒未安装 `go` 编译器，需在 Go 1.26+ 环境运行 |

## 目标构建机补跑清单（4 项环境受限测试）

```bash
# 1. s3proxy（需 Go 1.26+）
cd s3proxy && go build ./... && go test -race ./...

# 2. atlas-hybrid-canvas（需 Node 20+ & npm ci）
cd atlas-hybrid-canvas && npm ci && npm run typecheck && npm run build:server && npm test

# 3. atlas-workshop 容器端到端冒烟与边界测试（需 Docker）
cd atlas-workshop && docker compose build && docker compose up -d && ./scripts/smoke-test.sh && ./scripts/run-boundaries.sh

# 4. atlas-workshop Playwright UI 回归（可选，需 Playwright）
cd atlas-workshop && npx playwright test
```
