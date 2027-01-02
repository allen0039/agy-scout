/**
 * 后台只读采集与静默同步引擎。
 * 负责：
 * - 定时增量扫描本机 3 个 AGY 目录（桌面端 / CLI / Orca）
 * - 纯只读账号归属识别与按个人 Google 邮箱严格过滤
 * - 3 参数就绪或变更时自动调用 POST /api/carpool/join 静默换取并缓存 device_token
 * - 断网缓存补传、多台电脑自动合并、代理拉取远端全队看板
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AccountResolver,
  isValidEmail,
  maskEmail,
  matchesBoundAccounts,
  normalizeEmail,
} from './account.mjs';
import {
  loadAndMergeConfig,
  maskCarpoolCode,
  normalizeCarpoolCode,
  normalizeScanIntervalSec,
  normalizeServerUrl,
  normalizeSyncIntervalSec,
  readJsonSafe,
  saveConfig,
  writeJsonAtomic,
  writeJsonAtomicAsync,
} from './config.mjs';
import {
  calcCostUSD,
  POOL_ALL,
  POOL_CLAUDE_GPT,
  POOL_GEMINI,
  resolvePrice,
} from './pricing.mjs';
import {
  defaultSourceRoots,
  discoverTranscriptsAsync,
  scanFileIncrementalAsync,
  yieldEventLoop,
} from './scanner.mjs';
import {
  collectOfficialQuotas,
  defaultOfficialQuotaRunner,
  resolveAgyBinaryPath,
} from './official-quota.mjs';
import { computeDeviceID } from './device-id.mjs';

const PKG_VERSION = (() => {
  try {
    const pkgPath = fileURLToPath(new URL('../../../package.json', import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return String(pkg.version || '0.6.2');
  } catch {
    return '0.6.2';
  }
})();

const MAX_USAGE_BATCH = 200;
const MAX_SYNCED_HISTORY = 12000;
const SYNCED_RETENTION_MS = 35 * 24 * 3600 * 1000;
const HTTP_TIMEOUT_MS = 15000;
const DEFAULT_OFFICIAL_QUOTA_INTERVAL_MS = 30 * 60 * 1000;

function computeBindKey(serverUrl, carpoolCode, email) {
  if (!serverUrl || !carpoolCode || !email) return '';
  return crypto
    .createHash('sha256')
    .update(`${serverUrl}|${carpoolCode}|${email}`, 'utf8')
    .digest('hex')
    .slice(0, 24);
}

function maskToken(token) {
  const t = String(token ?? '').trim();
  if (!t) return '';
  if (t.length <= 12) return `${t}...`;
  return `${t.slice(0, 12)}...`;
}

function createEmptyState() {
  return {
    version: 1,
    auth: {
      deviceToken: '',
      tokenPrefix: '',
      carpoolName: '',
      memberName: '',
      memberEmail: '',
      memberRole: '',
      bindKey: '',
      strictAccountMatch: true,
      remoteConfigSyncedAt: '',
    },
    fileOffsets: {},
    usage: {},
  };
}

function round2(v) {
  return Math.round(v * 100) / 100;
}

function round4(v) {
  return Math.round(v * 10000) / 10000;
}

/**
 * 将官方配额桶快照格式化为简洁易读的中文提示（如「已上传官方余量：Gemini 剩 88% · Claude/GPT 剩 100%」）。
 * @param {Array<{ bucket_id?: string, remaining_fraction?: number }>} records
 * @returns {string}
 */
export function formatOfficialQuotaSummary(records) {
  if (!Array.isArray(records) || records.length === 0) {
    return '已上传官方余量';
  }
  const byId = new Map();
  for (const r of records) {
    if (!r || typeof r.bucket_id !== 'string') continue;
    const rf = Number(r.remaining_fraction);
    if (!Number.isFinite(rf)) continue;
    byId.set(r.bucket_id, Math.max(0, Math.min(100, Math.round(rf * 100))));
  }
  const parts = [];
  const geminiPct = byId.has('gemini-weekly') ? byId.get('gemini-weekly') : byId.get('gemini-5h');
  if (geminiPct !== undefined) {
    parts.push(`Gemini 剩 ${geminiPct}%`);
  }
  const claudePct = byId.has('3p-weekly') ? byId.get('3p-weekly') : byId.get('3p-5h');
  if (claudePct !== undefined) {
    parts.push(`Claude/GPT 剩 ${claudePct}%`);
  }
  return parts.length > 0 ? `已上传官方余量：${parts.join(' · ')}` : `已上传 ${records.length} 项官方余量`;
}

export class Collector {
  /**
   * @param {{
   *   configPath: string,
   *   statePath: string,
   *   options?: Record<string, any>,
   *   defaultRoots?: Array<{kind: string, label: string, path: string}>,
   *   appStoragePath?: string,
   *   useUTCLogs?: boolean,
   *   fetchImpl?: typeof fetch,
   *   nowFn?: () => number,
   * }} opts
   */
  constructor(opts) {
    this.configPath = opts.configPath;
    this.statePath = opts.statePath;
    this.defaultRoots = opts.defaultRoots ?? defaultSourceRoots();
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.nowFn = opts.nowFn ?? (() => Date.now());
    this.deviceId = typeof opts.deviceId === 'string' && opts.deviceId.trim()
      ? opts.deviceId.trim().toLowerCase()
      : computeDeviceID();
    this.officialQuotaRunner = opts.officialQuotaRunner ?? defaultOfficialQuotaRunner;
    this.officialQuotaIntervalMs =
      Number.isFinite(opts.officialQuotaIntervalMs) && opts.officialQuotaIntervalMs > 0
        ? opts.officialQuotaIntervalMs
        : DEFAULT_OFFICIAL_QUOTA_INTERVAL_MS;
    this.officialQuotaIdleIntervalMs =
      Number.isFinite(opts.officialQuotaIdleIntervalMs) && opts.officialQuotaIdleIntervalMs > 0
        ? opts.officialQuotaIdleIntervalMs
        : 2 * this.officialQuotaIntervalMs;
    this._lastOfficialQuotaAttemptMs = 0;
    this._officialHasNewUsage = false;
    this._knownOfficialResetTimes = {};

    this.accountResolver = new AccountResolver({
      appStoragePath: opts.appStoragePath,
      useUTC: Boolean(opts.useUTCLogs),
    });

    this.config = loadAndMergeConfig(this.configPath, opts.options || {});
    this.state = this._loadState();

    // 若本次启动时 config 与上次 state.auth.bindKey 不同，说明 options 发生了变更，需重新评估队列与上车
    const currentKey = this._currentBindKey();
    if (this.state.auth.bindKey && currentKey && this.state.auth.bindKey !== currentKey) {
      this._resetAuthForRebind();
      this._reevaluateAccountFilterLocked();
      this._saveState();
    } else if (this.config.email && this.state.auth.memberEmail && this.config.email !== this.state.auth.memberEmail) {
      this._reevaluateAccountFilterLocked();
      this._saveState();
    }

    this.sourceStatuses = [];
    this.lastScanAt = '';
    this.lastSyncAt = '';
    this.lastSyncError = '';
    this.remoteConnected = false;
    this._lastResolverRefreshMs = 0;
    this._resolverRefreshPromise = null;

    this._scanTimer = null;
    this._syncTimer = null;
    this._stopped = false;
    this._opChain = Promise.resolve();
  }

  _enqueue(fn) {
    const next = this._opChain.then(fn, fn);
    this._opChain = next.catch(() => {});
    return next;
  }

  _loadState() {
    const raw = readJsonSafe(this.statePath, null);
    const base = createEmptyState();
    if (!raw || typeof raw !== 'object') return base;
    return {
      version: 1,
      auth: {
        ...base.auth,
        ...(raw.auth && typeof raw.auth === 'object' ? raw.auth : {}),
      },
      fileOffsets: raw.fileOffsets && typeof raw.fileOffsets === 'object' ? raw.fileOffsets : {},
      usage: raw.usage && typeof raw.usage === 'object' ? raw.usage : {},
    };
  }

  _saveState() {
    this._compactSyncedRecords();
    writeJsonAtomic(this.statePath, this.state, { compact: true });
  }

  async _saveStateAsync() {
    this._compactSyncedRecords();
    await writeJsonAtomicAsync(this.statePath, this.state, { compact: true });
  }

  _compactSyncedRecords() {
    const cutoffMs = this.nowFn() - SYNCED_RETENTION_MS;
    const syncedKeys = [];
    for (const [k, rec] of Object.entries(this.state.usage)) {
      if (!rec.synced) continue;
      const t = Date.parse(rec.created_at);
      if (Number.isFinite(t) && t < cutoffMs) {
        delete this.state.usage[k];
      } else {
        syncedKeys.push([k, Number.isFinite(t) ? t : 0]);
      }
    }
    if (syncedKeys.length > MAX_SYNCED_HISTORY) {
      syncedKeys.sort((a, b) => a[1] - b[1]);
      const dropCount = syncedKeys.length - MAX_SYNCED_HISTORY;
      for (let i = 0; i < dropCount; i++) {
        delete this.state.usage[syncedKeys[i][0]];
      }
    }
  }

