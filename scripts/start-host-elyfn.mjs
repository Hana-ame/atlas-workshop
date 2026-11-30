#!/usr/bin/env node
// scripts/start-host-elyfn.mjs — Cross-platform host-deployed `elyfn` launcher (Linux, macOS, Windows)
// Lets host `elyfn` expose host Node.js & host CLIs (agy / pi / gh) to Docker nginx (:8080 -> ELYFN_UPSTREAM)
// without mounting incompatible host binaries across OS/ABI boundaries.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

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

/** Detect Docker Linux bridge (`docker0`) IPv4; return `0.0.0.0` on Windows/macOS so host.docker.internal works. */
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
 * Cross-platform non-destructive seeding of default `elyfn` functions into `dstDir`.
 * Mirrors `scripts/seed-elyfn-defaults.sh` for Windows/macOS/Linux host-elyfn runs.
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

export function resolveHostElyfnPlan({
  workshopDir,
  env = process.env,
  platform = process.platform,
  interfaces = os.networkInterfaces(),
  existsFn = fs.existsSync,
  isExecutableFn = undefined,
} = {}) {
  const pathApi = platform === 'win32' ? path.win32 : path;
  const resolvedWorkshop = pathApi.resolve(workshopDir);
  const elyfnDir = getEnvCaseInsensitive(env, 'ELYFN_DIR') || pathApi.resolve(resolvedWorkshop, '..', 'elyfn');

  const checkExec = isExecutableFn || ((p) => defaultIsExecutable(p, platform));
  const agyPath = getEnvCaseInsensitive(env, 'AGY_PATH') || findHostExecutable('agy', { platform, env, isExecutableFn: checkExec });
  const piPath = getEnvCaseInsensitive(env, 'PI_PATH') || findHostExecutable('pi', { platform, env, isExecutableFn: checkExec });
  const ghCliPath = getEnvCaseInsensitive(env, 'GH_CLI_PATH') || findHostExecutable('gh', { platform, env, isExecutableFn: checkExec });

  const baseDir = getEnvCaseInsensitive(env, 'HOST_ELYFN_BASE_DIR') || pathApi.join(resolvedWorkshop, 'data', 'host-elyfn');
  const socketPath = String(getEnvCaseInsensitive(env, 'ELYFN_SOCKET') || '').trim();
  const warnings = [];

  let listenDesc = '';
  const childEnv = { ...env };
  if (agyPath) childEnv.AGY_PATH = agyPath;
  if (piPath) childEnv.PI_PATH = piPath;
  if (ghCliPath) childEnv.GH_CLI_PATH = ghCliPath;
  childEnv.ELYFN_BASE_DIR = baseDir;

  if (socketPath) {
    if (platform === 'win32') {
      warnings.push('ELYFN_SOCKET Unix domain socket cannot cross Windows host <-> Linux Docker container boundary; omit ELYFN_SOCKET to use host.docker.internal:3000.');
    }
    childEnv.ELYFN_SOCKET = socketPath;
    childEnv.ELYFN_SOCKET_MODE = String(getEnvCaseInsensitive(env, 'ELYFN_SOCKET_MODE') || '0666');
    listenDesc = `unix:${socketPath} (mode=${childEnv.ELYFN_SOCKET_MODE})`;
  } else {
    const addrParts = splitHostPort(getEnvCaseInsensitive(env, 'ELYFN_ADDR') || '');
    const bindHost =
      addrParts.host ||
      String(getEnvCaseInsensitive(env, 'ELYFN_HOST') || '').trim() ||
      detectDockerBridgeIp(interfaces, platform, isExecutableFn ? null : probeDocker0WithIpCli);
    const port = addrParts.port || String(getEnvCaseInsensitive(env, 'ELYFN_PORT') || '3000');
    childEnv.ELYFN_HOST = bindHost;
    childEnv.ELYFN_PORT = port;
    listenDesc = `http://${bindHost}:${port}`;
  }

  const adminKey = String(getEnvCaseInsensitive(env, 'ELYFN_ADMIN_KEY') || '');
  if (!adminKey || adminKey.startsWith('change-me-')) {
    warnings.push('ELYFN_ADMIN_KEY is empty or default placeholder; update .env before untrusted network access.');
  }

  if (platform === 'win32') {
    const ghHostDir = String(getEnvCaseInsensitive(env, 'GH_HOST_CONFIG_DIR') || '').trim();
    const appData = getEnvCaseInsensitive(env, 'APPDATA') || '';
    const ghWinHosts = appData ? pathApi.join(appData, 'GitHub CLI', 'hosts.yml') : '';
    if (!ghHostDir && ghWinHosts && existsFn(ghWinHosts)) {
      const fwd = pathApi.dirname(ghWinHosts).replace(/\\/g, '/');
      warnings.push(`Windows GitHub CLI detected at ${ghWinHosts}; set GH_HOST_CONFIG_DIR="${fwd}" (or GH_TOKEN) in .env if Docker git-gateway needs host gh credentials.`);
    }
  }

  return {
    elyfnDir,
    baseDir,
    socketPath,
    listenDesc,
    agyPath,
    piPath,
    ghCliPath,
    workerAllow: String(getEnvCaseInsensitive(env, 'ELYFN_WORKER_ENV_ALLOW') || '').trim(),
    warnings,
    childEnv,
  };
}

