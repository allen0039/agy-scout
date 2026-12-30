'use strict';

// Read-only local AGY / Orca login timeline resolver (aligned with Go internal/scanner/account.go).
// Never reads OAuth tokens, refresh tokens, keyrings, or conversation text.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { maskEmail, normalizeEmail } = require('./protocol.cjs');

const RE_FILENAME_DATE = /(20\d{2})(\d{2})(\d{2})/;
const RE_GLOG_PREFIX = /^[IWEF](\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?\s+/;
const RE_APPLY_AUTH = /applyAuthResult:\s*email=([^\s,;]+)/;
const RE_OAUTH_SUCCESS = /authenticated successfully as\s+([^\s,;)\]]+)/;

const MARKER_APPLY_AUTH = 'applyAuthResult:';
const MARKER_OAUTH_SUCCESS = 'authenticated successfully as ';

function safeHomeDir() {
  try {
    return os.homedir();
  } catch {
    return '';
  }
}

function defaultAppStoragePath(options) {
  const platform = (options && options.platform) || process.platform;
  const env = (options && options.env) || process.env;
  const home = (options && options.homeDir) !== undefined ? options.homeDir : safeHomeDir();

  if (platform === 'win32') {
    const appData = (env.APPDATA || '').trim() || (home ? path.join(home, 'AppData', 'Roaming') : '');
    return appData ? path.join(appData, 'Antigravity', 'app_storage.json') : '';
  }
  if (platform === 'darwin') {
    return home ? path.join(home, 'Library', 'Application Support', 'Antigravity', 'app_storage.json') : '';
  }
  const xdgConfig = (env.XDG_CONFIG_HOME || '').trim() || (home ? path.join(home, '.config') : '');
  return xdgConfig ? path.join(xdgConfig, 'Antigravity', 'app_storage.json') : '';
}

function looksLikeEmail(raw) {
  const s = normalizeEmail(raw);
  if (s.length < 5 || s.length > 254) return false;
  const at = s.indexOf('@');
  if (at <= 0 || at >= s.length - 3) return false;
  const domain = s.slice(at + 1);
  return domain.includes('.') && !/[\s<>"'\\]/.test(s);
}

function matchesBoundAccounts(accountEmail, boundAccounts, strict) {
  if (!boundAccounts || boundAccounts.length === 0) return true;
  const email = normalizeEmail(accountEmail);
  if (!email) return !strict;
  for (const b of boundAccounts) {
    if (email === normalizeEmail(b)) return true;
  }
  return false;
}

function readDesktopAppStorageEmail(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return '';
    const val = parsed['agy.onboarding.lastLoginUsername'];
    if (typeof val !== 'string') return '';
    const email = normalizeEmail(val);
    return looksLikeEmail(email) ? email : '';
  } catch {
    return '';
  }
}

function isTargetAuthLogName(name) {
  const lower = name.toLowerCase();
  if (!lower.endsWith('.log')) return false;
  return (
    lower.startsWith('acp-server-') ||
    lower.startsWith('acp-login-') ||
    lower.startsWith('cli-') ||
    lower === 'cli.log'
  );
}

function inferYearFromFilenameOrModTime(baseName, modTimeMs, tzOffsetMinutes) {
  const m = RE_FILENAME_DATE.exec(baseName);
  if (m) {
    const y = Number(m[1]);
    if (y >= 2020 && y <= 2100) return y;
  }
  const refMs = modTimeMs > 0 ? modTimeMs : Date.now();
  if (typeof tzOffsetMinutes === 'number') {
    return new Date(refMs + tzOffsetMinutes * 60000).getUTCFullYear();
  }
  return new Date(refMs).getFullYear();
}

function buildLocalTimestampMs(year, month, day, hour, minute, second, ms, tzOffsetMinutes) {
  if (typeof tzOffsetMinutes === 'number') {
    return Date.UTC(year, month - 1, day, hour, minute, second, ms) - tzOffsetMinutes * 60000;
  }
  return new Date(year, month - 1, day, hour, minute, second, ms).getTime();
}

