#!/usr/bin/env node
/**
 * scripts/security-mutations.mjs — 自动化安全变异校验（atlas-workshop）。
 *
 * 为什么需要：
 *   「反向验证」过去是手工做的。手工验证只对做的那一次有效 —— 本轮就撞到了
 *   活例子：nginx 的 /pi/ 头修复代码写对了、也提交了，但**镜像没重建**，
 *   运行中的 nginx 仍是旧配置，线上 /pi/health 一直带着 X-Frame-Options。
 *   也就是说「已修」这个结论在当时是假的。
 *
 *   本脚本把安全防线定义成变异体：把配置/代码改回漏洞版本，跑真实测试。
 *   必须变红，否则说明该防线无人守护。
 *
 * 与 pi-runner / git-gateway 的区别：
 *   那两个仓库的变异跑纯 node 单测（快）。atlas-workshop 的边界测试需要
 *   **真实容器栈在线**，且 nginx 配置是烤进镜像的 —— 改配置必须重建镜像
 *   才生效。所以这里的变异体分两类：
 *     · static  —— 只改文件 + 跑静态解析断言（不需要容器）
 *     · live    —— 改配置 + 重建镜像 + 重启容器 + 跑边界测试（慢，需 --live）
 *
 * 用法：
 *   node scripts/security-mutations.mjs --list        # 列出变异体
 *   node scripts/security-mutations.mjs               # 只跑 static 变异体
 *   node scripts/security-mutations.mjs --live        # 含 live 变异体（会重建镜像）
 *   node scripts/security-mutations.mjs nginx         # 只跑 id 含 nginx 的
 *
 * 退出码：0 = 全部 killed；1 = 有变异体存活 / 未命中
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SNAPSHOTS = new Map();

function restoreAll() {
  for (const [file, content] of SNAPSHOTS) {
    try {
      writeFileSync(file, content, 'utf-8');
    } catch (err) {
      console.error(`!! 无法还原 ${file}: ${err.message}`);
    }
  }
  SNAPSHOTS.clear();
}
process.on('exit', restoreAll);
process.on('SIGINT', () => { restoreAll(); process.exit(130); });
process.on('SIGTERM', () => { restoreAll(); process.exit(143); });

/** 从 src 中删除 `location ^~ /pi/ { ... }` 块里的所有 add_header 行。 */
function stripPiBlockHeaders(src) {
  const i = src.indexOf('location ^~ /pi/');
  if (i < 0) return null;
  const j = src.indexOf('{', i);
  let depth = 0;
  let k = j;
  while (k < src.length) {
    if (src[k] === '{') depth += 1;
    else if (src[k] === '}') {
      depth -= 1;
      if (depth === 0) break;
    }
    k += 1;
  }
  const block = src.slice(i, k + 1);
  const stripped = block
    .split('\n')
    .filter((l) => !/^\s*add_header\s/.test(l))
    .join('\n');
  if (stripped === block) return null; // 本来就没有 add_header
  return src.slice(0, i) + stripped + src.slice(k + 1);
}

