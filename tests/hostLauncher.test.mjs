import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  detectDockerBridgeIp,
  findHostExecutable,
  parseDotEnv,
  resolveHostElyfnPlan,
  seedElyfnDefaults,
} from '../scripts/start-host-elyfn.mjs';
import { resolveHostPiRunnerPlan } from '../scripts/start-host-pi-runner.mjs';

const require = createRequire(import.meta.url);

test('parseDotEnv() handles CRLF, quotes, inline comments, and ignores invalid keys', () => {
  const parsed = parseDotEnv(
    [
      '# comment line',
      'ELYFN_ADMIN_KEY="secret#123" # comment',
      "AGY_PATH='C:\\Program Files\\Agy\\agy.exe'",
      'PI_PATH=C:\\Users\\alice\\AppData\\Roaming\\npm\\pi.cmd   # trailing comment',
      'bad-key=ignored',
      '',
    ].join('\r\n')
  );
  assert.equal(parsed.ELYFN_ADMIN_KEY, 'secret#123');
  assert.equal(parsed.AGY_PATH, 'C:\\Program Files\\Agy\\agy.exe');
  assert.equal(parsed.PI_PATH, 'C:\\Users\\alice\\AppData\\Roaming\\npm\\pi.cmd');
  assert.equal(parsed['bad-key'], undefined);
});

test('findHostExecutable() handles Windows mixed-case Path, PATHEXT preference (.exe before .cmd), and npm shims', () => {
  const files = new Set([
    'C:\\Windows\\System32\\cmd.exe',
    'C:\\Program Files\\GitHub CLI\\gh.exe',
    'C:\\Users\\alice\\AppData\\Roaming\\npm\\pi.cmd',
    'C:\\Users\\alice\\tools\\agy.cmd',
    'C:\\Users\\alice\\tools\\agy.exe',
  ]);
  const env = {
    Path: 'C:\\Users\\alice\\tools;C:\\Windows\\System32',
    APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
  };
  const exists = (p) => files.has(p);

  assert.equal(
    findHostExecutable('agy', { platform: 'win32', env, isExecutableFn: exists }),
    'C:\\Users\\alice\\tools\\agy.exe',
    'must prefer native .exe over .cmd shim when both exist'
  );
  assert.equal(
    findHostExecutable('pi', { platform: 'win32', env, isExecutableFn: exists }),
    'C:\\Users\\alice\\AppData\\Roaming\\npm\\pi.cmd',
    'must find global npm .cmd shim under APPDATA/npm'
  );
  assert.equal(
    findHostExecutable('gh', { platform: 'win32', env, isExecutableFn: exists }),
    'C:\\Program Files\\GitHub CLI\\gh.exe',
    'must locate GitHub CLI default Windows path'
  );
});

test('detectDockerBridgeIp() returns docker0 IPv4 on Linux and 0.0.0.0 on Windows/macOS', () => {
  const fakeIfs = {
    lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
    docker0: [{ family: 'IPv4', internal: false, address: '172.17.0.1' }],
  };
  assert.equal(detectDockerBridgeIp(fakeIfs, 'linux'), '172.17.0.1');
  assert.equal(detectDockerBridgeIp(fakeIfs, 'win32'), '0.0.0.0');
  assert.equal(detectDockerBridgeIp(fakeIfs, 'darwin'), '0.0.0.0');
});

