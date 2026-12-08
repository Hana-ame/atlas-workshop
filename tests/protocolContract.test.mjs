import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKSHOP_ROOT = path.resolve(__dirname, '..');
const PARENT_DIR = path.dirname(WORKSHOP_ROOT);

const GOLDEN = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures/atlas-pi-protocol-golden.json'), 'utf8')
);

function resolveSiblingRepo(envVar, dirName) {
  if (process.env[envVar] && fs.existsSync(process.env[envVar])) {
    return path.resolve(process.env[envVar]);
  }
  const direct = path.join(PARENT_DIR, dirName);
  if (fs.existsSync(direct)) return direct;
  return null;
}

const CANVAS_ROOT = resolveSiblingRepo('ATLAS_CANVAS_DIR', 'atlas-hybrid-canvas');
const PI_ROOT = resolveSiblingRepo('PI_RUNNER_DIR', 'pi-runner');

function readText(root, rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

test('golden SSE & MCP fixture is internally well-formed', () => {
  assert.deepEqual(GOLDEN.sse.eventNames, ['pi_event', 'done', 'session_exit']);
  assert.equal(GOLDEN.mcp.jsonrpc, '2.0');
  assert.equal(GOLDEN.mcp.protocolVersion, '2024-11-05');
  assert.equal(GOLDEN.mcp.tools.length, 4);

  for (const frame of GOLDEN.sse.piEventPayloads) {
    assert.equal(typeof frame.type, 'string');
    const wire = `event: pi_event\ndata: ${JSON.stringify(frame)}\n\n`;
    const parsed = JSON.parse(wire.split('data: ')[1].trim());
    assert.deepEqual(parsed, frame);
  }
});

test('atlas-workshop nginx.conf exposes /pi/ and /api/ proxy prefixes', () => {
  const nginx = readText(WORKSHOP_ROOT, 'config/nginx.conf');
  assert.match(nginx, /location\s+\^~\s+\/pi\//, 'nginx.conf must proxy /pi/');
  assert.match(nginx, /location\s+\^~\s+\/api\//, 'nginx.conf must proxy /api/');
});

test('pi-runner producer conforms to golden SSE events, streamUrl, and MCP toggle contract', (t) => {
  if (!PI_ROOT) {
    t.skip('Sibling pi-runner repo not present');
    return;
  }
  const serverJs = readText(PI_ROOT, 'src/server.js');
  const adminRoutesJs = readText(PI_ROOT, 'src/adminRoutes.js');
  const gateAuthJs = readText(PI_ROOT, 'src/gate/auth.js');

  // SSE event names emitted by pi-runner
  assert.match(serverJs, /'session_exit'/, 'pi-runner must emit session_exit SSE event');
  assert.match(serverJs, /'done'/, 'pi-runner must emit done SSE event');
  assert.match(serverJs, /pi_event/, 'pi-runner must emit pi_event SSE event');

  // Public run streamUrl contract
  assert.match(serverJs, /\/pi\/runs\/\$\{runId\}\/stream/, 'pi-runner must return /pi/runs/:runId/stream');

  // Admin MCP toggle contract
  const combinedAdmin = serverJs + '\n' + adminRoutesJs;
  assert.match(combinedAdmin, /atlasMcpInjected/, 'pi-runner must return atlasMcpInjected boolean');
  assert.match(adminRoutesJs, /\|mcp\|/, 'pi-runner admin route regex must include mcp action');
  assert.match(adminRoutesJs, /action === 'mcp'/, 'pi-runner must handle admin mcp toggle action');

  // Auth header contract
  assert.match(
    (gateAuthJs + '\n' + serverJs + '\n' + adminRoutesJs).toLowerCase(),
    /x-pi-admin-key/,
    'pi-runner must accept X-Pi-Admin-Key header'
  );
});

test('atlas-hybrid-canvas consumer conforms to golden SSE events and payload types', (t) => {
  if (!CANVAS_ROOT) {
    t.skip('Sibling atlas-hybrid-canvas repo not present');
    return;
  }
  const blockTsx = readText(CANVAS_ROOT, 'src/canvas/PiAgentBlock.tsx');

  for (const eventName of GOLDEN.sse.eventNames) {
    assert.ok(
      blockTsx.includes(`'${eventName}'`),
      `PiAgentBlock.tsx must handle golden SSE event: ${eventName}`
    );
  }

  for (const payload of GOLDEN.sse.piEventPayloads) {
    assert.ok(
      blockTsx.includes(`'${payload.type}'`),
      `PiAgentBlock.tsx must handle golden pi_event payload type: ${payload.type}`
    );
  }

  assert.ok(blockTsx.includes("'text_delta'"), 'PiAgentBlock.tsx must extract text_delta');
  assert.ok(blockTsx.includes('/pi/public/'), 'PiAgentBlock.tsx must call /pi/public/:room/:nodeId/run');
  assert.ok(blockTsx.includes('/pi/runs/'), 'PiAgentBlock.tsx must subscribe to /pi/runs/:runId/stream');
  assert.ok(blockTsx.includes('/pi/admin/'), 'PiAgentBlock.tsx must call /pi/admin/:room/:nodeId/mcp');
  assert.ok(blockTsx.includes(GOLDEN.authHeaders.piAdminKey), 'PiAgentBlock.tsx must send X-Pi-Admin-Key');
  assert.ok(blockTsx.includes('atlasMcpInjected'), 'PiAgentBlock.tsx must read atlasMcpInjected');
});

test('atlas-hybrid-canvas MCP server & agentRoutes conform to golden MCP JSON-RPC tool contract', (t) => {
  if (!CANVAS_ROOT) {
    t.skip('Sibling atlas-hybrid-canvas repo not present');
    return;
  }
  const mcpServerTs = readText(CANVAS_ROOT, 'server/mcpServer.ts');
  const agentRoutesTs = readText(CANVAS_ROOT, 'server/routes/agentRoutes.ts');

  assert.ok(
    mcpServerTs.includes(`'${GOLDEN.mcp.protocolVersion}'`),
    `mcpServer.ts must declare MCP protocol version ${GOLDEN.mcp.protocolVersion}`
  );
  assert.ok(mcpServerTs.includes(`'${GOLDEN.mcp.jsonrpc}'`), 'mcpServer.ts must use JSON-RPC 2.0');

  for (const toolName of GOLDEN.mcp.tools) {
    assert.ok(
      mcpServerTs.includes(`'${toolName}'`),
      `mcpServer.ts must expose golden MCP tool: ${toolName}`
    );
  }

  for (const envVar of GOLDEN.mcp.envVars) {
    assert.ok(mcpServerTs.includes(envVar), `mcpServer.ts must reference env var: ${envVar}`);
  }

  assert.ok(
    agentRoutesTs.includes(GOLDEN.authHeaders.atlasAgentApiKey),
    'agentRoutes.ts must advertise X-Agent-Api-Key authHeader'
  );
});
