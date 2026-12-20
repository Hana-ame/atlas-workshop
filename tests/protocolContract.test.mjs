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
const S3_ROOT = resolveSiblingRepo('S3PROXY_DIR', 's3proxy');
const GITGW_ROOT = resolveSiblingRepo('GIT_GATEWAY_DIR', 'git-gateway');

function readText(root, rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

test('golden SSE & MCP fixture is internally well-formed', () => {
  assert.deepEqual(GOLDEN.sse.eventNames, ['pi_event', 'done', 'session_exit']);
  assert.equal(GOLDEN.mcp.jsonrpc, '2.0');
  assert.equal(GOLDEN.mcp.protocolVersion, '2024-11-05');
  assert.equal(GOLDEN.mcp.tools.length, 6);

  for (const frame of GOLDEN.sse.piEventPayloads) {
    assert.equal(typeof frame.type, 'string');
    const wire = `event: pi_event\ndata: ${JSON.stringify(frame)}\n\n`;
    const parsed = JSON.parse(wire.split('data: ')[1].trim());
    assert.deepEqual(parsed, frame);
  }
});

test('atlas-hybrid-canvas upstreamProxy exposes /pi, /fn, /<owner>, and /<bucket> routes', (t) => {
  if (!CANVAS_ROOT) {
    t.skip('Sibling atlas-hybrid-canvas repo not present');
    return;
  }
  const proxyTs = readText(CANVAS_ROOT, 'server/upstreamProxy.ts');
  assert.match(proxyTs, /prefix:\s*'\/pi'/, 'upstreamProxy.ts must proxy /pi');
  assert.match(proxyTs, /prefix:\s*'\/fn'/, 'upstreamProxy.ts must proxy /fn');
  assert.match(proxyTs, /prefix:\s*`\/\$\{gitOwner\}`/, 'upstreamProxy.ts must proxy /<owner>');
  assert.match(proxyTs, /prefix:\s*`\/\$\{s3Bucket\}`/, 'upstreamProxy.ts must proxy /<bucket>');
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
  // v137 起 PiAgentBlock 拆成卡片 + helpers + 配置面板；SSE 帧解析（message_update 等）
  // 落在 piAgentHelpers.ts，断言要对两份源码的并集成立，否则拆文件就等于“协议忘了实现”。
  const blockTsx = [
    readText(CANVAS_ROOT, 'src/canvas/blocks/integrations/PiAgentBlock.tsx'),
    readText(CANVAS_ROOT, 'src/canvas/blocks/integrations/piAgentHelpers.ts'),
  ].join('\n');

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

test('atlas-hybrid-canvas <-> s3proxy SigV4 & storage endpoint contract agrees', (t) => {
  if (!CANVAS_ROOT || !S3_ROOT) {
    t.skip('Sibling atlas-hybrid-canvas or s3proxy repo not present');
    return;
  }
  const s3ClientTs = readText(CANVAS_ROOT, 'server/storage/s3StorageClient.ts');
  const storageRoutesTs = readText(CANVAS_ROOT, 'server/routes/storageRoutes.ts');
  const sigv4Go = readText(S3_ROOT, 'internal/gate/sigv4.go');

  assert.ok(s3ClientTs.includes(GOLDEN.canvasToS3Proxy.sigv4Algorithm), 's3StorageClient.ts must sign AWS4-HMAC-SHA256');
  assert.ok(sigv4Go.includes(GOLDEN.canvasToS3Proxy.sigv4Algorithm), 's3proxy sigv4.go must verify AWS4-HMAC-SHA256');
  for (const hdr of GOLDEN.canvasToS3Proxy.requiredHeaders) {
    assert.ok(sigv4Go.includes(hdr), `s3proxy sigv4.go must parse ${hdr}`);
  }
  for (const ep of GOLDEN.canvasToS3Proxy.canvasStorageEndpoints) {
    assert.ok(storageRoutesTs.includes(ep), `storageRoutes.ts must expose ${ep}`);
  }
});

test('git-gateway <-> canvas upstreamProxy patch submission & X-Patch-Key contract agrees', (t) => {
  if (CANVAS_ROOT) {
    const proxyTs = readText(CANVAS_ROOT, 'server/upstreamProxy.ts');
    assert.ok(proxyTs.includes('ATLAS_GITGW_UPSTREAM'), 'upstreamProxy.ts must wire ATLAS_GITGW_UPSTREAM');
    assert.ok(proxyTs.includes('startsWith(`${route.prefix}/`)'), 'upstreamProxy.ts must forward owner subpaths including /patches');
  }
  if (!GITGW_ROOT) {
    t.skip('Sibling git-gateway repo not present');
    return;
  }
  const appJs = readText(GITGW_ROOT, 'src/app.js');
  const patchAuthJs = readText(GITGW_ROOT, 'src/gate/patchAuth.js');

  assert.ok(appJs.includes(`suffix === '${GOLDEN.agentToGitGateway.patchSuffix}'`), 'git-gateway app.js must handle patches suffix');
  assert.ok(patchAuthJs.toLowerCase().includes('x-patch-key'), 'git-gateway patchAuth.js must accept X-Patch-Key');
  assert.ok(patchAuthJs.toLowerCase().includes('authorization'), 'git-gateway patchAuth.js must accept Authorization Bearer');
});