function parseAuthLogLine(line, baseYear, modTimeMs, tzOffsetMinutes) {
  let email = '';
  const m1 = RE_APPLY_AUTH.exec(line);
  if (m1 && m1[1]) {
    email = normalizeEmail(m1[1]);
  } else {
    const m2 = RE_OAUTH_SUCCESS.exec(line);
    if (m2 && m2[1]) {
      email = normalizeEmail(m2[1]);
    }
  }
  if (!looksLikeEmail(email)) return null;

  const gm = RE_GLOG_PREFIX.exec(line);
  if (!gm) {
    if (modTimeMs > 0) {
      return { atMs: modTimeMs, email };
    }
    return null;
  }

  const month = Number(gm[1]);
  const day = Number(gm[2]);
  const hour = Number(gm[3]);
  const minute = Number(gm[4]);
  const second = Number(gm[5]);
  let ms = 0;
  if (gm[6]) {
    const frac = gm[6].slice(0, 3).padEnd(3, '0');
    ms = Number(frac) || 0;
  }

  let tsMs = buildLocalTimestampMs(baseYear, month, day, hour, minute, second, ms, tzOffsetMinutes);
  if (modTimeMs > 0 && tsMs - modTimeMs > 48 * 3600 * 1000) {
    tsMs = buildLocalTimestampMs(baseYear - 1, month, day, hour, minute, second, ms, tzOffsetMinutes);
  }
  return { atMs: tsMs, email };
}

function sortAndCompactWindows(input) {
  if (input.length === 0) return [];
  const cp = [...input].sort((a, b) => {
    if (a.atMs !== b.atMs) return a.atMs - b.atMs;
    return a.email < b.email ? -1 : a.email > b.email ? 1 : 0;
  });
  const out = [];
  for (const w of cp) {
    if (out.length > 0) {
      const prev = out[out.length - 1];
      if (prev.email === w.email && w.atMs - prev.atMs <= 2000) {
        continue;
      }
    }
    out.push(w);
  }
  return out;
}

function parseAuthLogFile(filePath, modTimeMs, tzOffsetMinutes) {
  let content;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }

  const baseYear = inferYearFromFilenameOrModTime(path.basename(filePath), modTimeMs, tzOffsetMinutes);
  const windows = [];
  const lines = content.split('\n');
  for (const line of lines) {
    if (!line.includes(MARKER_APPLY_AUTH) && !line.includes(MARKER_OAUTH_SUCCESS)) {
      continue;
    }
    const win = parseAuthLogLine(line, baseYear, modTimeMs, tzOffsetMinutes);
    if (win) windows.push(win);
  }
  return sortAndCompactWindows(windows);
}

function findLatestWindowAtOrBefore(timeline, targetMs) {
  if (timeline.length === 0) return null;
  let lo = 0;
  let hi = timeline.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (timeline[mid].atMs > targetMs) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  if (lo === 0) return null;
  return timeline[lo - 1];
}

