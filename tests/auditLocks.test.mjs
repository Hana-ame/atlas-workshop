import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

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

// v1.8.2 的 staging 逻辑有三个只在"异常现场"才暴露的边界：
//   a) `! -name '.atlas-stage-*'` 只匹配 basename，find 仍会递归进残留 staging 目录，
//      把上次中断留下的整棵子树打进备份；
//   b) 跨设备回退 `cp -p` 会解引用软链，悬空软链直接让 set -eu 终止整次备份；
//   c) find 与 ln/cp 之间文件被删（日志轮转/临时文件），非零退出同样中止备份。
// 这里钉住修法本身；真跑 BusyBox 的行为由 CI 的 alpine job 验。
test('AUDIT-LOCK-3b: staging 剪枝、软链保留与瞬态文件容错', () => {
  const backup = readNorm('scripts/backup.sh');
  assert.match(
    backup,
    /-type d -name '\.atlas-stage-\*' -prune/,
    'find 必须用 -prune 剪掉残留 .atlas-stage-* 目录，而不是只靠 -name 过滤'
  );
  assert.ok(
    !/-name '\.atlas-stage-\*'\s*\|/.test(backup),
    '不得回退到 `... ! -name .atlas-stage-*` 的写法（只匹配文件名，仍会递归）'
  );
  assert.match(backup, /cp -P -p/, '软链必须用 cp -P -p 原样保留，避免解引用/悬空链失败');
  assert.match(
    backup,
    /\[ -e "\$\{src\}" \] \|\| \[ -L "\$\{src\}" \] \|\| continue/,
    '拷贝前必须校验源仍存在，并容忍扫描后被删除的瞬态文件'
  );
  assert.match(
    backup,
    /--exclude='\.atlas-stage-\*'/,
    '非 SQLite 回退分支的 tar 也要排除残留 staging 目录'
  );

  // 动态断言必须在 CI 里真跑，否则上面只是"源码里有这个字符串"
  const ci = readNorm('.github/workflows/ci.yml');
  assert.ok(ci.includes('atlas-stage-STALE'), 'CI 的 alpine 备份实测必须造一个残留 staging 目录');
  assert.ok(ci.includes('readlink'), 'CI 必须断言软链被原样归档（readlink 校验）');
});


test('AUDIT-LOCK-4: 冷启动脚本真的被 CI 执行，且「全停」停的是 target 本身', () => {
  const ci = readNorm('.github/workflows/ci.yml');
  assert.ok(
    ci.includes('./scripts/test-cold-start.sh --quick'),
    'ci.yml 必须真的执行 scripts/test-cold-start.sh --quick：这条路径此前从未被任何环境跑过'
  );
  assert.ok(
    ci.includes('./scripts/install-systemd-units.sh'),
    'ci.yml 必须走运维真实路径 install-systemd-units.sh，而不是手搓 systemctl 命令'
  );

  // 成员单元都是 PartOf=atlas-stack.target。只停成员时 target 仍为 active，
  // 后续 `systemctl start atlas-stack.target` 是空操作，成员不会被重新拉起。
  const cold = readNorm('scripts/test-cold-start.sh');
  const start = cold.indexOf('stop_all() {');
  const end = cold.indexOf('ensure_systemd_units() {');
  assert.ok(start > -1 && end > start, 'test-cold-start.sh 应保留 stop_all() 与 ensure_systemd_units()');
  const stopAll = cold.slice(start, end);
  assert.ok(
    stopAll.includes('systemctl stop atlas-stack.target'),
    'stop_all() 必须先停 atlas-stack.target（成员靠 PartOf 连带停），否则第二次运行起不来'
  );

  // ensure-container-healthy.sh 的两个调用方都带 PrivateTmp=yes，各自的 /tmp 不互通，
  // flock 落在 /tmp 等于没加锁。
  const ensure = readNorm('scripts/ensure-container-healthy.sh');
  const lockLine = ensure.split('\n').find((l) => l.startsWith('LOCK_FILE='));
  assert.ok(lockLine, 'scripts/ensure-container-healthy.sh 应有 LOCK_FILE 定义');
  assert.ok(
    !lockLine.includes('/tmp/'),
    'flock 锁文件不能落在 /tmp：atlas-stack-compose 与 atlas-stack-health 都有 PrivateTmp=yes'
  );
});

test('AUDIT-LOCK-5: git.* vhost rate-limits both /admin and /<GIT_OWNER>/admin', () => {
  const conf = fs.readFileSync(path.join(ROOT, 'config/nginx.conf'), 'utf8');
  assert.ok(
    conf.includes('location ~* "^(?:/__GIT_OWNER__)?/admin(/|$)"'),
    'git.* vhost must rate-limit owner-prefixed /admin path as well'
  );
});

