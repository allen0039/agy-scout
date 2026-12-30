'use strict';

// Local private state persistence for the Cindy plugin:
// - ~/.agy-scout/cindy-plugin-state.json (offsets, dedup keys, pending queue)
// - ~/.agy-scout/cindy-plugin-auth.json (cached deviceToken, carpoolCodeHash ONLY, panelPrefs)
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { matchesBoundAccounts } = require('./account.cjs');
const {
  normalizeDashboardPool,
  normalizeDashboardWindow,
  normalizeDisplayMode,
  normalizeEmail,
  normalizeServerUrl,
} = require('./protocol.cjs');

const MAX_TRACKED_KEYS = 50000;

function safeHomeDir() {
  try {
    return os.homedir();
  } catch {
    return '';
  }
}

function defaultStateFilePath(homeDir) {
  const home = homeDir !== undefined ? homeDir : safeHomeDir();
  const base = home ? path.join(home, '.agy-scout') : '.agy-scout';
  return path.join(base, 'cindy-plugin-state.json');
}

function defaultAuthFilePath(homeDir) {
  const home = homeDir !== undefined ? homeDir : safeHomeDir();
  const base = home ? path.join(home, '.agy-scout') : '.agy-scout';
  return path.join(base, 'cindy-plugin-auth.json');
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

function usageDedupKey(sessionHash, stepIndex) {
  return `${sessionHash}:${stepIndex}`;
}

function emptyAuthRecord() {
  return {
    serverUrl: '',
    email: '',
    carpoolCodeHash: '',
    deviceToken: '',
    tokenPrefix: '',
    carpoolName: '',
    memberName: '',
    memberEmail: '',
    memberRole: '',
    strictAccountMatch: true,
    boundAccounts: [],
    remoteConfigSyncedAt: '',
  };
}

function parseAuthRecord(raw) {
  const base = emptyAuthRecord();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  return {
    serverUrl: typeof raw.serverUrl === 'string' ? normalizeServerUrl(raw.serverUrl) : '',
    email: typeof raw.email === 'string' ? normalizeEmail(raw.email) : '',
    carpoolCodeHash: typeof raw.carpoolCodeHash === 'string' ? raw.carpoolCodeHash : '',
    deviceToken: typeof raw.deviceToken === 'string' ? raw.deviceToken.trim() : '',
    tokenPrefix: typeof raw.tokenPrefix === 'string' ? raw.tokenPrefix : '',
    carpoolName: typeof raw.carpoolName === 'string' ? raw.carpoolName : '',
    memberName: typeof raw.memberName === 'string' ? raw.memberName : '',
    memberEmail: typeof raw.memberEmail === 'string' ? normalizeEmail(raw.memberEmail) : '',
    memberRole: typeof raw.memberRole === 'string' ? raw.memberRole : '',
    strictAccountMatch:
      typeof raw.strictAccountMatch === 'boolean' ? raw.strictAccountMatch : true,
    boundAccounts: Array.isArray(raw.boundAccounts)
      ? raw.boundAccounts.filter((x) => typeof x === 'string').map(normalizeEmail).filter(Boolean)
      : [],
    remoteConfigSyncedAt:
      typeof raw.remoteConfigSyncedAt === 'string' ? raw.remoteConfigSyncedAt : '',
  };
}

class LocalStateStore {
  constructor(filePath) {
    this.filePath = filePath || defaultStateFilePath();
    this.fileOffsets = new Map();
    this.syncedUsageSet = new Set();
    this.filteredUsageSet = new Set();
    this.pendingUsageMap = new Map();
    this.syncedUsageTotal = 0;
    this.dirty = false;
    this._load();
  }

  getPath() {
    return this.filePath;
  }

  getFileOffset(filePath) {
    return this.fileOffsets.get(filePath) || { offset: 0, lastModel: '' };
  }

  setFileOffset(filePath, offset, lastModel) {
    const prev = this.fileOffsets.get(filePath);
    if (prev && prev.offset === offset && prev.lastModel === lastModel) return;
    this.fileOffsets.set(filePath, { offset, lastModel });
    this.dirty = true;
  }

  enqueueScannedRecords(usageRecords, boundAccounts, strict) {
    let usageEnqueued = 0;
    let usageFiltered = 0;

    for (const rec of usageRecords) {
      const key = usageDedupKey(rec.session_hash, rec.step_index);
      if (this.syncedUsageSet.has(key) || this.pendingUsageMap.has(key)) {
        continue;
      }
      if (matchesBoundAccounts(rec.accountEmail, boundAccounts, strict)) {
        this.filteredUsageSet.delete(key);
        this.pendingUsageMap.set(key, { ...rec });
        usageEnqueued += 1;
        this.dirty = true;
      } else {
        if (!this.filteredUsageSet.has(key)) {
          this.filteredUsageSet.add(key);
          this.dirty = true;
        }
        usageFiltered += 1;
      }
    }

    return { usageEnqueued, usageFiltered };
  }

  prunePendingByAccountFilter(boundAccounts, strict) {
    let removed = 0;
    for (const [key, rec] of this.pendingUsageMap.entries()) {
      if (!matchesBoundAccounts(rec.accountEmail, boundAccounts, strict)) {
        this.pendingUsageMap.delete(key);
        this.filteredUsageSet.add(key);
        removed += 1;
        this.dirty = true;
      }
    }
    return removed;
  }

  peekPendingBatch(maxUsage) {
    const usage = [];
    for (const [key, record] of this.pendingUsageMap.entries()) {
      usage.push({ key, record });
      if (usage.length >= maxUsage) break;
    }
    return { usage };
  }

  markBatchSynced(usageKeys) {
    for (const key of usageKeys) {
      if (this.pendingUsageMap.delete(key)) {
        if (!this.syncedUsageSet.has(key)) {
          this.syncedUsageSet.add(key);
          this.syncedUsageTotal += 1;
        }
        this.dirty = true;
      }
    }
    this._trimKeySet(this.syncedUsageSet);
    this._trimKeySet(this.filteredUsageSet);
  }

  resetForRescan(clearSyncedHistory) {
    this.fileOffsets.clear();
    this.filteredUsageSet.clear();
    this.pendingUsageMap.clear();
    if (clearSyncedHistory) {
      this.syncedUsageSet.clear();
      this.syncedUsageTotal = 0;
    }
    this.dirty = true;
  }

  getStats() {
    return {
      pendingUsage: this.pendingUsageMap.size,
      syncedUsageTotal: this.syncedUsageTotal,
      filteredCount: this.filteredUsageSet.size,
    };
  }

  saveIfDirty() {
    if (!this.dirty) return;
    this.save();
  }

  save() {
    const payload = {
      version: 1,
      fileOffsets: Object.fromEntries(this.fileOffsets.entries()),
      syncedUsageKeys: Array.from(this.syncedUsageSet),
      filteredUsageKeys: Array.from(this.filteredUsageSet),
      pendingUsage: Array.from(this.pendingUsageMap.values()),
      syncedUsageTotal: this.syncedUsageTotal,
    };
    try {
      writeJsonAtomic(this.filePath, payload);
      this.dirty = false;
    } catch {
      // Keep dirty flag; retry on next cycle
    }
  }

  _load() {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return;

      if (parsed.fileOffsets && typeof parsed.fileOffsets === 'object') {
        for (const [fp, info] of Object.entries(parsed.fileOffsets)) {
          if (info && typeof info.offset === 'number' && info.offset >= 0) {
            this.fileOffsets.set(fp, {
              offset: info.offset,
              lastModel: typeof info.lastModel === 'string' ? info.lastModel : '',
            });
          }
        }
      }
      if (Array.isArray(parsed.syncedUsageKeys)) {
        for (const k of parsed.syncedUsageKeys) {
          if (typeof k === 'string') this.syncedUsageSet.add(k);
        }
      }
      if (Array.isArray(parsed.filteredUsageKeys)) {
        for (const k of parsed.filteredUsageKeys) {
          if (typeof k === 'string') this.filteredUsageSet.add(k);
        }
      }
      if (Array.isArray(parsed.pendingUsage)) {
        for (const rec of parsed.pendingUsage) {
          if (rec && typeof rec.session_hash === 'string' && typeof rec.step_index === 'number') {
            this.pendingUsageMap.set(usageDedupKey(rec.session_hash, rec.step_index), rec);
          }
        }
      }
      this.syncedUsageTotal =
        typeof parsed.syncedUsageTotal === 'number' && parsed.syncedUsageTotal >= 0
          ? parsed.syncedUsageTotal
          : this.syncedUsageSet.size;
    } catch {
      // First run or unreadable state file
    }
  }

  _trimKeySet(set) {
    if (set.size <= MAX_TRACKED_KEYS) return;
    const excess = set.size - MAX_TRACKED_KEYS;
    let count = 0;
    for (const key of set) {
      set.delete(key);
      count += 1;
      if (count >= excess) break;
    }
  }
}

