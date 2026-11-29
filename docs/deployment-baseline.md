# 部署基线实测记录

> 数据来源：本机真实运行的 `atlas-workshop` 容器栈，2026-11-29 采集。
> 目的：把审计报告里「归档真实 docker images 体积与 docker stats 内存基线」
> 这一项落成可复现的数字，而不是估计值。

## 采集环境

| 项目 | 值 |
|---|---|
| Docker 服务端 | 29.1.3 |
| 宿主机内存 | 15.62 GiB |
| 容器 | `atlas-workshop`（Up 11 hours, healthy） |
| compose 组合 | `docker-compose.yml` + `docker-compose.host-elyfn.yml` + `docker-compose.host-pi-runner.yml` |
| 外部映射 | `127.0.0.1:8099 -> 8080/tcp` |

## 镜像

| 项目 | 值 |
|---|---|
| 镜像 | `atlas-workshop:latest` |
| 镜像 ID | `sha256:578a75bc7834…` |
| 总大小 | **380.9 MB**（`docker images` 显示 399MB，含元数据） |
| 层数 | 35 |
| 架构 | linux/amd64 |
| 构建时间 | 2026-11-29T01:36:57+08:00 |

镜像内含 4 个服务 + nginx，全部为纯 Node.js（除 nginx 本身）：

```
/app/atlas        /app/elyfn
/app/git-gateway  /app/pi-runner
/app/defaults
```

## 运行时内存（RSS）

### 容器内

| 服务 | PID | RSS |
|---|---|---|
| `launcher.js`（进程管理） | 1 | 30 MB |
| `atlas`（dist-server/server.mjs） | 26 | 105 MB |
| `git-gateway`（index.js） | 27 | 68 MB |
| `mcp-server.mjs`（按需） | 6324 | 45 MB |
| `nginx`（master + 16 worker） | 41–53 | 3 + 16×4.3 ≈ 72 MB |
| **容器 RSS 合计** | | **≈ 307 MB** |

`docker stats` 报 **175.5 MiB / 15.62 GiB (1.10%)** —— 比 RSS 合计低，因为
RSS 有共享内存重复计算（nginx 16 个 worker 共享大部分页）。

### 宿主机侧（本部署形态特有）

本部署用 `host-*.yml` 把 elyfn 与 pi-runner 跑在宿主机而非容器内：

| 服务 | 端口 | PID | RSS |
|---|---|---|---|
| `elyfn`（index.js） | :3000 | 1005491 | 84 MB |
| `pi-runner`（index.js） | :4000 | 3022316 | 72 MB |

nginx 通过 `host.docker.internal:3000` / `:4000` 代理到它们。

### 全栈合计

| 部分 | RSS |
|---|---|
| 容器（atlas + git-gateway + nginx + launcher） | ≈ 307 MB |
| 宿主机（elyfn + pi-runner） | ≈ 156 MB |
| **全栈** | **≈ 463 MB** |

即：这套四服务全栈在空闲态约占 **0.46 GB**，不到宿主机内存的 3%。

## 关于 `:8000` 的一个易混淆点

宿主机 `:8000` 上是 **`gitproxy`**（另一个无关服务，5 MB）：

```json
{"allow":["Hana-ame/agent",…],"ok":true,"token":true}
```

而容器内的 `git-gateway` 也监听 `GATEWAY_ADDR=127.0.0.1:8000`，两者端口号
相同但网络命名空间不同，**不冲突也无关**。排查时不要看宿主机 `:8000` 就
以为 git-gateway 跑在外面。

## 出站代理（关键，之前一直缺）

容器默认**没有**代理环境变量。宿主机通过代理上网时，这会导致
`git-gateway` 无法 clone 上游仓库 —— 而 `UC-GIT-01/02` 正是测这个。

现象：`git clone http://127.0.0.1:8099/Hana-ame/git-gateway.git` → **502**，
git-gateway 内部 `fetch` 报 `UND_ERR_CONNECT_TIMEOUT`，30 秒后超时。

实测定位过程：

| 检查 | 结果 |
|---|---|
| 容器 DNS 解析 github.com | ✅ 20.205.243.166 |
| 容器 TCP 到 443 | ✅ 通 |
| 容器 `fetch` GitHub | ❌ `UND_ERR_CONNECT_TIMEOUT` |
| 宿主机 `curl https://github.com` | ✅ 200 |
| 宿主机 `HTTPS_PROXY` | `http://172.29.80.1:10809` |
| 容器内到 `172.29.80.1:10809` | ✅ 通（TCP） |
| 容器内 `git` + `HTTPS_PROXY` | ✅ 能 `ls-remote` |
| 容器内 `curl -x` 代理 | ✅ 200 |
| 容器内 Node `fetch` + `NODE_USE_ENV_PROXY=1` | ✅ 200 |

