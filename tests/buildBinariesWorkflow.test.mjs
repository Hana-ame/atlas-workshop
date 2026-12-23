import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planSeaBuild, NODE_SEA_SENTINEL_FUSE } from '../scripts/build-node-sea.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('planSeaBuild appends .exe on win32 and adds --macho-segment-name on darwin', () => {
  const winPlan = planSeaBuild({
    entry: 'index.js',
    out: 'dist/atlas-canvas',
    platform: 'win32',
    externals: ['better-sqlite3'],
  });
  assert.equal(winPlan.out.endsWith('atlas-canvas.exe'), true);
  assert.equal(winPlan.postjectArgs.includes(NODE_SEA_SENTINEL_FUSE), true);
  assert.equal(winPlan.postjectArgs.includes('--macho-segment-name'), false);
  assert.deepEqual(winPlan.externals, ['better-sqlite3']);

  const macPlan = planSeaBuild({
    entry: 'index.js',
    out: 'dist/atlas-canvas',
    platform: 'darwin',
  });
  assert.equal(macPlan.out.endsWith('atlas-canvas'), true);
  assert.equal(macPlan.postjectArgs.includes('--macho-segment-name'), true);
});

test('build-binaries.yml builds Windows/Linux/macOS binaries for all 4 services with least-privilege permissions', () => {
  const wfPath = path.join(ROOT, '.github', 'workflows', 'build-binaries.yml');
  assert.equal(fs.existsSync(wfPath), true);
  const yml = fs.readFileSync(wfPath, 'utf8');

  assert.match(yml, /permissions:\s*\n\s*contents:\s*read/);
  for (const runner of ['windows-latest', 'ubuntu-latest', 'macos-latest']) {
    assert.ok(yml.includes(runner), `Missing runner ${runner}`);
  }
  for (const bin of ['s3-proxy', 's3-admin', 'atlas-canvas', 'atlas-mcp', 'pi-runner', 'git-gateway']) {
    assert.ok(yml.includes(bin), `Missing binary target ${bin}`);
  }
  assert.ok(yml.includes('scripts/build-node-sea.mjs'));
  assert.ok(yml.includes('scripts/install-fn-components.mjs --check'));
  assert.ok(yml.includes('SHA256SUMS.txt'));
});
