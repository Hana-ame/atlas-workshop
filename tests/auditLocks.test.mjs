import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Windows 上 new URL(import.meta.url).pathname 会拼出 /C:/... 这种坏路径，
// 必须走 fileURLToPath，否则本文件在本地一律 ENOENT 而不是真的断言失败。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Windows 检出是 CRLF，CI 是 LF。所有跨行正则都在归一化副本上匹配，
// 否则本地必红、CI 必绿——这种"本地验不了"的测试等于没有。
const readNorm = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

/**
 * 这三条是审计结论里最容易在重构中被"顺手简化"掉的配置契约。
 * 它们守的是配置文件文本，不是运行行为 —— 运行行为由 E2E 与 Playwright 覆盖。
 */

test('AUDIT-LOCK-1: nginx location ^~ /api/ 保留全部 proxy_set_header', () => {
  const conf = readNorm('config/nginx.conf');
  const m = conf.match(/location\s+\^~\s+\/api\/\s*\{([\s\S]*?)\n\s*\}/);
  assert.ok(m, 'config/nginx.conf 必须存在 location ^~ /api/ 块');
  const block = m[1];
  for (const required of [
    'proxy_set_header Host $http_host;',
    'proxy_set_header X-Real-IP $remote_addr;',
    'proxy_set_header X-Forwarded-For $remote_addr;',
    'proxy_set_header X-Forwarded-Proto $scheme;',
    'proxy_set_header X-Forwarded-Host $http_host;',
  ]) {
    assert.ok(
      block.includes(required),
      `location ^~ /api/ 缺少 "${required}"（该块里一旦出现 proxy_set_header，nginx 就不再继承上层定义）`
    );
  }
});

test('AUDIT-LOCK-2: PI_FN_ADMIN_KEY 不回落 PI_ADMIN_KEY，三个沙箱容器都固定非 root user', () => {
  const compose = readNorm('docker-compose.yml');
  assert.equal(
    /PI_FN_ADMIN_KEY:\s*"\$\{PI_FN_ADMIN_KEY:-[^}]*PI_ADMIN_KEY/.test(compose),
    false,
    'PI_FN_ADMIN_KEY 不得回落 PI_ADMIN_KEY：两条鉴权通道共用同一个秘密等于没有隔离'
  );
  for (const svc of ['pi-sandbox-polyglot', 'pi-sandbox-py', 'pi-sandbox-js']) {
    const re = new RegExp(`^  ${svc}:\\n([\\s\\S]*?)(?=\\n  [a-z0-9_-]+:|$)`, 'm');
    const match = compose.match(re);
    assert.ok(match, `docker-compose.yml 必须存在服务 ${svc}`);
    assert.ok(
      /^\s+user:\s*"\$\{SANDBOX_RUN_UID:-1000\}:\$\{SANDBOX_RUN_GID:-1000\}"/m.test(match[1]),
      `服务 ${svc} 必须显式固定非 root user，否则容器产出文件归 root，宿主侧无法清理`
    );
  }
});

test('AUDIT-LOCK-3: backup.sh 不用 GNU 专属 tar --transform，且不再推荐 :ro 挂载 WAL 卷', () => {
  const backup = readNorm('scripts/backup.sh');
  const nonComment = backup
    .split(/\r?\n/)
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');
  assert.equal(
    nonComment.includes('--transform'),
    false,
    'scripts/backup.sh 必须在 BusyBox/BSD/GNU tar 上都能跑（禁用 --transform）'
  );
  assert.ok(backup.includes('sqlite3'), 'scripts/backup.sh 必须保留在线 sqlite3 .backup 快照逻辑');
  // WAL 模式的库在 :ro 挂载下 sqlite3 无法建立 -shm，示例必须给出可写挂载
  assert.ok(
    !/-v\s+\w*s3_data:\/data:ro/.test(backup),
    'WAL SQLite 卷的示例不能用 :ro 挂载'
  );
});
