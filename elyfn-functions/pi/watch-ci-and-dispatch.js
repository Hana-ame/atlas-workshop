
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const DEDUP_FILE = path.join(os.tmpdir(), 'elyfn-pi-dedup.json');
function checkAndMarkDedup(key, ttlMs = 1800_000) {
  const now = Date.now();
  let map = {};
  try { map = JSON.parse(fs.readFileSync(DEDUP_FILE, 'utf8')) || {}; } catch {}
  for (const [k, exp] of Object.entries(map)) {
    if (!Number.isFinite(exp) || exp <= now) delete map[k];
  }
  if (map[key] && map[key] > now) return true; // already dispatched within TTL
  map[key] = now + ttlMs;
  try { fs.writeFileSync(DEDUP_FILE, JSON.stringify(map), 'utf8'); } catch {}
  return false;
}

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
 * Env (via elyfn ELYFN_FN_* whitelist):
 * - ELYFN_FN_GIT_GATEWAY_URL (default: http://127.0.0.1:8080)
 * - ELYFN_FN_PI_RUNNER_URL   (default: http://127.0.0.1:4000)
 * - ELYFN_FN_PI_ADMIN_KEY    (required for live dispatch)
 */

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

    const gitBase = String(
      input.gitGatewayUrl || process.env.ELYFN_FN_GIT_GATEWAY_URL || 'http://127.0.0.1:8080'
    )
      .trim()
      .replace(/\/+$/, '');
    const piBase = String(
      input.piRunnerUrl || process.env.ELYFN_FN_PI_RUNNER_URL || 'http://127.0.0.1:4000'
    )
      .trim()
      .replace(/\/+$/, '');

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

    const adminKey = String(process.env.ELYFN_FN_PI_ADMIN_KEY || '').trim();
    if (!adminKey) {
      return { ok: false, error: 'ELYFN_FN_PI_ADMIN_KEY is not configured in elyfn environment' };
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
          'X-Pi-Admin-Key': adminKey,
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
