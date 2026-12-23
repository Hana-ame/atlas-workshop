#!/usr/bin/env node
/**
 * @file scripts/install-fn-components.mjs
 * @description 将 atlas-workshop 中预置的高频 /fn 组件安装到运行中的 pi-runner / atlas-canvas（PUT /fn/:folder/:name.js）
 * 或非破坏性同步到本地 ELYFN_BASE_DIR，同时支持离线 --list 与 --check（执行各组件自带 testCases）。
 *
 * 用法：
 *   node scripts/install-fn-components.mjs --list
 *   node scripts/install-fn-components.mjs --check
 *   PI_FN_ADMIN_KEY=... node scripts/install-fn-components.mjs --target http://127.0.0.1:8787 [--only canvas/form-trigger,canvas/approval-gate]
 *   node scripts/install-fn-components.mjs --seed /data/pi/fn [--overwrite]
 */

import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKSHOP_ROOT = path.resolve(__dirname, '..');
const DEFAULT_SRC_DIR = path.join(WORKSHOP_ROOT, 'elyfn-functions');

const SEG_RE = /^[a-zA-Z0-9_-]+$/;

export function listFnComponents(srcDir = DEFAULT_SRC_DIR) {
  if (!fs.existsSync(srcDir)) return [];
  const items = [];
  for (const folderEntry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (!folderEntry.isDirectory() || !SEG_RE.test(folderEntry.name)) continue;
    const folderDir = path.join(srcDir, folderEntry.name);
    for (const fileEntry of fs.readdirSync(folderDir, { withFileTypes: true })) {
      if (!fileEntry.isFile() || !fileEntry.name.endsWith('.js')) continue;
      const name = fileEntry.name.slice(0, -3);
      if (!SEG_RE.test(name)) continue;
      items.push({
        id: `${folderEntry.name}/${name}`,
        folder: folderEntry.name,
        name,
        fileName: fileEntry.name,
        filePath: path.join(folderDir, fileEntry.name),
        endpoint: `/fn/${folderEntry.name}/${name}`,
      });
    }
  }
  return items.sort((a, b) => a.id.localeCompare(b.id));
}

export async function verifyFnComponents(components = listFnComponents()) {
  const req = createRequire(import.meta.url);
  const results = [];
  for (const comp of components) {
    delete req.cache[req.resolve(comp.filePath)];
    const mod = req(comp.filePath);
    if (typeof mod?.main !== 'function') {
      throw new Error(`组件 ${comp.id} 缺少导出的 main() 函数`);
    }
    const cases = Array.isArray(mod.testCases) ? mod.testCases : [];
    for (let i = 0; i < cases.length; i++) {
      const tc = cases[i];
      const actual = await mod.main(tc.input);
      assert.deepStrictEqual(actual, tc.expected, `组件 ${comp.id} testCases[${i}] 不匹配`);
    }
    results.push({ id: comp.id, casesPassed: cases.length });
  }
  return results;
}

export function seedFnComponentsToDir(dstDir, options = {}) {
  const srcDir = options.srcDir || DEFAULT_SRC_DIR;
  const overwrite = Boolean(options.overwrite);
  const onlySet = options.only ? new Set(options.only) : null;
  const components = listFnComponents(srcDir).filter((c) => !onlySet || onlySet.has(c.id));

  fs.mkdirSync(dstDir, { recursive: true });
  const installed = [];
  const skipped = [];

  for (const comp of components) {
    const folderOut = path.join(dstDir, comp.folder);
    fs.mkdirSync(folderOut, { recursive: true });
    const targetPath = path.join(folderOut, comp.fileName);
    if (!overwrite && fs.existsSync(targetPath)) {
      skipped.push(comp.id);
      continue;
    }
    fs.copyFileSync(comp.filePath, targetPath);
    installed.push(comp.id);
  }
  return { installed, skipped };
}

export async function installFnComponentsViaHttp(baseUrl, options = {}) {
  const srcDir = options.srcDir || DEFAULT_SRC_DIR;
  const adminKey = String(options.adminKey || process.env.PI_FN_ADMIN_KEY || '').trim();
  const onlySet = options.only ? new Set(options.only) : null;
  const components = listFnComponents(srcDir).filter((c) => !onlySet || onlySet.has(c.id));
  const cleanBase = String(baseUrl || '').replace(/\/+$/, '');
  if (!cleanBase) throw new Error('必须提供 --target 目标基址（如 http://127.0.0.1:8787）');

  const deployed = [];
  for (const comp of components) {
    const code = fs.readFileSync(comp.filePath, 'utf8');
    const url = `${cleanBase}/fn/${comp.folder}/${comp.fileName}`;
    const headers = {
      'Content-Type': 'application/javascript; charset=utf-8',
      Accept: 'application/json',
    };
    if (adminKey) headers.Authorization = `Bearer ${adminKey}`;

    const resp = await fetch(url, { method: 'PUT', headers, body: code });
    const text = await resp.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }
    if (!resp.ok) {
      throw new Error(`安装组件 ${comp.id} 失败 (HTTP ${resp.status}): ${parsed?.error || text}`);
    }
    deployed.push({ id: comp.id, status: resp.status, endpoint: parsed?.endpoint || comp.endpoint });
  }
  return deployed;
}

async function runCli() {
  const args = process.argv.slice(2);
  const hasFlag = (f) => args.includes(f);
  const readVal = (f) => {
    const idx = args.indexOf(f);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : '';
  };

  const onlyRaw = readVal('--only');
  const only = onlyRaw ? onlyRaw.split(',').map((s) => s.trim()).filter(Boolean) : null;
  const all = listFnComponents().filter((c) => !only || only.includes(c.id));

  if (hasFlag('--list')) {
    for (const c of all) {
      console.log(`${c.id}\t->\tPOST ${c.endpoint}`);
    }
    return;
  }

  if (hasFlag('--check')) {
    const res = await verifyFnComponents(all);
    for (const r of res) {
      console.log(`✓ ${r.id} (${r.casesPassed} testCases passed)`);
    }
    return;
  }

  const seedDir = readVal('--seed');
  if (seedDir) {
    const out = seedFnComponentsToDir(seedDir, { only, overwrite: hasFlag('--overwrite') });
    console.log(`seeded: ${out.installed.length}, skipped: ${out.skipped.length}`);
    return;
  }

  const target = readVal('--target');
  if (target) {
    const out = await installFnComponentsViaHttp(target, { only });
    for (const d of out) {
      console.log(`✓ installed ${d.id} -> ${d.endpoint} (HTTP ${d.status})`);
    }
    return;
  }

  console.log('Usage: node scripts/install-fn-components.mjs [--list | --check | --target <url> | --seed <dir>] [--only a/b,c/d]');
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runCli().catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}
