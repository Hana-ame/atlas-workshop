#!/usr/bin/env node
// scripts/start-host-pi-runner.mjs — Cross-platform host-deployed `pi-runner` launcher (Linux, macOS, Windows)
// Runs `pi-runner` (with embedded function runtime) natively on the host so Admin sessions and functions
// can use host-installed CLIs (`pi` / `gh` / `agy`) while Docker Atlas (:8787 -> ATLAS_PI_UPSTREAM) proxies cleanly.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  detectDockerBridgeIp,
  findHostExecutable,
  getEnvCaseInsensitive,
  loadDotEnvDefaults,
  probeDocker0WithIpCli,
  seedElyfnDefaults,
  splitHostPort,
} from './lib/host-launcher-utils.mjs';

function probePiVersionSync(piBin, platform = process.platform) {
  const opts = { encoding: 'utf-8', timeout: 4000, stdio: ['ignore', 'pipe', 'pipe'] };
  try {
    if (platform !== 'win32' || /\.(exe|com)$/i.test(piBin)) {
      return execFileSync(piBin, ['--version'], opts).trim().split(/\r?\n/)[0] || 'detected';
    }
    if (/[\r\n\0&|<>^%!]/.test(piBin)) return '';
    const q = `"${piBin.replace(/"/g, '\\"')}"`;
    return execFileSync('cmd.exe', ['/d', '/s', '/c', `"${q} --version"`], { ...opts, windowsVerbatimArguments: true })
      .trim()
      .split(/\r?\n/)[0] || 'detected';
  } catch {
    return '';
  }
}

export function resolveHostPiRunnerPlan({
  workshopDir,
  env = process.env,
  platform = process.platform,
  isExecutableFn = undefined,
} = {}) {
  const pathApi = platform === 'win32' ? path.win32 : path;
  const resolvedWorkshop = pathApi.resolve(workshopDir);
  const piRunnerDir = getEnvCaseInsensitive(env, 'PI_RUNNER_DIR') || pathApi.resolve(resolvedWorkshop, '..', 'pi-runner');

  // PI_BIN_PATH 是 pi-runner config.js 读取的权威名；PI_PATH 仅作历史回落。
  const explicitPi = String(
    getEnvCaseInsensitive(env, 'PI_BIN_PATH') || getEnvCaseInsensitive(env, 'PI_PATH') || '',
  ).trim();
  const detectedPi =
    explicitPi && explicitPi !== 'pi'
      ? explicitPi
      : findHostExecutable('pi', { platform, env, isExecutableFn }) || explicitPi || 'pi';

  // PI_BIND_ADDR 是权威名；PI_RUNNER_HOST/PORT 仍被 config.js 接受为回落（拆开后两段都要有）。
  const rawBindAddr = String(getEnvCaseInsensitive(env, 'PI_BIND_ADDR') || '').trim();
  const addrParts = splitHostPort(rawBindAddr);
  const bindHost =
    addrParts.host ||
    String(getEnvCaseInsensitive(env, 'PI_RUNNER_HOST') || '').trim() ||
    detectDockerBridgeIp(undefined, platform, platform === 'linux' ? probeDocker0WithIpCli : null) ||
    '127.0.0.1';
  const port =
    addrParts.port ||
    String(getEnvCaseInsensitive(env, 'PI_RUNNER_PORT') || '').trim() ||
    '4000';
  const dataDir =
    getEnvCaseInsensitive(env, 'PI_HOST_DATA_DIR') ||
    getEnvCaseInsensitive(env, 'HOST_PI_RUNNER_DATA_DIR') ||
    pathApi.join(resolvedWorkshop, 'data', 'host-pi-runner');
  // PI_FN_BASE_DIR in .env points at the in-container path (/data/pi-runner/functions).
  // Honouring it on the host would mkdir straight into the filesystem root and fail with
  // EACCES for any non-root user (CI runners included), so host mode accepts only
  // PI_HOST_FN_BASE_DIR / HOST_PI_FN_BASE_DIR, or an absolute PI_FN_BASE_DIR that lives inside dataDir.
  const rawFnBaseDir = String(getEnvCaseInsensitive(env, 'PI_FN_BASE_DIR') || '').trim();
  const isInsideDataDir = (candidate) => {
    if (!candidate || !pathApi.isAbsolute(candidate)) return false;
    const rel = pathApi.relative(dataDir, pathApi.resolve(candidate));
    return rel === '' || (!rel.startsWith('..') && !pathApi.isAbsolute(rel));
  };
  const hostFnBaseOverride =
    String(getEnvCaseInsensitive(env, 'PI_HOST_FN_BASE_DIR') || '').trim() ||
    String(getEnvCaseInsensitive(env, 'HOST_PI_FN_BASE_DIR') || '').trim();
  const fnBaseDir =
    hostFnBaseOverride || (isInsideDataDir(rawFnBaseDir) ? rawFnBaseDir : pathApi.join(dataDir, 'functions'));

  const atlasBindParts = splitHostPort(String(getEnvCaseInsensitive(env, 'ATLAS_BIND_ADDR') || '').trim());
  const hostPort =
    atlasBindParts.port ||
    String(getEnvCaseInsensitive(env, 'ATLAS_PORT') || getEnvCaseInsensitive(env, 'HOST_PORT') || '8787');
  const atlasBaseUrl =
    String(getEnvCaseInsensitive(env, 'PI_ATLAS_BASE_URL') || '').trim() ||
    String(getEnvCaseInsensitive(env, 'ATLAS_BASE_URL') || '').trim() ||
    `http://127.0.0.1:${hostPort}`;

  const warnings = [];
  if (rawFnBaseDir && !hostFnBaseOverride && !isInsideDataDir(rawFnBaseDir)) {
    warnings.push(
      `已忽略 PI_FN_BASE_DIR=${rawFnBaseDir}（容器内路径，宿主机不可写），改用 ${fnBaseDir}；如需自定义请设置 PI_HOST_FN_BASE_DIR。`,
    );
  }
  const adminKey = String(getEnvCaseInsensitive(env, 'PI_ADMIN_KEY') || '').trim();
  if (!adminKey || /^change-me-/i.test(adminKey)) {
    warnings.push('PI_ADMIN_KEY 未设置或仍为默认占位值（已与 ATLAS_AGENT_API_KEY 独立分离），管理员接口将返回 403/401！');
  }

  const FOREIGN_SERVICE_PREFIXES = ['ATLAS_', 'GITGW_', 'S3_', 'SANDBOX_'];
  const filteredEnv = {};
  for (const [k, v] of Object.entries(env)) {
    const ku = k.toUpperCase();
    if (FOREIGN_SERVICE_PREFIXES.some((p) => ku.startsWith(p))) continue;
    filteredEnv[k] = v;
  }
  const childEnv = {
    ...filteredEnv,
    PI_BIN_PATH: detectedPi,
    PI_BIND_ADDR: `${bindHost}:${port}`,
    PI_RUNNER_HOST: bindHost,
    PI_RUNNER_PORT: port,
    PI_DATA_DIR: dataDir,
    PI_FN_BASE_DIR: fnBaseDir,
    PI_ATLAS_BASE_URL: atlasBaseUrl,
  };

  return {
    piRunnerDir,
    dataDir,
    fnBaseDir,
    listenDesc: `http://${bindHost}:${port}`,
    atlasBaseUrl,
    piPath: detectedPi,
    warnings,
    childEnv,
  };
}

