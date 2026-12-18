// scripts/lib/host-launcher-utils.mjs — Shared cross-platform host launcher utilities
// Extracted from the deprecated start-host-elyfn.mjs for start-host-pi-runner.mjs and unit tests.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

/** Parse key=value pairs from `.env` text without executing shell code. */
export function parseDotEnv(raw) {
  const out = {};
  for (const rawLine of String(raw || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = line.slice(eq + 1).trim();
    const quote = val[0];
    let parsedQuoted = false;
    if (quote === '"' || quote === "'") {
      let end = -1;
      for (let i = 1; i < val.length; i++) {
        if (val[i] === '\\' && quote === '"') {
          i += 1;
          continue;
        }
        if (val[i] === quote) {
          end = i;
          break;
        }
      }
      if (end > 0) {
        const inner = val.slice(1, end);
        val = quote === '"' ? inner.replace(/\\(["\\])/g, '$1') : inner;
        parsedQuoted = true;
      }
    }
    if (!parsedQuoted) {
      const hashIdx = val.search(/(^|\s)#/);
      if (hashIdx >= 0) val = val.slice(0, hashIdx).trim();
    }
    out[key] = val;
  }
  return out;
}

/** Merge `.env` file defaults into target env without overwriting existing exported variables. */
export function loadDotEnvDefaults(envFile, targetEnv = process.env, existsFn = fs.existsSync, readFn = fs.readFileSync) {
  if (!envFile || !existsFn(envFile)) return targetEnv;
  const parsed = parseDotEnv(readFn(envFile, 'utf-8'));
  for (const [key, val] of Object.entries(parsed)) {
    if (getEnvCaseInsensitive(targetEnv, key) === undefined) {
      targetEnv[key] = val;
    }
  }
  return targetEnv;
}

export function getEnvCaseInsensitive(env, targetKey) {
  if (!env || typeof env !== 'object') return undefined;
  if (env[targetKey] !== undefined) return env[targetKey];
  const upper = targetKey.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v !== undefined) return v;
  }
  return undefined;
}

export function splitHostPort(rawAddr) {
  const cleaned = String(rawAddr || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const idx = cleaned.lastIndexOf(':');
  if (idx <= 0) return { host: '', port: '' };
  const host = cleaned.slice(0, idx).replace(/^\[/, '').replace(/\]$/, '').trim();
  const port = cleaned.slice(idx + 1).trim();
  return { host, port };
}

function defaultIsExecutable(filePath, platform) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (platform === 'win32') return true;
    return (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/**
 * Resolve a CLI binary path across Linux/macOS/Windows without shelling out to `which` / `where`.
 * On Windows, prioritizes native `.exe`/`.com` before `.cmd`/`.bat` shims.
 */
export function findHostExecutable(
  binName,
  {
    platform = process.platform,
    env = process.env,
    extraDirs = [],
    isExecutableFn = (candidate) => defaultIsExecutable(candidate, platform),
  } = {}
) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const rawPath = getEnvCaseInsensitive(env, 'PATH') || '';
  const sep = platform === 'win32' ? ';' : ':';
  const dirs = [];
  const seen = new Set();

  const addDir = (dir) => {
    const trimmed = String(dir || '').trim().replace(/^"(.*)"$/, '$1');
    if (!trimmed) return;
    const norm = platform === 'win32' ? trimmed.toLowerCase() : trimmed;
    if (seen.has(norm)) return;
    seen.add(norm);
    dirs.push(trimmed);
  };

  for (const d of rawPath.split(sep)) addDir(d);

  if (platform === 'win32') {
    const appData = getEnvCaseInsensitive(env, 'APPDATA');
    const localAppData = getEnvCaseInsensitive(env, 'LOCALAPPDATA');
    const programFiles = getEnvCaseInsensitive(env, 'ProgramFiles') || 'C:\\Program Files';
    if (appData) addDir(pathApi.join(appData, 'npm'));
    if (localAppData) {
      addDir(pathApi.join(localAppData, 'Programs', 'Antigravity', 'bin'));
      addDir(pathApi.join(localAppData, 'Programs', 'GitHub CLI'));
    }
    addDir(pathApi.join(programFiles, 'GitHub CLI'));
    addDir(pathApi.join(programFiles, 'Git', 'cmd'));
  } else {
    addDir('/usr/local/bin');
    addDir('/opt/homebrew/bin');
    addDir('/usr/bin');
  }
  for (const d of extraDirs) addDir(d);

  let exts = [''];
  if (platform === 'win32') {
    if (/\.[A-Za-z0-9]+$/.test(binName)) {
      exts = [''];
    } else {
      const rawExt = getEnvCaseInsensitive(env, 'PATHEXT') || '.EXE;.COM;.CMD;.BAT';
      const parsed = rawExt
        .split(';')
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean);
      const priority = ['.exe', '.com', '.cmd', '.bat'];
      exts = Array.from(new Set([...priority, ...parsed]));
    }
  }

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = pathApi.join(dir, `${binName}${ext}`);
      if (isExecutableFn(candidate)) return candidate;
    }
  }
  return '';
}

/** Detect Docker Linux bridge (`docker0`) IPv4; fall back to `127.0.0.1` on Linux without `docker0`, or `0.0.0.0` on Windows/macOS so host.docker.internal works. */
export function detectDockerBridgeIp(interfaces = os.networkInterfaces(), platform = process.platform, ipProbeFn = null) {
  if (platform === 'linux') {
    if (interfaces && Array.isArray(interfaces.docker0)) {
      const v4 = interfaces.docker0.find((addr) => addr && addr.family === 'IPv4' && !addr.internal && addr.address);
      if (v4) return v4.address;
    }
    if (typeof ipProbeFn === 'function') {
      const probed = ipProbeFn();
      if (probed) return probed;
    }
    return '127.0.0.1';
  }
  return '0.0.0.0';
}

export function probeDocker0WithIpCli() {
  try {
    const out = execFileSync('ip', ['-4', '-o', 'addr', 'show', 'docker0'], {
      encoding: 'utf-8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = /\binet\s+([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)/.exec(out);
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

/**
 * Cross-platform non-destructive seeding of default Pi helper functions into `dstDir`.
 * Mirrors `scripts/seed-elyfn-defaults.sh` for Windows/macOS/Linux host-pi-runner runs.
 */
export function seedElyfnDefaults(srcDir, dstDir, fsOps = fs) {
  if (!srcDir || !fsOps.existsSync(srcDir)) return [];
  fsOps.mkdirSync(dstDir, { recursive: true });
  const seeded = [];
  for (const folderEntry of fsOps.readdirSync(srcDir, { withFileTypes: true })) {
    if (!folderEntry.isDirectory()) continue;
    const folder = folderEntry.name;
    const srcFolder = path.join(srcDir, folder);
    const dstFolder = path.join(dstDir, folder);
    fsOps.mkdirSync(dstFolder, { recursive: true });
    for (const fileEntry of fsOps.readdirSync(srcFolder, { withFileTypes: true })) {
      if (!fileEntry.isFile() || !fileEntry.name.endsWith('.js')) continue;
      const target = path.join(dstFolder, fileEntry.name);
      if (!fsOps.existsSync(target)) {
        fsOps.copyFileSync(path.join(srcFolder, fileEntry.name), target);
        seeded.push(`${folder}/${fileEntry.name}`);
      }
    }
  }
  return seeded;
}
