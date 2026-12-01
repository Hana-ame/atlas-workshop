#!/usr/bin/env node
// scripts/ci-env-contract.mjs — .env.example / compose / workflow 三方一致性守卫
//
// 起因：PI_FN_BASE_DIR 在 .env.example 里写着容器内路径，宿主机模式复制 .env 后
// 直接 mkdir 撞根目录；GIT_GATEWAY_OWNER 被代码读取却没人写进模板。这两类问题
// 都不会让单测变红，只有在真实部署时才炸。这个脚本把它们提前到 CI。
//
// 检查项：
//   1. docker-compose*.yml 里 ${VAR} 引用到的变量，必须在 .env.example 有声明
//   2. .env.example 不得有重复键（后一个会静默覆盖前一个）
//   3. workflow 里引用的 compose 文件与 scripts/* 必须真实存在
//   4. .env.example 不得出现像真密钥的值
//
// 零依赖，本地直接跑：node scripts/ci-env-contract.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_EXAMPLE = path.join(ROOT, '.env.example');
const WORKFLOWS_DIR = path.join(ROOT, '.github', 'workflows');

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
  return fs.readFileSync(p, 'utf8');
}

// ---------------------------------------------------------------- 1. 解析模板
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
// 只把「生效的」重复当错误：多处注释示例（如正文里顺带写出 KEY=1）是文档写法，
// 真正会静默覆盖的是两行未注释的 KEY=value。
let dup = 0;
let commentedDup = 0;
for (const [name, entries] of declared) {
  const active = entries.filter((e) => e.active);
  if (active.length > 1) {
    dup += 1;
    bad(`重复声明 ${name}`, `生效行 ${active.map((e) => e.line).join(', ')}`);
  } else if (entries.length > 2) {
    commentedDup += 1;
    console.log(`    · ${name} 出现在 ${entries.length} 处（均为注释示例，忽略）`);
  }
}
if (!dup) ok(`${declared.size} 个键无生效重复${commentedDup ? `（${commentedDup} 个键有多处注释示例）` : ''}`);

// ---------------------------------------------------------------- 2. compose 变量
console.log(`\n[2] docker-compose*.yml 引用的变量是否已在 .env.example 声明`);
const composeFiles = fs.readdirSync(ROOT).filter((f) => /^docker-compose.*\.ya?ml$/.test(f)).sort();
if (!composeFiles.length) bad('找不到任何 docker-compose*.yml');
const missingByFile = new Map();
for (const file of composeFiles) {
  const text = readText(path.join(ROOT, file));
  const refs = new Set();
  for (const m of text.matchAll(/\$\{([A-Z][A-Z0-9_]*)(?::[-+?]|\})/g)) refs.add(m[1]);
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

// ---------------------------------------------------------------- 3. workflow 引用
console.log(`\n[3] workflow 引用的 compose 与脚本是否存在`);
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

// ---------------------------------------------------------------- 4. 假密钥
console.log(`\n[4] .env.example 里是否有像真密钥的值`);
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

// ---------------------------------------------------------------- 5. REF 钉版本
// 四个子仓库的 commit 钉在三处：.env.example（compose 取值来源）、docker-compose.yml
// （无 .env 时的兜底）、Dockerfile（裸 docker build 时的 ARG 默认值）。
// 三处任何一处漂移都会让"可复现构建"变成谎言：最快踩到的形态是 .env.example 写着
// main，于是照 README 复制 .env 的人永远拿到浮动版本，而 Dockerfile 里那串 SHA 从未生效。
console.log(`\n[5] 子仓库 REF 三处是否一致（.env.example / compose / Dockerfile）`);
const REF_NAMES = ['ATLAS_REF', 'GIT_GATEWAY_REF', 'PI_RUNNER_REF', 'S3PROXY_REF'];
const composeMain = fs.existsSync(path.join(ROOT, 'docker-compose.yml'))
  ? readText(path.join(ROOT, 'docker-compose.yml'))
  : '';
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
  ok(`4 个子仓库 REF 三处一致`, REF_NAMES.map((n) => `${n}=${(declared.get(n) || []).find((e) => e.active)?.value.slice(0, 9)}`).join(', '));
}

// ---------------------------------------------------------------- 汇总
console.log(`\n${'-'.repeat(60)}`);
if (failures.length) {
  console.error(`FAILED: ${failures.length}/${checks} 项`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`OK: ${checks} 项配置契约检查全部通过`);