  _currentBindKey() {
    return computeBindKey(this.config.serverUrl, this.config.carpoolCode, this.config.email);
  }

  _effectiveBoundAccounts() {
    const target = normalizeEmail(this.config.email || this.state.auth.memberEmail);
    return target ? [target] : [];
  }

  _effectiveStrictMatch() {
    return this.state.auth.strictAccountMatch !== false;
  }

  _resetAuthForRebind() {
    this.state.auth.deviceToken = '';
    this.state.auth.tokenPrefix = '';
    this.state.auth.bindKey = '';
    this.state.auth.remoteConfigSyncedAt = '';
    this._knownOfficialResetTimes = {};
    this.remoteConnected = false;
  }

  _replaceKnownOfficialResetTimes(raw) {
    const next = {};
    for (const [bucket, val] of Object.entries(raw)) {
      const bid = String(bucket || '').trim();
      const ms = Date.parse(String(val ?? '').trim());
      if (bid && Number.isFinite(ms)) {
        next[bid] = ms;
      }
    }
    this._knownOfficialResetTimes = next;
  }

  _updateKnownOfficialResetTimesFromRecords(records) {
    for (const r of records || []) {
      const bid = String(r?.bucket_id ?? '').trim();
      if (!bid) continue;
      const ms = r?.reset_time ? Date.parse(String(r.reset_time).trim()) : NaN;
      if (Number.isFinite(ms)) {
        this._knownOfficialResetTimes[bid] = ms;
      } else {
        delete this._knownOfficialResetTimes[bid];
      }
    }
  }

  _hasDueOfficialReset(nowMs) {
    const graceMs = this.officialQuotaIntervalMs < 60000 ? 0 : 60000;
    for (const rtMs of Object.values(this._knownOfficialResetTimes || {})) {
      if (rtMs > this._lastOfficialQuotaAttemptMs && nowMs >= rtMs + graceMs) {
        return true;
      }
    }
    return false;
  }

  /**
   * 启动后台定时扫描与静默同步循环。
   */
  startBackground() {
    this._stopped = false;
    this._restartTimers();

    // 启动后让出当前 tick，确保 HTTP 服务已就绪再执行首轮异步初始化（上车 -> 分片扫描 -> 同步）
    const kickoff = () => {
      if (this._stopped) return;
      this._enqueue(async () => {
        if (this._stopped) return;
        try {
          await this._ensureJoinedLocked();
        } catch (err) {
          this.lastSyncError = err?.message || String(err);
        }
        if (this._stopped) return;
        await this._scanLocked(false);
        if (this._stopped) return;
        try {
          await this._syncLocked();
        } catch (err) {
          this.lastSyncError = err?.message || String(err);
        }
      });
    };
    if (typeof setImmediate === 'function') {
      setImmediate(kickoff);
    } else {
      setTimeout(kickoff, 0);
    }
  }

  _restartTimers() {
    this.stopBackground();
    this._stopped = false;

    const scanMs = normalizeScanIntervalSec(this.config.scanIntervalSec) * 1000;
    const syncMs = normalizeSyncIntervalSec(this.config.syncIntervalSec) * 1000;

    this._scanTimer = setInterval(() => {
      if (this._stopped) return;
      this.scanOnce().catch(() => {});
    }, scanMs);
    this._scanTimer.unref?.();

    this._syncTimer = setInterval(() => {
      if (this._stopped) return;
      this.syncOnce().catch(() => {});
    }, syncMs);
    this._syncTimer.unref?.();
  }

  stopBackground() {
    this._stopped = true;
    if (this._scanTimer) {
      clearInterval(this._scanTimer);
      this._scanTimer = null;
    }
    if (this._syncTimer) {
      clearInterval(this._syncTimer);
      this._syncTimer = null;
    }
  }

  /**
   * 外部配置更新入口（来自页面表单提交或测试调用）。
   * 任意 3 参数变更时自动换取新 device_token、重评本地过滤队列并立即扫描同步。
   */
  async updateConfig(patch = {}) {
    return this._enqueue(async () => {
      const prevEmail = this.config.email;
      const prevBindKey = this._currentBindKey();

      const nextServerUrl =
        patch.serverUrl !== undefined ? normalizeServerUrl(patch.serverUrl) : this.config.serverUrl;
      const rawCode =
        patch.carpoolCode !== undefined ? normalizeCarpoolCode(patch.carpoolCode) : '';
      // 若用户仅修改邮箱/域名且拼车码框留空，自动沿用同服务端已保存的拼车码
      const nextCarpoolCode =
        patch.carpoolCode !== undefined
          ? rawCode || (nextServerUrl === this.config.serverUrl ? this.config.carpoolCode : '')
          : this.config.carpoolCode;
      const nextEmail =
        patch.email !== undefined ? normalizeEmail(patch.email) : this.config.email;
      const nextSyncSec =
        patch.syncIntervalSec !== undefined
          ? normalizeSyncIntervalSec(patch.syncIntervalSec)
          : this.config.syncIntervalSec;
      const nextPaused =
        patch.paused !== undefined ? Boolean(patch.paused) : this.config.paused;
      const nextSyncOfficialQuota =
        patch.syncOfficialQuota !== undefined
          ? Boolean(patch.syncOfficialQuota)
          : Boolean(this.config.syncOfficialQuota);

      if (patch.serverUrl !== undefined && String(patch.serverUrl).trim() !== '' && !nextServerUrl) {
        throw createHttpError(400, '拼车服务端地址格式无效，请输入有效域名或 URL');
      }
      if (patch.email !== undefined && String(patch.email).trim() !== '' && !isValidEmail(nextEmail)) {
        throw createHttpError(400, '请填写有效的 Google 邮箱（例如 member@gmail.com）');
      }

      const syncIntervalChanged = nextSyncSec !== this.config.syncIntervalSec;
      const officialEnabledNow = !this.config.syncOfficialQuota && nextSyncOfficialQuota;

      this.config = saveConfig(this.configPath, {
        ...this.config,
        serverUrl: nextServerUrl,
        carpoolCode: nextCarpoolCode,
        email: nextEmail,
        syncIntervalSec: nextSyncSec,
        paused: nextPaused,
        syncOfficialQuota: nextSyncOfficialQuota,
      });

      if (officialEnabledNow) {
        this._lastOfficialQuotaAttemptMs = 0;
      }

      const newBindKey = this._currentBindKey();
      const emailChanged = nextEmail !== prevEmail;
      const bindChanged = newBindKey !== prevBindKey;

      if (bindChanged) {
        this._resetAuthForRebind();
      }
      if (emailChanged) {
        this._reevaluateAccountFilterLocked();
      }
      await this._saveStateAsync();

      if (syncIntervalChanged && !this._stopped) {
        this._restartTimers();
      }

      let joinResult = null;
      let syncError = '';

      if (this.config.serverUrl && this.config.carpoolCode && this.config.email) {
        joinResult = await this._ensureJoinedLocked();
        await this._scanLocked(false);
        try {
          await this._syncLocked();
        } catch (err) {
          syncError = err?.message || String(err);
        }
      } else {
        await this._scanLocked(false);
      }

      return {
        ok: true,
        joined: Boolean(joinResult || this.state.auth.deviceToken),
        join: joinResult,
        syncError,
        status: this._buildStatusSnapshot(),
      };
    });
  }

  async togglePause(paused) {
    return this._enqueue(async () => {
      this.config = saveConfig(this.configPath, {
        ...this.config,
        paused: Boolean(paused),
      });
      if (this.config.serverUrl && this.state.auth.deviceToken) {
        try {
          await this._syncLocked();
        } catch (err) {
          this.lastSyncError = err?.message || String(err);
        }
      }
      return {
        ok: true,
        paused: this.config.paused,
        status: this._buildStatusSnapshot(),
      };
    });
  }

  async disconnect() {
    return this._enqueue(async () => {
      this.config = saveConfig(this.configPath, {
        ...this.config,
        carpoolCode: '',
      });
      this.state.auth = createEmptyState().auth;
      this._knownOfficialResetTimes = {};
      this.remoteConnected = false;
      this.lastSyncError = '';
      this._reevaluateAccountFilterLocked();
      await this._saveStateAsync();
      return { ok: true, status: this._buildStatusSnapshot() };
    });
  }

  async scanOnce() {
    return this._enqueue(async () => this._scanLocked(false));
  }

  async rescanAll() {
    return this._enqueue(async () => {
      this.accountResolver.clearCache();
      this.state.fileOffsets = {};
      const scanSummary = await this._scanLocked(true);
      this._reevaluateAccountFilterLocked();
      await this._saveStateAsync();
      let syncError = '';
      try {
        await this._syncLocked();
      } catch (err) {
        syncError = err?.message || String(err);
      }
      return {
        ok: !syncError,
        scanSummary,
        syncError,
        status: this._buildStatusSnapshot(),
      };
    });
  }

  async syncOnce() {
    return this._enqueue(async () => {
      const scanSummary = await this._scanLocked(false);
      let syncError = '';
      try {
        await this._syncLocked();
      } catch (err) {
        syncError = err?.message || String(err);
      }
      return {
        ok: !syncError,
        scanSummary,
        syncError,
        status: this._buildStatusSnapshot(),
      };
    });
  }