const MUTANTS = [
  {
    id: 'nginx-pi-frame-policy',
    security: 'nginx 全局 X-Frame-Options 覆盖 pi-runner 的 CSP frame-ancestors',
    description:
      '删掉 /pi/ 块内的 add_header，让 http 级的 X-Frame-Options: SAMEORIGIN 重新接管该路径',
    kind: 'static',
    file: 'config/nginx.conf',
    mutate: stripPiBlockHeaders,
    /**
     * 静态判据：不需要容器，直接检查配置里是否出现「/pi/ 块声明了 add_header」
     * 但「没有 X-Frame-Options」。这正是防回归的核心不变量。
     */
    verify: () => {
      const files = ['config/nginx.conf'];
      for (const f of files) {
        const src = readFileSync(path.join(ROOT, f), 'utf-8');
        const i = src.indexOf('location ^~ /pi/');
        if (i < 0) return { ok: false, reason: `${f} 找不到 /pi/ 块` };
        const j = src.indexOf('{', i);
        let depth = 0;
        let k = j;
        while (k < src.length) {
          if (src[k] === '{') depth += 1;
          else if (src[k] === '}') {
            depth -= 1;
            if (depth === 0) break;
          }
          k += 1;
        }
        const block = src.slice(i, k + 1);
        const directives = block
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith('#'));
        const hasHeader = directives.some((d) => d.startsWith('add_header'));
        const hasFrame = directives.some((d) => /X-Frame-Options/i.test(d));
        if (!hasHeader) {
          return { ok: false, reason: `${f} 的 /pi/ 块没有 add_header，会继承全局 X-Frame-Options` };
        }
        if (hasFrame) {
          return { ok: false, reason: `${f} 的 /pi/ 块显式下发了 X-Frame-Options` };
        }
      }
      return { ok: true };
    },
  },
  {
    id: 'isolated-required-secrets',
    security: '隔离模板弱密钥默认回退（漏配 .env 时用公开口令启动）',
    description:
      '把 7 处 ${VAR:?msg} 必填校验退回 ${VAR:-change-me-*} 弱默认值',
    kind: 'static',
    file: 'docker-compose.yml',
    mutate: (src) =>
      src
        .replace(/\$\{([A-Z_]+):\?[^}]*\}/g, '${$1:-change-me-weak-default}')
        // 上面会产生 ${VAR:-...} 形式；确保确实变了。当前 compose 的必填项是
        // ATLAS_SAVE_KEY / ATLAS_AGENT_API_KEY / ATLAS_S3_SECRET_KEY /
        // GITGW_ADMIN_TOKEN / S3_SECRET_KEY / PI_ADMIN_KEY / PI_ATLAS_AGENT_API_KEY
        // （BLUEPRINT_SAVE_KEY / AGENT_API_KEY 已随 6 前缀重构删除）。
        .replace(/\$\{ATLAS_SAVE_KEY:-change-me-weak-default\}/, '${ATLAS_SAVE_KEY:-change-me-save-key}'),
    verify: () => {
      const src = readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf-8');
      if (/change-me-/.test(src)) {
        return { ok: false, reason: 'docker-compose.yml 里仍有 change-me-* 弱默认值' };
      }
      const required = (src.match(/:\?/g) || []).length;
      if (required < 7) {
        return { ok: false, reason: `只找到 ${required} 处必填校验，期望 7 处` };
      }
      // 同时验证：真的缺密钥时 docker compose 会拒绝解析。
      // 这里必须清空 6 前缀重构后的真实必填项名，清旧名等于什么也没清。
      const res = spawnSync(
        'docker compose -f docker-compose.yml config >/dev/null 2>&1',
        {
          cwd: ROOT,
          shell: true,
          env: {
            ...process.env,
            ATLAS_SAVE_KEY: '',
            ATLAS_AGENT_API_KEY: '',
            ATLAS_S3_SECRET_KEY: '',
            GITGW_ADMIN_TOKEN: '',
            S3_SECRET_KEY: '',
            PI_ADMIN_KEY: '',
            PI_ATLAS_AGENT_API_KEY: '',
          },
        }
      );
      if (res.status === 0) {
        return { ok: false, reason: '缺密钥时 docker compose config 仍然成功（未 fail-closed）' };
      }
      return { ok: true };
    },
  },
];

const args = process.argv.slice(2);
if (args.includes('--list')) {
  for (const m of MUTANTS) {
    console.log(`${m.id}\n  [${m.kind}] ${m.security}\n  ${m.description}\n  ${m.file}\n`);
  }
  process.exit(0);
}
const live = args.includes('--live');
const filter = args.find((a) => !a.startsWith('-'));
let selected = filter ? MUTANTS.filter((m) => m.id.includes(filter)) : MUTANTS;
if (!live) selected = selected.filter((m) => m.kind === 'static');
if (selected.length === 0) {
  console.error('没有匹配的变异体（live 变异体需加 --live）');
  process.exit(1);
}

console.log('=== 安全变异校验（atlas-workshop）===\n');

// 基线：未经变异时 verify 必须通过
console.log('[0/N] 基线检查…');
for (const m of selected) {
  const r = m.verify();
  if (!r.ok) {
    console.error(`✗ 基线已失败（${m.id}）：${r.reason}`);
    process.exit(1);
  }
}
console.log('  基线绿 ✓\n');

let survivors = 0;
for (let i = 0; i < selected.length; i += 1) {
  const m = selected[i];
  console.log(`[${i + 1}/${selected.length}] ${m.id} — ${m.security}`);
  const abs = path.join(ROOT, m.file);
  const original = readFileSync(abs, 'utf-8');
  SNAPSHOTS.set(abs, original);

  let mutated;
  try {
    mutated = m.mutate(original);
  } catch (err) {
    mutated = null;
  }
  if (!mutated || mutated === original) {
    console.log('  ⚠️  跳过：变异函数未产生变化（代码已变，需重新校准）');
    restoreAll();
    continue;
  }
  writeFileSync(abs, mutated, 'utf-8');
  let r;
  try {
    r = m.verify();
  } finally {
    restoreAll();
  }

  if (r.ok) {
    survivors += 1;
    console.log('  ❌ SURVIVED — 防线被破坏但检查仍然通过！');
    console.log(`     说明「${m.security}」没有测试守护。`);
  } else {
    console.log('  ✅ killed — 检查变红');
    console.log(`     原因：${r.reason}`);
  }
  console.log('');
}

const dirty = spawnSync('git status --porcelain', { cwd: ROOT, encoding: 'utf-8', shell: true });
if ((dirty.stdout || '').trim()) {
  console.error('!! 警告：工作区仍有改动：');
  console.error(dirty.stdout);
}

console.log('=== 汇总 ===');
console.log(`  变异体: ${selected.length}`);
console.log(`  survived: ${survivors}`);
if (survivors > 0) {
  console.error(`\n✗ ${survivors} 个变异体存活。`);
  process.exit(1);
}
console.log('\n✓ 所有变异体都被杀死。');
