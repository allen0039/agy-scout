'use strict';

// Low-frequency read-only collector for `agy usage --json` (strict 4-bucket whitelist).
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ALLOWED_BUCKETS = new Set(['gemini-weekly', 'gemini-5h', '3p-weekly', '3p-5h']);
const DEFAULT_TIMEOUT_MS = 60000;

function isAllowedOfficialBucket(bucketId) {
  return ALLOWED_BUCKETS.has(String(bucketId ?? '').trim());
}

function getAgyFallbackCandidates(options) {
  const platform = (options && options.platform) || process.platform;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const env = (options && options.env) || process.env;
  let home = options && options.homeDir;
  if (home === undefined) {
    try {
      home = os.homedir();
    } catch {
      home = '';
    }
  }

  const raw = [];
  if (platform === 'win32') {
    const localAppData = (env.LOCALAPPDATA || '').trim();
    if (localAppData) raw.push(pathMod.join(localAppData, 'agy', 'bin', 'agy.exe'));
    if (home) {
      raw.push(pathMod.join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'));
      raw.push(pathMod.join(home, '.local', 'bin', 'agy.exe'));
    }
    const userProfile = (env.USERPROFILE || '').trim();
    if (userProfile) raw.push(pathMod.join(userProfile, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'));
  } else {
    if (home) raw.push(pathMod.join(home, '.local', 'bin', 'agy'));
    raw.push('/usr/local/bin/agy', '/opt/homebrew/bin/agy', '/usr/bin/agy');
  }

  const out = [];
  const seen = new Set();
  for (const p of raw) {
    const clean = pathMod.normalize(p);
    const key = platform === 'win32' ? clean.toLowerCase() : clean;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function resolveAgyBinaryPath(options) {
  const platform = (options && options.platform) || process.platform;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const env = (options && options.env) || process.env;
  const checkExists =
    (options && options.existsSync) ||
    ((p) => {
      try {
        return fs.statSync(p).isFile();
      } catch {
        return false;
      }
    });

  const pathVar = env.PATH || env.Path || '';
  const sep = platform === 'win32' ? ';' : ':';
  const names = platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy.bat', 'agy'] : ['agy'];
  for (const dir of pathVar.split(sep)) {
    const trimmed = dir.trim().replace(/^"|"$/g, '');
    if (!trimmed) continue;
    for (const name of names) {
      const cand = pathMod.join(trimmed, name);
      if (checkExists(cand)) return cand;
    }
  }

  for (const cand of getAgyFallbackCandidates({ platform, homeDir: options && options.homeDir, env })) {
    if (checkExists(cand)) return cand;
  }
  return '';
}

function defaultOfficialQuotaRunner() {
  return new Promise((resolve) => {
    const binPath = resolveAgyBinaryPath();
    if (!binPath) {
      resolve(null);
      return;
    }
    try {
      execFile(
        binPath,
        ['usage', '--json'],
        {
          timeout: DEFAULT_TIMEOUT_MS,
          maxBuffer: 512 * 1024,
          windowsHide: true,
          env: {
            ...process.env,
            AGY_CLI_DISABLE_AUTO_UPDATE: '1',
          },
        },
        (err, stdout) => {
          if (err || !stdout) {
            resolve(null);
            return;
          }
          resolve(String(stdout));
        }
      );
    } catch {
      resolve(null);
    }
  });
}

function parseOfficialQuotaJson(raw, observedAtMs = Date.now()) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return [];

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];

  if (String(parsed.status ?? '').trim().toUpperCase() !== 'SUCCESS') return [];

  const groups = parsed.command && parsed.command.data && parsed.command.data.groups;
  if (!Array.isArray(groups)) return [];

  const obsIso = new Date(Number.isFinite(observedAtMs) ? observedAtMs : Date.now())
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z');

  const out = [];
  const seen = new Set();

  for (const g of groups) {
    if (!g || typeof g !== 'object') continue;
    const buckets = g.buckets;
    if (!Array.isArray(buckets)) continue;
    for (const b of buckets) {
      if (!b || typeof b !== 'object') continue;
      const id = String(b.id ?? '').trim();
      if (!isAllowedOfficialBucket(id) || seen.has(id)) continue;

      const rf = Number(b.remaining_fraction);
      if (!Number.isFinite(rf) || rf < 0 || rf > 1) continue;

      let resetTime = '';
      if (b.reset_time !== undefined && b.reset_time !== null && String(b.reset_time).trim() !== '') {
        const ts = Date.parse(String(b.reset_time).trim());
        if (!Number.isFinite(ts)) continue;
        resetTime = new Date(ts).toISOString().replace(/\.\d{3}Z$/, 'Z');
      }

      seen.add(id);
      const item = {
        bucket_id: id,
        remaining_fraction: rf,
        observed_at: obsIso,
      };
      if (resetTime) {
        item.reset_time = resetTime;
      }
      out.push(item);
    }
  }
  return out;
}

async function collectOfficialQuotas(runner = defaultOfficialQuotaRunner, nowMs = Date.now()) {
  try {
    const raw = await runner();
    if (!raw) return [];
    return parseOfficialQuotaJson(raw, nowMs);
  } catch {
    return [];
  }
}

module.exports = {
  isAllowedOfficialBucket,
  getAgyFallbackCandidates,
  resolveAgyBinaryPath,
  defaultOfficialQuotaRunner,
  parseOfficialQuotaJson,
  collectOfficialQuotas,
};