  /**
   * 手动触发单次只读 `agy usage --json` 官方余量查询并立即上报至服务端（不受 30 分钟节流限制，仍严格执行防串号邮箱校验）。
   */
  async syncOfficialQuotaOnce() {
    return this._enqueue(async () => {
      const { serverUrl, carpoolCode, email } = this.config;
      if (!serverUrl || !isValidEmail(email)) {
        throw createHttpError(400, '尚未完成拼车连接配置，请先前往「连接配置」保存服务端域名与邮箱');
      }
      if (!this.state.auth.deviceToken) {
        if (carpoolCode) {
          await this._ensureJoinedLocked();
        }
        if (!this.state.auth.deviceToken) {
          throw createHttpError(400, '尚未成功加入车队，请先在「连接配置」中保存拼车码并上车');
        }
      }

      await this.accountResolver.refreshAsync(this.defaultRoots, this.config.extraDirs || []);
      this._lastResolverRefreshMs = this.nowFn();
      const boundAccounts = this._effectiveBoundAccounts();
      if (boundAccounts.length === 0) {
        throw createHttpError(400, '未配置个人绑定邮箱，无法校验本机 agy CLI 账号归属');
      }

      // 采集前防串号快检
      const preCli = this.accountResolver.cliAccountEmail();
      if (preCli && !matchesBoundAccounts(preCli, boundAccounts, true)) {
        throw createHttpError(
          400,
          `当前本机 agy CLI 登录账号与绑定邮箱（${boundAccounts[0]}）不一致，为防串号已取消同步`,
        );
      }

      const nowMs = this.nowFn();
      const usingDefaultRunner = this.officialQuotaRunner === defaultOfficialQuotaRunner;
      if (usingDefaultRunner && !resolveAgyBinaryPath()) {
        throw createHttpError(400, '未在本机找到 agy CLI，请先安装并登录 agy 后再试');
      }

      const records = await collectOfficialQuotas(this.officialQuotaRunner, nowMs);
      if (!records || records.length === 0) {
        throw createHttpError(502, '未能获取到有效的官方余量数据，请确认本机 agy CLI 已登录且网络正常');
      }

      // 采集后刷新 CLI 认证日志，严格要求活跃 CLI 账号与绑定邮箱一致才允许上报
      await this.accountResolver.refreshAsync(this.defaultRoots, this.config.extraDirs || []);
      this._lastResolverRefreshMs = this.nowFn();
      const postCli = this.accountResolver.cliAccountEmail();
      if (!postCli || !matchesBoundAccounts(postCli, boundAccounts, true)) {
        throw createHttpError(
          400,
          `未检测到与绑定邮箱（${boundAccounts[0]}）一致的本机 agy CLI 登录账号，为防串号已取消上报`,
        );
      }

      const detected = this.accountResolver.currentAccount();
      const strict = this._effectiveStrictMatch();
      const stats = this._getSyncStats();
      const meta = {
        paused: Boolean(this.config.paused),
        filtered_count: stats.account_filtered_usage,
        official_quotas: records,
      };
      const matched = matchesBoundAccounts(detected.email, boundAccounts, strict);
      meta.detected_account_match = matched;
      if (matched && detected.email) {
        meta.matched_account_mask = maskEmail(detected.email);
      }

      let okResp;
      try {
        okResp = await this._postIngest([], meta);
      } catch (err) {
        if (err?.status === 401) {
          this.remoteConnected = false;
          this.lastSyncError = '设备凭据已被吊销或失效 (401)，请输入管理员签发的一次性授权码并点击「使用授权码重绑」';
        }
        throw err;
      }

      const updatedCount = Number(okResp?.official_quotas_updated ?? 0);
      this._lastOfficialQuotaAttemptMs = nowMs;
      this._officialHasNewUsage = false;
      this._updateKnownOfficialResetTimesFromRecords(records);
      this._handleIngestSuccess(okResp);
      await this._saveStateAsync();

      if (updatedCount <= 0) {
        return {
          ok: false,
          message: `服务端未更新官方余量（可能快照过旧或重复）：${formatOfficialQuotaSummary(records)}`,
          officialQuotas: records,
          officialQuotasUpdated: 0,
          status: this._buildStatusSnapshot(),
        };
      }
      return {
        ok: true,
        message: `${formatOfficialQuotaSummary(records)}（服务端更新 ${updatedCount} 个桶）`,
        officialQuotas: records,
        officialQuotasUpdated: updatedCount,
        status: this._buildStatusSnapshot(),
      };
    });
  }

  async rebindWithGrant(enrollToken) {
    const grant = String(enrollToken || '').trim();
    if (!grant) {
      throw createHttpError(400, '请输入管理员签发的一次性授权码（enroll_token）');
    }
    return this._enqueue(async () => {
      if (!this.config.serverUrl || !this.config.carpoolCode || !isValidEmail(this.config.email)) {
        throw createHttpError(400, '请先完整配置服务端地址、车队口令与绑定邮箱');
      }
      const joinResult = await this._ensureJoinedLocked({ force: true, enrollToken: grant });
      await this._scanLocked(false);
      let syncError = '';
      try {
        await this._syncLocked();
      } catch (err) {
        syncError = err?.message || String(err);
      }
      return {
        ok: true,
        joined: Boolean(joinResult || this.state.auth.deviceToken),
        join: joinResult,
        syncError,
        status: this._buildStatusSnapshot(),
      };
    });
  }

  async ensureJoined() {
    return this._enqueue(async () => this._ensureJoinedLocked());
  }

  async _ensureJoinedLocked(opts = {}) {
    const { serverUrl, carpoolCode, email } = this.config;
    if (!serverUrl || !carpoolCode || !isValidEmail(email)) {
      return null;
    }

    const force = Boolean(opts?.force);
    const enrollToken = String(opts?.enrollToken || '').trim();
    const bindKey = this._currentBindKey();
    if (!force && !enrollToken && this.state.auth.deviceToken && this.state.auth.bindKey === bindKey) {
      return null;
    }

    const payload = {
      code: carpoolCode,
      email,
      client_type: 'magpie',
      client: 'magpie',
      device_id: this.deviceId,
    };
    if (enrollToken) {
      payload.enroll_token = enrollToken;
    }

    const res = await this._httpJson('POST', `${serverUrl}/api/carpool/join`, {
      body: payload,
    });

    const deviceToken = String(res?.device_token || res?.token || '').trim();
    if (!deviceToken) {
      throw createHttpError(502, '服务端返回的设备凭据格式异常');
    }

    const boundEmail = normalizeEmail(res?.member?.email || email);
    const strict = res?.carpool?.strict_account_match !== undefined
      ? Boolean(res.carpool.strict_account_match)
      : true;

    const prevMemberEmail = this.state.auth.memberEmail;
    const prevStrict = this.state.auth.strictAccountMatch;

    this.state.auth = {
      deviceToken,
      tokenPrefix: maskToken(deviceToken),
      carpoolName: String(res?.carpool?.name || ''),
      memberName: String(res?.member?.name || ''),
      memberEmail: boundEmail,
      memberRole: String(res?.member?.role || ''),
      bindKey,
      strictAccountMatch: strict,
      remoteConfigSyncedAt: new Date(this.nowFn()).toISOString(),
    };
    this.remoteConnected = true;
    this.lastSyncError = '';

    if (prevMemberEmail !== boundEmail || prevStrict !== strict) {
      this._reevaluateAccountFilterLocked();
    }
    await this._saveStateAsync();

    return {
      carpool_name: this.state.auth.carpoolName,
      member_name: this.state.auth.memberName,
      member_email: boundEmail,
      member_role: this.state.auth.memberRole,
      device_token_prefix: this.state.auth.tokenPrefix,
      reclaimed: Boolean(res?.reclaimed),
    };
  }

  async _pullRemoteConfigLocked() {
    const serverUrl = this.config.serverUrl;
    const token = this.state.auth.deviceToken;
    if (!serverUrl || !token) return;

    const res = await this._httpJson('GET', `${serverUrl}/api/agent/config`, { token });
    if (
      res?.official_reset_times &&
      typeof res.official_reset_times === 'object' &&
      !Array.isArray(res.official_reset_times)
    ) {
      this._replaceKnownOfficialResetTimes(res.official_reset_times);
    }
    const prevEmail = this.state.auth.memberEmail;
    const prevStrict = this.state.auth.strictAccountMatch;

    if (typeof res?.carpool_name === 'string' && res.carpool_name) {
      this.state.auth.carpoolName = res.carpool_name;
    }
    if (typeof res?.member_name === 'string' && res.member_name) {
      this.state.auth.memberName = res.member_name;
    }
    if (typeof res?.member_email === 'string' && res.member_email) {
      this.state.auth.memberEmail = normalizeEmail(res.member_email);
    }
    if (typeof res?.strict_account_match === 'boolean') {
      this.state.auth.strictAccountMatch = res.strict_account_match;
    }
    this.state.auth.remoteConfigSyncedAt = new Date(this.nowFn()).toISOString();

    if (prevEmail !== this.state.auth.memberEmail || prevStrict !== this.state.auth.strictAccountMatch) {
      this._reevaluateAccountFilterLocked();
    }
    await this._saveStateAsync();
  }

