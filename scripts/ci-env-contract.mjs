#!/usr/bin/env node
// scripts/ci-env-contract.mjs — 严格单前缀隔离与三方配置契约守卫
//
// 检查项：
//   1. .env.example 无生效重复键
//   2. .env.example 只允许 6 个容器专属前缀（NGINX_ / ATLAS_ / S3_ / GITGW_ / PI_ / SANDBOX_）
//   3. .env.example 4 个业务容器显式声明 *_NO_AUTH=false
//   4. docker-compose*.yml 引用的变量必须全部在 .env.example 声明
//   5. docker-compose.yml 严格单前缀隔离：无 env_file、每个服务只引用本服务专属前缀、nginx 零密钥
//   6. 跨容器配对字段在 .env.example 默认值一致（NGINX_GIT_OWNER == GITGW_OWNER 等）
//   7. workflow 引用的 compose 与脚本真实存在
//   8. .env.example 不含真实密钥字样
//   9. 4 个 *_BUILD_REF 在 .env.example / docker-compose.yml / Dockerfile 三处一致
//
// 零依赖，本地直接跑：node scripts/ci-env-contract.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_EXAMPLE = path.join(ROOT, '.env.example');
const WORKFLOWS_DIR = path.join(ROOT, '.github', 'workflows');

const ALLOWED_PREFIXES = ['NGINX_', 'ATLAS_', 'S3_', 'GITGW_', 'PI_', 'SANDBOX_'];
const NO_AUTH_KEYS = ['ATLAS_NO_AUTH', 'S3_NO_AUTH', 'GITGW_NO_AUTH', 'PI_NO_AUTH'];
const REF_NAMES = ['ATLAS_BUILD_REF', 'GITGW_BUILD_REF', 'PI_BUILD_REF', 'S3_BUILD_REF'];

const SERVICE_PREFIX_MAP = {
  nginx: 'NGINX_',
  atlas: 'ATLAS_',
  'git-gateway': 'GITGW_',
  s3proxy: 'S3_',
  'pi-runner': 'PI_',
  'pi-sandbox-polyglot': 'SANDBOX_',
  'pi-sandbox-py': 'SANDBOX_',
  'pi-sandbox-js': 'SANDBOX_',
};

// 由运行环境/Compose 自身提供，不该出现在 .env.example
const OS_VARS = new Set([
  'HOME', 'PATH', 'PWD', 'USER', 'SHELL', 'LANG', 'LC_ALL', 'TZ', 'TERM',
  'CI', 'NODE_ENV', 'TEMP', 'TMP', 'TMPDIR', 'HOSTNAME',
  'APPDATA', 'LOCALAPPDATA', 'ProgramFiles', 'SystemRoot', 'ComSpec', 'PATHEXT',
  'COMPOSE_PROJECT_NAME', 'COMPOSE_FILE', 'COMPOSE_PROFILES',
]);
const OS_PREFIXES = ['GITHUB_', 'RUNNER_', 'ACTIONS_', 'npm_', 'INPUT_'];

const failures = [];
let checks = 0;

function ok(label, detail = '') {
  checks += 1;
  console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
}

function bad(label, detail) {
  checks += 1;
  failures.push(`${label}${detail ? ` — ${detail}` : ''}`);
  console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
}

function isRuntimeVar(name) {
  return OS_VARS.has(name) || OS_PREFIXES.some((p) => name.startsWith(p));
}

function readText(p) {
  // 统一换行：Windows 工作区 core.autocrlf=true 时检出为 CRLF，而 `(.*)$` 里的 `.`
  // 不匹配 \r，会让所有键都被判成「未声明」（CI 是 LF 所以一直没暴雷）。
  return fs.readFileSync(p, 'utf8').replace(/\r\n?/g, '\n');
}

function getActiveEnvValue(declared, name) {
  const entry = (declared.get(name) || []).find((e) => e.active);
  return entry ? entry.value : undefined;
}

/**
 * Extract top-level service blocks from docker-compose.yml under `services:`.
 * Returns Map<serviceName, string> containing the raw YAML lines of each service.
 */
