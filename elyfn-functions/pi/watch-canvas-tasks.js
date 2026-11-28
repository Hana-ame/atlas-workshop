const crypto = require('node:crypto');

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
 * @file elyfn-functions/pi/watch-canvas-tasks.js
 * @description Event-driven Canvas task-checkbox trigger (`POST /pi/watch-canvas-tasks?async=1`).
 *
 * Scans an Atlas room blueprint for Markdown task lines matching a trigger prefix
 * (default: checked `- [x] @pi:` or unchecked `- [ ] @pi:`), and dispatches matched tasks
 * to a target `PiAgentBlock` node in `pi-runner` with autonomous `stopCondition` and MCP writeback hint.
 *
 * Env (via elyfn ELYFN_FN_* whitelist):
 * - ELYFN_FN_ATLAS_URL     (default: http://127.0.0.1:8080)
 * - ELYFN_FN_PI_RUNNER_URL (default: http://127.0.0.1:4000)
 * - ELYFN_FN_PI_ADMIN_KEY  (required for live dispatch)
 */

function encodeRoom(room) {
  return String(room || 'atlas-main')
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/');
}

function extractMatchingTasks(bodyText, triggerState = 'checked', prefix = '@pi:') {
  const lines = String(bodyText || '').split(/\r?\n/);
  const wantChecked = triggerState !== 'unchecked';
  const re = wantChecked ? /^\s*-\s*\[[xX]\]\s*(.+)$/ : /^\s*-\s*\[\s\]\s*(.+)$/;
  const matched = [];
  for (const line of lines) {
    const m = line.match(re);
    if (!m) continue;
    const text = m[1].trim();
    if (!prefix || text.startsWith(prefix)) {
      matched.push(prefix ? text.slice(prefix.length).trim() : text);
    }
  }
  return matched.filter(Boolean);
}

module.exports = {
  main: async (input = {}) => {
    const room = String(input.room || 'atlas-main').trim();
    const targetNodeId = String(input.targetNodeId || input.nodeId || '').trim();
    const sourceNodeId = String(input.sourceNodeId || '').trim();
    const triggerState = String(input.triggerState || 'checked').trim().toLowerCase();
    const prefix = input.prefix !== undefined ? String(input.prefix) : '@pi:';

    if (!targetNodeId) {
      return { ok: false, error: 'Missing required `targetNodeId` (PiAgentBlock nodeId)' };
    }

    const atlasBase = String(input.atlasUrl || process.env.ELYFN_FN_ATLAS_URL || 'http://127.0.0.1:8080')
      .trim()
      .replace(/\/+$/, '');
    const piBase = String(input.piRunnerUrl || process.env.ELYFN_FN_PI_RUNNER_URL || 'http://127.0.0.1:4000')
      .trim()
      .replace(/\/+$/, '');

    const stopCondition =
      input.stopCondition && typeof input.stopCondition === 'object'
        ? { autoApproveUi: true, ...input.stopCondition }
        : { maxTurns: 10, stopRegex: 'TASK_DONE', maxDurationMs: 420_000, autoApproveUi: true };

    if (input.dryRun === true) {
      const sampleTasks = extractMatchingTasks(
        input.sampleBody || '- [x] @pi: run unit tests\n- [ ] @pi: skip me',
        triggerState,
        prefix
      );
      return {
        ok: true,
        dryRun: true,
        room,
        targetUrl: `${piBase}/pi/admin/${encodeRoom(room)}/${encodeURIComponent(targetNodeId)}/prompt`,
        matchedTasks: sampleTasks,
      };
    }

    const adminKey = String(process.env.ELYFN_FN_PI_ADMIN_KEY || '').trim();
    if (!adminKey) {
      return { ok: false, error: 'ELYFN_FN_PI_ADMIN_KEY is not configured in elyfn environment' };
    }

    const bpResp = await fetch(`${atlasBase}/api/rooms/${encodeRoom(room)}/blueprint`);
    if (!bpResp.ok) {
      return { ok: false, error: `Atlas blueprint fetch failed with HTTP ${bpResp.status}` };
    }
    const bpJson = await bpResp.json();
    const nodes = bpJson?.blueprint?.nodes || bpJson?.nodes || {};

    const candidateNodes = sourceNodeId
      ? nodes[sourceNodeId]
        ? [nodes[sourceNodeId]]
        : []
      : Object.values(nodes);

    const tasks = [];
    for (const node of candidateNodes) {
      if (!node || typeof node !== 'object') continue;
      const found = extractMatchingTasks(node.body || '', triggerState, prefix);
      for (const taskText of found) {
        tasks.push({ fromNodeId: node.id, fromTitle: node.title || node.id, taskText });
      }
    }

    if (tasks.length === 0) {
      return { ok: true, room, matchedCount: 0, dispatched: false };
    }

    const taskSig = crypto.createHash('sha256').update(JSON.stringify(tasks)).digest('hex').slice(0, 16);
    const dedupKey = `tasks:${room}:${targetNodeId}:${taskSig}`;
    if (input.force !== true && checkAndMarkDedup(dedupKey, Number(input.dedupTtlMs) || 1800_000)) {
      return { ok: true, room, matchedCount: tasks.length, skippedDuplicate: true, dispatched: false };
    }

    const promptLines = [
      `[Automated Atlas Canvas Task Trigger] Room: ${room}`,
      'Matched Canvas tasks:',
      ...tasks.map((t, i) => `${i + 1}. (${t.fromTitle}) ${t.taskText}`),
      '',
      `When finished, if Atlas MCP is enabled, update node '${targetNodeId}' in room '${room}' with the summary and output TASK_DONE.`,
    ];

    const targetUrl = `${piBase}/pi/admin/${encodeRoom(room)}/${encodeURIComponent(targetNodeId)}/prompt`;
    const dispResp = await fetch(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Pi-Admin-Key': adminKey,
      },
      body: JSON.stringify({ message: promptLines.join('\n'), stopCondition }),
    });
    const dispData = await dispResp.json().catch(() => ({ ok: false }));

    return {
      ok: dispResp.ok && Boolean(dispData.ok),
      room,
      matchedCount: tasks.length,
      tasks,
      dispatched: dispResp.ok && Boolean(dispData.ok),
      status: dispResp.status,
    };
  },

  testCases: [
    {
      input: {
        dryRun: true,
        room: 'atlas-main',
        targetNodeId: 'pi-worker-1',
        sampleBody: '- [x] @pi: run unit tests\n- [ ] @pi: skip me',
      },
      expected: {
        ok: true,
        dryRun: true,
        room: 'atlas-main',
        targetUrl: 'http://127.0.0.1:4000/pi/admin/atlas-main/pi-worker-1/prompt',
        matchedTasks: ['run unit tests'],
      },
    },
  ],
};