  async _scanLocked(backfillAccount) {
    const extraDirs = this.config.extraDirs || [];
    const paused = Boolean(this.config.paused);
    const boundAccounts = this._effectiveBoundAccounts();
    const strict = this._effectiveStrictMatch();

    await this.accountResolver.refreshAsync(this.defaultRoots, extraDirs);
    this._lastResolverRefreshMs = this.nowFn();
    const { files, statuses } = await discoverTranscriptsAsync(this.defaultRoots, extraDirs);

    const summary = {
      files_discovered: files.length,
      files_updated: 0,
      usage_added: 0,
      usage_included: 0,
      usage_filtered: 0,
    };

    let stateDirty = false;

    for (const file of files) {
      if (this._stopped) break;
      const prev = this.state.fileOffsets[file.path] || { offset: 0, lastModel: '' };
      if (!backfillAccount && file.size === prev.offset) {
        continue;
      }

      const startOffset = backfillAccount ? 0 : prev.offset;
      const lastModelHint = backfillAccount ? '' : prev.lastModel;

      let scanned;
      try {
        scanned = await scanFileIncrementalAsync(file.path, startOffset, lastModelHint);
      } catch {
        continue;
      }

      summary.files_updated += 1;

      for (const rec of scanned.usageRecords) {
        const accountEmail = this.accountResolver.resolveAccount(file.sourceKind, file.path, rec.created_at);
        const matched = matchesBoundAccounts(accountEmail, boundAccounts, strict);
        if (matched) summary.usage_included += 1;
        else summary.usage_filtered += 1;

        const key = `${rec.session_hash}:${rec.step_index}`;
        const existing = this.state.usage[key];
        if (!existing) {
          this.state.usage[key] = {
            ...rec,
            account_email: accountEmail,
            synced: false,
            account_filtered: !matched,
            paused_skipped: paused,
          };
          summary.usage_added += 1;
          stateDirty = true;
        } else if (backfillAccount && !existing.synced) {
          existing.account_email = accountEmail;
          existing.account_filtered = !matched;
          stateDirty = true;
        }
      }

      this.state.fileOffsets[file.path] = {
        offset: scanned.newOffset,
        lastModel: scanned.lastModel,
      };
      stateDirty = true;
      await yieldEventLoop();
    }

    this.sourceStatuses = statuses;
    this.lastScanAt = new Date(this.nowFn()).toISOString();
    if (summary.usage_included > 0 || summary.usage_added > 0) {
      this._officialHasNewUsage = true;
    }

    if (stateDirty) {
      await this._saveStateAsync();
    }
    return summary;
  }

  _reevaluateAccountFilterLocked() {
    const boundAccounts = this._effectiveBoundAccounts();
    const strict = this._effectiveStrictMatch();

    let included = 0;
    let filtered = 0;

    for (const rec of Object.values(this.state.usage)) {
      if (rec.synced) continue;
      const ok = matchesBoundAccounts(rec.account_email || '', boundAccounts, strict);
      rec.account_filtered = !ok;
      if (ok) included += 1;
      else filtered += 1;
    }

    return { included, filtered };
  }

  async _syncLocked() {
    const { serverUrl, carpoolCode, email } = this.config;
    if (!serverUrl) {
      this.remoteConnected = false;
      this.lastSyncError = '';
      return;
    }

    // 3 参数就绪但尚未换取 Token（或配置已变），先静默上车
    if (!this.state.auth.deviceToken && carpoolCode && isValidEmail(email)) {
      await this._ensureJoinedLocked();
    }

    if (!this.state.auth.deviceToken) {
      this.remoteConnected = false;
      return;
    }

    // 1. 拉取远端严格过滤策略；已绑定设备收到 401 时绝不静默重领新凭据，须显式重新绑定
    try {
      await this._pullRemoteConfigLocked();
    } catch (err) {
      this.remoteConnected = false;
      this.lastSyncError = err?.status === 401
        ? '设备凭据已被吊销或失效 (401)，请重新保存配置以显式重新绑定'
        : (err?.message || String(err));
      throw err;
    }

    // 2. 刷新当前本机识别到的 AGY 登录邮箱并构建严格脱敏的心跳元数据
    await this.accountResolver.refreshAsync(this.defaultRoots, this.config.extraDirs || []);
    this._lastResolverRefreshMs = this.nowFn();
    const detected = this.accountResolver.currentAccount();
    const boundAccounts = this._effectiveBoundAccounts();
    const strict = this._effectiveStrictMatch();
    const paused = Boolean(this.config.paused);

    const buildHeartbeatMeta = () => {
      const stats = this._getSyncStats();
      const meta = {
        paused,
        filtered_count: stats.account_filtered_usage,
      };
      if (boundAccounts.length > 0) {
        const matched = matchesBoundAccounts(detected.email, boundAccounts, strict);
        meta.detected_account_match = matched;
        // 仅在匹配拼车邮箱时才上报脱敏邮箱，绝不泄露其他私人邮箱
        if (matched && detected.email) {
          meta.matched_account_mask = maskEmail(detected.email);
        }
      }
      return meta;
    };

    // 3. 暂停模式仅发空心跳告知“已暂停”，绝不上传用量
    if (paused) {
      const okResp = await this._postIngest([], buildHeartbeatMeta());
      this._handleIngestSuccess(okResp);
      return;
    }

    // 3.5. 仅在用户显式开启 syncOfficialQuota 时，按 ≥30 分钟且有新用量时低频只读采集官方共享池快照
    const officialQuotas = await this._collectOfficialQuotasIfDueLocked(boundAccounts);

    // 4. 分批幂等上传待同步记录，并在序列化前再次按白名单二次防御校验
    let sentAny = false;
    while (true) {
      const pendingUsageEntries = [];

      for (const [key, rec] of Object.entries(this.state.usage)) {
        if (rec.synced || rec.account_filtered || rec.paused_skipped) continue;
        pendingUsageEntries.push([key, rec]);
        if (pendingUsageEntries.length >= MAX_USAGE_BATCH) break;
      }

      if (pendingUsageEntries.length === 0 && sentAny) {
        break;
      }

      const usagePayload = [];
      const usageKeys = [];
      let newlyFiltered = false;

      for (const [key, rec] of pendingUsageEntries) {
        if (!matchesBoundAccounts(rec.account_email || '', boundAccounts, strict)) {
          rec.account_filtered = true;
          newlyFiltered = true;
          continue;
        }
        // 严格仅上传 7 个脱敏计费字段，绝不包含 account_email / 正文 / 路径
        usagePayload.push({
          session_hash: rec.session_hash,
          step_index: rec.step_index,
          created_at: rec.created_at,
          model: rec.model,
          input_tokens: rec.input_tokens,
          cache_read_tokens: rec.cache_read_tokens,
          output_tokens: rec.output_tokens,
        });
        usageKeys.push(key);
      }

      if (newlyFiltered) {
        await this._saveStateAsync();
      }

      const meta = buildHeartbeatMeta();
      if (!sentAny && officialQuotas.length > 0) {
        meta.official_quotas = officialQuotas;
      }

      const okResp = await this._postIngest(usagePayload, meta);

      for (const k of usageKeys) {
        if (this.state.usage[k]) this.state.usage[k].synced = true;
      }
      this._handleIngestSuccess(okResp);
      await this._saveStateAsync();

      sentAny = true;
      if (pendingUsageEntries.length < MAX_USAGE_BATCH) {
        break;
      }
    }
  }

  _handleIngestSuccess(resp) {
    this.remoteConnected = true;
    this.lastSyncAt = new Date(this.nowFn()).toISOString();
    this.lastSyncError = '';
    if (typeof resp?.member_name === 'string' && resp.member_name) {
      this.state.auth.memberName = resp.member_name;
    }
    if (typeof resp?.carpool_name === 'string' && resp.carpool_name) {
      this.state.auth.carpoolName = resp.carpool_name;
    }
    if (typeof resp?.agent_config?.strict_account_match === 'boolean') {
      this.state.auth.strictAccountMatch = resp.agent_config.strict_account_match;
    }
  }