结论：**网络本身是通的，纯粹缺代理环境变量**，且 Node 内置
`fetch` 默认不读 env 代理变量，必须 `NODE_USE_ENV_PROXY=1`。

修复（写进 `.env`，经 `env_file:` 注入容器）：

```bash
HTTP_PROXY=http://172.29.80.1:10809
HTTPS_PROXY=http://172.29.80.1:10809
http_proxy/http_proxy 同上
NODE_USE_ENV_PROXY=1
NO_PROXY=127.0.0.1,localhost,::1,172.19.0.0/16,172.17.0.1,host.docker.internal,atlas,elyfn,git-gateway,pi-runner
```

### 两个必踩的坑

**坑 1：`NO_PROXY` 必须含容器内部地址**，否则容器间调用也被送去代理，
表现为 `/catalog`、`/pi/health` 全部 000/超时、容器 `unhealthy`。

**坑 2：重建容器必须带齐 3 个 compose 文件**：

```bash
docker compose -f docker-compose.yml \
  -f docker-compose.host-elyfn.yml \
  -f docker-compose.host-pi-runner.yml up -d
```

漏掉后两个，`host.docker.internal:host-gateway` 的 `extra_hosts` 映射就丢了，
nginx 上游解析到宿主机 WSL IP（如 `192.168.71.57`）——**而容器访问不到
那个网段**（实测 `:3000` 超时），于是 `unhealthy`。

容器实际能访问宿主机的地址是 Docker 网关 `172.19.0.1` / `172.17.0.1`
（宿主机服务需监听 `0.0.0.0`，本机 elyfn/pi-runner 确实如此）。

## 全栈边界测试

`tests/boundaries.test.mjs` 共 20 项，需要真实容器栈在线。本机实测：

```bash
ATLAS_BASE_URL=http://127.0.0.1:8099 \
BLUEPRINT_SAVE_KEY=change-me-save-key \
AGENT_API_KEY=change-me-agent-key \
ELYFN_ADMIN_KEY=change-me-elyfn-admin-key \
GIT_GATEWAY_ADMIN_TOKEN=change-me-git-gateway-admin-token \
node --test tests/boundaries.test.mjs
```

```
# tests 20
# pass 20
# fail 0
```

注意点：

1. **`ATLAS_BASE_URL` 必须是 8099，不是 8080**。默认值 `http://127.0.0.1:8080`
   在本机会打到 `kb-server-new`（知识库服务），导致全部用例在 `before` 钩子
   里被取消（表现为 `0/20 cancelled`）。
2. **`GIT_GATEWAY_ADMIN_TOKEN` 必须与 `.env` 完全一致**（本机为
   `change-me-git-gateway-admin-token`，**不是** `change-me-git-admin-token`）。
   用错 token 会得到 `401 invalid admin token`，而 `UC-GIT-03` 期望的是
   「token 有效但 repo 不在白名单」的 `403` —— 看起来像代码 bug，实际是
   调用方凭据错误。

这两点都会让「测试全红」显得像服务端故障，实则是运行参数问题。

3. **容器刚重建后的第一次运行可能失败**。bare clone 缓存为空，冷启动
   clone 可能超过 30s 超时。重跑一次即通过（实测连续 3 次 20/20）。

已封装成 `scripts/run-boundaries.sh`，自动做上述全部预检：

```bash
./scripts/run-boundaries.sh          # 自动探测端口 + 6 项预检
./scripts/run-boundaries.sh 8099     # 指定端口
```

预检内容：四服务健康、git-gateway 上游连通性（防 502）、
admin token 有效性（防 401 被误当 403 bug）。

## 已知限制

- `git-gateway` 的 `CONTENT_DIR=/data/git-gateway/content`，位于容器内
  可写卷。做实验性改写的用例（`UC-GIT-03` 第 4 段）自带 `finally` 恢复，
  但进程被杀时会留下 marker。检查方法：`GET /Hana-ame/elyfn/todo?format=json`。
- 宿主机 `elyfn` / `pi-runner` 不受容器生命周期管理，容器重启不会重启它们；
  排查「服务不健康」时两者要分开看。
