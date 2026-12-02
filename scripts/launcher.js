#!/usr/bin/env node
// scripts/launcher.js — Zero-dependency pure Node.js process supervisor for atlas-workshop
// Replaces Python-based supervisord so the runtime container has ZERO Python dependencies.
// Enforces per-service minimal environment allowlists instead of leaking full process.env to every child.
'use strict';

const fs = require('fs');
const { spawn } = require('child_process');

function isLocalUpstream(val) {
  if (!val) return true;
  const cleaned = String(val).replace(/^https?:\/\//, '').replace(/\/.*$/, '').trim();
  return /^(127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)(:\d+)?$/i.test(cleaned);
}

function shouldStartBundled(flagEnv, upstreamEnv, defaultOn = true) {
  const flag = process.env[flagEnv];
  if (flag === 'false' || flag === '0') return false;
  if (flag === 'true' || flag === '1') return true;
  if (process.env[upstreamEnv] && !isLocalUpstream(process.env[upstreamEnv])) return false;
  return defaultOn;
}

const enableS3Storage =
  (process.env.ENABLE_S3_STORAGE === undefined ||
    process.env.ENABLE_S3_STORAGE === 'true' ||
    process.env.ENABLE_S3_STORAGE === '1') &&
  shouldStartBundled('START_S3_PROXY', 'S3_UPSTREAM', true);

const startAtlas = shouldStartBundled('START_ATLAS', 'ATLAS_UPSTREAM', true);
const startGitGateway = shouldStartBundled('START_GIT_GATEWAY', 'GIT_GATEWAY_UPSTREAM', true);

const startPiRunner =
  process.env.START_PI_RUNNER !== 'false' &&
  process.env.START_PI_RUNNER !== '0' &&
  process.env.DISABLE_BUNDLED_PI_RUNNER !== 'true' &&
  process.env.DISABLE_BUNDLED_PI_RUNNER !== '1' &&
  shouldStartBundled('START_PI_RUNNER', 'PI_RUNNER_UPSTREAM', true);

const nginxConfPath = fs.existsSync('/tmp/nginx.conf') ? '/tmp/nginx.conf' : '/etc/nginx/nginx.conf';

if (!startPiRunner) {
  console.log(
    `[launcher] Bundled pi-runner disabled: using external PI_RUNNER_UPSTREAM=${process.env.PI_RUNNER_UPSTREAM || 'pi-runner:4000'}`
  );
}

const BASE_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LANG',
  'LC_ALL',
  'TZ',
  'TMPDIR',
  'TEMP',
  'TMP',
  'NODE_ENV',
  'NODE_USE_ENV_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
];

const SERVICE_ENV_ALLOWLIST = {
  's3-proxy': ['S3_'],
  atlas: [
    'ATLAS_',
    'AUTH_',
    'STORAGE_',
    'S3_',
    'CSP_',
    'CORS_',
    'TRUST_',
    'ENABLE_THIRD_PARTY_PROXY',
    'ENABLE_S3_STORAGE',
    'PUBLIC_',
    'PORT',
    'HOST',
    'BIND_ADDR',
    'BLUEPRINT_SAVE_KEY',
    'AGENT_API_KEY',
    'PROXY_',
  ],
  'git-gateway': [
    'GITHUB_',
    'GIT_OWNER',
    'GIT_',
    'GH_',
    'PATCH_',
    'ADMIN_',
    'ALLOWED_REPOS',
    'REPO_RULES_FILE',
    'BLOCKED_PATCH_PATHS',
    'BLOCKED_PATCH_PATHS_',
    'CACHE_DIR',
    'MAX_CACHED_REPOS',
    'TEMP_DIR',
    'CONTENT_STORE_PATH',
    'CONTENT_DIR',
    'PUBLIC_BASE_URL',
    'TRUST_PROXY_HEADERS',
    'BIND_ADDR',
    'HOST',
    'PORT',
    'GATEWAY_',
    'USE_GH_CLI',
    'DEFAULT_BASE_BRANCH',
    'REPO_ALIASES',
  ],
  'pi-runner': [
    'PI_',
    'ELYFN_',
    'XDG_CONFIG_HOME',
    'XDG_CACHE_HOME',
    'GH_CLI_PATH',
    'GH_CONFIG_DIR',
    'OPENROUTER_API_KEY',
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'DEEPSEEK_API_KEY',
    'ATLAS_BASE_URL',
    'ATLAS_AGENT_API_KEY',
    'AGENT_API_KEY',
    'ATLAS_MCP_',
    'BWRAP_PATH',
    'AGY_',
    'CODEBUDDY_',
    'QODER_',
    'ZCODE_',
    'DSH_',
    'CLAUDE_',
    'CODEX_',
    'MUSE_',
    'OPENCODE_',
    'CURSOR_',
    'KIRO_',
    'ESBUILD_BINARY_PATH',
  ],
  nginx: [],
};

function buildServiceEnv(serviceName) {
  if (serviceName === 'nginx') {
    const out = {};
    for (const k of ['PATH', 'TZ']) {
      if (process.env[k] !== undefined) out[k] = process.env[k];
    }
    return out;
  }

  const allow = SERVICE_ENV_ALLOWLIST[serviceName] || [];
  const out = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (BASE_ENV_KEYS.includes(k)) {
      out[k] = v;
      continue;
    }
    if (allow.some((p) => (p.endsWith('_') ? k.startsWith(p) : k === p))) {
      out[k] = v;
    }
  }
  return out;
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
  ...(startAtlas
    ? [
        {
          name: 'atlas',
          cmd: 'node',
          args: ['/app/atlas/dist-server/server.mjs'],
          cwd: '/app/atlas',
        },
      ]
    : []),
  ...(startGitGateway
    ? [
        {
          name: 'git-gateway',
          cmd: 'node',
          args: ['/app/git-gateway/index.js'],
          cwd: '/app/git-gateway',
        },
      ]
    : []),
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