  async _collectOfficialQuotasIfDueLocked(boundAccounts) {
    // 默认关闭（对 Google 0 次额外请求）；开启后有新用量 ≥30m、reset_time 到点自动补查、空闲期 ≥60m 低频兜底检测官方重置
    if (!this.config.syncOfficialQuota) {
      return [];
    }
    if (!Array.isArray(boundAccounts) || boundAccounts.length === 0) {
      return [];
    }
    const nowMs = this.nowFn();
    const isFirst = !this._lastOfficialQuotaAttemptMs;
    if (!isFirst) {
      const elapsed = nowMs - this._lastOfficialQuotaAttemptMs;
      const resetMinIntervalMs = Math.min(5 * 60 * 1000, this.officialQuotaIntervalMs);
      const dueByUsage = this._officialHasNewUsage && elapsed >= this.officialQuotaIntervalMs;
      const dueByReset = this._hasDueOfficialReset(nowMs) && elapsed >= resetMinIntervalMs;
      const dueByIdle = elapsed >= this.officialQuotaIdleIntervalMs;
      if (!dueByUsage && !dueByReset && !dueByIdle) {
        return [];
      }
    }
    this._lastOfficialQuotaAttemptMs = nowMs;
    this._officialHasNewUsage = false;

    // 防串号快检：若已检测到 CLI 账号且与绑定邮箱不一致，直接跳过
    const preCli = this.accountResolver.cliAccountEmail();
    if (preCli && !matchesBoundAccounts(preCli, boundAccounts, true)) {
      return [];
    }

    const records = await collectOfficialQuotas(this.officialQuotaRunner, nowMs);
    if (!records || records.length === 0) {
      return [];
    }

    // 采集后再次刷新 CLI 认证日志，严格要求检测到的活跃 CLI 账号与绑定邮箱一致才允许上报
    await this.accountResolver.refreshAsync(this.defaultRoots, this.config.extraDirs || []);
    this._lastResolverRefreshMs = this.nowFn();
    const postCli = this.accountResolver.cliAccountEmail();
    if (!postCli || !matchesBoundAccounts(postCli, boundAccounts, true)) {
      return [];
    }
    this._updateKnownOfficialResetTimesFromRecords(records);
    return records;
  }

  async _postIngest(usage, meta) {
    const payload = {
      agent_version: `magpie-plugin/${PKG_VERSION}`,
      agent_os: `${process.platform}/${process.arch}`,
      device_id: this.deviceId,
      usage,
      filtered_count: meta.filtered_count,
      paused: meta.paused,
    };
    if (Array.isArray(meta.official_quotas) && meta.official_quotas.length > 0) {
      payload.official_quotas = meta.official_quotas;
    }
    if (meta.detected_account_match !== undefined) {
      payload.detected_account_match = meta.detected_account_match;
    }
    if (meta.matched_account_mask) {
      payload.matched_account_mask = meta.matched_account_mask;
    }

    try {
      return await this._httpJson('POST', `${this.config.serverUrl}/api/ingest`, {
        token: this.state.auth.deviceToken,
        body: payload,
      });
    } catch (err) {
      this.remoteConnected = false;
      this.lastSyncError = err?.message || String(err);
      throw err;
    }
  }

  /**
   * 后端代理拉取远端全队看板（规避浏览器跨域 CORS 问题）。
   * @param {string} [windowParam='7d']
   * @param {string} [poolParam='all']
   */
  async fetchDashboard(windowParam = '7d', poolParam = 'all') {
    const serverUrl = this.config.serverUrl;
    const token = this.state.auth.deviceToken;
    if (!serverUrl || !token) {
      return {
        configured: false,
        serverUrl,
      };
    }

    const validWindows = new Set(['5h', '7d', 'today', '30d']);
    const validPools = new Set([POOL_ALL, POOL_GEMINI, POOL_CLAUDE_GPT]);
    const w = validWindows.has(windowParam) ? windowParam : '7d';
    const p = validPools.has(poolParam) ? poolParam : POOL_ALL;

    const url = `${serverUrl}/api/dashboard?window=${encodeURIComponent(w)}&pool=${encodeURIComponent(p)}`;
    const rawDashboard = await this._httpJson('GET', url, { token });
    const dashboard = normalizeDashboardDTO(rawDashboard, w, p);
    return {
      configured: true,
      serverUrl,
      dashboard,
    };
  }

  async _httpJson(method, url, { token, body } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
    timer.unref?.();

    const headers = { Accept: 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    let resp;
    try {
      resp = await this.fetchImpl(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (err) {
      const msg = err?.name === 'AbortError' ? '请求远端服务端超时' : `连接远端服务端失败: ${err?.message || err}`;
      throw createHttpError(502, msg);
    } finally {
      clearTimeout(timer);
    }

    const text = await resp.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = {};
    }

    if (!resp.ok) {
      const errMsg = parsed?.error || `远端服务端返回状态码 ${resp.status}`;
      throw createHttpError(resp.status, errMsg);
    }
    return parsed;
  }

  _getSyncStats() {
    let totalUsage = 0;
    let includedUsage = 0;
    let syncedUsage = 0;
    let pendingUsage = 0;
    let accountFilteredUsage = 0;
    let pausedSkippedUsage = 0;

    for (const rec of Object.values(this.state.usage)) {
      totalUsage += 1;
      if (rec.account_filtered) {
        accountFilteredUsage += 1;
      } else if (rec.paused_skipped) {
        pausedSkippedUsage += 1;
      } else {
        includedUsage += 1;
        if (rec.synced) syncedUsage += 1;
        else pendingUsage += 1;
      }
    }

    return {
      total_usage: totalUsage,
      included_usage: includedUsage,
      synced_usage: syncedUsage,
      pending_usage: pendingUsage,
      account_filtered_usage: accountFilteredUsage,
      paused_skipped_usage: pausedSkippedUsage,
    };
  }

  _computeLocalSummary(windowParam = '7d', poolParam = 'all') {
    const nowMs = this.nowFn();
    let startMs;
    if (windowParam === '5h') {
      startMs = nowMs - 5 * 3600 * 1000;
    } else if (windowParam === 'today') {
      const d = new Date(nowMs);
      d.setHours(0, 0, 0, 0);
      startMs = d.getTime();
    } else if (windowParam === '30d') {
      startMs = nowMs - 30 * 24 * 3600 * 1000;
    } else {
      startMs = nowMs - 7 * 24 * 3600 * 1000;
    }

    let totalCost = 0;
    let geminiCost = 0;
    let claudeCost = 0;
    let inputTokens = 0;
    let cacheReadTokens = 0;
    let outputTokens = 0;
    let eventCount = 0;

    for (const rec of Object.values(this.state.usage)) {
      if (rec.account_filtered) continue;
      const t = Date.parse(rec.created_at);
      if (Number.isFinite(t) && (t < startMs || t > nowMs + 60000)) continue;

      const price = resolvePrice(rec.model);
      const cost = calcCostUSD(rec.input_tokens, rec.cache_read_tokens, rec.output_tokens, price);
      if (price.pool === POOL_CLAUDE_GPT) claudeCost += cost;
      else geminiCost += cost;

      if (poolParam !== POOL_ALL && price.pool !== poolParam) continue;
      totalCost += cost;
      inputTokens += rec.input_tokens;
      cacheReadTokens += rec.cache_read_tokens;
      outputTokens += rec.output_tokens;
      eventCount += 1;
    }

    const cacheHitRate =
      inputTokens + cacheReadTokens > 0
        ? round2((cacheReadTokens / (inputTokens + cacheReadTokens)) * 100)
        : 0;

    return {
      total_cost_usd: round4(totalCost),
      gemini_cost_usd: round4(geminiCost),
      claude_gpt_cost_usd: round4(claudeCost),
      input_tokens: inputTokens,
      cache_read_tokens: cacheReadTokens,
      output_tokens: outputTokens,
      cache_hit_rate: cacheHitRate,
      event_count: eventCount,
    };
  }

  _triggerBackgroundResolverRefresh() {
    if (this._stopped || this._resolverRefreshPromise) return;
    this._lastResolverRefreshMs = this.nowFn();
    this._resolverRefreshPromise = this.accountResolver
      .refreshAsync(this.defaultRoots, this.config.extraDirs || [])
      .catch(() => {})
      .finally(() => {
        this._resolverRefreshPromise = null;
      });
  }

  getStatus(windowParam = '7d', poolParam = 'all') {
    const now = this.nowFn();
    // 绝不在 /api/status 路径上同步扫盘，仅在后台异步触发单次去重刷新，保证接口毫秒级返回
    if (now - this._lastResolverRefreshMs >= 5000) {
      this._triggerBackgroundResolverRefresh();
    }
    return this._buildStatusSnapshot(windowParam, poolParam);
  }

  _requireMemberAuth() {
    const serverUrl = this.config.serverUrl;
    const token = this.state.auth.deviceToken;
    if (!serverUrl || !token) {
      throw createHttpError(400, '请先连接车队后再管理个人 Telegram 推送');
    }
    return { serverUrl, token };
  }

  async _requestMemberJson(method, apiPath, bodyObj = null) {
    const { serverUrl, token } = this._requireMemberAuth();
    const headers = {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    };
    const init = {
      method,
      headers,
      signal: AbortSignal.timeout(15000),
    };
    if (bodyObj !== null) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(bodyObj);
    }
    const resp = await this.fetchFn(`${serverUrl}${apiPath}`, init);
    const text = await resp.text();
    let parsed = null;
    try {
      parsed = text.trim() ? JSON.parse(text) : {};
    } catch {
      parsed = null;
    }
    if (!resp.ok) {
      throw createHttpError(resp.status || 502, parsed?.error || `服务端返回 HTTP ${resp.status}`);
    }
    return parsed || {};
  }

  async getTelegramStatus() {
    return this._requestMemberJson('GET', '/api/member/telegram');
  }

  async createTelegramBindToken() {
    return this._requestMemberJson('POST', '/api/member/telegram/bind-token', {});
  }

  async updateTelegramPrefs(patch = {}) {
    const body = {};
    if (typeof patch.notify_alerts === 'boolean') body.notify_alerts = patch.notify_alerts;
    if (typeof patch.notify_digest === 'boolean') body.notify_digest = patch.notify_digest;
    if (typeof patch.notify_pool_low === 'boolean') body.notify_pool_low = patch.notify_pool_low;
    if (typeof patch.mute_duration === 'string') body.mute_duration = patch.mute_duration;
    return this._requestMemberJson('PUT', '/api/member/telegram/prefs', body);
  }

  async unbindTelegram() {
    return this._requestMemberJson('DELETE', '/api/member/telegram');
  }

  async listMemberDevices() {
    return this._requestMemberJson('GET', '/api/member/devices');
  }

  async createMemberEnrollGrant() {
    return this._requestMemberJson('POST', '/api/member/enroll-grant', {});
  }

  async revokeMemberDevice(tokenId) {
    const id = Number(tokenId);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw createHttpError(400, '无效的设备 ID');
    }
    return this._requestMemberJson('DELETE', `/api/member/devices/${id}`);
  }

