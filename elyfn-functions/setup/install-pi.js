/**
 * @file elyfn-functions/setup/install-pi.js
 * @description elyfn function (`POST /setup/install-pi?async=1`) — auto-seeded on boot.
 *
 * Hybrid topology invariant:
 * - Pi Agent (`@earendil-works/pi-coding-agent`) is a third-party open-source CLI installed on the HOST.
 * - When running under `host-elyfn` on the host, this function installs Pi globally on the host (`npm install -g --ignore-scripts`).
 * - When accidentally invoked inside a container, it refuses to pollute the container and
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
    if (fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv')) {
      return true;
    }
  } catch {
    // ignore
  }
  if (
    Boolean(process.env.KUBERNETES_SERVICE_HOST) ||
    Boolean(process.env.DOCKER_CONTAINER) ||
    /^(docker|podman|lxc|oci|containerd)$/i.test(String(process.env.container || '').trim())
  ) {
    return true;
  }
  try {
    const cgroup = fs.readFileSync('/proc/1/cgroup', 'utf8');
    if (/(docker|kubepods|containerd|lxc|podman|crio)/i.test(cgroup)) {
      return true;
    }
  } catch {
    // ignore on non-Linux or restricted procfs
  }
  return false;
}

function extractVersionToken(output) {
  const m = String(output || '').match(/\bv?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?\b/);
  return m ? m[0] : null;
}

function probePi(piBin) {
  const res = spawnSync(piBin, ['--version'], {
    encoding: 'utf8',
    timeout: 4000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error || res.status !== 0) {
    return { installed: false, version: null };
  }
  return { installed: true, version: extractVersionToken(res.stdout || res.stderr) };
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
    const piBin = String(process.env.PI_BIN_PATH || 'pi').trim();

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
          '当前 pi-runner 运行在容器内；Pi Agent 需安装在宿主机。请启动宿主机 pi-runner（./scripts/start-host-pi-runner.sh）后再通过 /fn/setup/install-pi 安装，或在宿主机执行: npm install -g --ignore-scripts @earendil-works/pi-coding-agent',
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
    const installRes = spawnSync(npmBin, ['install', '-g', '--ignore-scripts', pkg], {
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
      error: installRes.error ? 'npm execution failed' : ok ? '' : 'npm install failed or pi not in PATH',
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