test('resolveHostElyfnPlan() binds 0.0.0.0 and emits helpful Windows GitHub CLI + socket warnings cleanly', () => {
  const existing = new Set([
    'C:\\Program Files\\GitHub CLI\\gh.exe',
    'C:\\Users\\alice\\AppData\\Roaming\\npm\\pi.cmd',
    'C:\\Users\\alice\\AppData\\Roaming\\GitHub CLI\\hosts.yml',
  ]);
  const plan = resolveHostElyfnPlan({
    workshopDir: 'C:\\dev\\atlas-workshop',
    platform: 'win32',
    env: {
      Path: 'C:\\Windows\\System32',
      APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
      ELYFN_ADMIN_KEY: 'change-me-elyfn-admin-key',
      ELYFN_SOCKET: '\\\\.\\pipe\\elyfn',
    },
    existsFn: (p) => existing.has(p),
    isExecutableFn: (p) => existing.has(p),
  });
  assert.equal(plan.ghCliPath, 'C:\\Program Files\\GitHub CLI\\gh.exe');
  assert.equal(plan.piPath, 'C:\\Users\\alice\\AppData\\Roaming\\npm\\pi.cmd');
  assert.equal(plan.elyfnDir, 'C:\\dev\\elyfn');
  assert.equal(plan.warnings.some((w) => /Unix domain socket/i.test(w)), true);
  assert.equal(plan.warnings.some((w) => /GH_HOST_CONFIG_DIR/i.test(w)), true);
  assert.equal(plan.warnings.some((w) => /ELYFN_ADMIN_KEY/i.test(w)), true);

  // TCP default on win32 -> 0.0.0.0:3000
  const tcpPlan = resolveHostElyfnPlan({
    workshopDir: path.posix.resolve('/home/alice/atlas-workshop'),
    platform: 'win32',
    env: {
      Path: '',
      ELYFN_ADMIN_KEY: 'strong-secret',
    },
    existsFn: () => false,
    isExecutableFn: () => false,
  });
  assert.equal(tcpPlan.listenDesc, 'http://0.0.0.0:3000');
});

test('seedElyfnDefaults() copies missing .js modules non-destructively across OS platforms', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'atlas-seed-test-'));
  const srcDir = path.join(tmpRoot, 'src');
  const dstDir = path.join(tmpRoot, 'dst');
  try {
    await fs.mkdir(path.join(srcDir, 'setup'), { recursive: true });
    await fs.writeFile(path.join(srcDir, 'setup', 'a.js'), 'exports.v = 2;', 'utf-8');
    await fs.writeFile(path.join(srcDir, 'setup', 'ignore.txt'), 'skip', 'utf-8');
    await fs.mkdir(path.join(dstDir, 'setup'), { recursive: true });
    await fs.writeFile(path.join(dstDir, 'setup', 'existing.js'), 'exports.custom = true;', 'utf-8');
    await fs.writeFile(path.join(dstDir, 'setup', 'a.js'), 'exports.v = 1;', 'utf-8');

    const seeded1 = seedElyfnDefaults(srcDir, dstDir);
    assert.deepEqual(seeded1, []);
    assert.equal(await fs.readFile(path.join(dstDir, 'setup', 'a.js'), 'utf-8'), 'exports.v = 1;');

    await fs.rm(path.join(dstDir, 'setup', 'a.js'));
    const seeded2 = seedElyfnDefaults(srcDir, dstDir);
    assert.deepEqual(seeded2, ['setup/a.js']);
    assert.equal(await fs.readFile(path.join(dstDir, 'setup', 'a.js'), 'utf-8'), 'exports.v = 2;');
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('resolveHostPiRunnerPlan() detects Windows pi.cmd + binds 0.0.0.0:4000 cleanly', () => {
  const existing = new Set(['C:\\Users\\alice\\AppData\\Roaming\\npm\\pi.cmd']);
  const plan = resolveHostPiRunnerPlan({
    workshopDir: 'C:\\dev\\atlas-workshop',
    platform: 'win32',
    env: {
      Path: 'C:\\Windows\\System32',
      APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
      PI_ADMIN_KEY: 'change-me-pi-admin-key',
    },
    isExecutableFn: (p) => existing.has(p),
  });
  assert.equal(plan.piRunnerDir, 'C:\\dev\\pi-runner');
  assert.equal(plan.piPath, 'C:\\Users\\alice\\AppData\\Roaming\\npm\\pi.cmd');
  assert.equal(plan.listenDesc, 'http://0.0.0.0:4000');
  assert.equal(plan.warnings.some((w) => /PI_ADMIN_KEY/.test(w)), true);
});

test('elyfn setup helper functions pass dryRun & testCases cleanly', async () => {
  for (const rel of ['../elyfn-functions/setup/check-pi-env.js', '../elyfn-functions/setup/install-pi.js']) {
    const mod = require(rel);
    assert.equal(typeof mod.main, 'function');
    for (const tc of mod.testCases) {
      const actual = await mod.main(tc.input);
      assert.deepEqual(actual, tc.expected, `${rel} testCase mismatch`);
    }
  }
});
