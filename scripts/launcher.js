#!/usr/bin/env node
// scripts/launcher.js — Zero-dependency pure Node.js process supervisor for atlas-workshop
// Replaces Python-based supervisord so the runtime container has ZERO Python dependencies.
'use strict';

const { spawn } = require('child_process');

const SERVICES = [
  {
    name: 'atlas',
    cmd: 'node',
    args: ['/app/atlas/dist-server/server.mjs'],
    cwd: '/app/atlas',
  },
  {
    name: 'elyfn',
    cmd: 'node',
    args: ['/app/elyfn/index.js'],
    cwd: '/app/elyfn',
  },
  {
    name: 'git-gateway',
    cmd: 'node',
    args: ['/app/git-gateway/index.js'],
    cwd: '/app/git-gateway',
  },
  {
    name: 'nginx',
    cmd: '/usr/sbin/nginx',
    args: ['-g', 'daemon off;'],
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