function parseComposeServices(yamlText) {
  const lines = yamlText.split('\n');
  const services = new Map();
  let inServices = false;
  let currentService = null;
  let currentLines = [];

  for (const line of lines) {
    if (/^services:\s*(?:#.*)?$/.test(line)) {
      inServices = true;
      continue;
    }
    if (inServices && /^[a-zA-Z0-9_-]+:/.test(line)) {
      // Left `services:` section (e.g. `volumes:`)
      if (currentService) services.set(currentService, currentLines.join('\n'));
      currentService = null;
      inServices = false;
      continue;
    }
    if (!inServices) continue;

    const svcMatch = line.match(/^  ([a-zA-Z0-9_-]+):\s*(?:#.*)?$/);
    if (svcMatch) {
      if (currentService) services.set(currentService, currentLines.join('\n'));
      currentService = svcMatch[1];
      currentLines = [line];
    } else if (currentService) {
      currentLines.push(line);
    }
  }
  if (currentService) services.set(currentService, currentLines.join('\n'));
  return services;
}

// ---------------------------------------------------------------- 1. 解析模板 & 重复键
const envText = readText(ENV_EXAMPLE);
const declared = new Map(); // name -> [{line, value, active}]
envText.split('\n').forEach((line, idx) => {
  const m = line.match(/^#?\s*([A-Z][A-Z0-9_]+)=(.*)$/);
  if (!m) return;
  const [, name, rawValue] = m;
  if (!declared.has(name)) declared.set(name, []);
  declared.get(name).push({ line: idx + 1, value: rawValue.trim(), active: !line.trimStart().startsWith('#') });
});

console.log(`\n[1] .env.example 重复键`);
let dup = 0;
for (const [name, entries] of declared) {
  const active = entries.filter((e) => e.active);
  if (active.length > 1) {
    dup += 1;
    bad(`重复声明 ${name}`, `生效行 ${active.map((e) => e.line).join(', ')}`);
  }
}
if (!dup) ok(`${declared.size} 个键无生效重复`);

// ---------------------------------------------------------------- 2. 6 前缀白名单
console.log(`\n[2] .env.example 严格 6 前缀白名单（${ALLOWED_PREFIXES.join(' / ')}）`);
const illegalKeys = [];
for (const [name, entries] of declared) {
  if (!ALLOWED_PREFIXES.some((p) => name.startsWith(p))) {
    illegalKeys.push(`${name} (行 ${entries.map((e) => e.line).join(',')})`);
  }
}
if (illegalKeys.length) {
  bad('.env.example 存在非 6 前缀变量', illegalKeys.join(', '));
} else {
  ok(`全部 ${declared.size} 个变量均属于 6 个允许前缀`);
}

// ---------------------------------------------------------------- 3. *_NO_AUTH=false 默认检查
console.log(`\n[3] 业务容器 *_NO_AUTH 默认值必须显式为 false`);
const badNoAuth = [];
for (const key of NO_AUTH_KEYS) {
  const val = getActiveEnvValue(declared, key);
  if (val !== 'false') {
    badNoAuth.push(`${key}=${val === undefined ? '<未声明>' : val}`);
  }
}
if (badNoAuth.length) {
  bad('*_NO_AUTH 默认值不合规', badNoAuth.join(', '));
} else {
  ok(`全部 4 个业务容器 *_NO_AUTH=false`, NO_AUTH_KEYS.join(', '));
}

// ---------------------------------------------------------------- 4. compose 变量声明检查
console.log(`\n[4] docker-compose*.yml 引用的变量是否已在 .env.example 声明`);
const composeFiles = fs.readdirSync(ROOT).filter((f) => /^docker-compose.*\.ya?ml$/.test(f)).sort();
if (!composeFiles.length) bad('找不到任何 docker-compose*.yml');
const missingByFile = new Map();
for (const file of composeFiles) {
  const text = readText(path.join(ROOT, file));
  const refs = new Set();
  for (const m of text.matchAll(/(?<!\$)\$\{([A-Z][A-Z0-9_]*)(?::[-+?]|\})/g)) refs.add(m[1]);
  const missing = [...refs].filter((v) => !declared.has(v) && !isRuntimeVar(v)).sort();
  if (missing.length) missingByFile.set(file, missing);
}
if (missingByFile.size === 0) {
  ok(`${composeFiles.length} 个 compose 文件的变量全部有文档`, composeFiles.join(', '));
} else {
  for (const [file, missing] of missingByFile) {
    bad(`${file} 有未文档化变量`, missing.join(', '));
  }
}

// ---------------------------------------------------------------- 5. docker-compose.yml 单前缀隔离 + 零 env_file + nginx 零密钥
console.log(`\n[5] docker-compose.yml 严格单前缀隔离、无 env_file、nginx 零密钥`);
const composeMainPath = path.join(ROOT, 'docker-compose.yml');
const composeMain = fs.existsSync(composeMainPath) ? readText(composeMainPath) : '';

if (/^\s*env_file\s*:/m.test(composeMain)) {
  bad('docker-compose.yml 禁止使用 env_file', '发现 env_file 配置，破坏单前缀隔离');
} else {
  ok('docker-compose.yml 无任何 env_file');
}

const services = parseComposeServices(composeMain);
const prefixViolations = [];
for (const [svc, block] of services) {
  const allowedPrefix = SERVICE_PREFIX_MAP[svc];
  if (!allowedPrefix) {
    prefixViolations.push(`未知服务 ${svc}（未配置允许前缀）`);
    continue;
  }
  const refs = new Set();
  for (const m of block.matchAll(/(?<!\$)\$\{([A-Z][A-Z0-9_]*)(?::[-+?]|\})/g)) {
    refs.add(m[1]);
  }
  const foreign = [...refs].filter((v) => !v.startsWith(allowedPrefix) && !isRuntimeVar(v)).sort();
  if (foreign.length) {
    prefixViolations.push(`${svc} (仅允许 ${allowedPrefix}*) 引用了跨前缀变量: ${foreign.join(', ')}`);
  }
}
if (prefixViolations.length) {
  bad('docker-compose.yml 存在跨前缀变量引用', prefixViolations.join('; '));
} else {
  ok(`${services.size} 个服务均严格只引用本服务专属前缀`);
}

// nginx 零密钥检查
const nginxBlock = services.get('nginx') || '';
const SECRET_NAME_RE = /(?:SECRET|TOKEN|PASSWORD|API_KEY|ADMIN_KEY|SAVE_KEY|TRIGGER_KEY|EXEC_KEY)/i;
const nginxSecretLeaks = [];
for (const m of nginxBlock.matchAll(/^\s*([A-Z][A-Z0-9_]*)\s*:/gm)) {
  if (SECRET_NAME_RE.test(m[1])) nginxSecretLeaks.push(m[1]);
}
for (const m of nginxBlock.matchAll(/(?<!\$)\$\{([A-Z][A-Z0-9_]*)(?::[-+?]|\})/g)) {
  if (SECRET_NAME_RE.test(m[1])) nginxSecretLeaks.push(m[1]);
}
if (nginxSecretLeaks.length) {
  bad('nginx 容器不得注入任何密钥', [...new Set(nginxSecretLeaks)].join(', '));
} else {
  ok('nginx 容器零密钥校验通过');
}

// ---------------------------------------------------------------- 6. 跨容器配对字段一致性
console.log(`\n[6] 跨容器配对字段在 .env.example 默认值是否一致`);
const PAIRED_GROUPS = [
  ['NGINX_GIT_OWNER', 'GITGW_OWNER'],
  ['NGINX_S3_BUCKET', 'ATLAS_S3_BUCKET', 'S3_BUCKET'],
  ['ATLAS_S3_REGION', 'S3_REGION'],
  ['ATLAS_S3_ACCESS_KEY', 'S3_ACCESS_KEY'],
  ['ATLAS_S3_SECRET_KEY', 'S3_SECRET_KEY'],
  ['ATLAS_AGENT_API_KEY', 'PI_ATLAS_AGENT_API_KEY'],
];
const pairMismatches = [];
for (const group of PAIRED_GROUPS) {
  const vals = group.map((k) => [k, getActiveEnvValue(declared, k)]);
  const distinct = new Set(vals.map(([, v]) => v));
  if (distinct.size > 1 || distinct.has(undefined)) {
    pairMismatches.push(vals.map(([k, v]) => `${k}=${v === undefined ? '<未声明>' : v}`).join(' != '));
  }
}
if (pairMismatches.length) {
  bad('跨容器配对字段不一致', pairMismatches.join('; '));
} else {
  ok(`${PAIRED_GROUPS.length} 组跨容器配对字段全部一致`);
}

// ---------------------------------------------------------------- 7. workflow 引用
console.log(`\n[7] workflow 引用的 compose 与脚本是否存在`);
const workflowFiles = fs.existsSync(WORKFLOWS_DIR)
  ? fs.readdirSync(WORKFLOWS_DIR).filter((f) => /\.ya?ml$/.test(f)).sort()
  : [];
if (!workflowFiles.length) bad('找不到 .github/workflows/*.yml');

const referenced = new Set();
for (const wf of workflowFiles) {
  const text = readText(path.join(WORKFLOWS_DIR, wf));
  for (const m of text.matchAll(/(?:^|\s)-f\s+([\w./-]+\.ya?ml)/g)) referenced.add(m[1]);
  for (const m of text.matchAll(/([\w.-]*docker-compose[\w.-]*\.ya?ml)/g)) referenced.add(m[1]);
  for (const m of text.matchAll(/\.\/(scripts\/[\w./-]+)/g)) referenced.add(m[1]);
}
const broken = [...referenced].filter((rel) => !fs.existsSync(path.join(ROOT, rel))).sort();
if (broken.length) {
  bad('workflow 引用了不存在的文件', broken.join(', '));
} else {
  ok(`${referenced.size} 个被引用的文件都存在`);
}

// ---------------------------------------------------------------- 8. 假密钥
console.log(`\n[8] .env.example 里是否有像真密钥的值`);
const SECRET_PATTERNS = [
  [/ghp_[A-Za-z0-9]{30,}/, 'GitHub PAT (ghp_)'],
  [/github_pat_[A-Za-z0-9_]{30,}/, 'GitHub fine-grained PAT'],
  [/sk-[A-Za-z0-9]{20,}/, 'OpenAI 风格 sk- 密钥'],
  [/AKIA[0-9A-Z]{16}/, 'AWS Access Key ID'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, '私钥'],
  [/xox[baprs]-[A-Za-z0-9-]{10,}/, 'Slack token'],
];
const leaked = [];
for (const [name, entries] of declared) {
  for (const { value, line } of entries) {
    for (const [re, label] of SECRET_PATTERNS) {
      if (re.test(value)) leaked.push(`${name} (行 ${line}, ${label})`);
    }
  }
}
if (leaked.length) bad('疑似真实密钥被写进模板', leaked.join('; '));
else ok('未发现真实密钥字样');

// ---------------------------------------------------------------- 9. REF 钉版本
console.log(`\n[9] 子仓库 *_BUILD_REF 三处是否一致（.env.example / compose / Dockerfile）`);
const dockerfileText = fs.existsSync(path.join(ROOT, 'Dockerfile')) ? readText(path.join(ROOT, 'Dockerfile')) : '';
const refDrift = [];
for (const name of REF_NAMES) {
  const envEntry = (declared.get(name) || []).find((e) => e.active);
  if (!envEntry) {
    refDrift.push(`${name}: .env.example 未声明`);
    continue;
  }
  const composeMatch = composeMain.match(new RegExp(`${name}:\\s*\\$\\{${name}:-([^}]*)\\}`));
  const argMatch = dockerfileText.match(new RegExp(`ARG ${name}=([^\\s]+)`));
  if (!composeMatch) refDrift.push(`${name}: docker-compose.yml 未以 \${${name}:-<默认值>} 形式引用`);
  if (!argMatch) refDrift.push(`${name}: Dockerfile 无 ARG ${name}=<默认值>`);
  if (composeMatch && argMatch) {
    const values = { '.env.example': envEntry.value, 'docker-compose.yml': composeMatch[1], Dockerfile: argMatch[1] };
    const distinct = new Set(Object.values(values));
    if (distinct.size > 1) {
      refDrift.push(`${name}: 三处不一致 → ${Object.entries(values).map(([k, v]) => `${k}=${v}`).join(', ')}`);
    } else {
      const v = envEntry.value;
      if (!/^[0-9a-f]{40}$/.test(v) && v !== 'main') {
        refDrift.push(`${name}: 取值既不是 40 位 SHA 也不是 main（${v}）`);
      }
    }
  }
}
if (refDrift.length) {
  bad('REF 钉版本存在漂移', refDrift.join('; '));
} else {
  ok(`4 个子仓库 REF 三处一致`, REF_NAMES.map((n) => `${n}=${getActiveEnvValue(declared, n)?.slice(0, 9)}`).join(', '));
}

// ---------------------------------------------------------------- 10. gate-manifest.json 对齐
console.log(`\n[10] config/gate-manifest.json 与 .env.example / 6 前缀契约一致`);
const manifestPath = path.join(ROOT, 'config', 'gate-manifest.json');
if (!fs.existsSync(manifestPath)) {
  bad('缺少 config/gate-manifest.json');
} else {
  const manifest = JSON.parse(readText(manifestPath));
  const manifestIssues = [];
  for (const [svcName, spec] of Object.entries(manifest.services || {})) {
    if (!declared.has(spec.totalGateEnv)) {
      manifestIssues.push(`${svcName}: totalGateEnv ${spec.totalGateEnv} 未在 .env.example 声明`);
    }
    for (const k of spec.subGateKeys || []) {
      if (!ALLOWED_PREFIXES.some((p) => k.env.startsWith(p))) {
        manifestIssues.push(`${svcName}: subGateKey ${k.env} 不在 6 前缀白名单内`);
      }
      if (!declared.has(k.env)) {
        manifestIssues.push(`${svcName}: subGateKey ${k.env} 未在 .env.example 声明`);
      }
    }
  }
  if (manifestIssues.length) {
    bad('gate-manifest.json 存在漂移', manifestIssues.join('; '));
  } else {
    ok(`gate-manifest.json 与 .env.example 全部 ${Object.keys(manifest.services || {}).length} 个门控服务完全对齐`);
  }
}

// ---------------------------------------------------------------- 汇总
console.log(`\n${'-'.repeat(60)}`);
if (failures.length) {
  console.error(`FAILED: ${failures.length}/${checks} 项`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`OK: ${checks} 项配置契约检查全部通过`);
