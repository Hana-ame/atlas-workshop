import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function countEnvExampleKeys() {
  const raw = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
  const keys = new Set();
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\s*#?\s*([A-Z][A-Z0-9_]*)=/);
    if (m) keys.add(m[1]);
  }
  return keys.size;
}

test('README.md .env.example key count matches actual .env.example', () => {
  const actual = countEnvExampleKeys();
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const m = readme.match(/（(\d+)\s*个键/);
  assert.ok(m, 'README.md must declare the .env.example key count');
  assert.equal(Number(m[1]), actual, `README.md says ${m[1]} keys but .env.example has ${actual}`);
});

test('README.md services table uses host bind-mounts instead of legacy Docker named volumes', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const start = readme.indexOf('## 服务、镜像与数据卷');
  const end = readme.indexOf('**网络隔离**', start);
  assert.ok(start >= 0 && end > start, 'services & volumes section not found');
  const table = readme.slice(start, end);
  for (const legacy of ['`atlas_data`', '`gitgw_data`', '`s3_data`', '`pi_runner_data`']) {
    assert.ok(!table.includes(legacy), `README.md services table still contains legacy named volume ${legacy}`);
  }
  assert.ok(table.includes('ATLAS_HOST_DATA_DIR'));
  assert.ok(table.includes('S3_HOST_DATA_DIR'));
});

test('README.md and docs/ contain zero dead links to removed v1.5 legacy docs', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  for (const removed of ['path-ownership.svg', 'deployment-baseline.md', 'project-proposal-revised.md']) {
    assert.ok(!fs.existsSync(path.join(ROOT, 'docs', removed)), `legacy doc docs/${removed} should be removed`);
    assert.ok(!readme.includes(removed), `README.md still references removed docs/${removed}`);
  }
});

test('architecture SVGs match package.json version, zero-prefix routing, and 15-mutant total', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const ver = `v${pkg.version}`;

  const modSvg = fs.readFileSync(path.join(ROOT, 'docs/atlas-module-architecture.svg'), 'utf8');
  assert.ok(modSvg.includes(ver), `atlas-module-architecture.svg missing current version ${ver}`);
  assert.ok(!modSvg.includes('/git/*'), 'atlas-module-architecture.svg must not claim prefixed /git/* route');
  assert.ok(!modSvg.includes('/s3/*'), 'atlas-module-architecture.svg must not claim prefixed /s3/* route');
  assert.ok(modSvg.includes('index.js + src/app.js'), 'atlas-module-architecture.svg must show real git-gateway entry');

  const testSvg = fs.readFileSync(path.join(ROOT, 'docs/atlas-test-ci-matrix.svg'), 'utf8');
  assert.ok(testSvg.includes(ver), `atlas-test-ci-matrix.svg missing current version ${ver}`);
  assert.ok(testSvg.includes('>15</text>'), 'atlas-test-ci-matrix.svg must reflect 15 total security mutants');
  assert.ok(testSvg.includes('0 + 7 + 7 + 1'), 'atlas-test-ci-matrix.svg must show 0 + 7 + 7 + 1 mutant breakdown');
});

test('README.md full-docker command sets ATLAS_PI_UPSTREAM and volume table matches compose env keys', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.ok(readme.includes('ATLAS_PI_UPSTREAM=http://pi-runner:4000'), 'full-docker example must specify ATLAS_PI_UPSTREAM=http://pi-runner:4000');
  assert.ok(!readme.includes('NGINX_UPSTREAM_PI'), 'README must not reference removed NGINX_UPSTREAM_PI');
  assert.ok(!readme.includes('PI_HOST_TOOL_CACHE_DIR'), 'README must not reference non-existent PI_HOST_TOOL_CACHE_DIR');
  assert.ok(!readme.includes('PI_HOST_AGENT_HOME_DIR'), 'README must not reference non-existent PI_HOST_AGENT_HOME_DIR');
  assert.ok(readme.includes('SANDBOX_HOST_AGENT_HOME_DIR'), 'README must list SANDBOX_HOST_AGENT_HOME_DIR on sandbox rows');
});
