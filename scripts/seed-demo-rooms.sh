#!/usr/bin/env bash
# scripts/seed-demo-rooms.sh — Optional helper to publish demo rooms (`architecture`, `rooms`)
# to a running Atlas Hybrid Canvas instance without touching `atlas-main` or other rooms.
#
# Usage:
#   ./scripts/seed-demo-rooms.sh [base_url] [--force]
#   ATLAS_BASE_URL=http://127.0.0.1:8787 ./scripts/seed-demo-rooms.sh
#
# By default, already-persisted rooms are skipped (idempotent). Pass --force to overwrite.
set -euo pipefail

BASE_URL="${ATLAS_BASE_URL:-http://127.0.0.1:8787}"
FORCE=0

for arg in "$@"; do
  case "${arg}" in
    --force) FORCE=1 ;;
    http://*|https://*) BASE_URL="${arg%/}" ;;
    *) echo "Usage: $0 [http://127.0.0.1:8787] [--force]" >&2; exit 2 ;;
  esac
done

BASE_URL="${BASE_URL%/}"
SAVE_KEY="${ATLAS_SAVE_KEY:-}"

SEED_BASE_URL="${BASE_URL}" SEED_FORCE="${FORCE}" SEED_SAVE_KEY="${SAVE_KEY}" node - <<'EOF'
const baseUrl = process.env.SEED_BASE_URL;
const force = process.env.SEED_FORCE === '1';
const saveKey = process.env.SEED_SAVE_KEY || '';

const headers = { 'Content-Type': 'application/json' };
if (saveKey) headers['X-Blueprint-Save-Key'] = saveKey;

const roomsListScript = `async function pullRooms() {
  try {
    const res = await fetch('/api/rooms');
    const data = await res.json();
    if (res.ok && data && data.ok !== false) {
      const list = Array.from(new Set(['atlas-main', ...(Array.isArray(data.persisted) ? data.persisted : [])]));
      vars.rooms = list;
      vars.activeRooms = Number((data.active && data.active.rooms) || 0);
      vars.activeMembers = Number((data.active && data.active.members) || 0);
      vars.updatedAt = new Date().toLocaleTimeString();
      vars.err = '';
    } else {
      vars.err = (data && data.error) || ('HTTP ' + res.status);
    }
  } catch (e) {
    vars.err = String(e && e.message ? e.message : e);
  }
  vars.loaded = true;
}

function renderList() {
  const rooms = Array.isArray(vars.rooms) && vars.rooms.length ? vars.rooms : ['atlas-main'];
  const items = [
    [
      { type: 'text', text: '共 ' + rooms.length + ' 房 · 在线 ' + (vars.activeRooms || 0) + ' 房 / ' + (vars.activeMembers || 0) + ' 人' + (vars.updatedAt ? (' · ' + vars.updatedAt) : ''), fontSize: 11.5, color: '#94A3B8', mono: true },
      { type: 'button', id: 'refresh', label: '刷新', width: 58, variant: 'secondary' }
    ]
  ];
  if (vars.err) {
    items.push({ type: 'text', text: '拉取失败：' + vars.err, fontSize: 11, color: '#F87171', mono: true });
  }
  rooms.forEach((r, idx) => {
    const btnId = 'open_' + idx;
    const isDefault = r === 'atlas-main';
    items.push([
      { type: 'text', text: isDefault ? (r + ' (默认)') : r, fontSize: 12, color: '#E2E8F0', mono: true, box: true },
      { type: 'button', id: btnId, label: '打开', width: 60, variant: isDefault ? 'primary' : 'secondary' }
    ]);
    on(btnId, () => {
      if (typeof window !== 'undefined') {
        window.location.href = isDefault ? '/' : ('/room/' + encodeURIComponent(r));
      }
    });
  });
  vars.contents = items;
}

if (!vars.loaded) {
  await pullRooms();
}
renderList();

on('refresh', async () => {
  await pullRooms();
  renderList();
});`;

const cardScript = (room, desc) => `vars.contents = [
  { type: 'text', text: ${JSON.stringify(desc)}, fontSize: 12, color: '#CBD5E1' },
  { type: 'text', text: ${JSON.stringify(room === 'atlas-main' ? '/' : '/room/' + room)}, fontSize: 11, color: '#38BDF8', mono: true, box: true },
  [{ type: 'button', id: 'go', label: '进入此房间', variant: 'primary' }]
];
on('go', () => {
  if (typeof window !== 'undefined') {
    window.location.href = ${JSON.stringify(room === 'atlas-main' ? '/' : '/room/' + encodeURIComponent(room))};
  }
});`;