  _buildStatusSnapshot(windowParam = '7d', poolParam = 'all') {
    const detected = this.accountResolver.currentAccount();
    const boundAccounts = this._effectiveBoundAccounts();
    const strict = this._effectiveStrictMatch();
    const configured = Boolean(this.config.serverUrl && this.config.email && (this.config.carpoolCode || this.state.auth.deviceToken));

    let matchStatus = 'unconfigured';
    if (this.config.paused) {
      matchStatus = 'paused';
    } else if (boundAccounts.length > 0) {
      matchStatus = matchesBoundAccounts(detected.email, boundAccounts, strict) ? 'matched' : 'mismatched';
    }

    const syncStats = this._getSyncStats();
    const localSummary = this._computeLocalSummary(windowParam, poolParam);

    return {
      plugin_id: 'agy-scout',
      version: PKG_VERSION,
      os: `${process.platform}/${process.arch}`,
      configured,
      config: {
        serverUrl: this.config.serverUrl,
        hasCarpoolCode: Boolean(this.config.carpoolCode),
        carpoolCodeMasked: maskCarpoolCode(this.config.carpoolCode),
        email: this.config.email,
        syncIntervalSec: this.config.syncIntervalSec,
        paused: this.config.paused,
        syncOfficialQuota: Boolean(this.config.syncOfficialQuota),
      },
      auth: {
        hasToken: Boolean(this.state.auth.deviceToken),
        tokenPrefix: this.state.auth.tokenPrefix,
        carpoolName: this.state.auth.carpoolName,
        memberName: this.state.auth.memberName,
        memberEmail: this.state.auth.memberEmail,
        memberRole: this.state.auth.memberRole,
        strictAccountMatch: strict,
      },
      runtime: {
        remoteConnected: this.remoteConnected,
        lastScanAt: this.lastScanAt,
        lastSyncAt: this.lastSyncAt,
        lastSyncError: this.lastSyncError,
      },
      accountStatus: {
        detectedEmail: detected.email,
        detectedMask: detected.masked,
        detectedSource: detected.source,
        matchStatus,
        strictAccountMatch: strict,
        boundEmail: boundAccounts[0] || '',
      },
      sources: this.sourceStatuses,
      syncStats,
      localSummary,
    };
  }
}

function createHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

export { PKG_VERSION };

export function combineCapSources(sources) {
  const uniq = new Set(
    (Array.isArray(sources) ? sources : [])
      .map((s) => String(s ?? 'reference').trim())
      .filter(Boolean)
  );
  if (uniq.size === 0) return 'reference';
  if (uniq.size === 1) return [...uniq][0];
  return 'mixed';
}

function combineCapConfidences(effectiveCapSource, confidences) {
  if (effectiveCapSource === 'mixed') return 'mixed';
  const list = (Array.isArray(confidences) ? confidences : [])
    .map((c) => (c === undefined || c === null ? '' : String(c).trim()))
    .filter(Boolean);
  if (list.length === 0) return undefined;
  const uniq = new Set(list);
  if (uniq.size === 1) return [...uniq][0];
  return 'mixed';
}

