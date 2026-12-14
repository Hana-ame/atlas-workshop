import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'gate-manifest.json'), 'utf8'));

function resolveSibling(envVar, dirName) {
  if (process.env[envVar]) return path.resolve(process.env[envVar]);
  const sibling = path.resolve(ROOT, '..', dirName);
  return fs.existsSync(sibling) ? sibling : null;
}

const REPOS = {
  atlas: resolveSibling('ATLAS_CANVAS_DIR', 'atlas-hybrid-canvas'),
  'pi-runner': resolveSibling('PI_RUNNER_DIR', 'pi-runner'),
  'git-gateway': resolveSibling('GIT_GATEWAY_DIR', 'git-gateway'),
  s3proxy: resolveSibling('S3PROXY_DIR', 's3proxy'),
};

function readDirText(dirPath) {
  let acc = '';
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) acc += readDirText(full);
    else if (/\.(ts|js|mjs|go)$/.test(entry.name)) acc += `\n// --- ${entry.name} ---\n` + fs.readFileSync(full, 'utf8');
  }
  return acc;
}

test('CROSS-REPO-GATE-1: every gated service repo contains its manifest gateDir and total-gate *_NO_AUTH symbol', () => {
  for (const [svc, spec] of Object.entries(MANIFEST.services)) {
    const repoDir = REPOS[svc];
    if (!repoDir) continue; // skip when sibling repo is not checked out locally
    const gateDir = path.join(repoDir, spec.gateDir);
    assert.ok(fs.existsSync(gateDir), `${svc}: missing gateDir ${spec.gateDir} in ${repoDir}`);
    const gateSrc = readDirText(gateDir);
    // s3proxy reads S3_NO_AUTH in cmd/s3-proxy/main.go and switches gate.NewNoopAuthorizer()
    if (svc === 's3proxy') {
      assert.ok(gateSrc.includes('NewNoopAuthorizer'), 's3proxy internal/gate must expose NewNoopAuthorizer for S3_NO_AUTH');
      const mainSrc = fs.readFileSync(path.join(repoDir, 'cmd', 's3-proxy', 'main.go'), 'utf8');
      assert.ok(mainSrc.includes('S3_NO_AUTH'), 's3proxy cmd/s3-proxy/main.go must read S3_NO_AUTH');
    } else {
      assert.ok(gateSrc.includes(spec.totalGateEnv), `${svc} ${spec.gateDir} must reference totalGateEnv ${spec.totalGateEnv}`);
    }
  }
});

test('CROSS-REPO-GATE-2: all 4 service repos implement X-Atlas-Request-Id and structured [gate-audit] refusal logging', () => {
  const targets = [
    { key: 'atlas', file: 'server/gate/requestId.ts' },
    { key: 'pi-runner', file: 'src/gate/requestId.js' },
    { key: 'git-gateway', file: 'src/gate/requestId.js' },
    { key: 's3proxy', file: 'internal/api/api.go' },
  ];
  for (const { key, file } of targets) {
    const repoDir = REPOS[key];
    if (!repoDir) continue;
    const full = path.join(repoDir, file);
    assert.ok(fs.existsSync(full), `${key}: missing ${file}`);
    const src = fs.readFileSync(full, 'utf8');
    assert.ok(src.includes('X-Atlas-Request-Id'), `${key}/${file} must echo X-Atlas-Request-Id`);
    assert.ok(src.includes('[gate-audit]'), `${key}/${file} must emit [gate-audit] refusal logs`);
  }
});

test('CROSS-REPO-GATE-3: pi-runner & git-gateway gate CF-Connecting-IP behind explicit opt-in default false', () => {
  if (REPOS['pi-runner']) {
    const piGate = readDirText(path.join(REPOS['pi-runner'], 'src/gate'));
    assert.ok(piGate.includes('PI_TRUST_CF_CONNECTING_IP'), 'pi-runner gate must read PI_TRUST_CF_CONNECTING_IP');
    assert.ok(piGate.includes('trustCfConnectingIp'), 'pi-runner gate must check trustCfConnectingIp');
  }
  if (REPOS['git-gateway']) {
    const ggGate = readDirText(path.join(REPOS['git-gateway'], 'src/gate'));
    assert.ok(ggGate.includes('GITGW_TRUST_CF_CONNECTING_IP'), 'git-gateway gate must read GITGW_TRUST_CF_CONNECTING_IP');
    assert.ok(ggGate.includes('trustCfConnectingIp'), 'git-gateway gate must check trustCfConnectingIp');
  }
});

test('CROSS-REPO-GATE-4: s3proxy enforces signed x-amz-copy-source and max-keys=0 prefix guard', () => {
  if (!REPOS.s3proxy) return;
  const sigv4 = fs.readFileSync(path.join(REPOS.s3proxy, 'internal/gate/sigv4.go'), 'utf8');
  const objects = fs.readFileSync(path.join(REPOS.s3proxy, 'internal/api/objects.go'), 'utf8');
  const list = fs.readFileSync(path.join(REPOS.s3proxy, 'internal/api/list.go'), 'utf8');
  assert.ok(sigv4.includes('func RequestSignedHeader('), 's3proxy gate/sigv4.go must export RequestSignedHeader');
  assert.ok(objects.includes('RequestSignedHeader(r, "x-amz-copy-source")'), 's3proxy objects.go must enforce signed x-amz-copy-source');
  assert.ok(/[Mm]axKeys\s*(?:<=|==)\s*0/.test(list), 's3proxy list.go must guard max-keys=0 under AllowedPrefixes');
});

test('CROSS-REPO-GATE-5: all [AUDIT-NOTE / INTENTIONAL DESIGN] annotations listed in gate-manifest.json remain present', () => {
  for (const [svc, spec] of Object.entries(MANIFEST.services)) {
    const repoDir = REPOS[svc];
    if (!repoDir) continue;
    for (const item of spec.intentionalFullPermission || []) {
      const full = path.join(repoDir, item.file);
      assert.ok(fs.existsSync(full), `${svc}: missing annotated file ${item.file}`);
      const src = fs.readFileSync(full, 'utf8');
      assert.ok(
        src.includes('AUDIT-NOTE / INTENTIONAL DESIGN'),
        `${svc}/${item.file} must retain [AUDIT-NOTE / INTENTIONAL DESIGN] comment`
      );
    }
  }
});
