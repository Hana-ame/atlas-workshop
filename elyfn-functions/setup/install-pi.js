/**
 * @file elyfn-functions/setup/install-pi.js
 * @description elyfn function (`POST /setup/install-pi?async=1`) — auto-seeded on boot.
 *
 * Hybrid topology invariant:
 * - Pi Agent (`@earendil-works/pi-coding-agent`) is a third-party open-source CLI installed on the HOST.
 * - When running under `host-elyfn` on the host, this function installs Pi globally on the host (`npm install -g --ignore-scripts`).
 * - When accidentally invoked inside Docker (`/.dockerenv`), it refuses to pollute the container and
 *   returns a clear reminder that Pi must be installed/run on the host.
 */

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const ALLOWED_PACKAGES = new Set([
  '@earendil-works/pi-coding-agent',
  '@mariozechner/pi-coding-agent',
]);

function isInsideContainer() {
  try {
    return fs.existsSync('/.dockerenv');
  } catch {
    return false;
  }
}

function spawnCliSync(cmd, args, opts) {
  const isWin = process.platform === 'win32';
  if (!isWin || /\.(exe|com)$/i.test(cmd)) {
    const res = spawnSync(cmd, args, opts);
    if (!isWin || !res.error || (res.error.code !== 'EINVAL' && res.error.code !== 'ENOENT')) {
      return res;
    }
  }
  if ([cmd, ...args].some((s) => /[\r\n\0&|<>^%!]/.test(String(s)))) {
    return { error: new Error('Unsafe shell metacharacters rejected for Windows .cmd wrapper'), status: -1 };
  }
  const q = (s) => `"${String(s).replace(/"/g, '\\"')}"`;
  const line = [q(cmd), ...args.map(q)].join(' ');
  return spawnSync('cmd.exe', ['/d', '/s', '/c', `"${line}"`], { ...opts, windowsVerbatimArguments: true });
}

function probePi(piBin) {
  const res = spawnCliSync(piBin, ['--version'], {
    encoding: 'utf8',
    timeout: 4000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error || res.status !== 0) {
    return { installed: false, version: null };
  }
  const line = String(res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || null;
  return { installed: true, version: line };
}

module.exports = {
  main: async (input = {}) => {
    const pkg = String(input.package || '@earendil-works/pi-coding-agent').trim();
    if (!ALLOWED_PACKAGES.has(pkg)) {
      return {
        ok: false,
        error: `Package '${pkg}' is not in allowlist (${Array.from(ALLOWED_PACKAGES).join(', ')})`,
      };
    }

    const action = String(input.action || 'install').trim().toLowerCase();
    const piBin = String(process.env.PI_PATH || 'pi').trim();

    if (input.dryRun === true) {
      return {
        ok: true,
        dryRun: true,
        action,
        package: pkg,
        command: ['npm', 'install', '-g', '--ignore-scripts', pkg],
      };
    }

    if (isInsideContainer()) {
      return {
        ok: false,
        inContainer: true,
        installed: false,
        error:
          '当前 elyfn 运行在 Docker 容器内；Pi Agent 需安装在宿主机。请启动宿主机 host-elyfn（node scripts/start-host-elyfn.mjs 或 ./scripts/start-host-elyfn.sh）后再点安装，或在宿主机执行: npm install -g --ignore-scripts @earendil-works/pi-coding-agent',
      };
    }

    const before = probePi(piBin);
    if (action === 'check') {
      return {
        ok: true,
        action: 'check',
        piPath: piBin,
        installed: before.installed,
        version: before.version,
        nodeVersion: process.version,
      };
    }

    if (before.installed && input.force !== true) {
      return {
        ok: true,
        alreadyInstalled: true,
        installed: true,
        package: pkg,
        version: before.version,
        piPath: piBin,
      };
    }

    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const installRes = spawnCliSync(npmBin, ['install', '-g', '--ignore-scripts', pkg], {
      encoding: 'utf8',
      timeout: 240_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const after = probePi(piBin);
    const ok = !installRes.error && installRes.status === 0 && after.installed;

    return {
      ok,
      installed: after.installed,
      package: pkg,
      version: after.version,
      piPath: piBin,
      exitCode: installRes.status,
      stdout: String(installRes.stdout || '').slice(-2000),
      stderr: String(installRes.stderr || '').slice(-2000),
      error: installRes.error ? installRes.error.message : ok ? '' : 'npm install failed or pi not in PATH',
    };
  },

  testCases: [
    {
      input: { dryRun: true, package: '@earendil-works/pi-coding-agent' },
      expected: {
        ok: true,
        dryRun: true,
        action: 'install',
        package: '@earendil-works/pi-coding-agent',
        command: ['npm', 'install', '-g', '--ignore-scripts', '@earendil-works/pi-coding-agent'],
      },
    },
    {
      input: { dryRun: true, package: 'malicious-pkg' },
      expected: {
        ok: false,
        error: "Package 'malicious-pkg' is not in allowlist (@earendil-works/pi-coding-agent, @mariozechner/pi-coding-agent)",
      },
    },
  ],
};