const architectureBlueprint = {
  version: 2,
  chunkSize: 512,
  annotations: {
    'ann-arch-title': {
      id: 'ann-arch-title',
      kind: 'text',
      x: 40,
      y: -70,
      width: 1050,
      height: 52,
      text: 'Atlas Hybrid Canvas 自身架构图（Room: architecture · 四进程零 Nginx 单入口）',
      fontSize: 20,
      weight: 'bold',
      color: '#0F172A',
      bgColor: '#DBEAFE',
      bgOpacity: 0.92,
      rev: 1,
      cid: 'seed-demo-rooms',
    },
    'ann-arch-fe': {
      id: 'ann-arch-fe',
      kind: 'text',
      x: 40,
      y: 440,
      width: 680,
      height: 44,
      text: '前端双层混合渲染 & 状态模型（Vite + React 19 + React Flow v12）',
      fontSize: 16,
      weight: 'bold',
      color: '#065F46',
      bgColor: '#D1FAE5',
      bgOpacity: 0.9,
      rev: 1,
      cid: 'seed-demo-rooms',
    },
  },
  nodes: {
    'arch-browser': {
      id: 'arch-browser',
      x: 40,
      y: 120,
      width: 240,
      height: 170,
      title: '浏览器 / MCP 客户端',
      body: '统一访问 :8787\n• /room/<path> 多房间\n• VITE_BACKEND_WS_URL=/ws\n• 无 Nginx 单入口',
      category: 'CLIENT',
      color: '#2563EB',
      locked: false,
      defaultVars: { entry: ':8787' },
      outputPorts: [{ id: 'out-1', label: 'HTTP / WS' }],
      rev: 1,
      cid: 'seed-demo-rooms',
    },
    'arch-canvas': {
      id: 'arch-canvas',
      x: 380,
      y: 80,
      width: 290,
      height: 240,
      title: 'Atlas Server (:8787)',
      body: 'server/server.ts\n• 托管 dist/ + SPA 回退\n• Express + WebSocket\n• authGate / requestId\n• 挂载 upstreamProxy.ts',
      category: 'ENTRY',
      color: '#0EA5E9',
      locked: false,
      defaultVars: { auth: 'no_auth' },
      inputPorts: [{ id: 'in-1', label: '请求入口' }],
      outputPorts: [
        { id: 'out-1', label: '反向代理' },
        { id: 'out-2', label: 'WS 协同' },
        { id: 'out-3', label: 'REST 存储' },
      ],
      rev: 1,
      cid: 'seed-demo-rooms',
    },
    'arch-proxy': {
      id: 'arch-proxy',
      x: 780,
      y: 10,
      width: 270,
      height: 175,
      title: 'upstreamProxy.ts',
      body: '零依赖反向代理\n• /pi, /fn → :4000\n• /<owner> → :8000\n• /<bucket> → :9000\n• 防遍历 400 / 超时 504',
      category: 'PROXY',
      color: '#7C3AED',
      locked: false,
      defaultVars: { timeoutMs: 60000 },
      inputPorts: [{ id: 'in-1', label: '子路径流量' }],
      outputPorts: [
        { id: 'out-1', label: '/pi /fn' },
        { id: 'out-2', label: '/<owner>' },
        { id: 'out-3', label: '/<bucket>' },
      ],
      rev: 1,
      cid: 'seed-demo-rooms',
    },
    'arch-ws': {
      id: 'arch-ws',
      x: 780,
      y: 225,
      width: 270,
      height: 145,
      title: 'RoomServer (WS CRDT)',
      body: 'server/roomServer.ts\n• /ws/<roomPath> 多房间隔离\n• 实时 CRDT 同步与广播',
      category: 'SYNC',
      color: '#059669',
      locked: false,
      defaultVars: { defaultRoom: 'atlas-main' },
      inputPorts: [{ id: 'in-1', label: 'WS 连接' }],
      outputPorts: [{ id: 'out-1', label: '写入持久化' }],
      rev: 1,
      cid: 'seed-demo-rooms',
    },
    'arch-store': {
      id: 'arch-store',
      x: 1150,
      y: 280,
      width: 280,
      height: 175,
      title: 'unifiedStore.ts',
      body: '统一事务存储层\n• 默认 wal-jsonl 引擎\n• atlas-wal.jsonl + snapshot\n• 可选 node:sqlite / native',
      category: 'STORE',
      color: '#D97706',
      locked: false,
      defaultVars: { driver: 'wal-jsonl' },
      inputPorts: [
        { id: 'in-1', label: '房间变更' },
        { id: 'in-2', label: 'REST 读写' },
      ],
      rev: 1,
      cid: 'seed-demo-rooms',
    },
    'arch-pi': {
      id: 'arch-pi',
      x: 1150,
      y: -150,
      width: 250,
      height: 120,
      title: 'pi-runner (:4000)',
      body: 'Agent 会话 / SSE 流\n自动设 x-accel-buffering: no',
      category: 'PI',
      color: '#DC2626',
      locked: false,
      defaultVars: { path: '/pi, /fn' },
      inputPorts: [{ id: 'in-1', label: '/pi /fn' }],
      rev: 1,
      cid: 'seed-demo-rooms',
    },
    'arch-git': {
      id: 'arch-git',
      x: 1150,
      y: 0,
      width: 250,
      height: 110,
      title: 'git-gateway (:8000)',
      body: '仓库 PR / TODO 看板\n路径 /<owner>',
      category: 'GIT',
      color: '#0D9488',
      locked: false,
      defaultVars: { path: '/<owner>' },
      inputPorts: [{ id: 'in-1', label: '/<owner>' }],
      rev: 1,
      cid: 'seed-demo-rooms',
    },
    'arch-s3': {
      id: 'arch-s3',
      x: 1150,
      y: 140,
      width: 250,
      height: 110,
      title: 's3proxy (:9000)',
      body: 'SigV4 对象存储\n保留原始 Host 头',
      category: 'S3',
      color: '#4F46E5',
      locked: false,
      defaultVars: { path: '/<bucket>' },
      inputPorts: [{ id: 'in-1', label: '/<bucket>' }],
      rev: 1,
      cid: 'seed-demo-rooms',
    },
    'arch-lod': {
      id: 'arch-lod',
      x: 40,
      y: 520,
      width: 300,
      height: 195,
      title: '混合渲染 & z-index 分层',
      body: '• micro/meso: React Flow DOM\n• macro (<32%): 512px 离屏瓦片\n• edges:1 < nodes:5 < labels:6\n• 控制点手柄浮层 zIndex:30',
      category: 'RENDER',
      color: '#2563EB',
      locked: false,
      defaultVars: { chunkSize: 512 },
      outputPorts: [{ id: 'out-1', label: '合并状态' }],
      rev: 1,
      cid: 'seed-demo-rooms',
    },
    'arch-layered': {
      id: 'arch-layered',
      x: 440,
      y: 520,
      width: 310,
      height: 195,
      title: '双层状态 & 多选大模板',
      body: '• BaseBlueprint (后端 room)\n• LocalOverlay (IndexedDB)\n• 框选 -> 复制/拖动/删除/大模板\n• 小地图 220×140 自适应短标题',
      category: 'STATE',
      color: '#059669',
      locked: false,
      defaultVars: { jsMode: 'unrestricted' },
      inputPorts: [{ id: 'in-1', label: '视图消费' }],
      rev: 1,
      cid: 'seed-demo-rooms',
    },
  },
  edges: {
    'e-br-cv': { id: 'e-br-cv', source: 'arch-browser', target: 'arch-canvas', sourceHandle: 'out-1', targetHandle: 'in-1', label: '统一入口', color: '#2563EB', rev: 1, cid: 'seed-demo-rooms' },
    'e-cv-px': { id: 'e-cv-px', source: 'arch-canvas', target: 'arch-proxy', sourceHandle: 'out-1', targetHandle: 'in-1', label: '反代路由', color: '#7C3AED', rev: 1, cid: 'seed-demo-rooms' },
    'e-cv-ws': { id: 'e-cv-ws', source: 'arch-canvas', target: 'arch-ws', sourceHandle: 'out-2', targetHandle: 'in-1', label: 'WS /ws/<room>', color: '#059669', rev: 1, cid: 'seed-demo-rooms' },
    'e-cv-st': { id: 'e-cv-st', source: 'arch-canvas', target: 'arch-store', sourceHandle: 'out-3', targetHandle: 'in-2', label: 'REST API', color: '#D97706', dashed: true, controlPoints: [{ x: 740, y: 405 }, { x: 1090, y: 405 }], rev: 1, cid: 'seed-demo-rooms' },
    'e-ws-st': { id: 'e-ws-st', source: 'arch-ws', target: 'arch-store', sourceHandle: 'out-1', targetHandle: 'in-1', label: 'WAL 落盘', color: '#059669', rev: 1, cid: 'seed-demo-rooms' },
    'e-px-pi': { id: 'e-px-pi', source: 'arch-proxy', target: 'arch-pi', sourceHandle: 'out-1', targetHandle: 'in-1', label: '/pi /fn', color: '#DC2626', rev: 1, cid: 'seed-demo-rooms' },
    'e-px-git': { id: 'e-px-git', source: 'arch-proxy', target: 'arch-git', sourceHandle: 'out-2', targetHandle: 'in-1', label: '/<owner>', color: '#0D9488', rev: 1, cid: 'seed-demo-rooms' },
    'e-px-s3': { id: 'e-px-s3', source: 'arch-proxy', target: 'arch-s3', sourceHandle: 'out-3', targetHandle: 'in-1', label: '/<bucket>', color: '#4F46E5', rev: 1, cid: 'seed-demo-rooms' },
    'e-lod-st': { id: 'e-lod-st', source: 'arch-lod', target: 'arch-layered', sourceHandle: 'out-1', targetHandle: 'in-1', label: 'EffectiveNodes', color: '#059669', rev: 1, cid: 'seed-demo-rooms' },
  },
};

