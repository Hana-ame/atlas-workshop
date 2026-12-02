/**
 * @file elyfn-functions/pi/watch-ci-and-dispatch.js
 * @description Event-driven unattended CI loop (`POST /pi/watch-ci-and-dispatch?async=1`).
 *
 * Flow:
 * 1. Fetches open PRs and CI status + failure log tail from `git-gateway`.
 * 2. Identifies failing PRs (optional `prNumber` filter).
 * 3. Dispatches an unattended fix prompt (with `stopCondition`) to `pi-runner`
 *    (`POST /pi/admin/:room/:nodeId/prompt`) and instructs Pi to report back to Atlas via MCP.
 *
 * Env (via PI_FN_* whitelist):
 * - PI_FN_GITGW_URL     (default: http://git-gateway:8000)
 * - PI_FN_SELF_URL      (default: http://127.0.0.1:4000)
 * - PI_FN_TRIGGER_KEY   (required for live dispatch)
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const INTERNAL_HOST_ALLOWLIST = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
  'nginx',
  'workshop',
  'atlas',
  'elyfn',
  'git-gateway',
  'pi-runner',
  's3proxy',
  'host.docker.internal',
]);

function isPrivateIpv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const octets = m.slice(1).map(Number);
  if (octets.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = octets;
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function resolveTrustedServiceUrl(envVarNames, fallbackUrl) {
  const names = Array.isArray(envVarNames) ? envVarNames : [envVarNames];
  const primaryName = names[0];
  let raw = '';
  for (const name of names) {
    const val = String(process.env[name] || '').trim();
    if (val) {
      raw = val;
      break;
    }
  }
  raw = (raw || fallbackUrl).trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid URL in ${primaryName}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported protocol in ${primaryName}: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Credentials are not allowed in ${primaryName}`);
  }
  const host = parsed.hostname.toLowerCase();
  const extraAllowed = new Set(
    String(process.env.PI_FN_ALLOWED_HOSTS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
  if (!INTERNAL_HOST_ALLOWLIST.has(host) && !isPrivateIpv4(host) && !extraAllowed.has(host)) {
    throw new Error(`Host '${host}' in ${primaryName} is not in the internal allowlist`);
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

function getDedupPaths() {
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
  const dir =
    String(process.env.PI_FN_DEDUP_DIR || '').trim() ||
    path.join(os.tmpdir(), `pi-fn-state-${uid}`, '.dedup');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return {
    dir,
    dedupFile: path.join(dir, 'dedup.json'),
    lockFile: path.join(dir, 'dedup.lock'),
  };
}

function sleepSync(ms) {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}

function withDedupLock(lockFile, fn) {
  const maxAttempts = 40;
  const staleMs = 10_000;
  let fd = null;
  for (let i = 0; i < maxAttempts; i++) {
    try {
      fd = fs.openSync(lockFile, 'wx', 0o600);
      fs.writeFileSync(fd, `${process.pid}\n`, 'utf8');
      break;
    } catch (err) {
      if (err && err.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockFile);
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.unlinkSync(lockFile);
          continue;
        }
      } catch {
        // lock released concurrently
      }
      sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
      try { fs.unlinkSync(lockFile); } catch {}
    }
  }
}

function checkAndMarkDedup(key, ttlMs = 1800_000) {
  const { dir, dedupFile, lockFile } = getDedupPaths();
  return withDedupLock(lockFile, () => {
    const now = Date.now();
    let map = {};
    try {
      map = JSON.parse(fs.readFileSync(dedupFile, 'utf8')) || {};
    } catch {
      map = {};
    }
    for (const [k, exp] of Object.entries(map)) {
      if (!Number.isFinite(exp) || exp <= now) delete map[k];
    }
    if (map[key] && map[key] > now) return true; // already dispatched within TTL
    map[key] = now + ttlMs;
    const tmpFile = path.join(dir, `dedup.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(tmpFile, JSON.stringify(map), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpFile, dedupFile);
    } catch {
      try { fs.unlinkSync(tmpFile); } catch {}
    }
    return false;
  });
}

function encodeRoom(room) {
  return String(room || 'atlas-main')
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/');
}

function buildCiFixPrompt({ repo, pr, ciSummary, logTail, room, nodeId }) {
  const lines = [
    `[Automated CI Failure Trigger] Repository: ${repo}`,
    `PR #${pr.number}: ${pr.title || '(untitled)'} (branch: ${pr.headRefName || pr.head || 'unknown'})`,
    `CI Status: ${ciSummary}`,
    '',
    'Recent CI Failure Log Tail:',
    '```',
    String(logTail || '(no log tail returned)').slice(-3000),
    '```',
    '',
    'Instructions:',
    '1. Diagnose the CI failure, fix the root cause, and run local tests to verify.',
    `2. If Atlas MCP is enabled, update node '${nodeId}' in room '${room}' with a concise fix summary.`,
    '3. When all checks pass, output CI_FIX_DONE.',
  ];
  return lines.join('\n');
}

module.exports = {
  main: async (input = {}) => {
    const repo = String(input.repo || '').trim();
    const room = String(input.room || 'atlas-main').trim();
    const nodeId = String(input.nodeId || '').trim();

    if (!repo || !nodeId) {
      return { ok: false, error: 'Missing required `repo` (e.g. owner/repo) or `nodeId`' };
    }

    let gitBase;
    let piBase;
    try {
      gitBase = resolveTrustedServiceUrl(
        ['PI_FN_GITGW_URL'],
        'http://git-gateway:8000'
      );
      piBase = resolveTrustedServiceUrl(
        ['PI_FN_SELF_URL'],
        'http://127.0.0.1:4000'
      );
    } catch (err) {
      return { ok: false, error: err.message };
    }

    const stopCondition =
      input.stopCondition && typeof input.stopCondition === 'object'
        ? { autoApproveUi: true, ...input.stopCondition }
        : { maxTurns: 12, stopRegex: 'CI_FIX_DONE', maxDurationMs: 600_000, autoApproveUi: true };

    if (input.dryRun === true) {
      const samplePrompt = buildCiFixPrompt({
        repo,
        pr: { number: 42, title: 'Fix build', headRefName: 'agent/fix' },
        ciSummary: 'failure',
        logTail: 'FAIL tests/app.test.ts',
        room,
        nodeId,
      });
      return {
        ok: true,
        dryRun: true,
        repo,
        targetUrl: `${piBase}/pi/admin/${encodeRoom(room)}/${encodeURIComponent(nodeId)}/prompt`,
        stopCondition,
        promptPreview: samplePrompt.slice(0, 120),
      };
    }

    const triggerKey = String(
      process.env.PI_FN_TRIGGER_KEY || ''
    ).trim();
    if (!triggerKey) {
      return { ok: false, error: 'PI_FN_TRIGGER_KEY is not configured in function environment' };
    }

    // 1. Fetch open PRs from git-gateway
    const prsResp = await fetch(`${gitBase}/${repo}/prs`);
    if (!prsResp.ok) {
      return { ok: false, error: `git-gateway GET /${repo}/prs returned HTTP ${prsResp.status}` };
    }
    const prsData = await prsResp.json();
    const prs = Array.isArray(prsData) ? prsData : Array.isArray(prsData.prs) ? prsData.prs : [];

    const filteredPrs = input.prNumber
      ? prs.filter((p) => Number(p.number) === Number(input.prNumber))
      : prs;

    const dispatched = [];
    for (const pr of filteredPrs.slice(0, 5)) {
      const ciResp = await fetch(`${gitBase}/${repo}/prs/${pr.number}/ci`);
      if (!ciResp.ok) continue;
      const ci = await ciResp.json().catch(() => null);
      const stateStr = String(ci?.state || ci?.conclusion || ci?.status || '').toLowerCase();
      const hasFailure =
        stateStr.includes('fail') ||
        stateStr.includes('error') ||
        (Array.isArray(ci?.checks) &&
          ci.checks.some((c) => String(c.conclusion || c.state || '').toLowerCase().includes('fail')));

      if (!hasFailure) continue;
      const dedupKey = `ci:${repo}#${pr.number}#${pr.headRefOid || pr.headSha || pr.updatedAt || 'latest'}`;
      if (input.force !== true && checkAndMarkDedup(dedupKey, Number(input.dedupTtlMs) || 1800_000)) continue;

      let logTail = '';
      try {
        const logResp = await fetch(`${gitBase}/${repo}/prs/${pr.number}/logs?tail=60`);
        if (logResp.ok) logTail = await logResp.text();
      } catch {
        // ignore log fetch failure
      }

      const message = buildCiFixPrompt({
        repo,
        pr,
        ciSummary: stateStr || 'failed',
        logTail,
        room,
        nodeId,
      });

      const targetUrl = `${piBase}/pi/admin/${encodeRoom(room)}/${encodeURIComponent(nodeId)}/prompt`;
      const dispResp = await fetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Pi-Admin-Key': triggerKey,
        },
        body: JSON.stringify({ message, stopCondition }),
      });
      const dispData = await dispResp.json().catch(() => ({ ok: false }));
      dispatched.push({
        prNumber: pr.number,
        dispatchedOk: dispResp.ok && Boolean(dispData.ok),
        status: dispResp.status,
      });
      // Dispatch at most 1 failing PR per node per poll cycle to avoid prompt flood
      break;
    }

    return {
      ok: true,
      repo,
      checkedPrs: filteredPrs.length,
      dispatchedCount: dispatched.length,
      dispatched,
    };
  },

  testCases: [
    {
      input: { dryRun: true, repo: 'Hana-ame/atlas-workshop', room: 'atlas-main', nodeId: 'pi-ci-1' },
      expected: {
        ok: true,
        dryRun: true,
        repo: 'Hana-ame/atlas-workshop',
        targetUrl: 'http://127.0.0.1:4000/pi/admin/atlas-main/pi-ci-1/prompt',
        stopCondition: { maxTurns: 12, stopRegex: 'CI_FIX_DONE', maxDurationMs: 600000, autoApproveUi: true },
        promptPreview:
          '[Automated CI Failure Trigger] Repository: Hana-ame/atlas-workshop\nPR #42: Fix build (branch: agent/fix)\nCI Status: fail',
      },
    },
  ],
};
