#!/usr/bin/env node
// scripts/launcher.js — Zero-dependency pure Node.js process supervisor for atlas-workshop
// Replaces Python-based supervisord so the runtime container has ZERO Python dependencies.
'use strict';

const fs = require('fs');
const { spawn } = require('child_process');

const startElyfn =
  process.env.START_ELYFN !== 'false' &&
  process.env.START_ELYFN !== '0' &&
  process.env.DISABLE_BUNDLED_ELYFN !== 'true' &&
  process.env.DISABLE_BUNDLED_ELYFN !== '1';

const enableS3Storage =
  process.env.ENABLE_S3_STORAGE === undefined ||
  process.env.ENABLE_S3_STORAGE === 'true' ||
  process.env.ENABLE_S3_STORAGE === '1';

const startPiRunner =
  process.env.START_PI_RUNNER !== 'false' &&
  process.env.START_PI_RUNNER !== '0' &&
  process.env.DISABLE_BUNDLED_PI_RUNNER !== 'true' &&
  process.env.DISABLE_BUNDLED_PI_RUNNER !== '1';

const nginxConfPath = fs.existsSync('/tmp/nginx.conf') ? '/tmp/nginx.conf' : '/etc/nginx/nginx.conf';

if (!startElyfn) {
  console.log(
    `[launcher] Bundled elyfn disabled: using external ELYFN_UPSTREAM=${process.env.ELYFN_UPSTREAM || 'elyfn:3000'}`
  );
}
if (!startPiRunner) {
  console.log(
    `[launcher] Bundled pi-runner disabled: using external PI_RUNNER_UPSTREAM=${process.env.PI_RUNNER_UPSTREAM || 'pi-runner:4000'}`
  );
}

const COMMON_ENV_KEYS = [
  'PATH',
  'HOME',
  'NODE_ENV',
  'TZ',
  'LANG',
  'LC_ALL',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_USE_ENV_PROXY',
];

function pickEnv(keys, prefixes = []) {
  const out = {};
  for (const k of keys) {
    if (process.env[k] !== undefined) out[k] = process.env[k];
  }
  if (prefixes.length > 0) {
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (prefixes.some((p) => k.startsWith(p))) {
        out[k] = v;
      }
    }
  }
  return out;
}