function normalizeRootKey(dir) {
  const clean = path.normalize(dir);
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

class AccountResolver {
  constructor(options) {
    this.tzOffsetMinutes = options && typeof options.tzOffsetMinutes === 'number' ? options.tzOffsetMinutes : undefined;
    this.appStoragePath =
      (options && options.appStoragePath && String(options.appStoragePath).trim()) || defaultAppStoragePath();
    this.nowMs = (options && options.nowMs) || (() => Date.now());

    this.fileCache = new Map();
    this.rootTimelines = new Map();
    this.cliTimeline = [];
    this.globalTimeline = [];
    this.desktopHistory = [];
    this.desktopEmail = '';
    this.desktopMtimeMs = 0;
    this.desktopFileSize = -1;
    this.current = { email: '', masked: '', source: 'none' };
  }

  clearCache() {
    this.fileCache.clear();
    this.desktopMtimeMs = 0;
    this.desktopFileSize = -1;
  }

  refresh(roots) {
    this._refreshDesktopStorage();

    const nextRootTimelines = new Map();
    const cliAll = [];
    const allGlobal = [];
    let latestLog = null;
    let latestLogSource = '';

    for (const root of roots || []) {
      if (root.kind === 'orca_sessions') {
        let entries;
        try {
          entries = fs.readdirSync(root.path, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const e of entries) {
          if (!e.isDirectory()) continue;
          const sessDir = path.normalize(path.join(root.path, e.name));
          const wins = this._scanAuthLogsInRoot(sessDir);
          if (wins.length > 0) {
            nextRootTimelines.set(normalizeRootKey(sessDir), wins);
            allGlobal.push(...wins);
            const last = wins[wins.length - 1];
            if (!latestLog || last.atMs > latestLog.atMs) {
              latestLog = last;
              latestLogSource = 'orca_log';
            }
          }
        }
      } else if (root.kind === 'agy_cli') {
        let cliRoot = root.path;
        if (path.basename(cliRoot).toLowerCase() === 'brain') {
          cliRoot = path.dirname(cliRoot);
        }
        cliRoot = path.normalize(cliRoot);
        const wins = this._scanAuthLogsInRoot(cliRoot);
        if (wins.length > 0) {
          nextRootTimelines.set(normalizeRootKey(cliRoot), wins);
          cliAll.push(...wins);
          allGlobal.push(...wins);
          const last = wins[wins.length - 1];
          if (!latestLog || last.atMs > latestLog.atMs) {
            latestLog = last;
            latestLogSource = 'cli_log';
          }
        }
      }
    }

    this.rootTimelines = nextRootTimelines;
    this.cliTimeline = sortAndCompactWindows(cliAll);
    this.globalTimeline = sortAndCompactWindows(allGlobal);
    this.current = this._computeCurrentAccount(latestLog, latestLogSource);
  }

  currentAccount() {
    return { ...this.current };
  }

  cliAccountEmail() {
    if (this.cliTimeline.length === 0) return '';
    return this.cliTimeline[this.cliTimeline.length - 1].email;
  }

  desktopCurrentEmail() {
    return this.desktopEmail;
  }

  resolveAccount(sourceKind, transcriptPath, recordTimeMs) {
    const rootKey = this._inferAuthRootKeyForTranscript(transcriptPath);
    if (rootKey) {
      const tl = this.rootTimelines.get(rootKey);
      if (tl && tl.length > 0) {
        const w = findLatestWindowAtOrBefore(tl, recordTimeMs);
        if (w && w.email) return w.email;
      }
    }

    if (sourceKind === 'agy_desktop') {
      let best = findLatestWindowAtOrBefore(this.globalTimeline, recordTimeMs);
      const dWin = findLatestWindowAtOrBefore(this.desktopHistory, recordTimeMs);
      if (dWin && (!best || dWin.atMs >= best.atMs)) {
        best = dWin;
      }
      if (best && best.email) return best.email;
      return this.desktopEmail;
    }

    const globalHit = findLatestWindowAtOrBefore(this.globalTimeline, recordTimeMs);
    if (globalHit && globalHit.email) return globalHit.email;

    const ageMs = this.nowMs() - recordTimeMs;
    if (this.desktopEmail && recordTimeMs > 0 && ageMs <= 30 * 60 * 1000 && ageMs >= -5 * 60 * 1000) {
      return this.desktopEmail;
    }
    return '';
  }

  resolveAccountForTimeString(sourceKind, transcriptPath, createdAt) {
    const parsed = Date.parse(String(createdAt ?? '').trim());
    const tsMs = Number.isNaN(parsed) ? this.nowMs() : parsed;
    return this.resolveAccount(sourceKind, transcriptPath, tsMs);
  }

  _inferAuthRootKeyForTranscript(transcriptPath) {
    const clean = path.normalize(transcriptPath);
    let cur = path.dirname(clean);
    for (let i = 0; i < 8; i++) {
      if (path.basename(cur).toLowerCase() === 'brain') {
        const parentKey = normalizeRootKey(path.dirname(cur));
        if (this.rootTimelines.has(parentKey)) return parentKey;
        break;
      }
      const next = path.dirname(cur);
      if (next === cur) break;
      cur = next;
    }

    cur = path.dirname(clean);
    for (let i = 0; i < 8; i++) {
      const key = normalizeRootKey(cur);
      if (this.rootTimelines.has(key)) return key;
      const next = path.dirname(cur);
      if (next === cur) break;
      cur = next;
    }
    return '';
  }

  _refreshDesktopStorage() {
    if (!this.appStoragePath) return;
    let stat;
    try {
      stat = fs.statSync(this.appStoragePath);
    } catch {
      return;
    }
    if (stat.mtimeMs === this.desktopMtimeMs && stat.size === this.desktopFileSize) {
      return;
    }
    const email = readDesktopAppStorageEmail(this.appStoragePath);
    this.desktopMtimeMs = stat.mtimeMs;
    this.desktopFileSize = stat.size;
    if (email) {
      const changed = this.desktopEmail !== email;
      this.desktopEmail = email;
      if (changed) {
        this.desktopHistory = sortAndCompactWindows([
          ...this.desktopHistory,
          { atMs: stat.mtimeMs, email },
        ]);
      }
    }
  }

  _scanAuthLogsInRoot(rootDir) {
    const all = [];
    const cliLog = path.join(rootDir, 'cli.log');
    const cliWins = this._parseLogFileCached(cliLog);
    if (cliWins.length > 0) all.push(...cliWins);

    const logDir = path.join(rootDir, 'log');
    let entries;
    try {
      entries = fs.readdirSync(logDir, { withFileTypes: true });
    } catch {
      return sortAndCompactWindows(all);
    }
    for (const e of entries) {
      if (!e.isFile() || !isTargetAuthLogName(e.name)) continue;
      const wins = this._parseLogFileCached(path.join(logDir, e.name));
      if (wins.length > 0) all.push(...wins);
    }
    return sortAndCompactWindows(all);
  }

  _parseLogFileCached(filePath) {
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return [];
    }
    if (!stat.isFile() || stat.size === 0) return [];
    const cached = this.fileCache.get(filePath);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      return cached.windows;
    }
    const windows = parseAuthLogFile(filePath, stat.mtimeMs, this.tzOffsetMinutes);
    this.fileCache.set(filePath, {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      windows,
    });
    return windows;
  }

  _computeCurrentAccount(latestLog, latestLogSource) {
    const hasDesktop = Boolean(this.desktopEmail);
    const hasLog = Boolean(latestLog && latestLog.email);

    if (hasDesktop && hasLog && latestLog) {
      if (this.desktopMtimeMs >= latestLog.atMs || this.desktopEmail === latestLog.email) {
        return {
          email: this.desktopEmail,
          masked: maskEmail(this.desktopEmail),
          source: 'desktop_app_storage',
        };
      }
      return {
        email: latestLog.email,
        masked: maskEmail(latestLog.email),
        source: latestLogSource,
      };
    }
    if (hasDesktop) {
      return {
        email: this.desktopEmail,
        masked: maskEmail(this.desktopEmail),
        source: 'desktop_app_storage',
      };
    }
    if (hasLog && latestLog) {
      return {
        email: latestLog.email,
        masked: maskEmail(latestLog.email),
        source: latestLogSource,
      };
    }
    return { email: '', masked: '', source: 'none' };
  }
}

module.exports = {
  defaultAppStoragePath,
  looksLikeEmail,
  matchesBoundAccounts,
  readDesktopAppStorageEmail,
  isTargetAuthLogName,
  parseAuthLogLine,
  parseAuthLogFile,
  sortAndCompactWindows,
  AccountResolver,
};
