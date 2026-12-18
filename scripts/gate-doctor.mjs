#!/usr/bin/env node
// scripts/gate-doctor.mjs — Zero-dependency static pre-flight gate & topology auditor.
//
// Reads config/gate-manifest.json + target .env (defaults to .env, fallback .env.example)
// and inspects:
//   1. Total-gate (*_NO_AUTH) status across all 4 gated services
//   2. Per-key sub-gate readiness, placeholder detection, and weak secret warnings
//   3. Cross-channel secret isolation (ensuring distinct admin/agent/fn channels don't share keys)
//   4. Cross-container paired env alignment (Agent key, S3 creds, Git owner, S3 bucket)
//   5. Host bind exposure (0.0.0.0) & overly broad *_TRUSTED_PROXIES (0.0.0.0/0)
//   6. Manifest vs .env.example contract drift

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, '..');

const PLACEHOLDER_RE = /^(change[-_]?me|replace[-_]?me|todo|example|placeholder|dev[-_]?secret|test[-_]?secret)/i;

export function parseEnvFile(filePath) {
  const map = new Map();
  if (!fs.existsSync(filePath)) return map;
  const raw = fs.readFileSync(filePath, 'utf8').replace(/\r\n?/g, '\n');
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) continue;
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    map.set(key, val);
  }
  return map;
}

export function parseDeclaredEnvKeys(filePath) {
  const keys = new Set();
  if (!fs.existsSync(filePath)) return keys;
  const raw = fs.readFileSync(filePath, 'utf8').replace(/\r\n?/g, '\n');
  for (const line of raw.split('\n')) {
    const m = line.match(/^#?\s*([A-Z][A-Z0-9_]+)=/);
    if (m) keys.add(m[1]);
  }
  return keys;
}

export function runGateDoctor(options = {}) {
  const rootDir = options.rootDir || DEFAULT_ROOT;
  const manifestPath = options.manifestPath || path.join(rootDir, 'config', 'gate-manifest.json');
  const envExamplePath = path.join(rootDir, '.env.example');
  const defaultEnvPath = fs.existsSync(path.join(rootDir, '.env'))
    ? path.join(rootDir, '.env')
    : envExamplePath;
  const envPath = options.envPath ? path.resolve(rootDir, options.envPath) : defaultEnvPath;

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const env = parseEnvFile(envPath);
  const exampleDeclared = parseDeclaredEnvKeys(envExamplePath);

  const findings = [];
  const add = (severity, category, message, detail = '') => {
    findings.push({ severity, category, message, detail });
  };

  const serviceSummary = [];

  for (const [svcName, spec] of Object.entries(manifest.services)) {
    const noAuthVal = (env.get(spec.totalGateEnv) ?? spec.totalGateDefault).toLowerCase();
    const noAuthEnabled = noAuthVal === 'true' || noAuthVal === '1';

    if (noAuthEnabled) {
      add(
        'CRITICAL',
        'total-gate',
        `${spec.totalGateEnv}=true (${svcName})`,
        'Total auth gate is bypassed; acceptable ONLY for local CI/self-test.'
      );
    }
    if (!exampleDeclared.has(spec.totalGateEnv)) {
      add('CRITICAL', 'manifest-drift', `${spec.totalGateEnv} missing from .env.example`);
    }

    const keyStates = [];
    for (const k of spec.subGateKeys) {
      const val = env.get(k.env) || '';
      let state = 'unset (disabled)';
      if (val) {
        if (PLACEHOLDER_RE.test(val)) {
          state = 'placeholder';
          add(
            'WARN',
            'placeholder-key',
            `${k.env} uses a placeholder value`,
            'Run `node scripts/workshop.mjs keygen` to generate strong random secrets.'
          );
        } else if (k.role !== 'sigv4-ak' && val.length < 16) {
          state = `weak (${val.length} chars)`;
          add('WARN', 'weak-key', `${k.env} is shorter than 16 chars (${val.length})`);
        } else {
          state = 'configured';
        }
      } else if (k.required && !noAuthEnabled) {
        state = 'MISSING (fail-closed)';
        add('WARN', 'missing-required-key', `${k.env} is unset`, `${svcName} (${k.role}) will stay fail-closed until configured.`);
      }
      keyStates.push({ env: k.env, role: k.role, state });
    }

    const disabledFeatures = [];
    for (const ep of spec.featureEndpoints || []) {
      const val = env.get(ep) || '';
      if (!val) disabledFeatures.push(ep);
    }

    // Proxy trust checks
    for (const pEnv of spec.proxyTrustEnvs || []) {
      const val = env.get(pEnv) || '';
      if (/(^|,|\s)(0\.0\.0\.0\/0|::\/0)(\s|,|$)/.test(val)) {
        add('CRITICAL', 'proxy-trust', `${pEnv} trusts all IPs (${val})`, 'Allows public clients to spoof client IP and bypass rate limits.');
      }
    }

    serviceSummary.push({
      service: svcName,
      repo: spec.repo,
      gateDir: spec.gateDir,
      totalGateEnv: spec.totalGateEnv,
      totalGateState: noAuthEnabled ? 'OPEN (NO_AUTH=true)' : 'CLOSED (fail-closed)',
      subGates: keyStates,
      disabledByUnsetEndpoint: disabledFeatures,
    });
  }

  // Cross-channel key isolation check
  for (const [a, b] of manifest.isolatedKeyPairs || []) {
    const va = env.get(a) || '';
    const vb = env.get(b) || '';
    if (va && vb && va === vb) {
      add(
        'CRITICAL',
        'key-reuse',
        `${a} and ${b} share the exact same secret`,
        'Distinct security channels must use independent keys.'
      );
    }
  }

  // Paired env alignment check
  for (const pair of manifest.pairedEnvs || []) {
    const vals = pair.keys.map((k) => ({ key: k, val: env.get(k) || '' })).filter((x) => x.val !== '');
    if (vals.length >= 2) {
      const unique = new Set(vals.map((x) => x.val));
      if (unique.size > 1) {
        add(
          'WARN',
          'paired-mismatch',
          `Paired values mismatch: ${pair.label}`,
          vals.map((x) => `${x.key}=${pair.isSecret ? `<len:${x.val.length}>` : x.val}`).join(' vs ')
        );
      }
    }
  }

  // Format check for GITGW_PATCH_KEYS (git-gateway rejects bare tokens on boot)
  const patchKeysVal = (env.get('GITGW_PATCH_KEYS') || '').trim();
  if (patchKeysVal) {
    let validPatchKeys = false;
    if (patchKeysVal.startsWith('{') || patchKeysVal.startsWith('[')) {
      try {
        const parsed = JSON.parse(patchKeysVal);
        validPatchKeys = parsed !== null && typeof parsed === 'object';
      } catch {
        validPatchKeys = false;
      }
    } else {
      const items = patchKeysVal.split(',').map((s) => s.trim()).filter(Boolean);
      validPatchKeys = items.length > 0 && items.every((item) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}\s*[:=]\s*\S+$/.test(item));
    }
    if (!validPatchKeys) {
      add(
        'CRITICAL',
        'invalid-format',
        'GITGW_PATCH_KEYS must be JSON or comma-separated nickname:key / nickname=key entries',
        'Bare tokens cause atlas-git-gateway to crash-loop on startup.'
      );
    }
  }

  // Host bind exposure checks
  const piBind = (env.get('PI_BIND_ADDR') || '').trim();
  const piRunnerHost = (env.get('PI_RUNNER_HOST') || '').trim();
  const piBindHost = piBind.includes(':') ? piBind.slice(0, piBind.lastIndexOf(':')).trim() : piBind;
  if (/^0\.0\.0\.0(?::\d+)?$/.test(piBind)) {
    add(
      'WARN',
      'bind-exposure',
      `PI_BIND_ADDR=${piBind} binds all host interfaces`,
      'Leave PI_BIND_ADDR empty on Linux to auto-bind docker0 bridge IP (or set 127.0.0.1:4000).'
    );
  } else if (!piBindHost && piRunnerHost === '0.0.0.0') {
    add(
      'WARN',
      'bind-exposure',
      'PI_RUNNER_HOST=0.0.0.0 overrides host auto-detection and binds all interfaces',
      'Leave PI_RUNNER_HOST empty in .env; docker-compose.yml defaults containers to 0.0.0.0 while host mode binds docker0.'
    );
  }
  const nginxBind = env.get('NGINX_BIND_ADDR') || '';
  if (/^0\.0\.0\.0(?::\d+)?$/.test(nginxBind)) {
    add('INFO', 'bind-exposure', `NGINX_BIND_ADDR=${nginxBind} listens on all interfaces`, 'Ensure upstream TLS/firewall is intentional.');
  }

  const criticalCount = findings.filter((f) => f.severity === 'CRITICAL').length;
  const warnCount = findings.filter((f) => f.severity === 'WARN').length;

  return {
    envPath,
    isExampleFallback: path.resolve(envPath) === path.resolve(envExamplePath),
    services: serviceSummary,
    findings,
    summary: {
      critical: criticalCount,
      warn: warnCount,
      info: findings.filter((f) => f.severity === 'INFO').length,
      healthy: criticalCount === 0,
    },
  };
}