function buildServiceEnv(serviceName) {
  switch (serviceName) {
    case 's3-proxy':
      return pickEnv(['PATH', 'HOME', 'TZ', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy']);

    case 'atlas':
      return pickEnv(
        [
          ...COMMON_ENV_KEYS,
          'PORT',
          'ATLAS_HOST',
          'ATLAS_PORT',
          'ATLAS_DATA_DIR',
          'TRUST_PROXY',
          'BLUEPRINT_SAVE_KEY',
          'AGENT_API_KEY',
          'AUTH_SESSION_SECRET',
          'CORS_ALLOWED_ORIGINS',
          'PROXY_UPSTREAM_BASE_URL',
          'PROXY_ALLOWED_HOSTS',
          'PROXY_API_KEY',
          'PROXY_API_KEY_HEADER',
          'PROXY_ACCESS_KEY',
          'PROXY_RATE_LIMIT_PER_MIN',
          'ENABLE_S3_STORAGE',
          'ENABLE_THIRD_PARTY_PROXY',
          'S3_ENDPOINT',
          'S3_REGION',
          'S3_BUCKET',
          'S3_ACCESS_KEY',
          'S3_SECRET_KEY',
        ],
        ['STORAGE_']
      );

    case 'elyfn':
      return pickEnv(
        [...COMMON_ENV_KEYS, 'AGY_PATH', 'PI_PATH', 'GH_CLI_PATH'],
        ['ELYFN_']
      );

    case 'git-gateway':
      return pickEnv([
        ...COMMON_ENV_KEYS,
        'GATEWAY_HOST',
        'GATEWAY_PORT',
        'CONTENT_DIR',
        'REPO_RULES_FILE',
        'TRUST_PROXY_HEADERS',
        'GH_CONFIG_DIR',
        'GH_CLI_PATH',
        'PUBLIC_BASE_URL',
        'ADMIN_TOKEN',
        'PATCH_API_KEY',
        'PATCH_KEYS',
        'GH_TOKEN',
        'GITHUB_TOKEN',
        'USE_GH_CLI',
        'DEFAULT_BASE_BRANCH',
        'REPO_ALIASES',
      ]);

    case 'pi-runner':
      return pickEnv(
        [
          ...COMMON_ENV_KEYS,
          'ATLAS_BASE_URL',
          'ATLAS_AGENT_API_KEY',
          'ATLAS_MCP_CMD',
          'ATLAS_MCP_ARGS',
          'DEEPSEEK_API_KEY',
          'OPENAI_API_KEY',
          'ANTHROPIC_API_KEY',
          'GEMINI_API_KEY',
          'OPENROUTER_API_KEY',
        ],
        ['PI_']
      );

    case 'nginx':
      return pickEnv(['PATH', 'TZ']);

    default:
      return pickEnv(['PATH', 'HOME', 'NODE_ENV', 'TZ']);
  }
}

const SERVICES = [
  ...(enableS3Storage && fs.existsSync('/usr/local/bin/s3-proxy')
    ? [
        {
          name: 's3-proxy',
          cmd: '/usr/local/bin/s3-proxy',
          args: ['-config', '/data/s3/config.json'],
          cwd: '/data/s3',
        },
      ]
    : []),
  {
    name: 'atlas',
    cmd: 'node',
    args: ['/app/atlas/dist-server/server.mjs'],
    cwd: '/app/atlas',
  },
  ...(startElyfn
    ? [
        {
          name: 'elyfn',
          cmd: 'node',
          args: ['/app/elyfn/index.js'],
          cwd: '/app/elyfn',
        },
      ]
    : []),
  {
    name: 'git-gateway',
    cmd: 'node',
    args: ['/app/git-gateway/index.js'],
    cwd: '/app/git-gateway',
  },
  ...(startPiRunner
    ? [
        {
          name: 'pi-runner',
          cmd: 'node',
          args: ['/app/pi-runner/index.js'],
          cwd: '/app/pi-runner',
        },
      ]
    : []),
  {
    name: 'nginx',
    cmd: '/usr/sbin/nginx',
    args: ['-c', nginxConfPath, '-g', 'daemon off;'],
    cwd: '/',
    delayMs: 600,
  },
];

const STABLE_RESET_MS = 60_000;
const children = new Map();
let shuttingDown = false;

function startService(svc, attempt = 0) {
  if (shuttingDown) return;
  let currentAttempt = attempt;
  let handled = false;

  const child = spawn(svc.cmd, svc.args, {
    cwd: svc.cwd,
    env: buildServiceEnv(svc.name),
    stdio: 'inherit',
  });
  children.set(svc.name, child);

  const stableTimer = setTimeout(() => {
    currentAttempt = 0;
  }, STABLE_RESET_MS);
  stableTimer.unref();

  const scheduleRestart = (reason) => {
    if (handled) return;
    handled = true;
    clearTimeout(stableTimer);
    children.delete(svc.name);
    if (shuttingDown) {
      if (children.size === 0) process.exit(0);
      return;
    }
    const backoffMs = Math.min(5000, 500 * Math.pow(2, Math.min(currentAttempt, 4)));
    console.error(`[launcher] ${svc.name} ${reason}; restarting in ${backoffMs}ms...`);
    setTimeout(() => startService(svc, currentAttempt + 1), backoffMs).unref();
  };

  child.on('exit', (code, signal) => {
    scheduleRestart(`exited (code=${code}, signal=${signal})`);
  });

  child.on('error', (err) => {
    console.error(`[launcher] failed to spawn ${svc.name}: ${err.message}`);
    scheduleRestart(`spawn error (${err.message})`);
  });
}

for (const svc of SERVICES) {
  if (svc.delayMs) {
    setTimeout(() => startService(svc), svc.delayMs);
  } else {
    startService(svc);
  }
}

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[launcher] received ${signal}, stopping all services...`);
  for (const [name, child] of children.entries()) {
    try {
      child.kill('SIGTERM');
    } catch {
      console.warn(`[launcher] unable to signal ${name}`);
    }
  }
  if (children.size === 0) {
    process.exit(0);
  }
  setTimeout(() => {
    for (const child of children.values()) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    process.exit(0);
  }, 10000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
