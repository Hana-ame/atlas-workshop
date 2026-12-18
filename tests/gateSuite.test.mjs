import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runGateDoctor } from '../scripts/gate-doctor.mjs';
import { runLiveVerify } from '../scripts/live-verify.mjs';
import { generateKeygenLines } from '../scripts/workshop.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('gate-manifest.json covers all 4 gated services and aligns with .env.example', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'gate-manifest.json'), 'utf8'));
  assert.equal(manifest.schemaVersion, 1);
  assert.deepEqual(Object.keys(manifest.services).sort(), ['atlas', 'git-gateway', 'pi-runner', 's3proxy']);

  const report = runGateDoctor({ rootDir: ROOT, envPath: '.env.example' });
  const driftFindings = report.findings.filter((f) => f.category === 'manifest-drift');
  assert.deepEqual(driftFindings, [], 'all total-gate envs in gate-manifest.json must exist in .env.example');
  assert.equal(report.summary.critical, 0, '.env.example must have zero critical total-gate or key-reuse findings');
});

test('gate-doctor detects NO_AUTH=true, cross-channel key reuse, 0.0.0.0/0 proxy trust, and paired mismatch', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-doctor-test-'));
  try {
    const envFile = path.join(tmp, 'bad.env');
    fs.writeFileSync(
      envFile,
      [
        'ATLAS_NO_AUTH=true',
        'PI_NO_AUTH=false',
        'GITGW_NO_AUTH=false',
        'S3_NO_AUTH=false',
        'ATLAS_SAVE_KEY=super-secret-shared-key-1234567890',
        'PI_ADMIN_KEY=super-secret-shared-key-1234567890',
        'PI_FN_ADMIN_KEY=super-secret-shared-key-1234567890',
        'ATLAS_AGENT_API_KEY=agent-key-aaaaaaaaaaaaaaaaaaaaaa',
        'PI_ATLAS_AGENT_API_KEY=agent-key-bbbbbbbbbbbbbbbbbbbbbb',
        'ATLAS_TRUSTED_PROXIES=0.0.0.0/0',
        'PI_BIND_ADDR=0.0.0.0:4000',
      ].join('\n'),
      'utf8'
    );

    const report = runGateDoctor({ rootDir: ROOT, envPath: envFile });
    assert.equal(report.summary.healthy, false);
    assert.ok(report.findings.some((f) => f.category === 'total-gate' && f.message.includes('ATLAS_NO_AUTH=true')));
    assert.ok(report.findings.some((f) => f.category === 'key-reuse' && f.message.includes('PI_ADMIN_KEY') && f.message.includes('PI_FN_ADMIN_KEY')));
    assert.ok(report.findings.some((f) => f.category === 'key-reuse' && f.message.includes('ATLAS_SAVE_KEY') && f.message.includes('PI_ADMIN_KEY')));
    assert.ok(report.findings.some((f) => f.category === 'proxy-trust' && f.message.includes('ATLAS_TRUSTED_PROXIES')));
    assert.ok(report.findings.some((f) => f.category === 'paired-mismatch' && f.message.includes('Agent API Key')));
    assert.ok(report.findings.some((f) => f.category === 'bind-exposure' && f.message.includes('PI_BIND_ADDR=0.0.0.0:4000')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('gate-doctor catches bare GITGW_PATCH_KEYS and PI_RUNNER_HOST=0.0.0.0 bypass', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-doctor-format-'));
  try {
    const envFile = path.join(tmp, 'bad-format.env');
    fs.writeFileSync(
      envFile,
      [
        'ATLAS_NO_AUTH=false',
        'PI_NO_AUTH=false',
        'GITGW_NO_AUTH=false',
        'S3_NO_AUTH=false',
        'GITGW_PATCH_KEYS=bare-token-without-nickname-separator',
        'PI_BIND_ADDR=',
        'PI_RUNNER_HOST=0.0.0.0',
      ].join('\n'),
      'utf8'
    );
    const report = runGateDoctor({ rootDir: ROOT, envPath: envFile });
    assert.ok(report.findings.some((f) => f.category === 'invalid-format' && f.message.includes('GITGW_PATCH_KEYS')));
    assert.ok(report.findings.some((f) => f.category === 'bind-exposure' && f.message.includes('PI_RUNNER_HOST=0.0.0.0')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('workshop keygen produces unique strong secrets with paired keys aligned and valid GITGW_PATCH_KEYS', () => {
  const lines = generateKeygenLines(ROOT);
  const patchKeysLine = lines.find((l) => l.startsWith('GITGW_PATCH_KEYS='));
  assert.ok(patchKeysLine, 'keygen must emit GITGW_PATCH_KEYS');
  assert.match(patchKeysLine, /^GITGW_PATCH_KEYS=[a-zA-Z0-9][a-zA-Z0-9_-]*:[0-9a-f]{64}$/);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-keygen-test-'));
  try {
    const envFile = path.join(tmp, 'generated.env');
    fs.writeFileSync(
      envFile,
      [
        'ATLAS_NO_AUTH=false',
        'PI_NO_AUTH=false',
        'GITGW_NO_AUTH=false',
        'S3_NO_AUTH=false',
        ...lines,
      ].join('\n'),
      'utf8'
    );

    const report = runGateDoctor({ rootDir: ROOT, envPath: envFile });
    assert.equal(report.summary.critical, 0, `unexpected critical findings: ${JSON.stringify(report.findings)}`);
    assert.equal(report.summary.warn, 0, `unexpected warn findings: ${JSON.stringify(report.findings)}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('live-verify passes against fail-closed mock endpoints and fails when an endpoint leaks 200', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Security-Policy': "default-src 'self'" });
      res.end('ok');
      return;
    }
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'forbidden' }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const passReport = await runLiveVerify({
      atlas: baseUrl,
      pi: baseUrl,
      gitgw: baseUrl,
      s3: baseUrl,
      gitgwHost: 'git.localhost',
      s3Host: 's3.localhost',
    });
    assert.equal(passReport.summary.ok, true, `expected all probes to pass: ${JSON.stringify(passReport.results)}`);
    assert.equal(passReport.summary.total, 8);
    assert.equal(passReport.summary.failed, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // Verify --gateway Host header routing reaches git.* and s3.* vhosts on the wire
  const seenHosts = {};
  const vhostServer = http.createServer((req, res) => {
    seenHosts[req.url] = req.headers.host;
    res.writeHead(403);
    res.end('denied');
  });
  await new Promise((resolve) => vhostServer.listen(0, '127.0.0.1', resolve));
  const vhostUrl = `http://127.0.0.1:${vhostServer.address().port}`;
  try {
    const vhostReport = await runLiveVerify({
      gitgw: vhostUrl,
      s3: vhostUrl,
      gitgwHost: 'git.localhost',
      s3Host: 's3.localhost',
    });
    assert.equal(vhostReport.summary.ok, true);
    assert.equal(seenHosts['/admin/status'], 'git.localhost');
    assert.equal(seenHosts['/audit-probe-bucket?list-type=2&max-keys=0'], 's3.localhost');
  } finally {
    await new Promise((resolve) => vhostServer.close(resolve));
  }

  // Now verify failure detection when a service responds 200 anonymously without CSP
  const leaky = http.createServer((req, res) => {
    res.writeHead(200);
    res.end('leaked');
  });
  await new Promise((resolve) => leaky.listen(0, '127.0.0.1', resolve));
  const leakyPort = leaky.address().port;
  const leakyUrl = `http://127.0.0.1:${leakyPort}`;

  try {
    const failReport = await runLiveVerify({ atlas: leakyUrl, pi: leakyUrl });
    assert.equal(failReport.summary.ok, false);
    assert.equal(failReport.summary.failed, 5);
  } finally {
    await new Promise((resolve) => leaky.close(resolve));
  }
});
