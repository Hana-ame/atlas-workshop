// tests/boundaries.test.mjs — Real live boundary, permission, and use-case suite against :8080
//
// Node 版本兼容性说明：
//   这里刻意不用 import.meta.dirname —— 它要求 Node >= 20.11，在 Node 18 下为 undefined，
//   传给 path.resolve(...) 会直接抛 TypeError [ERR_INVALID_ARG_TYPE]。
//   统一改用基于 fileURLToPath(import.meta.url) 的 __dirname_，Node >= 14 均可用。
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __dirname_ = path.dirname(fileURLToPath(import.meta.url));

// Auto-load .env defaults if invoked directly without sourcing .env first
const ENV_PATH = path.resolve(__dirname_, '../.env');
if (fs.existsSync(ENV_PATH)) {
  const raw = fs.readFileSync(ENV_PATH, 'utf-8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

// ws 库提供 .on/.once/.send 等事件 API，Node 内置 WebSocket（globalThis.WebSocket）
// 只有 addEventListener，二者不兼容，因此内置实现不能作为本套件的替代。
// ws 未安装时下面 WS_SKIP_REASON 生效，依赖 WS 的用例 skip 而非崩溃。
let WebSocketImpl = null;
let WS_LOAD_ERROR = '';
try {
  WebSocketImpl = createRequire(path.join(__dirname_, '../package.json'))('ws');
  // 兼容 ws 默认导出形如 { default: WebSocket } 的情况
  if (WebSocketImpl && typeof WebSocketImpl !== 'function' && WebSocketImpl.default) {
    WebSocketImpl = WebSocketImpl.default;
  }
  if (typeof WebSocketImpl !== 'function') {
    WS_LOAD_ERROR = 'ws 模块未导出构造函数';
    WebSocketImpl = null;
  }
} catch (err) {
  WS_LOAD_ERROR = err && err.code ? err.code : String(err);
  WebSocketImpl = null;
}
const WS_SKIP_REASON = WebSocketImpl
  ? null
  : `ws 包不可用（${WS_LOAD_ERROR || '未安装'}），跳过依赖 WebSocket 的用例；请先 npm install`;
if (WS_SKIP_REASON) console.warn(`[boundaries.test] ${WS_SKIP_REASON}`);

// 6 前缀重构后的权威名字（旧名 BLUEPRINT_SAVE_KEY / AGENT_API_KEY /
// GIT_GATEWAY_ADMIN_TOKEN / GIT_OWNER 已不再从 .env 读取）。
const BASE_URL = (process.env.BASE_URL || process.env.ATLAS_BASE_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '');
const ATLAS_SAVE_KEY = process.env.ATLAS_SAVE_KEY || '';
const ATLAS_AGENT_API_KEY = process.env.ATLAS_AGENT_API_KEY || '';
const PI_FN_ADMIN_KEY_VAL = process.env.PI_FN_ADMIN_KEY || process.env.PI_ADMIN_KEY || '';
// v1.4.0 起 /fn/* 的「执行面」是 fail-closed：/fn/catalog、POST /fn/:folder/:fn、
// GET /fn/jobs/:id、GET /fn/stats 都必须带 PI_FN_EXEC_KEY（Authorization: Bearer <key>），
// 而且只认这一个键（PI_ADMIN_KEY / PI_FN_ADMIN_KEY 送到执行面一律 401）。
// 该键未配置时整条执行面直接 403，不再是"未配置就退回公开"。
// 这套用例原本按 v1.3.0 的"catalog 与调用面默认公开"写的，PI_RUNNER_REF 前移后
// 匿名访问全线 401 —— 看着像服务坏了，实际是契约收紧了，于是这里显式带钥匙。
const PI_FN_EXEC_KEY_VAL = process.env.PI_FN_EXEC_KEY || '';
const elyfnExecHeaders = { Authorization: `Bearer ${PI_FN_EXEC_KEY_VAL}` };
const GITGW_ADMIN_TOKEN = process.env.GITGW_ADMIN_TOKEN || '';
const GIT_OWNER = process.env.NGINX_GIT_OWNER || process.env.GITGW_OWNER || 'Hana-ame';
const S3_BUCKET = process.env.NGINX_S3_BUCKET || process.env.S3_BUCKET || 'atlas';
const TEST_REPO = `${GIT_OWNER}/pi-runner`;

const TARGET_URL = new URL(BASE_URL);
const ELYFN_TEST_FOLDER = '_btest';
const ROOM_A = 'boundary-suite-a';
const ROOM_B = 'boundary-suite-b';

async function httpReq(reqPath, { method = 'GET', headers = {}, body = undefined, hostHeader = null, timeoutMs = 15000 } = {}) {
  if (hostHeader) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: TARGET_URL.hostname,
          port: Number(TARGET_URL.port || 80),
          path: reqPath,
          method,
          headers: { ...headers, Host: hostHeader },
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const buf = Buffer.concat(chunks);
            const text = buf.toString('utf-8');
            let json = null;
            try {
              json = JSON.parse(text);
            } catch {
              json = null;
            }
            resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json, buffer: buf });
          });
        }
      );
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error(`timeout calling ${reqPath}`)));
      if (body !== undefined) req.write(body);
      req.end();
    });
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(`${BASE_URL}${reqPath}`, {
      method,
      headers,
      body,
      redirect: 'manual',
      signal: ctrl.signal,
    });
    const ab = await resp.arrayBuffer();
    const buf = Buffer.from(ab);
    const text = buf.toString('utf-8');
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    const hdrs = {};
    resp.headers.forEach((v, k) => {
      hdrs[k.toLowerCase()] = v;
    });
    return { status: resp.status, headers: hdrs, text, json, buffer: buf };
  } finally {
    clearTimeout(timer);
  }
}

async function rawWsUpgrade(reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: TARGET_URL.hostname,
      port: Number(TARGET_URL.port || 80),
      path: reqPath,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': Buffer.from('atlas-boundary-probe').toString('base64'),
      },
      timeout: 5000,
    });
    req.on('response', (res) => {
      res.resume();
      resolve({ upgraded: false, statusCode: res.statusCode ?? 0 });
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      resolve({ upgraded: true, statusCode: 101 });
    });
    req.on('error', reject);
    req.end();
  });
}

function connectWs(room, cid) {
  const wsBase = BASE_URL.replace(/^http/, 'ws');
  const url = `${wsBase}/ws?room=${encodeURIComponent(room)}&cid=${encodeURIComponent(cid)}`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocketImpl(url);
    const inbox = [];
    const waiters = [];
    ws.on('message', (raw) => {
      const txt = raw.toString();
      let parsed = null;
      try {
        parsed = JSON.parse(txt);
      } catch {
        parsed = { raw: txt };
      }
      const idx = waiters.findIndex((w) => w.pred(parsed));
      if (idx >= 0) {
        const [w] = waiters.splice(idx, 1);
        clearTimeout(w.timer);
        w.resolve(parsed);
      } else {
        inbox.push(parsed);
      }
    });
    ws.once('open', () => {
      resolve({
        ws,
        inbox,
        waitFor(pred, timeoutMs = 4000) {
          const hitIdx = inbox.findIndex(pred);
          if (hitIdx >= 0) {
            return Promise.resolve(inbox.splice(hitIdx, 1)[0]);
          }
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const i = waiters.findIndex((x) => x.resolve === res);
              if (i >= 0) waiters.splice(i, 1);
              rej(new Error(`Timed out waiting for WS frame on room=${room} cid=${cid}`));
            }, timeoutMs);
            waiters.push({ pred, resolve: res, timer });
          });
        },
        close() {
          return new Promise((res) => {
            if (ws.readyState >= 2) return res();
            ws.once('close', () => res());
            ws.close();
            setTimeout(res, 300).unref?.();
          });
        },
      });
    });
    ws.once('error', reject);
  });
}

function buildUploadForm(code, filename) {
  const form = new FormData();
  form.append('file', new Blob([code], { type: 'text/javascript' }), filename);
  return form;
}