const roomsBlueprint = {
  version: 2,
  chunkSize: 512,
  annotations: {
    'ann-rooms-title': {
      id: 'ann-rooms-title',
      kind: 'text',
      x: 40,
      y: -70,
      width: 960,
      height: 52,
      text: '全部 Canvas 房间总览（Room: rooms · 左侧实时拉取 /api/rooms，右侧一键直跳）',
      fontSize: 19,
      weight: 'bold',
      color: '#0F172A',
      bgColor: '#CCFBF1',
      bgOpacity: 0.92,
      rev: 1,
      cid: 'seed-demo-rooms',
    },
  },
  nodes: {
    'rooms-directory-live': {
      id: 'rooms-directory-live',
      x: 40,
      y: 20,
      width: 390,
      height: 360,
      title: '全部 Canvas 房间（实时）',
      body: '',
      category: 'Rooms',
      color: '#0D9488',
      locked: false,
      defaultVars: {
        loaded: false,
        rooms: ['atlas-main', 'architecture', 'rooms'],
        activeRooms: 0,
        activeMembers: 0,
        updatedAt: '',
        err: '',
      },
      script: roomsListScript,
      outputPorts: [
        { id: 'out-1', label: '默认' },
        { id: 'out-2', label: '架构' },
      ],
      rev: 1,
      cid: 'seed-demo-rooms',
    },
    'room-card-default': {
      id: 'room-card-default',
      x: 520,
      y: 20,
      width: 280,
      height: 165,
      title: 'atlas-main（默认）',
      body: '',
      category: 'DEFAULT',
      color: '#2563EB',
      locked: false,
      defaultVars: {},
      script: cardScript('atlas-main', '根路径 / 默认进入的种子工作台'),
      inputPorts: [{ id: 'in-1', label: '目录' }],
      rev: 1,
      cid: 'seed-demo-rooms',
    },
    'room-card-arch': {
      id: 'room-card-arch',
      x: 520,
      y: 215,
      width: 280,
      height: 165,
      title: 'architecture',
      body: '',
      category: 'ARCH',
      color: '#7C3AED',
      locked: false,
      defaultVars: {},
      script: cardScript('architecture', '本项目四进程零 Nginx 架构图'),
      inputPorts: [{ id: 'in-1', label: '目录' }],
      rev: 1,
      cid: 'seed-demo-rooms',
    },
  },
  edges: {
    'e-dir-def': { id: 'e-dir-def', source: 'rooms-directory-live', target: 'room-card-default', sourceHandle: 'out-1', targetHandle: 'in-1', label: '默认', color: '#2563EB', rev: 1, cid: 'seed-demo-rooms' },
    'e-dir-arch': { id: 'e-dir-arch', source: 'rooms-directory-live', target: 'room-card-arch', sourceHandle: 'out-2', targetHandle: 'in-1', label: '架构', color: '#7C3AED', rev: 1, cid: 'seed-demo-rooms' },
  },
};

const targets = [
  { room: 'architecture', blueprint: architectureBlueprint },
  { room: 'rooms', blueprint: roomsBlueprint },
];

(async () => {
  const listRes = await fetch(`${baseUrl}/api/rooms`, { headers });
  if (!listRes.ok) {
    throw new Error(`GET ${baseUrl}/api/rooms failed: HTTP ${listRes.status}`);
  }
  const listData = await listRes.json();
  const existing = new Set(Array.isArray(listData.persisted) ? listData.persisted : []);

  for (const { room, blueprint } of targets) {
    if (!force && existing.has(room)) {
      console.log(`[seed-demo-rooms] skip existing room '${room}' (use --force to overwrite)`);
      continue;
    }
    const res = await fetch(`${baseUrl}/api/rooms/${encodeURIComponent(room)}/blueprint/publish`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ blueprint }),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`publish room '${room}' failed: HTTP ${res.status} ${text}`);
    }
    console.log(`[seed-demo-rooms] published '${room}' -> ${text}`);
  }
})().catch((err) => {
  console.error(`[seed-demo-rooms] ERROR: ${err.message || err}`);
  process.exit(1);
});
EOF