export function startHostPiRunner() {
  const scriptDir = path.dirname(fs.realpathSync(process.argv[1]));
  const workshopDir = path.resolve(scriptDir, '..');
  const env = { ...process.env };
  loadDotEnvDefaults(path.join(workshopDir, '.env'), env);

  const nodeMajor = Number.parseInt(process.versions.node.split('.')[0], 10);
  if (nodeMajor < 18) {
    console.error(`[ERROR] Node.js >= 22.19 recommended for Pi Agent (found ${process.version}).`);
    process.exit(1);
  }

  const plan = resolveHostPiRunnerPlan({ workshopDir, env });

  if (!fs.existsSync(path.join(plan.piRunnerDir, 'index.js'))) {
    console.error(`[ERROR] Could not locate pi-runner at '${plan.piRunnerDir}'.`);
    console.error('        Clone https://github.com/Hana-ame/pi-runner next to atlas-workshop or set PI_RUNNER_DIR=/path/to/pi-runner.');
    process.exit(1);
  }

  fs.mkdirSync(plan.dataDir, { recursive: true });
  fs.mkdirSync(plan.fnBaseDir, { recursive: true });
  const seeded = seedElyfnDefaults(path.join(workshopDir, 'elyfn-functions'), plan.fnBaseDir);
  for (const item of seeded) {
    console.log(`[seed-elyfn] seeded default function: ${item}`);
  }

  console.log(`[host-pi-runner] platform: ${process.platform} (${os.arch()})`);
  console.log(`[host-pi-runner] dir:      ${plan.piRunnerDir}`);
  console.log(`[host-pi-runner] data:     ${plan.dataDir}`);
  console.log(`[host-pi-runner] fn-dir:   ${plan.fnBaseDir}`);
  console.log(`[host-pi-runner] listen:   ${plan.listenDesc}`);
  console.log(`[host-pi-runner] atlas:    ${plan.atlasBaseUrl}`);
  console.log(`[host-pi-runner] node:     ${process.version} (${process.execPath})`);

  const piVer = probePiVersionSync(plan.piPath);
  if (piVer) {
    console.log(`[host-pi-runner] PI_BIN_PATH: ${plan.piPath} (${piVer})`);
  } else {
    console.warn(`[WARN] 宿主机未检测到 pi CLI (${plan.piPath})！`);
    console.warn('       请单独安装：npm install -g --ignore-scripts @earendil-works/pi-coding-agent');
    console.warn('       或在 Atlas 画布 PiAgentBlock 中通过内置函数执行安装。');
  }

  for (const w of plan.warnings) {
    console.warn(`[WARN] ${w}`);
  }

  const child = spawn(process.execPath, [path.join(plan.piRunnerDir, 'index.js')], {
    cwd: plan.piRunnerDir,
    env: plan.childEnv,
    stdio: 'inherit',
  });

  const forwardSignal = (sig) => {
    try {
      child.kill(sig);
    } catch {
      // ignore if exited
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
  startHostPiRunner();
}
