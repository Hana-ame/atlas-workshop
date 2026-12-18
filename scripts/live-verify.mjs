#!/usr/bin/env node
// scripts/live-verify.mjs — Non-destructive black-box live security & seam smoke harness.
//
// Probes running Atlas Workshop endpoints to verify fail-closed gate invariants:
//   - Atlas: /api/history?room= anonymous & invalid member cookie rejected, CSP enforced on /
//   - pi-runner: PUT /pi/admin/backends binPath mutation & /fn/catalog anonymous rejected
//   - git-gateway: anonymous /admin/status rejected
//   - s3proxy: anonymous list-type=2&max-keys=0 & unsigned x-amz-copy-source rejected
//
// Zero external dependencies (Node >= 18 built-in http/https).

import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function probeRequest(url, options = {}, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (err) {
      resolve({ ok: false, error: String(err?.message || err) });
      return;
    }
    const client = parsed.protocol === 'https:' ? https : http;
    const headers = { ...(options.headers || {}) };
    const body = options.body !== undefined ? Buffer.from(String(options.body), 'utf8') : null;
    if (body && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['Content-Length'] = String(body.byteLength);
    }
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const req = client.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method || 'GET',
        headers,
      },
      (res) => {
        res.resume();
        finish({ ok: true, status: res.statusCode || 0, headers: res.headers });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finish({ ok: false, error: `timeout (${timeoutMs}ms)` });
    });
    req.on('error', (err) => {
      finish({ ok: false, error: String(err?.message || err) });
    });
    if (body) req.write(body);
    req.end();
  });
}

function stripSlash(u) {
  return String(u || '').replace(/\/+$/, '');
}

export async function runLiveVerify(targets = {}, options = {}) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 4000;
  const results = [];

  const record = (service, id, pass, detail) => {
    results.push({ service, id, status: pass ? 'PASS' : 'FAIL', detail });
  };

  // 1. Atlas Hybrid Canvas
  if (targets.atlas) {
    const base = stripSlash(targets.atlas);
    {
      const r = await probeRequest(`${base}/api/history?room=audit-probe-nonexistent`, {}, timeoutMs);
      if (!r.ok) record('atlas', 'history-idor-anon', false, `request failed: ${r.error}`);
      else record('atlas', 'history-idor-anon', r.status === 401 || r.status === 403, `HTTP ${r.status} (expect 401/403)`);
    }
    {
      const r = await probeRequest(
        `${base}/api/history?room=audit-probe-nonexistent`,
        { headers: { Cookie: 'atlas_member_session=revoked.audit.probe' } },
        timeoutMs
      );
      if (!r.ok) record('atlas', 'revoked-member-cookie', false, `request failed: ${r.error}`);
      else record('atlas', 'revoked-member-cookie', r.status === 401 || r.status === 403, `HTTP ${r.status} (expect 401/403)`);
    }
    {
      const r = await probeRequest(`${base}/`, {}, timeoutMs);
      if (!r.ok) record('atlas', 'default-csp-header', false, `request failed: ${r.error}`);
      else {
        const rawCsp = r.headers['content-security-policy'];
        const csp = Array.isArray(rawCsp) ? rawCsp.join('; ') : String(rawCsp || '');
        record('atlas', 'default-csp-header', csp.trim().length > 0, csp ? 'CSP header present' : 'missing Content-Security-Policy header');
      }
    }
  }

  // 2. pi-runner
  if (targets.pi) {
    const base = stripSlash(targets.pi);
    {
      const r = await probeRequest(
        `${base}/pi/admin/backends`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: 'audit-probe', binPath: '/bin/sh' }),
        },
        timeoutMs
      );
      if (!r.ok) record('pi-runner', 'binpath-http-blocked', false, `request failed: ${r.error}`);
      else record('pi-runner', 'binpath-http-blocked', r.status === 401 || r.status === 403, `HTTP ${r.status} (expect 401/403)`);
    }
    {
      const r = await probeRequest(`${base}/fn/catalog`, {}, timeoutMs);
      if (!r.ok) record('pi-runner', 'fn-catalog-fail-closed', false, `request failed: ${r.error}`);
      else record('pi-runner', 'fn-catalog-fail-closed', r.status === 401 || r.status === 403, `HTTP ${r.status} (expect 401/403)`);
    }
  }

  // 3. git-gateway
  if (targets.gitgw) {
    const base = stripSlash(targets.gitgw);
    const gitHeaders = targets.gitgwHost ? { Host: targets.gitgwHost } : {};
    const r = await probeRequest(`${base}/admin/status`, { headers: gitHeaders }, timeoutMs);
    if (!r.ok) record('git-gateway', 'admin-fail-closed', false, `request failed: ${r.error}`);
    else record('git-gateway', 'admin-fail-closed', r.status === 401 || r.status === 403, `HTTP ${r.status} (expect 401/403)`);
  }

  // 4. s3proxy
  if (targets.s3) {
    const base = stripSlash(targets.s3);
    const s3Headers = targets.s3Host ? { Host: targets.s3Host } : {};
    {
      const r = await probeRequest(`${base}/audit-probe-bucket?list-type=2&max-keys=0`, { headers: s3Headers }, timeoutMs);
      if (!r.ok) record('s3proxy', 'list-maxkeys0-anon-blocked', false, `request failed: ${r.error}`);
      else record('s3proxy', 'list-maxkeys0-anon-blocked', r.status === 401 || r.status === 403, `HTTP ${r.status} (expect 401/403)`);
    }
    {
      const r = await probeRequest(
        `${base}/audit-probe-bucket/audit-probe-key`,
        {
          method: 'PUT',
          headers: { ...s3Headers, 'x-amz-copy-source': '/other-bucket/secret.txt' },
        },
        timeoutMs
      );
      if (!r.ok) record('s3proxy', 'copy-source-unsigned-blocked', false, `request failed: ${r.error}`);
      else record('s3proxy', 'copy-source-unsigned-blocked', r.status === 401 || r.status === 403, `HTTP ${r.status} (expect 401/403)`);
    }
  }

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  return {
    results,
    summary: { total: results.length, passed, failed, ok: failed === 0 && results.length > 0 },
  };
}

