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
  seedElyfnDefaults,
} from '../scripts/lib/host-launcher-utils.mjs';
import { resolveHostPiRunnerPlan } from '../scripts/start-host-pi-runner.mjs';

const require = createRequire(import.meta.url);

test('parseDotEnv() handles CRLF, quotes, inline comments, and ignores invalid keys', () => {
  const parsed = parseDotEnv(
    [
      '# comment line',
      'PI_FN_ADMIN_KEY="secret#123" # comment',
      "AGY_PATH='C:\\Program Files\\Agy\\agy.exe'",
      'PI_BIN_PATH=C:\\Users\\alice\\AppData\\Roaming\\npm\\pi.cmd   # trailing comment',
      'bad-key=ignored',
      '',
    ].join('\r\n')
  );
  assert.equal(parsed.PI_FN_ADMIN_KEY, 'secret#123');
  assert.equal(parsed.AGY_PATH, 'C:\\Program Files\\Agy\\agy.exe');
  assert.equal(parsed.PI_BIN_PATH, 'C:\\Users\\alice\\AppData\\Roaming\\npm\\pi.cmd');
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
  assert.equal(plan.fnBaseDir, 'C:\\dev\\atlas-workshop\\data\\host-pi-runner\\functions');
  assert.equal(plan.warnings.some((w) => /PI_ADMIN_KEY/.test(w)), true);
});

test('resolveHostPiRunnerPlan() ignores container-only PI_FN_BASE_DIR and honours HOST_PI_FN_BASE_DIR', () => {
  const baseEnv = { PI_ADMIN_KEY: 'test-admin-key' };
  const workshopDir = path.resolve(os.tmpdir(), 'atlas-workshop-fixture');
  const defaultFnDir = path.join(workshopDir, 'data', 'host-pi-runner', 'functions');

  // .env ships PI_FN_BASE_DIR as the in-container path; host mode must fall back to dataDir.
  const containerPath = resolveHostPiRunnerPlan({
    workshopDir,
    env: { ...baseEnv, PI_FN_BASE_DIR: '/data/pi-runner/functions' },
  });
  assert.equal(containerPath.fnBaseDir, defaultFnDir);
  assert.equal(containerPath.warnings.some((w) => /PI_FN_BASE_DIR/.test(w)), true);

  // An explicit host override wins; a PI_FN_BASE_DIR nested in the data dir is respected.
  const explicit = resolveHostPiRunnerPlan({
    workshopDir,
    env: { ...baseEnv, HOST_PI_FN_BASE_DIR: path.join(workshopDir, 'var', 'fn') },
  });
  assert.equal(explicit.fnBaseDir, path.join(workshopDir, 'var', 'fn'));

  const nested = resolveHostPiRunnerPlan({
    workshopDir,
    env: { ...baseEnv, HOST_PI_RUNNER_DATA_DIR: path.join(workshopDir, 'pi'), PI_FN_BASE_DIR: path.join(workshopDir, 'pi', 'functions') },
  });
  assert.equal(nested.fnBaseDir, path.join(workshopDir, 'pi', 'functions'));
  assert.equal(nested.warnings.some((w) => /PI_FN_BASE_DIR/.test(w)), false);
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

test('Full-split 3-mode Compose defines outbound pi-cage, internal control-net, layered sandboxes, custom pi overlay, and PI_FN_* support', async () => {
  const fs = await import('node:fs');
  const { fileURLToPath, pathToFileURL } = await import('node:url');
  const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const composeYml = fs.readFileSync(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
  assert.match(composeYml, /front-net:/);
  assert.match(composeYml, /control-net:\s*\n\s*driver:\s*bridge\s*\n\s*internal:\s*true/);
  assert.match(composeYml, /pi-cage:\s*\n\s*driver:\s*bridge\s*\n\s*\nservices:/);
  assert.match(composeYml, /profiles:\s*\n\s*-\s*full-docker/);
  assert.match(composeYml, /PI_TRUST_PROXY_HOPS:/);
  assert.match(composeYml, /SANDBOX_CUSTOM_AGENT_DIR/);
  assert.doesNotMatch(composeYml, /^\s*env_file:/m);
  assert.match(composeYml, /pi-sandbox-polyglot:/);
  assert.match(composeYml, /pi-sandbox-py:/);
  assert.match(composeYml, /pi-sandbox-js:/);
  const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /AS target-pi-sandbox-base/);
  assert.match(dockerfile, /FROM target-pi-sandbox-base AS target-pi-sandbox-py/);
  assert.match(dockerfile, /FROM target-pi-sandbox-base AS target-pi-sandbox-js/);
  assert.match(dockerfile, /FROM target-pi-sandbox-py AS target-pi-sandbox-polyglot/);
  const nginxConf = fs.readFileSync(path.join(REPO_ROOT, 'config/nginx.conf'), 'utf8');
  assert.match(nginxConf, /^worker_processes\s+2;/m);
  const prevUrl = process.env.PI_FN_PI_RUNNER_URL;
  const prevKey = process.env.PI_FN_PI_ADMIN_KEY;
  try {
    process.env.PI_FN_PI_RUNNER_URL = 'http://10.0.0.8:4000';
    process.env.PI_FN_PI_ADMIN_KEY = 'ci-test-key';
    const mod = await import(pathToFileURL(path.join(REPO_ROOT, 'elyfn-functions/pi/trigger-session.js')).href);
    const fn = mod.default || mod;
    const res = await fn.main({ nodeId: '' });
    assert.equal(res.ok, false);
    assert.match(String(res.error), /nodeId/);
  } finally {
    if (prevUrl === undefined) delete process.env.PI_FN_PI_RUNNER_URL; else process.env.PI_FN_PI_RUNNER_URL = prevUrl;
    if (prevKey === undefined) delete process.env.PI_FN_PI_ADMIN_KEY; else process.env.PI_FN_PI_ADMIN_KEY = prevKey;
  }
});
