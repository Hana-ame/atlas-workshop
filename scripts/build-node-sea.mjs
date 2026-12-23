#!/usr/bin/env node
/**
 * @file scripts/build-node-sea.mjs
 * @description 跨平台 Node.js 22+ SEA (Single Executable Application) 打包器。
 * 将任意 Node.js 入口（先经 esbuild 打成单文件 CJS）注入当前平台 Node 22 运行时，产出独立可执行文件（Windows 为 .exe）。
 *
 * 用法：
 *   node scripts/build-node-sea.mjs --entry <entry.js|mjs|ts> --out <output-binary-path> [--name <label>] [--external <pkg1,pkg2>] [--dry-run]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
export const NODE_SEA_SENTINEL_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

export function planSeaBuild({ entry, out, platform = process.platform, externals = [] }) {
  if (!entry) throw new Error('缺少 --entry 入口文件路径');
  if (!out) throw new Error('缺少 --out 输出二进制路径');
  const isWin = platform === 'win32';
  const isMac = platform === 'darwin';
  const normalizedOut = isWin && !out.toLowerCase().endsWith('.exe') ? `${out}.exe` : out;

  const postjectArgs = [
    '--yes',
    'postject@1.0.0-alpha.6',
    normalizedOut,
    'NODE_SEA_BLOB',
    'sea-prep.blob',
    '--sentinel-fuse',
    NODE_SEA_SENTINEL_FUSE,
  ];
  if (isMac) {
    postjectArgs.push('--macho-segment-name', 'NODE_SEA');
  }

  return {
    entry: path.resolve(entry),
    out: path.resolve(normalizedOut),
    platform,
    isWin,
    isMac,
    externals: externals.filter(Boolean),
    postjectArgs,
  };
}

function runCmd(cmd, args, cwd) {
  const isWin = process.platform === 'win32';
  execFileSync(cmd, args, {
    cwd,
    stdio: 'inherit',
    shell: isWin && (cmd === 'npx' || cmd === 'npm'),
  });
}

export function buildSeaBinary(opts) {
  const plan = planSeaBuild(opts);
  if (opts.dryRun) {
    return plan;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-sea-'));
  try {
    const cjsBundle = path.join(tmpDir, 'bundle.cjs');
    const blobPath = path.join(tmpDir, 'sea-prep.blob');
    const seaConfigPath = path.join(tmpDir, 'sea-config.json');

    // 1. Bundle entry into a single CJS file (Node SEA requires CommonJS main)
    const esbuildArgs = [
      '--yes',
      'esbuild@0.25.0',
      plan.entry,
      '--bundle',
      '--platform=node',
      '--format=cjs',
      '--target=node22',
      `--outfile=${cjsBundle}`,
    ];
    for (const ext of plan.externals) {
      esbuildArgs.push(`--external:${ext}`);
    }
    runCmd('npx', esbuildArgs, tmpDir);

    // 2. Generate SEA preparation blob
    fs.writeFileSync(
      seaConfigPath,
      JSON.stringify(
        {
          main: cjsBundle,
          output: blobPath,
          disableExperimentalSEAWarning: true,
          useSnapshot: false,
          useCodeCache: false,
        },
        null,
        2
      ),
      'utf8'
    );
    runCmd(process.execPath, ['--experimental-sea-config', seaConfigPath], tmpDir);

    // 3. Copy current Node 22 binary to target output path
    fs.mkdirSync(path.dirname(plan.out), { recursive: true });
    fs.copyFileSync(process.execPath, plan.out);
    if (!plan.isWin) {
      fs.chmodSync(plan.out, 0o755);
    }

    // 4. Remove existing signature on macOS before injection
    if (plan.isMac) {
      runCmd('codesign', ['--remove-signature', plan.out], tmpDir);
    }

    // 5. Inject NODE_SEA_BLOB via postject
    const postjectArgs = plan.postjectArgs.map((a) => (a === 'sea-prep.blob' ? blobPath : a));
    runCmd('npx', postjectArgs, tmpDir);

    // 6. Ad-hoc re-sign on macOS so Apple Silicon allows execution
    if (plan.isMac) {
      runCmd('codesign', ['--sign', '-', plan.out], tmpDir);
    }

    return plan;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const getVal = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : '';
  };
  const externalsRaw = getVal('--external');
  return {
    entry: getVal('--entry'),
    out: getVal('--out'),
    externals: externalsRaw ? externalsRaw.split(',').map((s) => s.trim()).filter(Boolean) : [],
    dryRun: argv.includes('--dry-run'),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const parsed = parseCliArgs(process.argv.slice(2));
  const result = buildSeaBinary(parsed);
  if (parsed.dryRun) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`✓ Built SEA binary: ${result.out}`);
  }
}
