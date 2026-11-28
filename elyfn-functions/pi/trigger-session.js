/**
 * @file elyfn-functions/pi/trigger-session.js
 * @description elyfn function (`PUT /pi/trigger-session.js`, `POST /pi/trigger-session?async=1`)
 * Dispatches an unattended prompt (with stopCondition) from elyfn/webhook/CI into a `pi-runner` session.
 *
 * Env (via elyfn ELYFN_FN_* whitelist):
 * - ELYFN_FN_PI_RUNNER_URL (default: http://127.0.0.1:4000)
 * - ELYFN_FN_PI_ADMIN_KEY  (required when mode === 'admin')
 */

function encodeRoom(room) {
  return String(room || 'atlas-main')
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/');
}

module.exports = {
  main: async (input = {}) => {
    const baseUrl = String(
      input.baseUrl || process.env.ELYFN_FN_PI_RUNNER_URL || 'http://127.0.0.1:4000'
    )
      .trim()
      .replace(/\/+$/, '');
    const mode = String(input.mode || 'admin').trim().toLowerCase() === 'public' ? 'public' : 'admin';
    const room = encodeRoom(input.room || 'atlas-main');
    const nodeId = encodeURIComponent(String(input.nodeId || '').trim());

    if (!nodeId) {
      return { ok: false, error: 'Missing required `nodeId`' };
    }

    const targetUrl =
      mode === 'public'
        ? `${baseUrl}/pi/public/${room}/${nodeId}/run`
        : `${baseUrl}/pi/admin/${room}/${nodeId}/prompt`;

    if (input.dryRun === true) {
      return { ok: true, dryRun: true, mode, targetUrl };
    }

    const headers = { 'Content-Type': 'application/json' };
    let body;

    if (mode === 'public') {
      body = { inputs: input.inputs && typeof input.inputs === 'object' ? input.inputs : { prompt: String(input.message || '') } };
    } else {
      const adminKey = String(process.env.ELYFN_FN_PI_ADMIN_KEY || '').trim();
      if (!adminKey) {
        return { ok: false, error: 'ELYFN_FN_PI_ADMIN_KEY is not configured in elyfn environment' };
      }
      const message = String(input.message || '').trim();
      if (!message) {
        return { ok: false, error: 'Missing required non-empty `message`' };
      }
      headers['X-Pi-Admin-Key'] = adminKey;
      body = {
        message,
        stopCondition:
          input.stopCondition && typeof input.stopCondition === 'object'
            ? input.stopCondition
            : { autoApproveUi: true },
      };
      if (typeof input.provider === 'string' && input.provider.trim()) body.provider = input.provider.trim();
      if (typeof input.model === 'string' && input.model.trim()) body.model = input.model.trim();
    }

    const resp = await fetch(targetUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    const data = await resp.json().catch(() => ({ ok: false, error: `HTTP ${resp.status}` }));
    return {
      ok: resp.ok && Boolean(data.ok),
      status: resp.status,
      targetUrl,
      data,
    };
  },

  testCases: [
    {
      input: { dryRun: true, mode: 'admin', room: 'atlas-main', nodeId: 'agent-1', message: 'ping' },
      expected: {
        ok: true,
        dryRun: true,
        mode: 'admin',
        targetUrl: 'http://127.0.0.1:4000/pi/admin/atlas-main/agent-1/prompt',
      },
    },
    {
      input: { dryRun: true, mode: 'public', room: 'team/dev', nodeId: 'bot-1' },
      expected: {
        ok: true,
        dryRun: true,
        mode: 'public',
        targetUrl: 'http://127.0.0.1:4000/pi/public/team/dev/bot-1/run',
      },
    },
  ],
};
