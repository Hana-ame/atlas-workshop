import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  listFnComponents,
  verifyFnComponents,
  seedFnComponentsToDir,
  installFnComponentsViaHttp,
} from '../scripts/install-fn-components.mjs';

test('atlas-workshop exposes high-frequency canvas/* /fn components and all testCases pass', async () => {
  const all = listFnComponents();
  const ids = all.map((c) => c.id);
  for (const requiredId of [
    'canvas/form-trigger',
    'canvas/approval-gate',
    'canvas/metric-eval',
    'canvas/json-transform',
    'canvas/task-dedupe',
  ]) {
    assert.ok(ids.includes(requiredId), `Missing expected component: ${requiredId}`);
  }

  const verified = await verifyFnComponents(all);
  assert.equal(verified.length, all.length);
  for (const item of verified) {
    assert.ok(item.casesPassed >= 1, `Expected at least 1 testCase on ${item.id}`);
  }
});

test('seedFnComponentsToDir installs components non-destructively without overwriting user edits', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-fn-seed-'));
  try {
    const first = seedFnComponentsToDir(tmp, { only: ['canvas/form-trigger', 'canvas/metric-eval'] });
    assert.deepEqual(first.installed, ['canvas/form-trigger', 'canvas/metric-eval']);
    assert.deepEqual(first.skipped, []);

    const customMarker = '// user-customized';
    fs.writeFileSync(path.join(tmp, 'canvas', 'form-trigger.js'), customMarker, 'utf8');

    const second = seedFnComponentsToDir(tmp, { only: ['canvas/form-trigger', 'canvas/metric-eval'] });
    assert.deepEqual(second.installed, []);
    assert.deepEqual(second.skipped, ['canvas/form-trigger', 'canvas/metric-eval']);
    assert.equal(fs.readFileSync(path.join(tmp, 'canvas', 'form-trigger.js'), 'utf8'), customMarker);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('installFnComponentsViaHttp deploys selected components via native PUT /fn/:folder/:file.js with Bearer key', async () => {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization || '',
        size: Buffer.concat(chunks).length,
      });
      res.statusCode = 201;
      res.setHeader('Content-Type', 'application/json');
      const endpoint = String(req.url || '').replace(/\.js$/, '');
      res.end(JSON.stringify({ success: true, endpoint }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const deployed = await installFnComponentsViaHttp(`http://127.0.0.1:${port}`, {
      adminKey: 'test-fn-admin-key',
      only: ['canvas/approval-gate', 'canvas/task-dedupe'],
    });
    assert.equal(deployed.length, 2);
    assert.equal(received[0].method, 'PUT');
    assert.equal(received[0].url, '/fn/canvas/approval-gate.js');
    assert.equal(received[0].auth, 'Bearer test-fn-admin-key');
    assert.ok(received[0].size > 100);
    assert.equal(received[1].url, '/fn/canvas/task-dedupe.js');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
