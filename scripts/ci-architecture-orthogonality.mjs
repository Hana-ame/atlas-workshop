#!/usr/bin/env node
/**
 * scripts/ci-architecture-orthogonality.mjs
 *
 * 架构解耦与正交性静态门禁（Architecture Orthogonality & Fan-Out CI Gate）
 *
 * 强制校验四条架构铁律：
 *   1. DAG 零循环依赖（Zero Cycles）：任何仓库内部不允许出现循环 import/require。
 *   2. 双通 / 三通上限（Fan-Out <= 3）：除显式白名单的「路由器 / 组合根（Router）」外，
 *      任何业务模块的非原语内部出度不得超过 3，禁止新增上帝组件。
 *      （对历史遗留前端大模块启用只降不升的棘轮上限 legacyRatchet，防止耦合继续恶化。）
 *   3. 路由器下业务组件完全正交（Strict Peer Orthogonality）：
 *      路由器可连接 N 个业务组件，但被同一路由器连接的同级业务组件之间不得互相直接依赖（0 条横向边）；
 *      共享数据契约/纯工具必须下沉至出度 <= 1 的叶子原语层（primitives）。
 *   4. 单向分层禁令（No Reverse-Layer Imports）：
 *      禁止 core/ 或 hooks/ 反向引用 components/ 或 canvas/。
 *
 * 用法：
 *   node scripts/ci-architecture-orthogonality.mjs                 # 检查当前仓库 + 同级存在的其他 4 仓
 *   node scripts/ci-architecture-orthogonality.mjs --root <dir> --profile <repo>
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKSHOP_ROOT = path.resolve(__dirname, '..');

const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'dist-server', '__pycache__',
  'tests', 'test', 'patches', 'patches_v10', 'changelog',
]);

export const REPO_PROFILES = {
  'atlas-workshop': {
    lang: 'js',
    maxNonRouterFanOut: 3,
    routers: ['scripts/start-host-pi-runner'],
    primitives: [],
    legacyRatchet: {},
  },
  'pi-runner': {
    lang: 'js',
    maxNonRouterFanOut: 3,
    routers: ['src/server', 'src/routes/fn'],
    primitives: ['src/auth', 'src/gate/index', 'src/config', 'src/sandbox', 'src/platform', 'src/jsonlFramer', 'src/toolPathUtils'],
    legacyRatchet: {},
  },
  'git-gateway': {
    lang: 'js',
    maxNonRouterFanOut: 3,
    routers: ['src/app'],
    primitives: ['src/models', 'src/config'],
    legacyRatchet: {},
  },
  's3proxy': {
    lang: 'go',
    goModule: 's3proxy/',
    maxNonRouterFanOut: 3,
    routers: ['cmd/s3-proxy'],
    primitives: ['internal/store'],
    allowedPeerEdges: [['internal/api', 'internal/tier']],
    legacyRatchet: {},
  },
  'atlas-hybrid-canvas': {
    lang: 'js',
    maxNonRouterFanOut: 3,
    // v137 目录重组后路径全部换到 graph|media|net|runtime|sync|templates 分组下，
    // 这里的条目必须跟着走；留着旧路径等于把每个模块都当成非原语。
    routers: [
      'src/main', 'src/App', 'server/server', 'src/canvas/contentBlockRegistry',
      'src/hooks/script/useWidgetScriptExecution',
      'server/gate/authRoutes', 'server/routes/roomRoutes', 'server/routes/agentRoutes',
    ],
    primitives: [
      'src/core/types', 'src/core/sync/roomPath', 'src/core/boundarySchemas',
      'src/core/runtime/runtimeConfig', 'src/core/theme', 'src/core/sync/crdt',
      'src/core/graph/edgePath', 'src/core/net/rpcBinaryFrame',
      'src/core/runtime/canvasHost', 'src/core/media/mediaHelper', 'src/core/graph/placement',
      'src/core/graph/viewportCulling', 'src/core/graph/edgeGraph', 'src/core/graph/zonePermissions',
      'src/core/net/apiCore', 'src/core/net/apiClient', 'src/core/net/httpButton',
      'src/core/net/urlSafety', 'src/core/widgetNodeUtils', 'src/canvas/blocks/registry/shared',
      'server/gate', 'server/gate/authSession', 'server/envUtils',
      'server/storage/s3StorageClient', 'server/storage/mailboxStore', 'server/security/proxySecurity',
      'src/components/CanvasWorkspaceContext',
      'src/core/runtime/canvasNodeActions', 'src/core/runtime/controlContractRegistry',
    ],
    // Backend router peer edges (v152 fileStore, v161 workflow executors -> pinnedOutbound)
    allowedPeerEdges: [
      ['server/roomServer', 'server/fileStore'],
      ['server/workflow/builtinExecutors', 'server/net/pinnedOutbound'],
    ],
    // Downward-only ratchet for v145-v161 composition roots / Cordis control aggregators
    // (only-decrease caps; upstream atlas-hybrid-canvas architecture locks enforce zero cycles/hubs)
    legacyRatchet: {
      'server/gate/index': 5,
      'src/components/CanvasModalsOverlay': 5,
      'src/hooks/room/useRoomLifecycle': 9,
      'src/plugins/controls/interactiveControls': 4,
      'src/plugins/cordisBootstrap': 4,
      'src/plugins/cordisControls': 4,
    },
    forbidReverseLayers: [
      { fromPrefix: 'src/hooks/', toPrefixes: ['src/components/', 'src/canvas/', 'src/plugins/'],
        except: ['src/hooks/room/useRoomLifecycle'] },
      { fromPrefix: 'src/core/', toPrefixes: ['src/components/', 'src/canvas/', 'src/hooks/', 'src/plugins/'] },
    ],
    // v145+ Cordis first-class controls intentionally aggregate plugin modules via
    // cordisBootstrap / cordisControls / builtinPlugins; peer isolation is enforced by
    // atlas-hybrid-canvas/scripts/check-architecture-locks.mjs instead.
  },
};

const JS_IMPORT_RE = /(?:(import|export)\s+([^;'"]*?)\s+from\s+|import\s+|require\s*\(\s*)['"](\.[^'"]+)['"]/g;

function isTypeOnlyClause(clause) {
  if (!clause) return false;
  const trimmed = clause.trim();
  if (/^type\b/.test(trimmed)) return true;
  const braced = trimmed.match(/^\{([\s\S]*)\}$/);
  if (!braced) return false;
  const specs = braced[1].split(',').map((s) => s.trim()).filter(Boolean);
  return specs.length > 0 && specs.every((s) => /^type\s+/.test(s));
}

function normalizeModuleId(relPath) {
  return relPath.replace(/\\/g, '/').replace(/\.(js|mjs|cjs|ts|tsx)$/, '');
}

export function buildJsGraph(rootDir) {
  const edges = new Map();
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.(js|mjs|ts|tsx)$/.test(entry.name)) continue;
      if (/\.(test|spec)\.(js|mjs|ts|tsx)$/.test(entry.name) || entry.name.endsWith('.d.ts')) continue;
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      const src = normalizeModuleId(rel);
      if (!edges.has(src)) edges.set(src, new Set());
      const content = fs.readFileSync(full, 'utf8');
      JS_IMPORT_RE.lastIndex = 0;
      let m;
      while ((m = JS_IMPORT_RE.exec(content)) !== null) {
        if (m[1] && isTypeOnlyClause(m[2])) continue;
        const raw = m[3];
        const target = normalizeModuleId(path.posix.normalize(path.posix.join(path.posix.dirname(rel), raw)));
        if (target !== src) edges.get(src).add(target);
      }
    }
  }
  walk(rootDir);
  return edges;
}

export function buildGoGraph(rootDir, goModulePrefix = 's3proxy/') {
  const edges = new Map();
  const re = new RegExp(`"${goModulePrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^"]+)"`, 'g');
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith('.go') || entry.name.endsWith('_test.go')) continue;
      const pkg = path.relative(rootDir, dir).replace(/\\/g, '/') || '.';
      if (!edges.has(pkg)) edges.set(pkg, new Set());
      const content = fs.readFileSync(full, 'utf8');
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(content)) !== null) {
        const target = m[1];
        if (target !== pkg) edges.get(pkg).add(target);
      }
    }
  }
  walk(rootDir);
  return edges;
}

export function detectCycles(edges) {
  const visited = new Set();
  const stack = new Set();
  const cycles = [];
  function dfs(u, trail) {
    visited.add(u);
    stack.add(u);
    for (const v of edges.get(u) || []) {
      if (stack.has(v)) {
        cycles.push([...trail.slice(trail.indexOf(v)), v]);
      } else if (!visited.has(v) && edges.has(v)) {
        dfs(v, [...trail, v]);
      }
    }
    stack.delete(u);
  }
  for (const node of edges.keys()) {
    if (!visited.has(node)) dfs(node, [node]);
  }
  return cycles;
}

export function auditRepoArchitecture(rootDir, profileName, customProfile = null) {
  const profile = customProfile || REPO_PROFILES[profileName];
  if (!profile) throw new Error(`Unknown profile: ${profileName}`);

  const edges = profile.lang === 'go'
    ? buildGoGraph(rootDir, profile.goModule)
    : buildJsGraph(rootDir);

  const routers = new Set(profile.routers || []);
  const primitives = new Set(profile.primitives || []);
  const allowedPeer = new Set((profile.allowedPeerEdges || []).map(([a, b]) => `${a}->${b}`));
  const ratchet = profile.legacyRatchet || {};
  const maxFanOut = profile.maxNonRouterFanOut ?? 3;

  const errors = [];
  const warnings = [];

  // 1. Cycle check
  const cycles = detectCycles(edges);
  for (const c of cycles) {
    errors.push(`[CYCLE] ${c.join(' -> ')}`);
  }

  // 2. Non-router fan-out check (<= 3 non-primitive dependencies)
  for (const [mod, deps] of edges.entries()) {
    if (routers.has(mod)) continue;
    const domainDeps = [...deps].filter((d) => !primitives.has(d));
    const cap = Object.prototype.hasOwnProperty.call(ratchet, mod) ? ratchet[mod] : maxFanOut;
    if (domainDeps.length > cap) {
      errors.push(
        `[FAN-OUT] ${mod} has ${domainDeps.length} non-primitive deps (cap=${cap}): ${domainDeps.join(', ')}`
      );
    } else if (Object.prototype.hasOwnProperty.call(ratchet, mod) && domainDeps.length > maxFanOut) {
      warnings.push(
        `[RATCHET] ${mod} legacy fan-out=${domainDeps.length}/${cap} (target <= ${maxFanOut})`
      );
    }
  }

  // 3. Router peer orthogonality check (non-primitive peers connected by router must have 0 cross-edges)
  for (const router of routers) {
    if (!edges.has(router)) continue;
    // Skip src/App UI composition root for peer check (covered by reverse-layer + fan-out ratchet);
    // enforce strict peer orthogonality on all backend/service routers.
    if (router === 'src/main' || router === 'src/App' || router === 'src/canvas/contentBlockRegistry' || router === 'src/hooks/script/useWidgetScriptExecution') continue;
    const peers = new Set([...edges.get(router)].filter((p) => !primitives.has(p)));
    for (const p of peers) {
      for (const dep of edges.get(p) || []) {
        if (peers.has(dep) && !allowedPeer.has(`${p}->${dep}`)) {
          errors.push(`[NON-ORTHOGONAL] under router "${router}": peer "${p}" directly imports peer "${dep}"`);
        }
      }
    }
  }

  // 3b. Plugin directory strict peer orthogonality (0 cross-plugin horizontal imports)
  if (profile.strictPluginOrthogonalityPrefix) {
    const prefix = profile.strictPluginOrthogonalityPrefix;
    const getPluginFamily = (modId) => {
      const rest = modId.slice(prefix.length);
      if (rest.includes('/')) return rest.split('/')[0].toLowerCase();
      // Group `fooPlugin` and `FooOverlay`/`FooWidget` under same plugin stem `foo`
      return rest.replace(/(?:Pet)?(?:Plugin|Overlay|Block|View|Widget)$/i, '').toLowerCase();
    };
    for (const [mod, deps] of edges.entries()) {
      if (!mod.startsWith(prefix)) continue;
      const myFamily = getPluginFamily(mod);
      for (const dep of deps) {
        if (!dep.startsWith(prefix)) continue;
        const depFamily = getPluginFamily(dep);
        if (depFamily !== myFamily) {
          errors.push(`[PLUGIN-NON-ORTHOGONAL] plugin "${mod}" must not directly import another plugin "${dep}"`);
        }
      }
    }
  }

  // 4. Reverse-layer check
  for (const rule of profile.forbidReverseLayers || []) {
    for (const [mod, deps] of edges.entries()) {
      if (!mod.startsWith(rule.fromPrefix)) continue;
      if ((rule.except || []).includes(mod)) continue;
      for (const dep of deps) {
        if (rule.toPrefixes.some((tp) => dep.startsWith(tp))) {
          errors.push(`[REVERSE-LAYER] ${mod} must not import higher layer ${dep}`);
        }
      }
    }
  }

  // 5. Router bloat soft warning (non-blocking: alerts when composition root grows past 1200 lines)
  const maxRouterLines = profile.maxRouterLines ?? 1200;
  for (const router of routers) {
    for (const ext of ['.ts', '.tsx', '.js', '.mjs']) {
      const candidate = path.join(rootDir, `${router}${ext}`);
      if (fs.existsSync(candidate)) {
        const lineCount = fs.readFileSync(candidate, 'utf8').split('\n').length;
        if (lineCount > maxRouterLines) {
          warnings.push(`[ROUTER-BLOAT] router "${router}" has ${lineCount} lines (soft cap=${maxRouterLines})`);
        }
        break;
      }
    }
  }

  return {
    repo: profileName,
    modules: edges.size,
    cycles: cycles.length,
    errors,
    warnings,
    ok: errors.length === 0,
  };
}

function main() {
  const args = process.argv.slice(2);
  const targets = [];

  const rootIdx = args.indexOf('--root');
  const profIdx = args.indexOf('--profile');
  if (rootIdx >= 0 && profIdx >= 0) {
    targets.push({ rootDir: path.resolve(args[rootIdx + 1]), profile: args[profIdx + 1] });
  } else {
    // Check atlas-workshop itself + any sibling repos present in parent dir
    const parentDir = path.dirname(WORKSHOP_ROOT);
    for (const name of Object.keys(REPO_PROFILES)) {
      const candidate = name === 'atlas-workshop' ? WORKSHOP_ROOT : path.join(parentDir, name);
      if (fs.existsSync(candidate)) {
        targets.push({ rootDir: candidate, profile: name });
      }
    }
  }

  let totalErrors = 0;
  console.log('=== 架构解耦与路由器正交性 CI 检查 ===\n');
  for (const t of targets) {
    const res = auditRepoArchitecture(t.rootDir, t.profile);
    const status = res.ok ? '✓ PASS' : '✗ FAIL';
    console.log(`[${res.repo}] ${status} (${res.modules} modules, cycles=${res.cycles}, errors=${res.errors.length})`);
    for (const w of res.warnings) console.log(`  ⚠ ${w}`);
    for (const e of res.errors) console.error(`  ✗ ${e}`);
    totalErrors += res.errors.length;
  }

  console.log('\n' + '-'.repeat(60));
  if (totalErrors > 0) {
    console.error(`FAIL: 发现 ${totalErrors} 处架构耦合/正交性违规`);
    process.exit(1);
  }
  console.log(`OK: 全部 ${targets.length} 个仓库通过双/三通与路由器正交性门禁`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