function formatReport(report) {
  const lines = [];
  lines.push(`Atlas Workshop Gate Doctor`);
  lines.push(`Target env: ${report.envPath}${report.isExampleFallback ? ' (fallback: .env.example)' : ''}`);
  lines.push('');
  lines.push('Services & Gate Matrix:');
  for (const s of report.services) {
    lines.push(`  [${s.service}] (${s.repo}/${s.gateDir}) -> ${s.totalGateEnv}: ${s.totalGateState}`);
    for (const k of s.subGates) {
      lines.push(`      - ${k.env} (${k.role}): ${k.state}`);
    }
    if (s.disabledByUnsetEndpoint.length) {
      lines.push(`      - disabled via unset endpoint: ${s.disabledByUnsetEndpoint.join(', ')}`);
    }
  }
  lines.push('');
  if (report.findings.length === 0) {
    lines.push('Findings: 0 issues detected.');
  } else {
    lines.push(`Findings (${report.summary.critical} critical, ${report.summary.warn} warn, ${report.summary.info} info):`);
    for (const f of report.findings) {
      lines.push(`  [${f.severity}] (${f.category}) ${f.message}${f.detail ? ` — ${f.detail}` : ''}`);
    }
  }
  return lines.join('\n');
}

function parseArgs(argv) {
  const out = { envPath: null, json: false, strict: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--strict') out.strict = true;
    else if (a === '--env' && argv[i + 1]) out.envPath = argv[++i];
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const report = runGateDoctor({ envPath: args.envPath });
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReport(report));
  }
  const shouldFail = report.summary.critical > 0 || (args.strict && report.summary.warn > 0);
  process.exit(shouldFail ? 1 : 0);
}
