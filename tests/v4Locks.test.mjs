import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('LOCK-1: docker-compose.yml enforces 0 env_file, 8 logging blocks, and pi-runner full-docker profile', () => {
  const dc = fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8');
  assert.equal(dc.includes('env_file:'), false, 'docker-compose.yml must never use env_file');
  const loggingCount = (dc.match(/logging:\s*\*default-logging/g) || []).length;
  assert.equal(loggingCount, 8, `expected 8 services with *default-logging, got ${loggingCount}`);
  assert.match(dc, /pi-runner:[\s\S]*?profiles:\s*\n\s*-\s*full-docker/);
});

test('LOCK-2: nginx.conf routes /admin through git-gateway with rate limiting and retires legacy /api/* with 410 Gone', () => {
  const ng = fs.readFileSync(path.join(ROOT, 'config', 'nginx.conf'), 'utf8');
  assert.match(ng, /zone=git_admin_zone:2m\s+rate=10r\/m/);
  // git-gateway v3.3.0 起 /admin 是正式命名空间：根 /admin 与 owner 下的 /admin
  // 都必须转给网关并吃限流；把它们写成 return 410 会把管理页整页打死。
  const rootAdminAt = ng.indexOf('location ~* "^/admin(/|$)"');
  assert.ok(rootAdminAt >= 0, 'root /admin must route to git-gateway');
  const rootAdminBlock = ng.slice(rootAdminAt, rootAdminAt + 500);
  assert.match(rootAdminBlock, /limit_req\s+zone=git_admin_zone/, 'root /admin must be rate limited');
  assert.match(rootAdminBlock, /proxy_pass\s+http:\/\/__GIT_GATEWAY_UPSTREAM__/, 'root /admin must proxy to git-gateway');
  const ownerAdminAt = ng.indexOf('location ~* "^/__GIT_OWNER__/admin(/|$)"');
  assert.ok(ownerAdminAt >= 0, 'owner-scoped /admin route missing');
  assert.match(
    ng.slice(ownerAdminAt, ownerAdminAt + 400),
    /proxy_pass\s+http:\/\/__GIT_GATEWAY_UPSTREAM__/,
    'owner-scoped /admin must proxy to git-gateway'
  );
  // /api/pdf、/api/storage、/api/proxy 不能由 nginx 抢先 410：
  //  - PDF 的 410 在应用层（server/server.ts 的 app.all('/api/pdf/*')），带 deprecated JSON；
  //    nginx 抢答会把响应体换成 HTML，boundaries 的 JSON 断言必红。
  //  - storage（媒体上传）与 proxy（SSRF 白名单代理）都是活接口，410 等于砍功能。
  // 所以：文件里所有 return 410 都必须挂在 /admin 上。
  const ret410 = [...ng.matchAll(/return\s+410;/g)];
  assert.ok(ret410.length > 0, 'expected at least one 410 Gone block');
  for (const hit of ret410) {
    const head = ng.slice(Math.max(0, hit.index - 240), hit.index);
    const loc = head.lastIndexOf('location');
    const stmt = loc >= 0 ? head.slice(loc, loc + 80) : '';
    assert.match(stmt, /\/admin/, `return 410 at offset ${hit.index} is not an /admin location: ${stmt.split('\n')[0]}`);
  }
  // 应用层退役的兜底必须真的有人接：/api/ 前缀仍反代给 atlas（410 由 app.all 负责）
  assert.match(ng, /location \^~ \/api\/ \{\s*\n\s*proxy_pass http:\/\/__ATLAS_UPSTREAM__/, '/api/ must proxy to atlas so the app-owned 410 can answer');
  const streamCount = (ng.match(/proxy_request_buffering\s+off;/g) || []).length;
  assert.ok(streamCount >= 8, `expected >= 8 streaming locations in nginx.conf, got ${streamCount}`);
});

test('LOCK-3: elyfn-functions/pi/*.js uses ONLY PI_FN_* / PI_ATLAS_AGENT_API_KEY with zero legacy fallbacks', () => {
  const fnDir = path.join(ROOT, 'elyfn-functions', 'pi');
  const files = ['trigger-session.js', 'watch-canvas-tasks.js', 'watch-ci-and-dispatch.js'];
  // ELYFN_FN_* 允许出现在注释和「旧名→新名」的一次性映射里（trigger-session.js
  // 用 envVarName.replace(/^ELYFN_FN_/, 'PI_FN_') 迁移老用户配置），但不允许
  // 任何 process.env.ELYFN_FN_* 的活读取。
  const forbidden = ['ELYFN_DEDUP_DIR', 'ELYFN_BASE_DIR', 'PI_FN_PI_ADMIN_KEY', 'PI_FN_PI_RUNNER_URL', 'PI_FN_GIT_GATEWAY_URL'];
  for (const name of files) {
    const body = fs.readFileSync(path.join(fnDir, name), 'utf8');
    for (const tok of forbidden) {
      assert.equal(body.includes(tok), false, `${name} still contains legacy env ${tok}`);
    }
    assert.equal(/process\.env\.ELYFN_FN_/.test(body), false, `${name} still reads a legacy ELYFN_FN_* env`);
    assert.equal(/(?<![A-Z0-9_])AGENT_API_KEY\b/.test(body), false, `${name} still contains legacy AGENT_API_KEY`);
  }
  const tsBody = fs.readFileSync(path.join(fnDir, 'trigger-session.js'), 'utf8');
  assert.ok(tsBody.includes('PI_FN_SELF_URL'));
  assert.ok(tsBody.includes('PI_FN_TRIGGER_KEY'));
});

test('LOCK-4: s3-entrypoint.sh fails closed on change-me-* and escapes JSON cleanly', () => {
  const script = path.join(ROOT, 'scripts', 's3-entrypoint.sh');
  const body = fs.readFileSync(script, 'utf8');
  assert.ok(body.includes('change-me-*'), 's3-entrypoint.sh must reject change-me-* placeholders');
  assert.ok(body.includes('json_escape'), 's3-entrypoint.sh must JSON-escape all config fields');

  // 脚本把数据目录硬编码成 /data/s3，普通用户没有权限建；直接跑会在
  // fail-closed 判定之前先撞 mkdir 权限，测不到想测的东西。复制一份并
  // 把路径改到临时目录，再验证真正的 change-me-* 拒绝逻辑。
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-s3-lock-'));
  try {
    const copy = path.join(tmpRoot, 's3-entrypoint.sh');
    fs.writeFileSync(copy, fs.readFileSync(script, 'utf8').replace(/\/data\/s3/g, path.join(tmpRoot, 's3')));
    const failRes = spawnSync('sh', [copy], {
      env: { PATH: process.env.PATH, S3_NO_AUTH: 'false', S3_SECRET_KEY: 'change-me-s3-secret' },
      encoding: 'utf8',
    });
    assert.notEqual(failRes.status, 0, 's3-entrypoint.sh must exit non-zero on change-me-* secret');
    assert.match(failRes.stderr, /change-me-/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('LOCK-5: backup.sh rejects recursive OUT_DIR and packages DATA_DIR cleanly', () => {
  const script = path.join(ROOT, 'scripts', 'backup.sh');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-backup-lock-'));
  const dataDir = path.join(tmpRoot, 'data');
  const outDir = path.join(tmpRoot, 'backups');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'sample.json'), '{"ok":true}');
  try {
    const bad = spawnSync('sh', [script, path.join(dataDir, 'sub')], {
      env: { PATH: process.env.PATH, DATA_DIR: dataDir },
      encoding: 'utf8',
    });
    assert.notEqual(bad.status, 0, 'backup.sh must reject OUT_DIR inside DATA_DIR');

    const ok = spawnSync('sh', [script, outDir], {
      env: { PATH: process.env.PATH, DATA_DIR: dataDir },
      encoding: 'utf8',
    });
    assert.equal(ok.status, 0, `backup.sh failed: ${ok.stderr}`);
    const archives = fs.readdirSync(outDir).filter((f) => f.endsWith('.tar.gz'));
    assert.equal(archives.length, 1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('LOCK-6: all persistent storage uses explicit *_HOST_*_DIR host bind-mounts with zero Docker named volumes', () => {
  const dc = fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8');
  assert.doesNotMatch(dc, /^volumes:\s*$/m, 'docker-compose.yml must not declare top-level Docker named volumes');
  for (const hostVar of [
    'ATLAS_HOST_DATA_DIR',
    'GITGW_HOST_DATA_DIR',
    'S3_HOST_DATA_DIR',
    'PI_HOST_DATA_DIR',
    'PI_HOST_WORKSPACES_DIR',
    'SANDBOX_HOST_TOOL_CACHE_DIR',
    'SANDBOX_HOST_AGENT_HOME_DIR',
  ]) {
    assert.ok(dc.includes(hostVar), `missing host bind-mount env var ${hostVar} in docker-compose.yml`);
  }
});

test('LOCK-7: nginx-entrypoint.sh rejects invalid upstream, reserved owner/bucket, and owner==bucket collision', () => {
  const script = path.join(ROOT, 'scripts', 'nginx-entrypoint.sh');
  const badUpstream = spawnSync('sh', [script], {
    env: { PATH: process.env.PATH, NGINX_UPSTREAM_ATLAS: 'bad host; rm -rf /' },
    encoding: 'utf8',
  });
  assert.notEqual(badUpstream.status, 0, 'nginx-entrypoint.sh must reject malformed upstream');

  const badOwner = spawnSync('sh', [script], {
    env: { PATH: process.env.PATH, NGINX_GIT_OWNER: 'api' },
    encoding: 'utf8',
  });
  assert.notEqual(badOwner.status, 0, 'nginx-entrypoint.sh must reject reserved owner prefix');

  const badCollision = spawnSync('sh', [script], {
    env: { PATH: process.env.PATH, NGINX_GIT_OWNER: 'same-ns', NGINX_S3_BUCKET: 'same-ns' },
    encoding: 'utf8',
  });
  assert.notEqual(badCollision.status, 0, 'nginx-entrypoint.sh must reject owner==bucket collision');
});

test('LOCK-8: Dockerfile, ops scripts, ci.yml live SHA args, and changelog archive are all locked', () => {
  const df = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  assert.ok(df.includes('/opt/node/lib/node_modules'), 'Dockerfile must copy node_modules to /opt/node/lib/node_modules');
  assert.equal(df.includes('/opt/node/lib_node_modules'), false);

  const sysd = fs.readFileSync(path.join(ROOT, 'scripts', 'install-systemd-units.sh'), 'utf8');
  assert.ok(sysd.includes('atlas-nginx') && sysd.includes('atlas-canvas'));
  const cold = fs.readFileSync(path.join(ROOT, 'scripts', 'test-cold-start.sh'), 'utf8');
  assert.ok(cold.includes('atlas-nginx') && cold.includes('atlas-canvas'));

  const ci = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  for (const refVar of ['ATLAS_BUILD_REF', 'GITGW_BUILD_REF', 'PI_BUILD_REF', 'S3_BUILD_REF']) {
    assert.ok(ci.includes(refVar), `ci.yml must pass ${refVar}`);
  }
  assert.ok(fs.existsSync(path.join(ROOT, 'changelog', 'v1.6.1-remediation.md')));
  assert.ok(fs.existsSync(path.join(ROOT, 'changelog', 'atlas-master-audit-and-ci-plan.html')));
});


test('LOCK-9: stateful services decouple host bind-mount UID/GID via per-prefix *_RUN_UID/*_RUN_GID and orthogonality has zero legacy ratchets', () => {
  const dc = fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8');
  for (const prefix of ['ATLAS', 'GITGW', 'S3', 'PI', 'SANDBOX']) {
    const expected = `user: "${'${'}${prefix}_RUN_UID:-1000}:${'${'}${prefix}_RUN_GID:-1000}"`;
    assert.ok(dc.includes(expected), `docker-compose.yml missing UID/GID decoupling line: ${expected}`);
  }
  const ortho = fs.readFileSync(path.join(ROOT, 'scripts', 'ci-architecture-orthogonality.mjs'), 'utf8');
  assert.doesNotMatch(ortho, /'src\/canvas\/WidgetNode'/, 'WidgetNode legacy ratchet must be eliminated');
  assert.doesNotMatch(ortho, /'src\/core\/agentOps'/, 'agentOps legacy ratchet must be eliminated');
  const ci = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.ok(ci.includes('ci-architecture-orthogonality.mjs'), 'ci.yml must run ci-architecture-orthogonality.mjs');
  assert.ok(ci.includes('v4Locks.test.mjs'), 'ci.yml must run v4Locks.test.mjs');
});