export function normalizeDashboardDTO(raw, fallbackWindow = '7d', fallbackPool = 'all') {
  if (!raw || !Array.isArray(raw.pools)) {
    return raw;
  }
  const finiteNum = (v, fallback = 0) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  };
  const pools = raw.pools;
  const membersRaw = Array.isArray(raw.members) ? raw.members : [];
  let totalSpent = 0;
  let totalCap = 0;
  let totalRefCap = 0;
  const poolQuotas = {};
  const officialQuotas = [];
  for (const p of pools) {
    const spent = finiteNum(p.spent_usd, 0);
    const effCap = finiteNum(p.effective_cap_usd, 0);
    const refCap = finiteNum(p.reference_cap_usd, effCap);
    totalSpent += spent;
    totalCap += effCap;
    totalRefCap += refCap;
    const poolKey = String(p.pool ?? '');
    const officialSource = String(p.official_source ?? '').trim().toLowerCase();
    const quotaSource = p.has_official_snapshot
      ? (officialSource === 'manual' ? 'manual_official' : 'official_agy_usage')
      : 'static_reference';
    poolQuotas[poolKey] = {
      pool: poolKey,
      window: String(p.window_key ?? fallbackWindow),
      spent_usd: spent,
      effective_cap_usd: effCap,
      reference_cap_usd: refCap,
      cap_source: String(p.cap_source ?? 'reference'),
      ...(p.cap_confidence !== undefined ? { cap_confidence: String(p.cap_confidence) } : {}),
      ...(p.calibrated_sample_pct !== undefined ? { calibrated_sample_pct: finiteNum(p.calibrated_sample_pct, 0) } : {}),
      ...(p.learned_cap_usd !== undefined ? { learned_cap_usd: finiteNum(p.learned_cap_usd, 0) } : {}),
      used_pct: finiteNum(p.used_pct, 0),
      remaining_pct: finiteNum(p.remaining_pct, 100),
      official_remaining_pct: finiteNum(p.official_remaining_pct, 100),
      has_official_snapshot: Boolean(p.has_official_snapshot),
      reset_time: String(p.reset_time ?? ''),
      observed_at: String(p.official_observed_at ?? ''),
      source: officialSource,
      quota_source: quotaSource,
    };
    if (p.has_official_snapshot) {
      officialQuotas.push({
        bucket_id: poolKey === 'claude_gpt' ? (p.window_key === '5h' ? '3p-5h' : '3p-weekly') : (p.window_key === '5h' ? 'gemini-5h' : 'gemini-weekly'),
        remaining_fraction: finiteNum(p.official_remaining_pct, 100) / 100,
        reset_time: String(p.reset_time ?? ''),
        observed_at: String(p.official_observed_at ?? ''),
        source: String(p.official_source ?? ''),
      });
    }
  }
  const activeWindow = String(raw.window ?? fallbackWindow);
  const activePool = String(raw.pool_filter ?? fallbackPool);
  const memberSpentForPool = (entry) => {
    if (activePool === 'gemini') return finiteNum(entry.gemini_spent_usd, 0);
    if (activePool === 'claude_gpt') return finiteNum(entry.claude_spent_usd, 0);
    return finiteNum(entry.total_spent_usd, 0);
  };
  const filteredTotalSpent = membersRaw.reduce((acc, entry) => acc + memberSpentForPool(entry), 0);
  const totalEnabledWeight = membersRaw.reduce((acc, entry) => {
    const m = entry.member || entry;
    const enabled = m.enabled === undefined ? true : Boolean(m.enabled);
    const w = finiteNum(m.share_weight, 0);
    return enabled && w > 0 ? acc + w : acc;
  }, 0);
  const enabledMemberCount = membersRaw.reduce((acc, entry) => {
    const m = entry.member || entry;
    const enabled = m.enabled === undefined ? true : Boolean(m.enabled);
    return enabled ? acc + 1 : acc;
  }, 0);

  const members = membersRaw.map((entry) => {
    const m = entry.member || entry;
    const spent = memberSpentForPool(entry);
    const geminiSpent = finiteNum(entry.gemini_spent_usd, 0);
    const claudeSpent = finiteNum(entry.claude_spent_usd, 0);
    const quotas = Array.isArray(entry.quotas) ? entry.quotas : [];
    const rules = Array.isArray(entry.rule_statuses) ? entry.rule_statuses : [];
    let qCap = 0;
    let qSpent = spent;
    let quotaPct = 0;
    let quotaStatus = 'ok';
    const memberPoolQuotas = {};

    const directQuotas = quotas.filter((q) => q.window_key === activeWindow && (q.pool === 'gemini' || q.pool === 'claude_gpt'));
    const useSynthesizedToday = activeWindow === 'today' && directQuotas.length === 0;
    const sourceQuotas = useSynthesizedToday
      ? quotas.filter((q) => q.window_key === '7d' && (q.pool === 'gemini' || q.pool === 'claude_gpt'))
      : directQuotas;

    for (const q of sourceQuotas) {
      const pk = String(q.pool ?? '');
      if (pk !== 'gemini' && pk !== 'claude_gpt') continue;
      const poolInfo = poolQuotas[pk];
      const capSource = String(poolInfo?.cap_source ?? 'reference');
      const capConfidence = poolInfo?.cap_confidence !== undefined ? String(poolInfo.cap_confidence) : undefined;
      const calibratedSamplePct = poolInfo?.calibrated_sample_pct !== undefined ? finiteNum(poolInfo.calibrated_sample_pct, 0) : undefined;
      const learnedCapUsd = poolInfo?.learned_cap_usd !== undefined ? finiteNum(poolInfo.learned_cap_usd, 0) : undefined;
      const baseCapUsd = finiteNum(q.cap_usd, 0);
      const capUsd = useSynthesizedToday ? baseCapUsd / 7 : baseCapUsd;
      const quotaPctVal = finiteNum(q.quota_pct, 0);
      const poolRefCap = finiteNum(poolInfo?.reference_cap_usd, 0);
      const referenceCapUsd =
        poolInfo && poolRefCap > 0 && quotaPctVal > 0
          ? finiteNum(poolRefCap * (quotaPctVal / 100), 0)
          : finiteNum(capUsd, 0);
      const spentUsd = useSynthesizedToday
        ? (pk === 'claude_gpt' ? claudeSpent : geminiSpent)
        : finiteNum(q.spent_usd, 0);
      const usedPct = capUsd > 0 ? finiteNum((spentUsd / capUsd) * 100, 0) : (useSynthesizedToday ? 0 : finiteNum(q.used_pct, 0));
      const remainingPct = usedPct >= 100 ? 0 : Math.max(0, Math.min(100, 100 - usedPct));
      const remainingUsd = Math.max(0, capUsd - spentUsd);
      const status = useSynthesizedToday
        ? (capUsd > 0 && usedPct >= 100 ? 'critical' : (capUsd > 0 && usedPct >= 80 ? 'warn' : 'ok'))
        : String(q.status ?? 'ok');
      memberPoolQuotas[pk] = {
        pool: pk,
        window_key: activeWindow,
        quota_pct: quotaPctVal,
        cap_usd: capUsd,
        reference_cap_usd: referenceCapUsd,
        cap_source: capSource,
        ...(capConfidence !== undefined ? { cap_confidence: capConfidence } : {}),
        ...(calibratedSamplePct !== undefined ? { calibrated_sample_pct: calibratedSamplePct } : {}),
        ...(learnedCapUsd !== undefined ? { learned_cap_usd: learnedCapUsd } : {}),
        spent_usd: spentUsd,
        used_pct: usedPct,
        remaining_pct: remainingPct,
        remaining_usd: remainingUsd,
        status,
      };
    }

    const matchingQuotas = Object.values(memberPoolQuotas).filter((pq) => activePool === 'all' || pq.pool === activePool);
    if (matchingQuotas.length > 0) {
      qCap = matchingQuotas.reduce((acc, pq) => acc + finiteNum(pq.cap_usd, 0), 0);
      qSpent = matchingQuotas.reduce((acc, pq) => acc + finiteNum(pq.spent_usd, 0), 0);
      quotaPct = qCap > 0 ? finiteNum((qSpent / qCap) * 100, 0) : 0;
      if (matchingQuotas.some((pq) => pq.status === 'critical')) quotaStatus = 'critical';
      else if (matchingQuotas.some((pq) => pq.status === 'warn')) quotaStatus = 'warn';
    }

    let hasActiveDayRule = false;
    if (activeWindow === 'today') {
      const dayRule = rules.find((r) => r.window_type === 'calendar_day' && r.pool === activePool);
      if (dayRule && finiteNum(dayRule.base_usd, 0) > 0 && finiteNum(dayRule.limit_pct, 0) > 0) {
        hasActiveDayRule = true;
        qCap = (finiteNum(dayRule.base_usd, 0) * finiteNum(dayRule.limit_pct, 0)) / 100;
        qSpent = finiteNum(dayRule.spent_usd, spent);
        quotaPct = qCap > 0 ? finiteNum((qSpent / qCap) * 100, 0) : 0;
        quotaStatus = String(dayRule.status ?? 'ok');
      }
    }

    const mpqValues = Object.values(memberPoolQuotas);
    let effectiveCapUsd = qCap;
    let referenceCapUsd = qCap;
    let effectiveCapSource = 'reference';
    let effectiveCapConfidence;
    let effectiveSamplePct;
    let effectiveUsedPct = quotaPct;
    if (activePool !== 'all' && memberPoolQuotas[activePool] && !hasActiveDayRule) {
      const activePq = memberPoolQuotas[activePool];
      effectiveCapUsd = activePq.cap_usd;
      referenceCapUsd = activePq.reference_cap_usd;
      effectiveCapSource = activePq.cap_source;
      effectiveCapConfidence = activePq.cap_confidence;
      effectiveSamplePct = activePq.calibrated_sample_pct;
      effectiveUsedPct = activePq.used_pct;
    } else if (activePool === 'all') {
      effectiveCapUsd = qCap;
      referenceCapUsd =
        mpqValues.length > 0
          ? mpqValues.reduce((acc, pq) => acc + finiteNum(pq.reference_cap_usd, 0), 0)
          : qCap;
      effectiveCapSource = combineCapSources(mpqValues.map((pq) => pq.cap_source));
      effectiveCapConfidence = combineCapConfidences(
        effectiveCapSource,
        mpqValues.map((pq) => pq.cap_confidence),
      );
      effectiveUsedPct = quotaPct;
    }
    const serverTeamShare = finiteNum(entry.team_share_pct, NaN);
    const teamSharePct =
      activePool === 'all' && entry.team_share_pct !== undefined && Number.isFinite(serverTeamShare)
        ? serverTeamShare
        : filteredTotalSpent > 0
          ? finiteNum((spent / filteredTotalSpent) * 100, 0)
          : 0;
    const enabled = m.enabled === undefined ? true : Boolean(m.enabled);
    const tgBound = Boolean(entry.tg_bound || String(m.tg_user_id ?? entry.tg_user_id ?? '').trim());
    const manualAdjustmentUsd = finiteNum(entry.manual_adjustment_usd, 0);
    const shareWeight = finiteNum(m.share_weight, 0);
    const quotaWK = activeWindow === 'today' ? '7d' : activeWindow;
    const benchQuota = quotas.find(
      (q) => q.window_key === quotaWK && (activePool === 'all' || q.pool === activePool) && finiteNum(q.quota_pct, 0) > 0,
    );
    const rawBench = finiteNum(entry.share_benchmark_pct, 0);
    const benchmarkSharePct =
      activePool === 'gemini' && m.share_gemini_pct !== undefined && finiteNum(m.share_gemini_pct, -1) >= 0
        ? finiteNum(m.share_gemini_pct, 0)
        : activePool === 'claude_gpt' && m.share_3p_pct !== undefined && finiteNum(m.share_3p_pct, -1) >= 0
          ? finiteNum(m.share_3p_pct, 0)
          : rawBench > 0
            ? rawBench
            : benchQuota && finiteNum(benchQuota.quota_pct, 0) > 0
              ? finiteNum(benchQuota.quota_pct, 0)
              : totalEnabledWeight > 0 && enabled && shareWeight > 0
                ? finiteNum((shareWeight / totalEnabledWeight) * 100, 0)
                : enabledMemberCount > 0 && enabled
                  ? finiteNum(100 / enabledMemberCount, 0)
                  : 0;

    const lastHeartbeat = String(m.last_heartbeat_at ?? entry.last_heartbeat_at ?? '');
    const rawHbStatus = String(entry.heartbeat_status ?? '').trim();
    const heartbeatStatus = rawHbStatus || (entry.online ? 'online' : lastHeartbeat ? 'offline_warn' : 'never');

    const tele =
      activePool !== 'all' && entry.pool_telemetry && typeof entry.pool_telemetry === 'object' && entry.pool_telemetry[activePool]
        ? entry.pool_telemetry[activePool]
        : entry;
    const inputTokens = finiteNum(tele.input_tokens ?? entry.input_tokens, 0);
    const cacheReadTokens = finiteNum(tele.cache_read_tokens ?? entry.cache_read_tokens, 0);
    const outputTokens = finiteNum(tele.output_tokens ?? entry.output_tokens, 0);
    const eventCount = finiteNum(tele.event_count ?? entry.event_count, 0);
    const rawHitRate = finiteNum(tele.cache_hit_rate ?? entry.cache_hit_rate, 0);
    const cacheHitRate = rawHitRate > 0
      ? rawHitRate
      : inputTokens + cacheReadTokens > 0
        ? round2((cacheReadTokens / (inputTokens + cacheReadTokens)) * 100)
        : 0;

    const rawModels = Array.isArray(entry.top_models)
      ? entry.top_models
      : Array.isArray(entry.models)
        ? entry.models
        : [];
    const models = rawModels
      .map((md) => ({
        model: String(md.model ?? ''),
        pool: String(md.pool ?? 'gemini'),
        cost_usd: finiteNum(md.spent_usd ?? md.cost_usd, 0),
        spent_usd: finiteNum(md.spent_usd ?? md.cost_usd, 0),
        share_pct: finiteNum(md.share_pct, 0),
        input_tokens: finiteNum(md.input_tokens, 0),
        cache_read_tokens: finiteNum(md.cache_read_tokens, 0),
        output_tokens: finiteNum(md.output_tokens, 0),
        event_count: finiteNum(md.event_count, 0),
        unconfigured: Boolean(md.unconfigured),
      }))
      .filter((md) => activePool === 'all' || !md.pool || md.pool === activePool);

    return {
      ...entry,
      id: finiteNum(m.id, 0),
      name: String(m.name ?? ''),
      email: String(m.email ?? ''),
      role: String(m.role ?? 'member'),
      enabled,
      tg_bound: tgBound,
      manual_adjustment_usd: manualAdjustmentUsd,
      online: Boolean(entry.online || heartbeatStatus === 'online'),
      heartbeat_status: heartbeatStatus,
      is_self: Boolean(entry.is_self),
      cost_usd: spent,
      quota_spent_usd: qSpent,
      gemini_cost_usd: geminiSpent,
      claude_cost_usd: claudeSpent,
      share_weight: shareWeight,
      share_pct: benchmarkSharePct,
      team_share_pct: teamSharePct,
      quota_used_pct: quotaPct,
      quota_usage_pct: quotaPct,
      quota_cap_usd: qCap,
      effective_cap_usd: effectiveCapUsd,
      reference_cap_usd: referenceCapUsd,
      effective_cap_source: effectiveCapSource,
      ...(effectiveCapConfidence !== undefined ? { effective_cap_confidence: effectiveCapConfidence } : {}),
      ...(effectiveSamplePct !== undefined ? { calibrated_sample_pct: effectiveSamplePct } : {}),
      effective_used_pct: effectiveUsedPct,
      ...(Object.keys(memberPoolQuotas).length > 0 ? { pool_quotas: memberPoolQuotas } : {}),
      quota_status: quotaStatus,
      input_tokens: inputTokens,
      cache_read_tokens: cacheReadTokens,
      output_tokens: outputTokens,
      cache_hit_rate: cacheHitRate,
      event_count: eventCount,
      models,
      rule_statuses: rules,
      last_heartbeat_at: lastHeartbeat,
      device_count: finiteNum(m.device_count, 0),
      account_match_status: String(m.account_match_status ?? entry.account_match_status ?? ''),
      account_masked: String(m.detected_account_mask ?? entry.account_masked ?? ''),
      agent_os: String(m.agent_os ?? entry.agent_os ?? ''),
      agent_version: String(m.agent_version ?? entry.agent_version ?? ''),
      filtered_count: finiteNum(m.filtered_count ?? entry.filtered_count, 0),
    };
  });

  const rawTeamStats = raw.team_stats && typeof raw.team_stats === 'object' ? raw.team_stats : null;
  const sumIn = members.reduce((a, m) => a + m.input_tokens, 0);
  const sumCache = members.reduce((a, m) => a + m.cache_read_tokens, 0);
  const sumOut = members.reduce((a, m) => a + m.output_tokens, 0);
  const sumEvents = members.reduce((a, m) => a + m.event_count, 0);
  const sumOnline = members.filter((m) => m.online).length;
  const sumDevices = members.reduce((a, m) => a + m.device_count, 0);
  const sumWarn = members.reduce((a, m) => a + m.rule_statuses.filter((r) => r.status === 'warn').length, 0);
  const sumCritical = members.reduce((a, m) => a + m.rule_statuses.filter((r) => r.status === 'critical').length, 0);
  const teamInputTokens = finiteNum(rawTeamStats?.input_tokens, sumIn);
  const teamCacheReadTokens = finiteNum(rawTeamStats?.cache_read_tokens, sumCache);
  const teamOutputTokens = finiteNum(rawTeamStats?.output_tokens, sumOut);
  const teamCacheHitRate =
    rawTeamStats?.cache_hit_rate !== undefined
      ? finiteNum(rawTeamStats.cache_hit_rate, 0)
      : teamInputTokens + teamCacheReadTokens > 0
        ? round2((teamCacheReadTokens / (teamInputTokens + teamCacheReadTokens)) * 100)
        : 0;

  const teamPools = {};
  for (const p of pools) {
    const poolKey = String(p.pool ?? '');
    const spent = finiteNum(p.spent_usd, 0);
    const effCap = finiteNum(p.effective_cap_usd, 0);
    const refCap = finiteNum(p.reference_cap_usd, effCap);
    const hasOfficial = Boolean(p.has_official_snapshot);
    const usedPct = finiteNum(p.used_pct, 0);
    const remPct = finiteNum(p.remaining_pct, Math.max(0, 100 - usedPct));
    const officialSource = String(p.official_source ?? '').trim().toLowerCase();
    const quotaSource = hasOfficial
      ? (officialSource === 'manual' ? 'manual_official' : 'official_agy_usage')
      : 'static_reference';
    teamPools[poolKey] = {
      pool: poolKey,
      window: String(p.window_key ?? fallbackWindow),
      spent_usd: spent,
      cost_usd: spent,
      pool_cap_usd: effCap,
      cap_usd: refCap,
      effective_cap_usd: effCap,
      reference_cap_usd: refCap,
      cap_source: String(p.cap_source ?? 'reference'),
      ...(p.cap_confidence !== undefined ? { cap_confidence: String(p.cap_confidence) } : {}),
      ...(p.calibrated_sample_pct !== undefined ? { calibrated_sample_pct: finiteNum(p.calibrated_sample_pct, 0) } : {}),
      ...(p.learned_cap_usd !== undefined ? { learned_cap_usd: finiteNum(p.learned_cap_usd, 0) } : {}),
      usage_pct_of_cap: usedPct,
      used_pct: usedPct,
      remaining_pct: remPct,
      official_available: hasOfficial,
      ...(hasOfficial ? { official_remaining_pct: finiteNum(p.official_remaining_pct, remPct) } : {}),
      has_official_snapshot: hasOfficial,
      reset_time: String(p.reset_time ?? ''),
      official_reset_time: String(p.reset_time ?? ''),
      official_reset_at: String(p.reset_time ?? ''),
      observed_at: String(p.official_observed_at ?? ''),
      source: officialSource,
      quota_source: quotaSource,
      effective_cycle_start: String(p.effective_cycle_start ?? ''),
      cycle_start_is_override: Boolean(p.cycle_start_is_override),
      cycle_reset_at: String(p.cycle_reset_at ?? ''),
      cycle_reset_reason: String(p.cycle_reset_reason ?? ''),
      implied_pool_usd:
        String(p.cap_source ?? '') === 'calibrated' || String(p.cap_source ?? '') === 'estimated'
          ? effCap
          : 0,
    };
  }
  const planName = typeof raw.plan_name === 'string' ? raw.plan_name.trim() : '';
  const planSource = typeof raw.plan_source === 'string' ? raw.plan_source.trim() : '';
  const teamEffectiveCapSource =
    activePool !== 'all'
      ? String(poolQuotas[activePool]?.cap_source ?? 'reference')
      : combineCapSources(pools.map((p) => p.cap_source ?? 'reference'));
  const teamEffectiveCapConfidence =
    activePool !== 'all'
      ? (poolQuotas[activePool]?.cap_confidence !== undefined ? String(poolQuotas[activePool].cap_confidence) : undefined)
      : combineCapConfidences(teamEffectiveCapSource, pools.map((p) => p.cap_confidence));
  return {
    ...raw,
    window: activeWindow,
    pool: String(raw.pool_filter ?? fallbackPool),
    ...(planName ? { plan_name: planName } : {}),
    ...(planSource ? { plan_source: planSource } : {}),
    team: {
      total_cost_usd: rawTeamStats?.total_spent_usd !== undefined ? finiteNum(rawTeamStats.total_spent_usd, totalSpent) : totalSpent,
      pool_cap_usd: totalCap,
      effective_pool_cap_usd: totalCap,
      effective_cap_usd: totalCap,
      effective_cap_source: teamEffectiveCapSource,
      ...(teamEffectiveCapConfidence !== undefined
        ? { effective_cap_confidence: teamEffectiveCapConfidence }
        : {}),
      ...(activePool !== 'all' && poolQuotas[activePool]?.calibrated_sample_pct !== undefined
        ? { calibrated_sample_pct: finiteNum(poolQuotas[activePool].calibrated_sample_pct, 0) }
        : {}),
      reference_cap_usd: totalRefCap,
      usage_pct_of_cap: totalCap > 0 ? finiteNum((totalSpent / totalCap) * 100, 0) : 0,
      input_tokens: teamInputTokens,
      cache_read_tokens: teamCacheReadTokens,
      output_tokens: teamOutputTokens,
      cache_hit_rate: teamCacheHitRate,
      event_count: finiteNum(rawTeamStats?.event_count, sumEvents),
      online_members: finiteNum(rawTeamStats?.online_members, sumOnline),
      total_devices: finiteNum(rawTeamStats?.total_devices, sumDevices),
      warn_rules: finiteNum(rawTeamStats?.warn_rules, sumWarn),
      critical_rules: finiteNum(rawTeamStats?.critical_rules, sumCritical),
      member_count: members.length,
      active_member_count: members.filter((m) => m.enabled).length,
      enabled_members: finiteNum(rawTeamStats?.enabled_members, members.filter((m) => m.enabled).length),
      pools: teamPools,
    },
    pool_quotas: poolQuotas,
    official_quotas: officialQuotas,
    members,
  };
}