class LocalAuthStore {
  constructor(filePath) {
    this.filePath = filePath || defaultAuthFilePath();
    this.auth = emptyAuthRecord();
    this.panelPrefs = {
      window: '7d',
      pool: 'all',
      displayMode: 'remaining',
    };
    this._load();
  }

  getPath() {
    return this.filePath;
  }

  getAuth() {
    return { ...this.auth, boundAccounts: [...this.auth.boundAccounts] };
  }

  getPanelPrefs() {
    return { ...this.panelPrefs };
  }

  saveAuth(nextAuth) {
    this.auth = parseAuthRecord(nextAuth);
    this._save();
  }

  savePanelPrefs(nextPrefs) {
    this.panelPrefs = {
      window: normalizeDashboardWindow(nextPrefs && nextPrefs.window),
      pool: normalizeDashboardPool(nextPrefs && nextPrefs.pool),
      displayMode: normalizeDisplayMode(nextPrefs && nextPrefs.displayMode),
    };
    this._save();
  }

  clearAuth() {
    this.auth = emptyAuthRecord();
    this._save();
  }

  _save() {
    // Strictly never persist plaintext carpoolCode or enroll_token
    const payload = {
      version: 1,
      auth: this.auth,
      panelPrefs: this.panelPrefs,
    };
    try {
      writeJsonAtomic(this.filePath, payload);
    } catch {
      // Ignore write failures; retry on next save
    }
  }

  _load() {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return;
      this.auth = parseAuthRecord(parsed.auth);
      if (parsed.panelPrefs && typeof parsed.panelPrefs === 'object') {
        this.panelPrefs = {
          window: normalizeDashboardWindow(parsed.panelPrefs.window),
          pool: normalizeDashboardPool(parsed.panelPrefs.pool),
          displayMode: normalizeDisplayMode(parsed.panelPrefs.displayMode),
        };
      }
    } catch {
      // First run or unreadable auth file
    }
  }
}

module.exports = {
  defaultStateFilePath,
  defaultAuthFilePath,
  usageDedupKey,
  emptyAuthRecord,
  LocalStateStore,
  LocalAuthStore,
};