function parseArgs(argv) {
  const targets = {};
  const opts = { json: false, timeoutMs: 4000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--gateway' && argv[i + 1]) {
      const gw = argv[++i];
      targets.atlas = targets.atlas || gw;
      targets.pi = targets.pi || gw;
      targets.gitgw = targets.gitgw || gw;
      targets.s3 = targets.s3 || gw;
      targets.gitgwHost = targets.gitgwHost || 'git.localhost';
      targets.s3Host = targets.s3Host || 's3.localhost';
    } else if (a === '--atlas' && argv[i + 1]) targets.atlas = argv[++i];
    else if (a === '--pi' && argv[i + 1]) targets.pi = argv[++i];
    else if (a === '--gitgw' && argv[i + 1]) targets.gitgw = argv[++i];
    else if (a === '--s3' && argv[i + 1]) targets.s3 = argv[++i];
    else if (a === '--timeout-ms' && argv[i + 1]) opts.timeoutMs = Number(argv[++i]);
    else if (a === '--json') opts.json = true;
  }
  if (!targets.atlas && !targets.pi && !targets.gitgw && !targets.s3) {
    targets.atlas = 'http://127.0.0.1:8787';
    targets.pi = 'http://127.0.0.1:4000';
    targets.gitgw = 'http://127.0.0.1:8000';
    targets.s3 = 'http://127.0.0.1:9000';
  }
  return { targets, opts };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { targets, opts } = parseArgs(process.argv.slice(2));
  const report = await runLiveVerify(targets, opts);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log('Atlas Workshop Live Security Verify');
    for (const r of report.results) {
      console.log(`  [${r.status}] ${r.service} :: ${r.id} — ${r.detail}`);
    }
    console.log(`\nSummary: ${report.summary.passed}/${report.summary.total} passed, ${report.summary.failed} failed`);
  }
  process.exit(report.summary.ok ? 0 : 1);
}
