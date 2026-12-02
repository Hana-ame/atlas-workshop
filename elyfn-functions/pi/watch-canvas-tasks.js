/**
 * @file elyfn-functions/pi/watch-canvas-tasks.js
 * @description Event-driven Canvas task-checkbox trigger (`POST /pi/watch-canvas-tasks?async=1`).
 *
 * Scans an Atlas room blueprint for Markdown task lines matching a trigger prefix
 * (default: checked `- [x] @pi:` or unchecked `- [ ] @pi:`), and dispatches matched tasks
 * to a target `PiAgentBlock` node in `pi-runner` with autonomous `stopCondition` and MCP writeback hint.
 *
 * Env (via PI_FN_* whitelist):
 * - PI_FN_ATLAS_URL     (default: http://atlas:8787)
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

    let atlasBase;
    let piBase;
    try {
      atlasBase = resolveTrustedServiceUrl(['PI_FN_ATLAS_URL'], 'http://atlas:8787');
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

    const triggerKey = String(
      process.env.PI_FN_TRIGGER_KEY || ''
    ).trim();
    if (!triggerKey) {
      return { ok: false, error: 'PI_FN_TRIGGER_KEY is not configured in function environment' };
    }

    const bpHeaders = {};
    const agentApiKey = String(
      process.env.PI_ATLAS_AGENT_API_KEY || ''
    ).trim();
    if (agentApiKey) {
      bpHeaders['X-Agent-Api-Key'] = agentApiKey;
    }

    const bpResp = await fetch(`${atlasBase}/api/rooms/${encodeRoom(room)}/blueprint`, {
      headers: bpHeaders,
    });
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
        'X-Pi-Admin-Key': triggerKey,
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