test('AUDIT-LOCK-6: restore.sh rejects escaping symlinks/hardlinks via tar -tvzf and uses --no-same-owner', () => {
  const restoreSh = readNorm('scripts/restore.sh');
  assert.ok(restoreSh.includes('tar -tvzf'), 'restore.sh must inspect archive metadata with tar -tvzf');
  assert.ok(restoreSh.includes('--no-same-owner'), 'restore.sh must use --no-same-owner when supported by tar');

  // Functional drill on POSIX hosts with sh + tar
  if (process.platform === 'win32') return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-restore-audit-'));
  try {
    const restoreScript = path.join(ROOT, 'scripts/restore.sh');

    // Case A: absolute symlink -> must be rejected
    const absSrc = path.join(tmp, 'abs-src');
    fs.mkdirSync(absSrc);
    fs.symlinkSync('/etc/passwd', path.join(absSrc, 'evil-abs'));
    const absTar = path.join(tmp, 'abs.tar.gz');
    assert.equal(spawnSync('tar', ['-czf', absTar, '-C', absSrc, '.']).status, 0);
    const absRes = spawnSync('sh', [restoreScript, absTar, path.join(tmp, 'out-abs')], { encoding: 'utf8' });
    assert.notEqual(absRes.status, 0, 'restore.sh must reject archive containing absolute symlink');

    // Case B: relative escaping symlink -> must be rejected
    const relSrc = path.join(tmp, 'rel-src');
    fs.mkdirSync(path.join(relSrc, 'sub'), { recursive: true });
    fs.symlinkSync('../../outside', path.join(relSrc, 'sub', 'evil-rel'));
    const relTar = path.join(tmp, 'rel.tar.gz');
    assert.equal(spawnSync('tar', ['-czf', relTar, '-C', relSrc, '.']).status, 0);
    const relRes = spawnSync('sh', [restoreScript, relTar, path.join(tmp, 'out-rel')], { encoding: 'utf8' });
    assert.notEqual(relRes.status, 0, 'restore.sh must reject archive containing escaping relative symlink');

    // Case C: hardlink -> must be rejected
    const hlSrc = path.join(tmp, 'hl-src');
    fs.mkdirSync(hlSrc);
    fs.writeFileSync(path.join(hlSrc, 'a.txt'), 'hello');
    fs.linkSync(path.join(hlSrc, 'a.txt'), path.join(hlSrc, 'b.txt'));
    const hlTar = path.join(tmp, 'hl.tar.gz');
    assert.equal(spawnSync('tar', ['-czf', hlTar, '-C', hlSrc, '.']).status, 0);
    const hlRes = spawnSync('sh', [restoreScript, hlTar, path.join(tmp, 'out-hl')], { encoding: 'utf8' });
    assert.notEqual(hlRes.status, 0, 'restore.sh must reject archive containing hardlinks');

    // Case D: normal files + safe in-bounds relative symlink -> must succeed
    const okSrc = path.join(tmp, 'ok-src');
    fs.mkdirSync(path.join(okSrc, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(okSrc, 'data.txt'), 'safe-payload');
    fs.symlinkSync('../data.txt', path.join(okSrc, 'sub', 'safe-link'));
    const okTar = path.join(tmp, 'ok.tar.gz');
    assert.equal(spawnSync('tar', ['-czf', okTar, '-C', okSrc, '.']).status, 0);
    const okOut = path.join(tmp, 'out-ok');
    const okRes = spawnSync('sh', [restoreScript, okTar, okOut], { encoding: 'utf8' });
    assert.equal(okRes.status, 0, `restore.sh should accept safe archive, stderr: ${okRes.stderr}`);
    assert.equal(fs.readFileSync(path.join(okOut, 'data.txt'), 'utf8'), 'safe-payload');
    assert.equal(fs.readlinkSync(path.join(okOut, 'sub', 'safe-link')), '../data.txt');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AUDIT-LOCK-7: host launchers delegate to .mjs without leaking .env, init-host-dirs.sh forbids sourcing .env & validates paths/UIDs', () => {
  const sh = fs.readFileSync(path.join(ROOT, 'scripts/start-host-pi-runner.sh'), 'utf8');
  const ps1 = fs.readFileSync(path.join(ROOT, 'scripts/start-host-pi-runner.ps1'), 'utf8');
  const mjs = fs.readFileSync(path.join(ROOT, 'scripts/start-host-pi-runner.mjs'), 'utf8');
  const initSh = fs.readFileSync(path.join(ROOT, 'scripts/init-host-dirs.sh'), 'utf8');

  assert.ok(sh.includes('start-host-pi-runner.mjs'), '.sh launcher must delegate to .mjs');
  assert.ok(!sh.includes('load_dotenv_safe'), '.sh launcher must not export full .env');
  assert.ok(ps1.includes('start-host-pi-runner.mjs'), '.ps1 launcher must delegate to .mjs');
  assert.ok(!ps1.includes('SetEnvironmentVariable'), '.ps1 launcher must not export full .env');
  assert.ok(mjs.includes('detectDockerBridgeIp'), '.mjs launcher must default bindHost via detectDockerBridgeIp');

  assert.ok(!/\.\s+\.\/\.env/.test(initSh), 'init-host-dirs.sh must not source .env');
  assert.ok(initSh.includes('validate_target_dir'), 'init-host-dirs.sh must validate target directories');
  assert.ok(initSh.includes('is_uint'), 'init-host-dirs.sh must validate numeric UID/GID');
});
