#!/usr/bin/env node
// scripts/launcher.js — Zero-dependency pure Node.js process supervisor for atlas-workshop
// Replaces Python-based supervisord so the runtime container has ZERO Python dependencies.
'use strict';

const fs = require('fs');
const { spawn } = require('child_process');

const disableBundledElyfn =
  process.env.DISABLE_BUNDLED_ELYFN === 'true' || process.env.DISABLE_BUNDLED_ELYFN === '1';
const enableS3Storage =
  process.env.ENABLE_S3_STORAGE === undefined ||
  process.env.ENABLE_S3_STORAGE === 'true' ||
  process.env.ENABLE_S3_STORAGE === '1';
const disableBundledPiRunner =
  process.env.DISABLE_BUNDLED_PI_RUNNER === 'true' || process.env.DISABLE_BUNDLED_PI_RUNNER === '1';
const nginxConfPath = fs.existsSync('/tmp/nginx.conf') ? '/tmp/nginx.conf' : '/etc/nginx/nginx.conf';

if (disableBundledElyfn) {
  console.log(
    `[launcher] DISABLE_BUNDLED_ELYFN active: skipping bundled elyfn, using external ELYFN_UPSTREAM=${process.env.ELYFN_UPSTREAM || 'host.docker.internal:3000'}`
  );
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
  ...(disableBundledElyfn
    ? []
    : [
        {
          name: 'elyfn',
          cmd: 'node',
          args: ['/app/elyfn/index.js'],
          cwd: '/app/elyfn',
        },
      ]),
  {
    name: 'git-gateway',
    cmd: 'node',
    args: ['/app/git-gateway/index.js'],
    cwd: '/app/git-gateway',
  },
  ...(disableBundledPiRunner
    ? []
    : [
        {
          name: 'pi-runner',
          cmd: 'node',
          args: ['/app/pi-runner/index.js'],
          cwd: '/app/pi-runner',
        },
      ]),
  {
    name: 'nginx',
    cmd: '/usr/sbin/nginx',
    args: ['-c', nginxConfPath, '-g', 'daemon off;'],
    cwd: '/',
    delayMs: 600,
  },
];

const children = new Map();
let shuttingDown = false;

function startService(svc, attempt = 0) {
  if (shuttingDown) return;
  const child = spawn(svc.cmd, svc.args, {
    cwd: svc.cwd,
    env: process.env,
    stdio: 'inherit',
  });
  children.set(svc.name, child);

  child.on('exit', (code, signal) => {
    children.delete(svc.name);
    if (shuttingDown) {
      if (children.size === 0) process.exit(0);
      return;
    }
    const backoffMs = Math.min(5000, 500 * Math.pow(2, Math.min(attempt, 4)));
    console.error(
      `[launcher] ${svc.name} exited (code=${code}, signal=${signal}); restarting in ${backoffMs}ms...`
    );
    setTimeout(() => startService(svc, attempt + 1), backoffMs).unref();
  });

  child.on('error', (err) => {
    console.error(`[launcher] failed to spawn ${svc.name}: ${err.message}`);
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
