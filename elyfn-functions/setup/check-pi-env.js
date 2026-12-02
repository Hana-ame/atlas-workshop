/**
 * @file elyfn-functions/setup/check-pi-env.js
 * @description elyfn function (`PUT /setup/check-pi-env.js`, `POST /setup/check-pi-env`)
 * Diagnostics for host Pi Agent runtime readiness (Node >= 22.19, `pi`, `bwrap`, `gh`).
 */

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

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

function checkCmd(cmd, args = ['--version']) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: 3000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error || res.status !== 0) {
    return { available: false, version: null };
  }
  return { available: true, version: extractVersionToken(res.stdout || res.stderr) };
}

function isNodeCompatible(versionStr) {
  const m = String(versionStr || '').match(/^v?(\d+)\.(\d+)/);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > 22 || (major === 22 && minor >= 19);
}

module.exports = {
  main: async (input = {}) => {
    if (input.dryRun === true) {
      return {
        ok: true,
        dryRun: true,
        checks: ['node', 'pi', 'bwrap', 'gh'],
      };
    }

    const piBin = String(process.env.PI_BIN_PATH || 'pi').trim();
    const ghBin = String(process.env.GH_CLI_PATH || 'gh').trim();
    const bwrapBin = String(process.env.BWRAP_PATH || 'bwrap').trim();

    const nodeOk = isNodeCompatible(process.version);
    const pi = checkCmd(piBin);
    const bwrap = checkCmd(bwrapBin);
    const gh = checkCmd(ghBin);

    return {
      ok: nodeOk && pi.available,
      inContainer: isInsideContainer(),
      node: { version: process.version, meetsPiRequirement: nodeOk, required: '>=22.19.0' },
      pi: { path: piBin, ...pi },
      bwrap: { path: bwrapBin, ...bwrap },
      gh: { path: ghBin, ...gh },
    };
  },

  testCases: [
    {
      input: { dryRun: true },
      expected: {
        ok: true,
        dryRun: true,
        checks: ['node', 'pi', 'bwrap', 'gh'],
      },
    },
  ],
};
