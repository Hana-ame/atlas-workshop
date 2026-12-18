import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('LOCK-1: docker-compose.yml enforces 0 env_file, 7 logging blocks, no nginx, and pi-runner full-docker profile', () => {
  const dc = fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8');
  assert.equal(dc.includes('env_file:'), false, 'docker-compose.yml must never use env_file');
  assert.equal(/^\s*nginx:/m.test(dc), false, 'docker-compose.yml must not declare nginx service');
  const loggingCount = (dc.match(/logging:\s*\*default-logging/g) || []).length;
  assert.equal(loggingCount, 7, `expected 7 services with *default-logging, got ${loggingCount}`);
  assert.match(dc, /pi-runner:[\s\S]*?profiles:\s*\n\s*-\s*full-docker/);
});

test('LOCK-2: nginx artifacts are completely removed and atlas exposes :8787 directly', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'config', 'nginx.conf')), false, 'config/nginx.conf must be deleted');
  assert.equal(fs.existsSync(path.join(ROOT, 'scripts', 'nginx-entrypoint.sh')), false, 'scripts/nginx-entrypoint.sh must be deleted');
  const df = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  assert.equal(df.includes('target-nginx'), false, 'Dockerfile must not define target-nginx');
  const dc = fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8');
  assert.ok(dc.includes('ATLAS_BIND_ADDR:-127.0.0.1:8787'), 'atlas service must expose ATLAS_BIND_ADDR on :8787');
  assert.ok(dc.includes('ATLAS_PI_UPSTREAM'), 'atlas service must configure ATLAS_PI_UPSTREAM');
  assert.ok(dc.includes('ATLAS_GITGW_UPSTREAM'), 'atlas service must configure ATLAS_GITGW_UPSTREAM');
  assert.ok(dc.includes('ATLAS_GIT_OWNER'), 'atlas service must configure ATLAS_GIT_OWNER');
  assert.ok(dc.includes('ATLAS_S3_PROXY_ENABLED'), 'atlas service must configure ATLAS_S3_PROXY_ENABLED');
});

test('LOCK-3: elyfn-functions/pi/* backend dispatch scripts are retired (orchestration lives in Canvas frontend)', () => {
  for (const name of ['trigger-session.js', 'watch-canvas-tasks.js', 'watch-ci-and-dispatch.js']) {
    const p = path.join(ROOT, 'elyfn-functions', 'pi', name);
    assert.equal(fs.existsSync(p), false, `${name} should be retired from backend /fn`);
  }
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

test('LOCK-8: Dockerfile, ops scripts, ci.yml live SHA args, and changelog archive are all locked', () => {
  const df = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  assert.ok(df.includes('/opt/node/lib/node_modules'), 'Dockerfile must copy node_modules to /opt/node/lib/node_modules');
  assert.equal(df.includes('/opt/node/lib_node_modules'), false);

  const sysd = fs.readFileSync(path.join(ROOT, 'scripts', 'install-systemd-units.sh'), 'utf8');
  assert.ok(sysd.includes('atlas-canvas') && !sysd.includes('atlas-nginx'));
  const cold = fs.readFileSync(path.join(ROOT, 'scripts', 'test-cold-start.sh'), 'utf8');
  assert.ok(cold.includes('atlas-canvas') && !cold.includes('atlas-nginx'));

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