describe('Atlas Workshop 全栈场景与边界条件实测套件 (:8080)', () => {
  before(async () => {
    const health = await httpReq('/api/health');
    assert.equal(health.status, 200, 'Atlas service must be healthy on :8080');
    const gwHealth = await httpReq(`/${GIT_OWNER}/health`);
    assert.equal(gwHealth.status, 200, `git-gateway service (/${GIT_OWNER}/health) must be healthy on :8080`);
    const fnHealth = await httpReq('/fn/health');
    assert.equal(fnHealth.status, 200, 'pi-runner function engine (/fn/health) must be healthy on :8080');
    // /fn/health 是唯一仍然匿名的探活路由；catalog 属于执行面，必须带执行密钥。
    const catalog = await httpReq('/fn/catalog', { headers: elyfnExecHeaders });
    assert.equal(catalog.status, 200, 'pi-runner function engine (/fn/catalog) must be healthy on :8080 with PI_FN_EXEC_KEY');
    // 钉住 fail-closed 这一条不变量：匿名 catalog 必须 401，别哪天又悄悄放开成公开。
    // 顺序是「成功 → 匿名 → 成功」：执行面鉴权按 IP 计失败次数（3 次后锁 60s），
    // 成功一次即清零，所以不能把匿名探测留在计数器里污染后面的用例。
    const anonCatalog = await httpReq('/fn/catalog');
    assert.equal(anonCatalog.status, 401, 'anonymous /fn/catalog must be 401 once PI_FN_EXEC_KEY is configured');
    const catalogReset = await httpReq('/fn/catalog', { headers: elyfnExecHeaders });
    assert.equal(catalogReset.status, 200, 'exec-key /fn/catalog must still succeed right after the anonymous probe');
  });

  // =========================================================================
  // Group 1: Nginx 单端口零前缀混合路由网关
  // =========================================================================
  describe('Group 1 · Nginx 单端口零前缀路由边界', () => {
    it('UC-GW-01 单端口确定性零前缀单实例路由、/room 逃逸与 Host 虚拟主机分发', async () => {
      // 1. Root HTML SPA + security header check
      const rootHtml = await httpReq('/', { headers: { Accept: 'text/html' } });
      assert.equal(rootHtml.status, 200);
      assert.match(rootHtml.headers['content-type'] || '', /text\/html/i);

      // 2. Non-reserved 2-segment path always falls back to Atlas SPA (no Accept sniffing)
      const spaRoom = await httpReq('/team/design', { headers: { Accept: 'text/html' } });
      assert.equal(spaRoom.status, 200);
      assert.match(spaRoom.headers['content-type'] || '', /text\/html/i);

      // 3. Single-owner git-gateway namespace /<GIT_OWNER>/<repo> deterministically routes to git-gateway
      const repoJson = await httpReq(`/${TEST_REPO}`, { headers: { Accept: 'application/json' } });
      assert.equal(repoJson.status, 200);
      assert.equal(repoJson.json?.ok, true);
      assert.equal(repoJson.json?.repo, TEST_REPO);

      // 4. ?format=markdown on /<GIT_OWNER>/<repo> -> git-gateway Markdown
      const formatOverride = await httpReq(`/${TEST_REPO}?format=markdown`, {
        headers: { Accept: 'text/html,application/xhtml+xml' },
      });
      assert.equal(formatOverride.status, 200);
      assert.match(formatOverride.headers['content-type'] || '', /text\/markdown/i);

      // 5. /room/ escape prefix forces Atlas SPA even with Accept: application/json
      const roomEscape = await httpReq(`/room/${TEST_REPO}`, { headers: { Accept: 'application/json' } });
      assert.equal(roomEscape.status, 200);
      assert.match(roomEscape.headers['content-type'] || '', /text\/html/i);

      // 6. Autonomous /fn/* namespace routes POST invocations to pi-runner function engine
      //    执行面要求 PI_FN_EXEC_KEY：不带钥匙先 401，带钥匙才会走到"函数不存在"的 404。
      const fnPost = await httpReq('/fn/nonexistent_ns/nonexistent_fn', {
        method: 'POST',
        headers: { ...elyfnExecHeaders, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(fnPost.status, 404);
      assert.match(fnPost.json?.error || '', /Function not found/i);

      // 7. Single-bucket S3 namespace /<S3_BUCKET>/ routes to s3proxy (non-SPA status 2xx/3xx/4xx)
      const s3BucketRes = await httpReq(`/${S3_BUCKET}/`);
      assert.ok(s3BucketRes.status >= 200 && s3BucketRes.status < 500, `expected 2xx-4xx on /${S3_BUCKET}/, got ${s3BucketRes.status}`);
      assert.doesNotMatch(s3BucketRes.headers['content-type'] || '', /text\/html/i);

      // 8. Virtual host routing: fn.* -> /fn/ on pi-runner, git.* -> git-gateway root
      const fnVhostRoot = await httpReq('/', { hostHeader: 'fn.localhost:8080' });
      assert.equal(fnVhostRoot.status, 200);
      const fnVhost = await httpReq('/catalog', { hostHeader: 'fn.localhost:8080', headers: elyfnExecHeaders });
      assert.equal(fnVhost.status, 200);
      assert.equal(fnVhost.json?.success, true);

      const gitVhost = await httpReq('/', { hostHeader: 'git.localhost:8080' });
      assert.equal(gitVhost.status, 200);
      assert.equal(gitVhost.json?.runtime, 'node');
      assert.ok(gitVhost.json?.usage?.submit_patch);
    });

    it('UC-GW-02 静态资源不可变缓存/安全头、HTTPS 协议头透传与 SPA 未知路由兜底', async () => {
      // 1. Dynamically discover built bundle path from SPA HTML and verify Nginx immutable + security headers
      const spaHtml = await httpReq('/', { headers: { Accept: 'text/html' } });
      const assetMatch = spaHtml.text.match(/\/assets\/[^"'\s>]+\.js/);
      assert.ok(assetMatch, 'SPA HTML must reference a hashed /assets/*.js bundle');

      const assetRes = await httpReq(assetMatch[0]);
      assert.equal(assetRes.status, 200);
      assert.match(assetRes.headers['cache-control'] || '', /immutable/i);
      // Both the app and nginx may emit X-Content-Type-Options; a duplicated
      // comma-joined value is still valid, so assert the token rather than
      // exact equality.
      assert.match(assetRes.headers['x-content-type-options'] || '', /nosniff/);
      assert.equal(assetRes.headers['x-frame-options'], 'SAMEORIGIN');
      assert.equal(assetRes.headers['referrer-policy'], 'strict-origin-when-cross-origin');

      // 1b. /pi/ 必须**不**带 X-Frame-Options —— 该路径的 frame 策略由
      //     pi-runner 自己的 CSP `frame-ancestors`（PI_FRAME_ANCESTORS）决定。
      //     nginx 的 add_header 只在 location 未声明任何 add_header 时才继承
      //     http 级配置，所以 /pi/ 块内显式声明了 nosniff + Referrer-Policy
      //     来切断继承。若有人把 /pi/ 块的 add_header 删掉，全局
      //     `X-Frame-Options: SAMEORIGIN` 会重新接管并静默覆盖 pi-runner 的
      //     可配置策略 —— 这条断言就是防那个回归的。
      //
      //     注意：这条只验证「nginx 没有硬塞 X-Frame-Options」，
      //     不验证 pi-runner 的 CSP 内容（那由 pi-runner 自己的测试覆盖）。
      const piHealth = await httpReq('/pi/health');
      assert.equal(piHealth.status, 200, '/pi/health must be reachable');
      assert.equal(
        piHealth.headers['x-frame-options'],
        undefined,
        '/pi/ must NOT carry X-Frame-Options; nginx must let pi-runner own its frame policy via CSP frame-ancestors'
      );
      // 但仍应保留其他安全头（证明我们没有粗暴地把整个 location 的头都去掉）
      assert.match(piHealth.headers['x-content-type-options'] || '', /nosniff/);
      assert.equal(piHealth.headers['referrer-policy'], 'strict-origin-when-cross-origin');

      // 2. A client-supplied X-Forwarded-Proto must NOT be trusted: nginx
      // always overwrites it with the real $scheme (http here). Assert the
      // outer Host still reaches git-gateway while the forged https scheme
      // cannot flip generated links to https.
      const proxiedRepos = await httpReq(`/${GIT_OWNER}/repos`, {
        hostHeader: 'preview.example.com',
        headers: { 'X-Forwarded-Proto': 'https' },
      });
      assert.equal(proxiedRepos.status, 200);
      assert.ok(proxiedRepos.json?.repos?.length > 0);
      assert.match(proxiedRepos.json.repos[0].todo_url || '', /^http:\/\/preview\.example\.com\//);
      assert.doesNotMatch(proxiedRepos.json.repos[0].todo_url || '', /^https:/);

      // 3. Unknown multi-segment frontend route falls back cleanly to SPA shell (200 text/html)
      const spaFallback = await httpReq('/some/deep/spa/workspace-view', {
        headers: { Accept: 'text/html' },
      });
      assert.equal(spaFallback.status, 200);
      assert.match(spaFallback.headers['content-type'] || '', /text\/html/i);
    });

    it('UC-GW-03 开发者管理页 (/fn/manage & /<GIT_OWNER>/admin) 直出 HTML 外壳且零密钥泄露、API 仍受保护', async () => {
      for (const p of ['/fn/manage', '/fn/manage/']) {
        const res = await httpReq(p, { headers: { Accept: 'text/html' } });
        assert.equal(res.status, 200, `${p} expected 200`);
        assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
        assert.match(res.text, /elyfn|pi-runner|functions/i);
        if (PI_FN_ADMIN_KEY_VAL) {
          assert.equal(res.text.includes(PI_FN_ADMIN_KEY_VAL), false, `${p} must never bake admin secret`);
        }
      }

      for (const p of [`/${GIT_OWNER}/admin`, `/${GIT_OWNER}/admin/`]) {
        const res = await httpReq(p, { headers: { Accept: 'text/html' } });
        assert.equal(res.status, 200, `${p} expected 200`);
        assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
        assert.match(res.text, /git-gateway/);
        if (GITGW_ADMIN_TOKEN) {
          assert.equal(res.text.includes(GITGW_ADMIN_TOKEN), false, `${p} must never bake admin token`);
        }
      }

      // JSON/API callers on /<GIT_OWNER>/admin & /fn/manage/list still enforce auth without HTML interference
      const adminJsonDenied = await httpReq(`/${GIT_OWNER}/admin/`, { headers: { Accept: 'application/json' } });
      assert.equal(adminJsonDenied.status, 401);
      // git-gateway 与 pi-runner 的管理面鉴权约定一致：缺凭据 -> 401
      const manageListDenied = await httpReq('/fn/manage/list', { headers: { Accept: 'application/json' } });
      assert.equal(manageListDenied.status, 401);

      // /<GIT_OWNER>/health exposes borrowed GitHub token metadata cleanly
      const health = await httpReq(`/${GIT_OWNER}/health`);
      assert.equal(health.status, 200);
      assert.equal(health.json?.ok, true);
      assert.ok(['gh_hosts_yml', 'gh_cli', 'env', 'arg', 'env/arg', 'none'].includes(health.json?.github_token_source));
    });
  });

  // =========================================================================
  // Group 2: Atlas Hybrid Canvas 可视化画布、Agent Ops、历史回档、WS 与安全代理
  // =========================================================================
  describe('Group 2 · Atlas 画布工作台、Agent 协同、历史回档、WS 与安全代理', () => {
    it('UC-ATLAS-01 多房间隔离、管理员发布鉴权与畸形房间路径拦截', async () => {
      // 1. Visitor cannot publish without key or with wrong key
      const noKeyPub = await httpReq(`/api/rooms/${ROOM_A}/blueprint/publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ blueprint: { nodes: {} } }),
      });
      assert.equal(noKeyPub.status, 401);

      const wrongKeyPub = await httpReq(`/api/rooms/${ROOM_A}/blueprint/publish`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Blueprint-Save-Key': 'invalid-save-key-probe',
        },
        body: JSON.stringify({ blueprint: { nodes: {} } }),
      });
      assert.equal(wrongKeyPub.status, 401);

      // 2. Malformed percent-encoding room path rejected cleanly (400)
      const badRoom = await httpReq('/api/rooms/%ZZ/blueprint');
      assert.equal(badRoom.status, 400);

      // 3. Admin publishes distinct blueprints into Room A and Room B -> strict cross-room isolation
      const bpA = {
        nodes: {
          'widget-alpha': {
            id: 'widget-alpha',
            x: 100,
            y: 120,
            width: 260,
            height: 140,
            title: 'Room A Alpha',
            body: 'initial-alpha-text',
            rev: 1,
            cid: 'admin',
          },
          'widget-beta': {
            id: 'widget-beta',
            x: 440,
            y: 120,
            width: 260,
            height: 140,
            title: 'Room A Beta',
            body: 'initial-beta-text',
            rev: 1,
            cid: 'admin',
          },
        },
        annotations: {},
        edges: {},
      };
      const bpB = {
        nodes: {
          'roomb-only': {
            id: 'roomb-only',
            x: 50,
            y: 50,
            width: 200,
            height: 120,
            title: 'Room B Only',
            body: 'isolated',
            rev: 1,
            cid: 'admin',
          },
        },
        annotations: {},
        edges: {},
      };

      const pubA = await httpReq(`/api/rooms/${ROOM_A}/blueprint/publish`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Blueprint-Save-Key': ATLAS_SAVE_KEY,
        },
        body: JSON.stringify({ blueprint: bpA }),
      });
      assert.equal(pubA.status, 200);
      assert.equal(pubA.json?.ok, true);

      const pubB = await httpReq(`/api/rooms/${ROOM_B}/blueprint/publish`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Blueprint-Save-Key': ATLAS_SAVE_KEY,
        },
        body: JSON.stringify({ blueprint: bpB }),
      });
      assert.equal(pubB.status, 200);

      const readA = await httpReq(`/api/rooms/${ROOM_A}/blueprint`);
      const readB = await httpReq(`/api/rooms/${ROOM_B}/blueprint`);
      assert.equal(readA.status, 200);
      assert.equal(readB.status, 200);
      assert.ok(readA.json?.blueprint?.nodes?.['widget-alpha']);
      assert.equal(readA.json?.blueprint?.nodes?.['roomb-only'], undefined);
      assert.ok(readB.json?.blueprint?.nodes?.['roomb-only']);
      assert.equal(readB.json?.blueprint?.nodes?.['widget-alpha'], undefined);
    });

    it('UC-ATLAS-02 Agent /api/ops 鉴权、乐观锁(409)、dryRun、50条上限、安全沙箱原子回滚与连线样式钳位', async () => {
      // 1. Wrong or missing Agent API key -> 401
      const wrongAgentAuth = await httpReq(`/api/rooms/${ROOM_A}/ops`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Agent-Api-Key': 'wrong-agent-key-probe',
        },
        body: JSON.stringify({ ops: [{ op: 'create_widget', id: 'x', title: 'X', x: 0, y: 0 }] }),
      });
      assert.equal(wrongAgentAuth.status, 401);

      const noAgentRead = await httpReq(`/api/rooms/${ROOM_A}/agent/state`);
      assert.equal(noAgentRead.status, 401);

      const agentHeaders = { 'X-Agent-Api-Key': ATLAS_AGENT_API_KEY };
      const state0 = await httpReq(`/api/rooms/${ROOM_A}/agent/state`, { headers: agentHeaders });
      assert.equal(state0.status, 200);
      const rev0 = state0.json.revision;

      // 2. Stale expectedRevision -> 409 conflict
      const conflictRes = await httpReq(`/api/rooms/${ROOM_A}/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Agent-Api-Key': ATLAS_AGENT_API_KEY },
        body: JSON.stringify({
          expectedRevision: 999999,
          ops: [{ op: 'update_widget', id: 'widget-alpha', title: 'Should Not Apply' }],
        }),
      });
      assert.equal(conflictRes.status, 409);

      // 3. dryRun: true -> 200 preview without mutating revision or persisted blueprint
      const dryRes = await httpReq(`/api/rooms/${ROOM_A}/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Agent-Api-Key': ATLAS_AGENT_API_KEY },
        body: JSON.stringify({
          expectedRevision: rev0,
          dryRun: true,
          ops: [{ op: 'create_widget', id: 'dry-node', title: 'DryOnly', x: 10, y: 10 }],
        }),
      });
      assert.equal(dryRes.status, 200);
      assert.equal(dryRes.json?.dryRun, true);
      const bpAfterDry = await httpReq(`/api/rooms/${ROOM_A}/blueprint`);
      assert.equal(bpAfterDry.json?.serverRevision, rev0);
      assert.equal(bpAfterDry.json?.blueprint?.nodes?.['dry-node'], undefined);

      // 4. Batch boundaries: empty ops [] and >50 ops batch -> 400
      const emptyOps = await httpReq(`/api/rooms/${ROOM_A}/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Agent-Api-Key': ATLAS_AGENT_API_KEY },
        body: JSON.stringify({ ops: [] }),
      });
      assert.equal(emptyOps.status, 400);

      const overLimitOps = Array.from({ length: 51 }, (_, i) => ({
        op: 'update_widget',
        id: 'widget-alpha',
        title: `p-${i}`,
      }));
      const tooManyRes = await httpReq(`/api/rooms/${ROOM_A}/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Agent-Api-Key': ATLAS_AGENT_API_KEY },
        body: JSON.stringify({ ops: overLimitOps }),
      });
      assert.equal(tooManyRes.status, 400);

      // 5. Missing target node -> 400
      const missingTarget = await httpReq(`/api/rooms/${ROOM_A}/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Agent-Api-Key': ATLAS_AGENT_API_KEY },
        body: JSON.stringify({
          ops: [{ op: 'update_widget', id: 'does-not-exist-node', title: 'fail' }],
        }),
      });
      assert.equal(missingTarget.status, 400);

      // 6. Atomic rollback on unsafe script (fetch / import()) and unsafe URL (javascript:)
      const atomicBadScript = await httpReq(`/api/rooms/${ROOM_A}/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Agent-Api-Key': ATLAS_AGENT_API_KEY },
        body: JSON.stringify({
          expectedRevision: rev0,
          ops: [
            { op: 'create_widget', id: 'temp-before-poison', title: 'RollbackMe', x: 1, y: 1 },
            {
              op: 'create_widget',
              id: 'poison-script',
              title: 'PoisonScript',
              x: 2,
              y: 2,
              script: 'fetch("https://evil.test"); import("fs");',
            },
          ],
        }),
      });
      assert.equal(atomicBadScript.status, 400);
      assert.match(atomicBadScript.json?.error || '', /脚本|安全/);

      const atomicBadUrl = await httpReq(`/api/rooms/${ROOM_A}/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Agent-Api-Key': ATLAS_AGENT_API_KEY },
        body: JSON.stringify({
          expectedRevision: rev0,
          ops: [
            { op: 'create_widget', id: 'temp-before-xss', title: 'RollbackMe2', x: 1, y: 1 },
            {
              op: 'create_widget',
              id: 'bad-url-node',
              title: 'BadImgUrl',
              x: 3,
              y: 3,
              blocks: [{ type: 'image', url: 'javascript:alert(1)' }],
            },
          ],
        }),
      });
      assert.equal(atomicBadUrl.status, 400);
      assert.match(atomicBadUrl.json?.error || '', /不安全|url/i);

      const bpAfterRollback = await httpReq(`/api/rooms/${ROOM_A}/blueprint`);
      assert.equal(bpAfterRollback.json?.serverRevision, rev0);
      assert.equal(bpAfterRollback.json?.blueprint?.nodes?.['temp-before-poison'], undefined);
      assert.equal(bpAfterRollback.json?.blueprint?.nodes?.['temp-before-xss'], undefined);

      // 7. Styled edge boundary clamping (strokeWidth clamped into [1, 8]) & mutation of widget-alpha then widget-beta
      const styledOp = await httpReq(`/api/rooms/${ROOM_A}/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Agent-Api-Key': ATLAS_AGENT_API_KEY },
        body: JSON.stringify({
          expectedRevision: rev0,
          summary: 'alpha update + edge clamp',
          ops: [
            { op: 'update_widget', id: 'widget-alpha', title: 'Room A Alpha v2', body: 'updated-alpha' },
            {
              op: 'connect_edge',
              id: 'edge-ab',
              source: 'widget-alpha',
              target: 'widget-beta',
              pathType: 'straight',
              strokeStyle: 'dashed',
              strokeWidth: 99,
              animated: false,
            },
            {
              op: 'connect_edge',
              id: 'edge-ba',
              source: 'widget-beta',
              target: 'widget-alpha',
              strokeWidth: 0,
            },
          ],
        }),
      });
      assert.equal(styledOp.status, 200, styledOp.text);
      const rev1 = styledOp.json.revision;
      assert.ok(rev1 > rev0);

      const betaOnlyOp = await httpReq(`/api/rooms/${ROOM_A}/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Agent-Api-Key': ATLAS_AGENT_API_KEY },
        body: JSON.stringify({
          expectedRevision: rev1,
          summary: 'beta-only edit',
          ops: [{ op: 'update_widget', id: 'widget-beta', body: 'updated-beta-only' }],
        }),
      });
      assert.equal(betaOnlyOp.status, 200, betaOnlyOp.text);

      const finalState = await httpReq(`/api/rooms/${ROOM_A}/agent/state`, { headers: agentHeaders });
      const edgesList = finalState.json?.summary?.edges || [];
      const edgeAb = edgesList.find((e) => e.id === 'edge-ab');
      const edgeBa = edgesList.find((e) => e.id === 'edge-ba');
      assert.equal(edgeAb?.pathType, 'straight');
      assert.equal(edgeAb?.strokeStyle, 'dashed');
      assert.equal(edgeAb?.strokeWidth, 8, 'strokeWidth > 8 must clamp to 8');
      assert.equal(edgeAb?.animated, false);
      assert.equal(edgeBa?.strokeWidth, 1, 'strokeWidth < 1 must clamp to 1');
    });

    it('UC-ATLAS-03 单组件 ?nodeId= 精准历史过滤与管理员回档权/版本边界', async () => {
      // 1. Per-widget history diff filtering (?nodeId=): room history has both versions, per-node only has matching diffs
      const roomHist = await httpReq(`/api/rooms/${ROOM_A}/history`);
      assert.equal(roomHist.status, 200);
      const roomEntries = roomHist.json?.entries || [];
      const latestPublish = roomEntries.find((e) => e.summary === '管理员发布蓝图');
      const latestAlphaEdit = roomEntries.find((e) => e.summary === 'alpha update + edge clamp');
      const latestBetaEdit = roomEntries.find((e) => e.summary === 'beta-only edit');
      assert.ok(latestPublish && latestAlphaEdit && latestBetaEdit, 'expected publish, alpha, and beta entries in room history');

      const alphaHist = await httpReq(`/api/rooms/${ROOM_A}/history?nodeId=widget-alpha`);
      assert.equal(alphaHist.status, 200);
      const alphaEntries = alphaHist.json?.entries || [];
      const alphaVersions = alphaEntries.map((e) => e.version);
      assert.ok(alphaVersions.includes(latestAlphaEdit.version), 'alpha history must include alpha edit version');
      assert.equal(alphaVersions.includes(latestBetaEdit.version), false, 'beta-only edit must not pollute widget-alpha history');
      const alphaDiffEntry = alphaEntries.find((e) => e.version === latestAlphaEdit.version);
      assert.match(alphaDiffEntry?.summary || '', /标题|正文/);

      const betaHist = await httpReq(`/api/rooms/${ROOM_A}/history?nodeId=widget-beta`);
      assert.equal(betaHist.status, 200);
      const betaVersions = (betaHist.json?.entries || []).map((e) => e.version);
      assert.ok(betaVersions.includes(latestBetaEdit.version), 'beta history must include beta edit version');
      assert.equal(betaVersions.includes(latestAlphaEdit.version), false, 'alpha-only edit must not pollute widget-beta history');

      // 2. Non-existent nodeId returns empty entries cleanly
      const emptyHist = await httpReq(`/api/rooms/${ROOM_A}/history?nodeId=missing-widget-id`);
      assert.equal(emptyHist.status, 200);
      assert.deepEqual(emptyHist.json?.entries, []);

      // 3. Rollback permissions: visitor 401
      const targetVersion = latestPublish.version;
      const noKeyRb = await httpReq(`/api/rooms/${ROOM_A}/rollback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: targetVersion }),
      });
      assert.equal(noKeyRb.status, 401);

      const wrongKeyRb = await httpReq(`/api/rooms/${ROOM_A}/rollback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Blueprint-Save-Key': 'bad-key' },
        body: JSON.stringify({ version: targetVersion }),
      });
      assert.equal(wrongKeyRb.status, 401);

      // 4. Invalid version (< 1 -> 400) & missing version (99999 -> 404)
      const invalidVer = await httpReq(`/api/rooms/${ROOM_A}/rollback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Blueprint-Save-Key': ATLAS_SAVE_KEY },
        body: JSON.stringify({ version: 0 }),
      });
      assert.equal(invalidVer.status, 400);

      const missingVer = await httpReq(`/api/rooms/${ROOM_A}/rollback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Blueprint-Save-Key': ATLAS_SAVE_KEY },
        body: JSON.stringify({ version: 99999 }),
      });
      assert.equal(missingVer.status, 404);

      // 5. Valid admin rollback restores initial blueprint & appends rollback audit entry
      const okRb = await httpReq(`/api/rooms/${ROOM_A}/rollback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Blueprint-Save-Key': ATLAS_SAVE_KEY },
        body: JSON.stringify({ version: targetVersion }),
      });
      assert.equal(okRb.status, 200);
      assert.equal(okRb.json?.ok, true);

      const bpAfter = await httpReq(`/api/rooms/${ROOM_A}/blueprint`);
      assert.equal(bpAfter.json?.blueprint?.nodes?.['widget-alpha']?.title, 'Room A Alpha');
      assert.equal(bpAfter.json?.blueprint?.edges?.['edge-ab'], undefined);
    });

    it('UC-ATLAS-04 WebSocket 握手校验(400)、二进制帧拒绝、同房广播与跨房隔离', async (t) => {
      if (WS_SKIP_REASON) return t.skip(WS_SKIP_REASON);
      // 1. Handshake without cid -> 400 Bad Request
      const missingCidUpgrade = await rawWsUpgrade(`/ws?room=${ROOM_A}`);
      assert.equal(missingCidUpgrade.upgraded, false);
      assert.equal(missingCidUpgrade.statusCode, 400);

      const peerA1 = await connectWs(ROOM_A, 'cid-a1');
      const peerA2 = await connectWs(ROOM_A, 'cid-a2');
      const peerB1 = await connectWs(ROOM_B, 'cid-b1');

      try {
        // peerA1 should see peer_joined from peerA2; peerB1 receives initial state snapshot on ROOM_B
        await peerA1.waitFor((m) => m.t === 'peer_joined' && m.cid === 'cid-a2');

        // 2. Sending binary frame into non-__rpc__ room returns structured error frame without closing socket
        peerA1.ws.send(Buffer.from([0x01, 0x02, 0x03]));
        const binErr = await peerA1.waitFor((m) => m.t === 'error');
        assert.match(binErr.error || '', /不接受二进制帧/);

        // 3. Malformed JSON frame doesn't crash room; subsequent CRDT upsert still broadcasts to peerA2
        peerA1.ws.send('{broken-json');
        peerA1.ws.send(
          JSON.stringify({
            t: 'upsert_node',
            node: { id: 'ws-live-node', type: 'note', x: 20, y: 30, w: 180, h: 100, title: 'WS CRDT', rev: 1, cid: 'cid-a1' },
          })
        );
        const pushedA2 = await peerA2.waitFor((m) => m.t === 'upsert_node' && m.node?.id === 'ws-live-node');
        assert.equal(pushedA2.node?.title, 'WS CRDT');

        // 4. Verify ROOM_B peer received zero ROOM_A broadcasts
        await new Promise((r) => setTimeout(r, 120));
        const leaked = peerB1.inbox.some((m) => m.node?.id === 'ws-live-node' || (m.t === 'peer_joined' && m.cid === 'cid-a2'));
        assert.equal(leaked, false, 'ROOM_A WS events must never leak into ROOM_B');
      } finally {
        await Promise.all([peerA1.close(), peerA2.close(), peerB1.close()]);
      }
    });

    it('UC-ATLAS-05 SSRF 防护、API 方法边界(405)、安全代理拦截与 PDF 文件头边界', async () => {
      // 1. Auth session POST & apiCore HTTP method boundary (POST /api/blueprint -> 405, GET /api/blueprint/publish -> 405)
      const postSess = await httpReq('/api/auth/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(postSess.status, 200);
      assert.equal(postSess.json?.ok, true);

      const badBpMethod = await httpReq('/api/blueprint', { method: 'POST', body: '{}' });
      assert.equal(badBpMethod.status, 405);
      const badPubMethod = await httpReq('/api/blueprint/publish');
      assert.equal(badPubMethod.status, 405);

      const proxyStatus = await httpReq('/api/proxy/status');
      const proxyEnabled = proxyStatus.json?.enabled === true;
      assert.equal(typeof proxyStatus.json?.enabled, 'boolean');
      if (!proxyEnabled) {
        const closedProxy = await httpReq('/api/proxy/binary?url=' + encodeURIComponent('file:///etc/passwd'));
        assert.equal(closedProxy.status, 403, 'proxy disabled must reject with 403');
      } else {
      // 2. Binary proxy SSRF boundaries (validateProxyTargetUrl exact status codes)
      const badScheme = await httpReq('/api/proxy/binary?url=' + encodeURIComponent('file:///etc/passwd'));
      assert.equal(badScheme.status, 400);

      const embeddedCreds = await httpReq('/api/proxy/binary?url=' + encodeURIComponent('http://user:pass@example.com/a.pdf'));
      assert.equal(embeddedCreds.status, 400);

      const ssrfLocalhost = await httpReq('/api/proxy/binary?url=' + encodeURIComponent('http://localhost:8080/api/health'));
      assert.equal(ssrfLocalhost.status, 403);

      const ssrfMetadata = await httpReq('/api/proxy/binary?url=' + encodeURIComponent('http://169.254.169.254/latest/meta-data/'));
      assert.equal(ssrfMetadata.status, 403);

      // 3. /api/proxy JSON proxy method & SSRF boundaries
      const badProxyMethod = await httpReq('/api/proxy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://example.com', method: 'TRACE' }),
      });
      assert.equal(badProxyMethod.status, 400);

      const jsonProxyMetadata = await httpReq('/api/proxy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data/', method: 'GET' }),
      });
      assert.equal(jsonProxyMetadata.status, 403);
      assert.match(jsonProxyMetadata.json?.error || '', /安全限制|内网|元数据|白名单/);

      }

      // 4. PDF upload magic header & empty/missing boundaries
      const emptyPdf = await httpReq('/api/pdf/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/pdf' },
        body: Buffer.alloc(0),
      });
      assert.equal(emptyPdf.status, 400);

      const fakePdf = await httpReq('/api/pdf/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/pdf' },
        body: Buffer.from('NOT-A-PDF-HEADER-PAYLOAD'),
      });
      assert.equal(fakePdf.status, 400);

      const validPdfPayload = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
      const okPdf = await httpReq('/api/pdf/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/pdf', 'X-Pdf-Filename': 'boundary.pdf' },
        body: validPdfPayload,
      });
      assert.equal(okPdf.status, 200);
      assert.equal(okPdf.json?.ok, true);
      assert.match(okPdf.json?.url || '', /^\/api\/pdf\//);

      const readPdf = await httpReq(okPdf.json.url);
      assert.equal(readPdf.status, 200);
      assert.equal(readPdf.buffer.subarray(0, 4).toString('ascii'), '%PDF');

      const missingPdf = await httpReq('/api/pdf/nonexistent999');
      assert.equal(missingPdf.status, 404);

      // 5. Real 2-page PDF unpack via Poppler (/api/pdf/unpack-upload -> /meta -> /page/1?dpi=300 -> out-of-range page 404)
      const objects = [
        '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
        '2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n',
        '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>\nendobj\n',
        '4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>\nendobj\n',
      ];
      let rawPdf = '%PDF-1.4\n';
      const offsets = [0];
      for (const obj of objects) {
        offsets.push(Buffer.byteLength(rawPdf, 'latin1'));
        rawPdf += obj;
      }
      const xrefOffset = Buffer.byteLength(rawPdf, 'latin1');
      rawPdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
      for (let i = 1; i <= objects.length; i++) {
        rawPdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
      }
      rawPdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

      const unpackRes = await httpReq('/api/pdf/unpack-upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/pdf' },
        body: Buffer.from(rawPdf, 'latin1'),
      });
      assert.equal(unpackRes.status, 200, unpackRes.text);
      assert.equal(unpackRes.json?.totalPages, 2);

      const docId = unpackRes.json.docId;
      const metaRes = await httpReq(`/api/pdf/${docId}/meta`);
      assert.equal(metaRes.status, 200);
      assert.equal(metaRes.json?.totalPages, 2);

      const page1Png = await httpReq(`/api/pdf/${docId}/page/1?dpi=300`);
      assert.equal(page1Png.status, 200);
      assert.equal(page1Png.headers['content-type'], 'image/png');
      assert.deepEqual(Array.from(page1Png.buffer.subarray(0, 4)), [0x89, 0x50, 0x4e, 0x47]);

      const pageOutOfRange = await httpReq(`/api/pdf/${docId}/page/99`);
      assert.equal(pageOutOfRange.status, 404);
    });

    it('UC-ATLAS-06 Agent 模式自省、模板实例化(create_from_template)、注释 URL 拦截与级联删节点', async () => {
      // 1. Public discovery endpoints require no auth and return schema/templates/status
      const schemaRes = await httpReq('/api/agent/schema');
      assert.equal(schemaRes.status, 200);
      assert.equal(schemaRes.json?.ok, true);
      assert.ok(Array.isArray(schemaRes.json?.templates) && schemaRes.json.templates.length > 0);
      assert.ok(Array.isArray(schemaRes.json?.tools) && schemaRes.json.tools.length >= 2);
      const nodeTpl = schemaRes.json.templates.find((t) => t.kind === 'node') ?? schemaRes.json.templates[0];

      const proxyStatus = await httpReq('/api/proxy/status');
      assert.equal(proxyStatus.status, 200);
      assert.equal(typeof proxyStatus.json?.enabled, 'boolean');
      if (proxyStatus.json?.enabled === false) {
        const closed = await httpReq('/api/proxy/binary?url=' + encodeURIComponent('file:///etc/passwd'));
        assert.equal(closed.status, 403);
      }

      // 2. Reject unsafe image annotation URL (javascript:alert(1)) -> 400 atomic failure
      const bpBefore = await httpReq(`/api/rooms/${ROOM_A}/blueprint`);
      const baseRev = bpBefore.json?.serverRevision;
      assert.ok(typeof baseRev === 'number');
      const badAnnOp = await httpReq(`/api/rooms/${ROOM_A}/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Agent-Api-Key': ATLAS_AGENT_API_KEY },
        body: JSON.stringify({
          expectedRevision: baseRev,
          ops: [
            {
              op: 'create_annotation',
              id: 'unsafe-img-ann',
              kind: 'image',
              imageUrl: 'javascript:alert(1)',
            },
          ],
        }),
      });
      assert.equal(badAnnOp.status, 400);

      // 3. Instantiate built-in template + text annotation + connecting edge -> 200
      const createRes = await httpReq(`/api/rooms/${ROOM_A}/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Agent-Api-Key': ATLAS_AGENT_API_KEY },
        body: JSON.stringify({
          expectedRevision: baseRev,
          ops: [
            { op: 'create_from_template', templateId: nodeTpl.id, id: 'tpl-widget-1', x: 60, y: 420 },
            { op: 'create_annotation', id: 'text-ann-1', kind: 'text', text: 'Annotation Note', x: 60, y: 300 },
            { op: 'connect_edge', id: 'edge-tpl-clean', source: 'tpl-widget-1', target: 'widget-alpha' },
          ],
        }),
      });
      assert.equal(createRes.status, 200, createRes.text);
      const revAfterCreate = createRes.json.revision;

      const bpAfterCreate = await httpReq(`/api/rooms/${ROOM_A}/blueprint`);
      assert.ok(bpAfterCreate.json?.blueprint?.nodes?.['tpl-widget-1']);
      assert.ok(bpAfterCreate.json?.blueprint?.annotations?.['text-ann-1']);
      assert.ok(bpAfterCreate.json?.blueprint?.edges?.['edge-tpl-clean']);

      // 4. Deleting node cascades dangling attached edge cleanly, and delete_annotation cleans annotation
      const delRes = await httpReq(`/api/rooms/${ROOM_A}/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Agent-Api-Key': ATLAS_AGENT_API_KEY },
        body: JSON.stringify({
          expectedRevision: revAfterCreate,
          ops: [
            { op: 'delete_widget', id: 'tpl-widget-1' },
            { op: 'delete_annotation', id: 'text-ann-1' },
          ],
        }),
      });
      assert.equal(delRes.status, 200, delRes.text);

      const bpAfterDel = await httpReq(`/api/rooms/${ROOM_A}/blueprint`);
      assert.equal(bpAfterDel.json?.blueprint?.nodes?.['tpl-widget-1'], undefined);
      assert.equal(bpAfterDel.json?.blueprint?.annotations?.['text-ann-1'], undefined);
      assert.equal(
        bpAfterDel.json?.blueprint?.edges?.['edge-tpl-clean'],
        undefined,
        'delete_widget must cascade delete connected edges'
      );
    });

    it('UC-ATLAS-07 WebSocket CRDT (rev, cid) LWW 确定性并发裁决与新成员全量快照同步', async (t) => {
      if (WS_SKIP_REASON) return t.skip(WS_SKIP_REASON);
      const peerLow = await connectWs(ROOM_A, 'cid-a');
      const peerHigh = await connectWs(ROOM_A, 'cid-z');

      try {
        await peerLow.waitFor((m) => m.t === 'peer_joined' && m.cid === 'cid-z');

        // 1. Write initial CRDT record at rev=2, cid='cid-a'
        peerLow.ws.send(
          JSON.stringify({
            t: 'upsert_node',
            node: { id: 'crdt-node', title: 'Rev2-A', x: 10, y: 10, width: 200, height: 100, rev: 2, cid: 'cid-a' },
          })
        );
        await peerHigh.waitFor((m) => m.t === 'upsert_node' && m.node?.id === 'crdt-node');

        // 2. Stale rev=1 from cid='cid-z' must NEVER overwrite higher rev=2 (even though 'cid-z' > 'cid-a')
        peerHigh.ws.send(
          JSON.stringify({
            t: 'upsert_node',
            node: { id: 'crdt-node', title: 'Stale-Rev1', x: 10, y: 10, width: 200, height: 100, rev: 1, cid: 'cid-z' },
          })
        );
        await new Promise((r) => setTimeout(r, 80));

        const lateReader1 = await connectWs(ROOM_A, 'cid-late-1');
        try {
          const snap1 = await lateReader1.waitFor((m) => m.t === 'state');
          assert.equal(snap1.blueprint?.nodes?.['crdt-node']?.title, 'Rev2-A');
        } finally {
          await lateReader1.close();
        }

        // 3. Equal rev=2 tie-break: 'cid-z' > 'cid-a' deterministically wins
        peerHigh.ws.send(
          JSON.stringify({
            t: 'upsert_node',
            node: { id: 'crdt-node', title: 'TieBreak-Z', x: 10, y: 10, width: 200, height: 100, rev: 2, cid: 'cid-z' },
          })
        );
        await peerLow.waitFor((m) => m.t === 'upsert_node' && m.node?.title === 'TieBreak-Z');

        const lateReader2 = await connectWs(ROOM_A, 'cid-late-2');
        try {
          const snap2 = await lateReader2.waitFor((m) => m.t === 'state');
          assert.equal(snap2.blueprint?.nodes?.['crdt-node']?.title, 'TieBreak-Z');
        } finally {
          await lateReader2.close();
        }

        // Clean up transient CRDT node
        peerHigh.ws.send(JSON.stringify({ t: 'delete_node', id: 'crdt-node' }));
        await peerLow.waitFor((m) => m.t === 'delete_node' && m.id === 'crdt-node');
      } finally {
        await Promise.all([peerLow.close(), peerHigh.close()]);
      }
    });

    it('UC-ATLAS-08 内置 stdio MCP Server JSON-RPC 2.0 闭环、乐观锁冲突与异常协议码(-32601/-32700)', async (t) => {
      const MCP_CANDIDATES = [
        process.env.MCP_SERVER_PATH,                                          // 显式指定优先
        path.resolve(__dirname_, '../../atlas-hybrid-canvas/dist-server/mcp-server.mjs'),
        '/app/atlas/dist-server/mcp-server.mjs',                              // Docker 容器内路径
      ].filter(Boolean);
      const mcpEntry = MCP_CANDIDATES.find((p) => fs.existsSync(p));
      if (!mcpEntry) {
        console.warn(`[boundaries.test] MCP bundle 未在候选路径找到: ${JSON.stringify(MCP_CANDIDATES)}`);
        return t.skip('MCP bundle 未找到（见候选路径日志），跳过 UC-ATLAS-08');
      }

      const child = spawn(process.execPath, [mcpEntry], {
        env: {
          ...process.env,
          ATLAS_BASE_URL: BASE_URL,
          ATLAS_AGENT_API_KEY,
          ATLAS_DEFAULT_ROOM: ROOM_A,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const replies = new Map();
      const rawResponses = [];
      let buf = '';
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf-8');
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          rawResponses.push(msg);
          if (msg.id !== null && msg.id !== undefined) replies.set(msg.id, msg);
        }
      });

      const rpcCall = async (reqObj) => {
        child.stdin.write(`${JSON.stringify(reqObj)}\n`);
        for (let i = 0; i < 60; i++) {
          if (replies.has(reqObj.id)) return replies.get(reqObj.id);
          await new Promise((r) => setTimeout(r, 30));
        }
        throw new Error(`Timed out waiting for MCP id=${reqObj.id}`);
      };

      try {
        const initRes = await rpcCall({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'boundary-test', version: '1.0' } },
        });
        assert.equal(initRes.result?.protocolVersion, '2024-11-05');

        // Notification yields zero reply
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

        const toolsRes = await rpcCall({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
        const toolNames = (toolsRes.result?.tools || []).map((t) => t.name);
        assert.deepEqual(
          toolNames.sort(),
          ['atlas_apply_ops', 'atlas_inspect_room', 'atlas_list_templates', 'atlas_rollback_room']
        );

        const tplCall = await rpcCall({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'atlas_list_templates', arguments: {} },
        });
        assert.equal(tplCall.result?.isError, false);
        assert.ok(JSON.parse(tplCall.result.content[0].text).templates.length > 0);

        // Live inspect & expectedRevision 409 check over :8080 (2 rate-limit tokens)
        const inspectCall = await rpcCall({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'atlas_inspect_room', arguments: { room: ROOM_A } },
        });
        assert.equal(inspectCall.result?.isError, false);
        const inspected = JSON.parse(inspectCall.result.content[0].text);
        assert.equal(inspected.ok, true);
        assert.ok(typeof inspected.revision === 'number');

        const staleOpsCall = await rpcCall({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'atlas_apply_ops',
            arguments: {
              room: ROOM_A,
              expectedRevision: 999999,
              ops: [{ op: 'update_widget', id: 'widget-alpha', title: 'stale-mcp' }],
            },
          },
        });
        assert.equal(staleOpsCall.result?.isError, true);

        const unknownTool = await rpcCall({
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: { name: 'nonexistent_mcp_tool', arguments: {} },
        });
        assert.equal(unknownTool.error?.code, -32601);

        // Malformed JSON line -> -32700 Parse error
        child.stdin.write('{bad-json-line\n');
        let parseErr = null;
        for (let i = 0; i < 40; i++) {
          parseErr = rawResponses.find((m) => m.error?.code === -32700);
          if (parseErr) break;
          await new Promise((r) => setTimeout(r, 25));
        }
        assert.equal(parseErr?.error?.code, -32700);
      } finally {
        child.stdin.end();
        child.kill();
      }
    });
  });

  // =========================================================================
  // Group 3: elyfn 轻量自托管函数引擎
  // =========================================================================
  describe('Group 3 · elyfn 函数读写分离、热更新回滚、隔离与异步 Job 生命周期', () => {
    const deployedCleanupNames = ['clean.js', 'typed.ts', 'envcheck.js', 'boom.js', 'slowok.js', 'slowfail.js', 'ephemeral.js'];
    const elyfnAdminHeaders = { Authorization: `Bearer ${PI_FN_ADMIN_KEY_VAL}` };

    // pi-runner 的管理面鉴权守卫按 IP 计失败次数：前 3 次 401，第 4 次起 429 锁 60s，
    // 只有成功鉴权才清零。用例需要反复构造"错误凭据"，每次故意失败前先做一次成功调用清零，
    // 否则测试会把自己锁死（且锁是同 IP 共享的，会污染后续所有管理面用例）。
    async function resetAdminAuthGuard() {
      const probe = await httpReq('/fn/manage/list', { headers: elyfnAdminHeaders });
      assert.equal(probe.status, 200, 'admin guard reset probe must succeed');
    }

    after(async () => {
      for (const fname of deployedCleanupNames) {
        await httpReq(`/fn/manage/${ELYFN_TEST_FOLDER}/${fname}`, {
          method: 'DELETE',
          headers: elyfnAdminHeaders,
        }).catch(() => {});
      }
    });

    it('UC-ELYFN-01 读写权限严格分离：Admin 管理面 vs 只读目录与调用面', async () => {
      const cleanCode = `
        exports.main = async (input) => ({ echo: input?.msg || 'ok' });
        exports.testCases = [{ input: { msg: 'ping' }, expected: { echo: 'ping' } }];
      `;

      // 1. Anonymous visitor, mis-headered X-Admin-Key, & wrong Bearer rejected from management/upload/delete/source-read
      // pi-runner 的管理面鉴权契约：缺少/错误 admin 凭据 -> 401（403 仅用于 PI_ADMIN_KEY 未配置或业务越权）
      await resetAdminAuthGuard();
      const anonList = await httpReq('/fn/manage/list');
      assert.equal(anonList.status, 401);

      await resetAdminAuthGuard();
      const anonUpload = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/clean.js`, {
        method: 'PUT',
        body: buildUploadForm(cleanCode, 'clean.js'),
      });
      assert.equal(anonUpload.status, 401);

      await resetAdminAuthGuard();
      const nonBearerHeader = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/clean.js`, {
        method: 'PUT',
        headers: { 'X-Admin-Key': PI_FN_ADMIN_KEY_VAL },
        body: buildUploadForm(cleanCode, 'clean.js'),
      });
      assert.equal(nonBearerHeader.status, 401, 'pi-runner must require Authorization: Bearer, not arbitrary header');

      await resetAdminAuthGuard();
      const wrongKeyUpload = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/clean.js`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer wrong-admin-key-probe' },
        body: buildUploadForm(cleanCode, 'clean.js'),
      });
      assert.equal(wrongKeyUpload.status, 401);

      // 2. Admin uploads successfully -> 201
      const adminUpload = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/clean.js`, {
        method: 'PUT',
        headers: elyfnAdminHeaders,
        body: buildUploadForm(cleanCode, 'clean.js'),
      });
      assert.equal(adminUpload.status, 201);
      assert.equal(adminUpload.json?.success, true);

      // 3. Admin /manage/list -> 200; /catalog 属于执行面 -> 必须带执行密钥才 200，
      //    且返回的只是端点目录，不含源码。
      const adminList = await httpReq('/fn/manage/list', { headers: elyfnAdminHeaders });
      assert.equal(adminList.status, 200);
      assert.ok(adminList.json?.functions?.[ELYFN_TEST_FOLDER]?.includes('clean.js'));

      const catRes = await httpReq('/fn/catalog', { headers: elyfnExecHeaders });
      assert.equal(catRes.status, 200);
      assert.ok(catRes.json?.functions?.[ELYFN_TEST_FOLDER]?.includes('clean'));

      // 4. Visitor CANNOT download source GET /:folder/:fn.js (401) or DELETE /manage/... (401)
      await resetAdminAuthGuard();
      const anonSource = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/clean.js`);
      assert.equal(anonSource.status, 401);

      await resetAdminAuthGuard();
      const anonDelete = await httpReq(`/fn/manage/${ELYFN_TEST_FOLDER}/clean.js`, { method: 'DELETE' });
      assert.equal(anonDelete.status, 401);

      // 5. 调用面（POST /:folder/:fn）也不再匿名：无钥匙 401，带执行密钥 200。
      //    这是 v1.4.0 的契约变化（v1.3.0 里这一层是公开的），所以两条都要断言 ——
      //    只测"带钥匙能跑"会把"匿名也能跑"这种回退放过去。
      await resetAdminAuthGuard();
      const anonExec = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/clean`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msg: 'anon-call' }),
      });
      assert.equal(anonExec.status, 401, 'anonymous function invocation must be 401 (exec surface is fail-closed)');

      const execOk = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/clean`, {
        method: 'POST',
        headers: { ...elyfnExecHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ msg: 'visitor-call' }),
      });
      assert.equal(execOk.status, 200);
      assert.equal(execOk.json?.echo, 'visitor-call');

      // 6. 执行面只认 PI_FN_EXEC_KEY：拿 admin 管理密钥去调用必须 401（不能因为
      //    "也是本服务的密钥"就放行 —— pi-runner 有单测钉着这条隔离）。
      await resetAdminAuthGuard();
      const adminKeyExec = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/clean`, {
        method: 'POST',
        headers: { ...elyfnAdminHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ msg: 'admin-key-call' }),
      });
      assert.equal(adminKeyExec.status, 401, 'admin key must not be accepted on the exec surface');
      await httpReq('/fn/catalog', { headers: elyfnExecHeaders });
    });

    it('UC-ELYFN-02 扩展名/标识符校验、testCases 失败原子回滚与 TypeScript 上传编译', async () => {
      // 1. Disallowed extension (.py) rejected 400 (routed directly to elyfn via fn.* vhost)
      const badExt = await httpReq(`/${ELYFN_TEST_FOLDER}/bad.py`, {
        method: 'PUT',
        hostHeader: 'fn.localhost:8080',
        headers: { ...elyfnAdminHeaders, 'Content-Type': 'application/json' },
        body: 'print(1)',
      });
      assert.equal(badExt.status, 400);

      // 2. Upload v2 with failing testCases over live clean.js -> 400 and v1 remains intact
      const badUpdateCode = `
        exports.main = async () => ({ echo: 'CORRUPTED-V2' });
        exports.testCases = [{ input: {}, expected: { echo: 'mismatch-expected' } }];
      `;
      const failedUpdate = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/clean.js`, {
        method: 'PUT',
        headers: elyfnAdminHeaders,
        body: buildUploadForm(badUpdateCode, 'clean.js'),
      });
      assert.equal(failedUpdate.status, 400);
      assert.equal(failedUpdate.json?.error, 'Test cases failed');

      const verifyStillV1 = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/clean`, {
        method: 'POST',
        headers: { ...elyfnExecHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ msg: 'after-failed-reload' }),
      });
      assert.equal(verifyStillV1.status, 200);
      assert.equal(verifyStillV1.json?.echo, 'after-failed-reload');

      // 3. TypeScript function upload -> 201 compiledFromTs=true and executes cleanly
      const tsCode = `
        interface AddIn { a: number; b: number; }
        exports.main = async (input: AddIn): Promise<{ sum: number }> => ({
          sum: Number(input.a) + Number(input.b),
        });
        exports.testCases = [{ input: { a: 7, b: 8 }, expected: { sum: 15 } }];
      `;
      const tsUpload = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/typed.ts`, {
        method: 'PUT',
        headers: elyfnAdminHeaders,
        body: buildUploadForm(tsCode, 'typed.ts'),
      });
      assert.equal(tsUpload.status, 201);
      assert.equal(tsUpload.json?.compiledFromTs, true);

      const tsExec = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/typed`, {
        method: 'POST',
        headers: { ...elyfnExecHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ a: 19, b: 23 }),
      });
      assert.equal(tsExec.status, 200);
      assert.equal(tsExec.json?.sum, 42);
    });

    it('UC-ELYFN-03 Worker 环境变量白名单隔离、空体兜底、404 与运行时异常不崩服', async () => {
      const cleanEnvFn = `
        exports.main = async (input) => ({
          receivedNullBody: !input || Object.keys(input).length === 0,
          // 断言的是「当前真实存在的密钥名」不得进入函数沙箱。旧名
          // ELYFN_ADMIN_KEY / BLUEPRINT_SAVE_KEY / AGENT_API_KEY /
          // GIT_GATEWAY_ADMIN_TOKEN 已随 6 前缀重构消失，继续断言它们
          // 等于断言「不存在的变量不存在」—— 恒真，等于没测。
          leakedAdminKey: 'PI_FN_ADMIN_KEY' in process.env,
          leakedSaveKey: 'ATLAS_SAVE_KEY' in process.env,
          leakedAgentKey: 'ATLAS_AGENT_API_KEY' in process.env,
          leakedGitToken: 'GITGW_ADMIN_TOKEN' in process.env,
          leakedPiAdminKey: 'PI_ADMIN_KEY' in process.env,
          leakedS3Secret: 'S3_SECRET_KEY' in process.env,
          leakedAtlasS3Secret: 'ATLAS_S3_SECRET_KEY' in process.env,
          // 执行密钥是 v1.4.0 才出现的键，而且就在这个沙箱的同一条调用链上 —
          // 它一旦漏进 worker，任何函数代码都能拿到它去调别的函数（横向越权）。
          // pi-runner 的 FN_WORKER_DENY_UPPER 显式 deny 了它，这里钉住。
          leakedExecKey: 'PI_FN_EXEC_KEY' in process.env,
        });
        exports.testCases = [{
          input: {},
          expected: {
            receivedNullBody: true,
            leakedAdminKey: false,
            leakedSaveKey: false,
            leakedAgentKey: false,
            leakedGitToken: false,
            leakedPiAdminKey: false,
            leakedS3Secret: false,
            leakedAtlasS3Secret: false,
            leakedExecKey: false,
          },
        }];
      `;
      const upEnv = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/envcheck.js`, {
        method: 'PUT',
        headers: elyfnAdminHeaders,
        body: buildUploadForm(cleanEnvFn, 'envcheck.js'),
      });
      assert.equal(upEnv.status, 201);

      // Call with completely empty body -> must not crash
      const emptyCall = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/envcheck`, {
        method: 'POST',
        headers: elyfnExecHeaders,
      });
      assert.equal(emptyCall.status, 200);
      assert.equal(emptyCall.json?.leakedAdminKey, false);
      assert.equal(emptyCall.json?.leakedSaveKey, false);
      assert.equal(emptyCall.json?.leakedAgentKey, false);
      assert.equal(emptyCall.json?.leakedGitToken, false);
      assert.equal(emptyCall.json?.leakedExecKey, false);

      // Missing function -> 404
      const missingFn = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/definitely_missing`, {
        method: 'POST',
        headers: { ...elyfnExecHeaders, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(missingFn.status, 404);

      // Runtime throw inside worker -> 500 error without killing process
      const boomCode = `
        exports.main = async (input) => {
          if (input && input.boom) throw new Error('intentional-worker-boom');
          return { ok: true };
        };
        exports.testCases = [{ input: {}, expected: { ok: true } }];
      `;
      const upBoom = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/boom.js`, {
        method: 'PUT',
        headers: elyfnAdminHeaders,
        body: buildUploadForm(boomCode, 'boom.js'),
      });
      assert.equal(upBoom.status, 201);

      const syncBoom = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/boom`, {
        method: 'POST',
        headers: { ...elyfnExecHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ boom: true }),
      });
      assert.equal(syncBoom.status, 500);

      // Confirm elyfn remains healthy immediately after worker failure
      const stillAlive = await httpReq('/fn/catalog', { headers: elyfnExecHeaders });
      assert.equal(stillAlive.status, 200);
    });

    it('UC-ELYFN-04 异步任务模式 (?async=1 / X-Elyfn-Async: 1) 与 /jobs/:id 轮询边界', async () => {
      const slowOkCode = `
        exports.main = async (input) => {
          await new Promise((r) => setTimeout(r, Number(input?.delayMs || 150)));
          return { done: true, label: input?.label || 'none' };
        };
        exports.testCases = [{ input: { delayMs: 5, label: 'tc' }, expected: { done: true, label: 'tc' } }];
      `;
      const slowFailCode = `
        exports.main = async () => {
          await new Promise((r) => setTimeout(r, 80));
          throw new Error('async-boom');
        };
        exports.testCases = [];
      `;

      const upOk = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/slowok.js`, {
        method: 'PUT',
        headers: elyfnAdminHeaders,
        body: buildUploadForm(slowOkCode, 'slowok.js'),
      });
      assert.equal(upOk.status, 201);

      const upFail = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/slowfail.js`, {
        method: 'PUT',
        headers: elyfnAdminHeaders,
        body: buildUploadForm(slowFailCode, 'slowfail.js'),
      });
      assert.equal(upFail.status, 201);

      // 1. ?async=1 returns fast 202 and completes asynchronously
      const t0 = Date.now();
      const asyncStart = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/slowok?async=1`, {
        method: 'POST',
        headers: { ...elyfnExecHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ delayMs: 220, label: 'q1' }),
      });
      const fastMs = Date.now() - t0;
      assert.equal(asyncStart.status, 202);
      assert.equal(asyncStart.json?.async, true);
      assert.ok(asyncStart.json?.jobId);
      assert.ok(fastMs < 180, `202 response took ${fastMs}ms, should return before 220ms sleep`);

      let jobState = null;
      for (let i = 0; i < 40; i++) {
        const statusPath = asyncStart.json.statusUrl.startsWith('/fn/') ? asyncStart.json.statusUrl : `/fn${asyncStart.json.statusUrl}`;
        const poll = await httpReq(statusPath, { headers: elyfnExecHeaders });
        assert.equal(poll.status, 200);
        if (poll.json?.status === 'completed' || poll.json?.status === 'failed') {
          jobState = poll.json;
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(jobState?.status, 'completed');
      assert.deepEqual(jobState?.result, { done: true, label: 'q1' });

      // 2. X-Elyfn-Async: 1 header also triggers 202
      const hdrAsync = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/slowok`, {
        method: 'POST',
        headers: { ...elyfnExecHeaders, 'Content-Type': 'application/json', 'X-Elyfn-Async': '1' },
        body: JSON.stringify({ delayMs: 60, label: 'hdr' }),
      });
      assert.equal(hdrAsync.status, 202);

      // 3. Async worker failure settles into status='failed'
      const failStart = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/slowfail?async=1`, {
        method: 'POST',
        headers: { ...elyfnExecHeaders, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(failStart.status, 202);
      let failState = null;
      for (let i = 0; i < 40; i++) {
        const poll = await httpReq(`/fn/jobs/${failStart.json.jobId}`, { headers: elyfnExecHeaders });
        if (poll.json?.status === 'failed' || poll.json?.status === 'completed') {
          failState = poll.json;
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(failState?.status, 'failed');

      // 4. Missing function with ?async=1 -> 404 immediately; unknown /jobs/:id -> 404
      const asyncMissingFn = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/no_such_fn?async=1`, {
        method: 'POST',
        headers: { ...elyfnExecHeaders, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(asyncMissingFn.status, 404);

      const unknownJob = await httpReq('/fn/jobs/non-existent-job-99999', { headers: elyfnExecHeaders });
      assert.equal(unknownJob.status, 404);

      // 5. GET /jobs lists recent tracked jobs. Since the auth hardening the
      // job LIST is ADMIN_KEY-only (single-job GET /jobs/:id stays EXEC-scoped).
      const jobsList = await httpReq('/fn/jobs', { headers: elyfnAdminHeaders });
      assert.equal(jobsList.status, 200);
      assert.equal(jobsList.json?.ok, true);
      assert.ok(Array.isArray(jobsList.json?.jobs));
    });

    it('UC-ELYFN-05 OPTIONS 路由分发、空表单(4xx)、非法标识符拦截(400) 与删除即时下线闭环', async () => {
      // 1. OPTIONS under /fn/* is answered by pi-runner's CORS preflight (204 + Access-Control-*), and vhost GET / greets
      const optPreflight = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/ephemeral`, { method: 'OPTIONS' });
      assert.equal(optPreflight.status, 204);
      assert.match(optPreflight.headers['access-control-allow-methods'] || '', /PUT|POST/i);

      const fnRoot = await httpReq('/', { hostHeader: 'fn.localhost:8080' });
      assert.equal(fnRoot.status, 200);
      assert.match(fnRoot.json?.message || fnRoot.text || '', /elyfn|pi-runner|ok/i);

      // 2. Upload with empty FormData (missing 'file') rejected 4xx (400/422)
      const emptyForm = new FormData();
      const emptyUpload = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/empty.js`, {
        method: 'PUT',
        headers: elyfnAdminHeaders,
        body: emptyForm,
      });
      assert.ok(emptyUpload.status >= 400 && emptyUpload.status < 500, `expected 4xx on empty form, got ${emptyUpload.status}`);

      // 3. Invalid folder identifier (containing '.') rejected cleanly with 400
      const badManageFolder = await httpReq('/fn/manage/bad.folder/fn.js', {
        method: 'DELETE',
        headers: elyfnAdminHeaders,
      });
      assert.equal(badManageFolder.status, 400);

      // 4. Full ephemeral lifecycle: deploy (201) -> invoke (200) -> delete (200) -> repeat delete (404) -> invoke (404) & absent from /catalog
      const ephCode = `exports.main = async () => ({ alive: true }); exports.testCases = [{ input: {}, expected: { alive: true } }];`;
      const upEph = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/ephemeral.js`, {
        method: 'PUT',
        headers: elyfnAdminHeaders,
        body: buildUploadForm(ephCode, 'ephemeral.js'),
      });
      assert.equal(upEph.status, 201);

      const callBeforeDel = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/ephemeral`, {
        method: 'POST',
        headers: { ...elyfnExecHeaders, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(callBeforeDel.status, 200);
      assert.equal(callBeforeDel.json?.alive, true);

      const delOk = await httpReq(`/fn/manage/${ELYFN_TEST_FOLDER}/ephemeral.js`, {
        method: 'DELETE',
        headers: elyfnAdminHeaders,
      });
      assert.equal(delOk.status, 200);

      const delMissing = await httpReq(`/fn/manage/${ELYFN_TEST_FOLDER}/ephemeral.js`, {
        method: 'DELETE',
        headers: elyfnAdminHeaders,
      });
      assert.equal(delMissing.status, 404);

      const callAfterDel = await httpReq(`/fn/${ELYFN_TEST_FOLDER}/ephemeral`, {
        method: 'POST',
        headers: { ...elyfnExecHeaders, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(callAfterDel.status, 404);

      const catAfterDel = await httpReq('/fn/catalog', { headers: elyfnExecHeaders });
      assert.equal(catAfterDel.json?.functions?.[ELYFN_TEST_FOLDER]?.includes('ephemeral') ?? false, false);
    });
  });

  // =========================================================================
  // Group 4: git-gateway 零凭据 Git 安全网关
  // =========================================================================
  describe('Group 4 · git-gateway 只读克隆、防 CI 投毒与管理权限边界', () => {
    it('UC-GIT-01 只读 Git Smart-HTTP 克隆、HPP 参数污染拦截与直接 Push 封禁(403)', async () => {
      // 1. /repos catalog exposes only allowlisted repos
      const reposRes = await httpReq(`/${GIT_OWNER}/repos`);
      assert.equal(reposRes.status, 200);
      const ids = reposRes.json.repos.map((r) => r.id);
      assert.ok(ids.includes(TEST_REPO));
      assert.ok(ids.includes(`${GIT_OWNER}/git-gateway`));
      assert.ok(ids.includes(`${GIT_OWNER}/atlas-hybrid-canvas`));

      // 2. Disallowed repo blocked cleanly with 403
      const blockedRepo = await httpReq(`/${GIT_OWNER}/private-secret-repo.git/info/refs?service=git-upload-pack`);
      assert.equal(blockedRepo.status, 403);

      // 3. Direct git-receive-pack & HTTP Parameter Pollution (HPP) blocked with 403
      const directRecv = await httpReq(`/${TEST_REPO}.git/info/refs?service=git-receive-pack`);
      assert.equal(directRecv.status, 403);

      const postRecv = await httpReq(`/${TEST_REPO}.git/git-receive-pack`, { method: 'POST', body: '' });
      assert.equal(postRecv.status, 403);

      const hppPollution = await httpReq(`/${TEST_REPO}.git/info/refs?service=git-upload-pack&service=git-receive-pack`);
      assert.equal(hppPollution.status, 403);

      const dupService = await httpReq(`/${TEST_REPO}.git/info/refs?service=git-upload-pack&service=git-upload-pack`);
      assert.equal(dupService.status, 403);

      // 4. Real git clone --depth=1 succeeds via gateway, and real git push from clone is blocked (403)
      const tmpCloneRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'atlas-git-boundary-'));
      const cloneDir = path.join(tmpCloneRoot, 'repo');
      try {
        await execFileAsync('git', ['clone', '--depth=1', `${BASE_URL}/${GIT_OWNER}/git-gateway.git`, cloneDir], {
          timeout: 30000,
        });
        assert.equal(fs.existsSync(path.join(cloneDir, 'package.json')), true);

        await execFileAsync('git', ['config', 'user.name', 'boundary-bot'], { cwd: cloneDir });
        await execFileAsync('git', ['config', 'user.email', 'boundary@example.com'], { cwd: cloneDir });
        await fsp.writeFile(path.join(cloneDir, 'probe.txt'), 'never pushed\n', 'utf-8');
        await execFileAsync('git', ['add', 'probe.txt'], { cwd: cloneDir });
        await execFileAsync('git', ['commit', '-m', 'local probe'], { cwd: cloneDir });

        await assert.rejects(
          async () => {
            await execFileAsync('git', ['push', 'origin', 'HEAD:agent/forbidden-push'], { cwd: cloneDir, timeout: 15000 });
          },
          (err) => err.code !== 0
        );
      } finally {
        await fsp.rm(tmpCloneRoot, { recursive: true, force: true });
      }
    });

    it('UC-GIT-02 Patch 防 CI 投毒：保留昵称(400)、明文/八进制路径绕过(403)、符号链接二层拦截(403)与越权仓库(403)', async () => {
      // Total POST /*/patches calls in this suite = 5 (within Nginx git_patch_zone burst=5)
      // 1. Disallowed repo patch submission -> 403
      const badRepoPatch = await httpReq(`/${GIT_OWNER}/unknown-repo/patches`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          nickname: 'agentbot',
          base_branch: 'main',
          message: 'bad repo',
          patch: 'diff --git a/a.txt b/a.txt\n',
        }),
      });
      assert.equal(badRepoPatch.status, 403);

      // 2. Reserved nickname ('main') -> 400 invalid submission
      const reservedNick = await httpReq(`/${GIT_OWNER}/git-gateway/patches`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          nickname: 'main',
          base_branch: 'main',
          message: 'reserved nick',
          patch: 'diff --git a/ok.txt b/ok.txt\n',
        }),
      });
      assert.equal(reservedNick.status, 400);

      // 3. Layer-1 plain .github/workflows/* modification -> 403
      const plainWorkflowPatch = [
        'diff --git a/.github/workflows/evil.yml b/.github/workflows/evil.yml',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/.github/workflows/evil.yml',
        '@@ -0,0 +1,2 @@',
        '+name: pwn',
        '+on: push',
        '',
      ].join('\n');
      const poisonPlain = await httpReq(`/${GIT_OWNER}/git-gateway/patches`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          nickname: 'agentbot',
          base_branch: 'main',
          message: 'plain workflow poison',
          patch: plainWorkflowPatch,
        }),
      });
      assert.equal(poisonPlain.status, 403);

      // 4. Layer-1 C-quoted octal escape bypass attempt ("\056github/actions/evil.yml") -> 403
      const octalBypassPatch = [
        'diff --git "a/\\056github/actions/evil.yml" "b/\\056github/actions/evil.yml"',
        'new file mode 100644',
        '--- /dev/null',
        '+++ "b/\\056github/actions/evil.yml"',
        '@@ -0,0 +1 @@',
        '+runs: bad',
        '',
      ].join('\n');
      const poisonOctal = await httpReq(`/${GIT_OWNER}/git-gateway/patches`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          nickname: 'agentbot',
          base_branch: 'main',
          message: 'octal escape bypass probe',
          patch: octalBypassPatch,
        }),
      });
      assert.equal(poisonOctal.status, 403);

      // 5. Layer-2 diff-tree verification catches symlink mode 120000 on normal filename -> 403
      const symlinkPatch = [
        'diff --git a/safe_looking_link b/safe_looking_link',
        'new file mode 120000',
        'index 0000000..7a6d6c6',
        '--- /dev/null',
        '+++ b/safe_looking_link',
        '@@ -0,0 +1 @@',
        '+/etc/passwd',
        '\\ No newline at end of file',
        '',
      ].join('\n');
      const poisonSymlink = await httpReq(
        `/${GIT_OWNER}/git-gateway/patches`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            nickname: 'agentbot',
            base_branch: 'main',
            message: 'symlink probe',
            patch: symlinkPatch,
          }),
        },
        // allow extra time for real bare clone from GitHub before Layer-2 blocks it
      );
      assert.equal(poisonSymlink.status, 403);
      assert.match(poisonSymlink.json?.error || '', /symlink/i);
    });

    it('UC-GIT-03 引导页/TODO 公开读、查询参数越界(400) 与 /admin/* 鉴权及恢复清理', async () => {
      // 1. Visitor / wrong token denied on /admin/prompt & /admin/<repo>/todo -> 401
      const anonAdminPrompt = await httpReq(`/${GIT_OWNER}/admin/prompt`);
      assert.equal(anonAdminPrompt.status, 401);

      const badTokenTodo = await httpReq(`/${GIT_OWNER}/admin/${TEST_REPO}/todo`, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer wrong-git-admin-token',
          'Content-Type': 'text/plain',
        },
        body: 'unauthorized update',
      });
      assert.equal(badTokenTodo.status, 401);

      // 2. Query parameter validation boundaries: non-integer -> 400; out-of-range integer -> clamped cleanly (200)
      const nanPrLimit = await httpReq(`/${TEST_REPO}/prs?limit=abc`);
      assert.equal(nanPrLimit.status, 400);

      const zeroPrLimit = await httpReq(`/${TEST_REPO}/prs?limit=0`);
      assert.equal(zeroPrLimit.status, 200);
      assert.equal(zeroPrLimit.json?.ok, true);

      const hugePrLimit = await httpReq(`/${TEST_REPO}/prs?limit=999`);
      assert.equal(hugePrLimit.status, 200);
      assert.equal(hugePrLimit.json?.ok, true);

      const badTail = await httpReq(`/${TEST_REPO}/prs/1/logs?tail=not-a-number`);
      assert.equal(badTail.status, 400);

      // 3. Admin disallowed repo rejected with 403
      const adminDisallowed = await httpReq(`/${GIT_OWNER}/admin/unknown/repo/todo`, {
        headers: { Authorization: `Bearer ${GITGW_ADMIN_TOKEN}` },
      });
      assert.equal(adminDisallowed.status, 403);

      // 4. Admin reads original TODO -> writes marker -> verifies public read -> restores original cleanly
      const origRes = await httpReq(`/${GIT_OWNER}/admin/${TEST_REPO}/todo`, {
        headers: { Authorization: `Bearer ${GITGW_ADMIN_TOKEN}` },
      });
      assert.equal(origRes.status, 200);
      const originalContent = origRes.json?.content ?? '';

      try {
        const marker = `- [ ] boundary-suite probe ${Date.now()}`;
        const putRes = await httpReq(`/${GIT_OWNER}/admin/${TEST_REPO}/todo`, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${GITGW_ADMIN_TOKEN}`,
            'Content-Type': 'text/plain; charset=utf-8',
          },
          body: marker,
        });
        assert.equal(putRes.status, 200);

        const publicTodo = await httpReq(`/${TEST_REPO}/todo?format=json`);
        assert.equal(publicTodo.status, 200);
        assert.match(publicTodo.json?.content || '', /boundary-suite probe/);
      } finally {
        await httpReq(`/${GIT_OWNER}/admin/${TEST_REPO}/todo`, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${GITGW_ADMIN_TOKEN}`,
            'Content-Type': 'text/plain; charset=utf-8',
          },
          body: originalContent,
        });
      }
    });

    it('UC-GIT-04 Admin Prompt 动态覆盖/删除清理与方法边界 (400/404/405)', async () => {
      const gwAdminHeaders = { Authorization: `Bearer ${GITGW_ADMIN_TOKEN}` };

      // 1. Method & path boundaries on /admin/*
      const delTodoBlocked = await httpReq(`/${GIT_OWNER}/admin/${TEST_REPO}/todo`, {
        method: 'DELETE',
        headers: gwAdminHeaders,
      });
      assert.equal(delTodoBlocked.status, 405);

      const emptyGlobalPrompt = await httpReq(`/${GIT_OWNER}/admin/prompt`, {
        method: 'PUT',
        headers: { ...gwAdminHeaders, 'Content-Type': 'text/plain; charset=utf-8' },
        body: '   ',
      });
      assert.equal(emptyGlobalPrompt.status, 400);

      const badAdminSuffix = await httpReq(`/${GIT_OWNER}/admin/${TEST_REPO}/unknown`, {
        headers: gwAdminHeaders,
      });
      assert.equal(badAdminSuffix.status, 404);

      // 2. Repo prompt override round-trip: save original -> set custom marker -> verify landing page -> restore/delete
      const origPromptRes = await httpReq(`/${GIT_OWNER}/admin/${TEST_REPO}/prompt`, { headers: gwAdminHeaders });
      assert.equal(origPromptRes.status, 200);
      const hadRepoOverride = origPromptRes.json?.scope === 'repo';
      const origPromptContent = origPromptRes.json?.content || '';
      const marker = `BOUNDARY_CUSTOM_PROMPT_${Date.now()}`;

      try {
        const setPromptRes = await httpReq(`/${GIT_OWNER}/admin/${TEST_REPO}/prompt`, {
          method: 'PUT',
          headers: { ...gwAdminHeaders, 'Content-Type': 'text/plain; charset=utf-8' },
          body: `Follow rule ${marker} for {{OWNER}}/{{REPO}}`,
        });
        assert.equal(setPromptRes.status, 200);

        const landingMd = await httpReq(`/${TEST_REPO}?format=markdown`);
        assert.equal(landingMd.status, 200);
        assert.ok(landingMd.text.includes(marker));
      } finally {
        if (hadRepoOverride) {
          await httpReq(`/${GIT_OWNER}/admin/${TEST_REPO}/prompt`, {
            method: 'PUT',
            headers: { ...gwAdminHeaders, 'Content-Type': 'text/plain; charset=utf-8' },
            body: origPromptContent,
          });
        } else {
          await httpReq(`/${GIT_OWNER}/admin/${TEST_REPO}/prompt`, {
            method: 'DELETE',
            headers: gwAdminHeaders,
          });
        }
      }

      if (!hadRepoOverride) {
        const landingAfter = await httpReq(`/${TEST_REPO}?format=markdown`);
        assert.equal(landingAfter.status, 200);
        assert.equal(landingAfter.text.includes(marker), false);
      }
    });
  });
});