export function startHostElyfn() {
  const scriptDir = path.dirname(fs.realpathSync(process.argv[1]));
  const workshopDir = path.resolve(scriptDir, '..');
  const env = { ...process.env };
  loadDotEnvDefaults(path.join(workshopDir, '.env'), env);

  const nodeMajor = Number.parseInt(process.versions.node.split('.')[0], 10);
  if (nodeMajor < 18) {
    console.error(`[ERROR] Node.js >= 18 is required (found ${process.version}).`);
    process.exit(1);
  }

  const plan = resolveHostElyfnPlan({ workshopDir, env });

  if (!fs.existsSync(path.join(plan.elyfnDir, 'index.js'))) {
    console.error(`[ERROR] Could not locate elyfn at '${plan.elyfnDir}'.`);
    console.error('        Clone https://github.com/Hana-ame/elyfn next to atlas-workshop or set ELYFN_DIR=/path/to/elyfn.');
    process.exit(1);
  }
  if (!fs.existsSync(path.join(plan.elyfnDir, 'node_modules'))) {
    console.error(`[ERROR] Missing dependencies in '${path.join(plan.elyfnDir, 'node_modules')}'. Run: npm install (inside ${plan.elyfnDir})`);
    process.exit(1);
  }

  if (plan.socketPath) {
    fs.mkdirSync(path.dirname(plan.socketPath), { recursive: true });
  }
  fs.mkdirSync(plan.baseDir, { recursive: true });
  const seeded = seedElyfnDefaults(path.join(workshopDir, 'elyfn-functions'), plan.baseDir);
  for (const item of seeded) {
    console.log(`[seed-elyfn] seeded default function: ${item}`);
  }

  console.log(`[host-elyfn] platform:    ${process.platform} (${os.arch()})`);
  console.log(`[host-elyfn] dir:         ${plan.elyfnDir}`);
  console.log(`[host-elyfn] data:        ${plan.baseDir}`);
  console.log(`[host-elyfn] listen:      ${plan.listenDesc}`);
  console.log(`[host-elyfn] node:        ${process.version} (${process.execPath})`);
  console.log(`[host-elyfn] AGY_PATH:    ${plan.agyPath || '<not found - set AGY_PATH if installed elsewhere>'}`);
  console.log(`[host-elyfn] PI_PATH:     ${plan.piPath || '<not found - install pi or set PI_PATH in .env>'}`);
  console.log(`[host-elyfn] GH_CLI_PATH: ${plan.ghCliPath || '<not found - install gh or set GH_CLI_PATH/GH_TOKEN>'}`);

  if (!plan.workerAllow) {
    const sample = process.platform === 'win32' ? 'USERPROFILE,APPDATA,LOCALAPPDATA' : 'HOME,GH_CONFIG_DIR';
    console.log('[host-elyfn] Worker secret isolation active: host env stripped except PATH/AGY_PATH/PI_PATH/GH_CLI_PATH + ELYFN_FN_*.');
    console.log(`             To let elyfn functions run authenticated host CLIs, set: ELYFN_WORKER_ENV_ALLOW=${sample}`);
  } else {
    console.log(`[host-elyfn] ELYFN_WORKER_ENV_ALLOW=${plan.workerAllow}`);
  }

  for (const w of plan.warnings) {
    console.warn(`[WARN] ${w}`);
  }

  const child = spawn(process.execPath, [path.join(plan.elyfnDir, 'index.js')], {
    cwd: plan.elyfnDir,
    env: plan.childEnv,
    stdio: 'inherit',
  });

  const forwardSignal = (sig) => {
    try {
      child.kill(sig);
    } catch {
      // ignore if already exited
    }
  };
  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGTERM', () => forwardSignal('SIGTERM'));

  child.on('exit', (code, signal) => {
    if (signal) process.exit(1);
    process.exit(code ?? 0);
  });
}

if (process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url) {
  startHostElyfn();
}
