/**
 * @file elyfn-functions/setup/check-pi-env.js
 * @description elyfn function (`PUT /setup/check-pi-env.js`, `POST /setup/check-pi-env`)
 * Diagnostics for host Pi Agent runtime readiness (Node >= 22.19, `pi`, `bwrap`, `gh`).
 */

const { spawnSync } = require('node:child_process');

function checkCmd(cmd, args = ['--version']) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: 3000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error || res.status !== 0) {
    return { available: false, version: null };
  }
  const line = String(res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || null;
  return { available: true, version: line };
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

    const piBin = String(process.env.PI_PATH || 'pi').trim();
    const ghBin = String(process.env.GH_CLI_PATH || 'gh').trim();
    const bwrapBin = String(process.env.BWRAP_PATH || 'bwrap').trim();

    const nodeOk = isNodeCompatible(process.version);
    const pi = checkCmd(piBin);
    const bwrap = checkCmd(bwrapBin);
    const gh = checkCmd(ghBin);

    return {
      ok: nodeOk && pi.available,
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
