'use strict';

// Resident background collector engine for the Cindy AGY Scout plugin.
// Strictly read-only on local logs, filters by bound Google email, never persists plaintext carpool codes.
const crypto = require('node:crypto');
const { AccountResolver, matchesBoundAccounts } = require('./account.cjs');
const { ApiError, QuotaApiClient, defaultHttpTransport } = require('./api-client.cjs');
const { computeDeviceID } = require('./device-id.cjs');
const {
  collectOfficialQuotas,
  defaultOfficialQuotaRunner,
  resolveAgyBinaryPath,
} = require('./official-quota.cjs');
const {
  DEFAULT_SETTINGS,
  PLUGIN_VERSION,
  buildCompactSnapshot,
  formatOfficialQuotaSummary,
  isValidEmail,
  isZhLocale,
  maskEmail,
  maskToken,
  normalizeCarpoolCode,
  normalizeDashboardPool,
  normalizeDashboardWindow,
  normalizeDisplayMode,
  normalizeEmail,
  normalizePrefs,
} = require('./protocol.cjs');
const {
  defaultSourceRoots,
  discoverTranscripts,
  sanitizeUsageForUpload,
  scanFileIncremental,
} = require('./scanner.cjs');
const { LocalAuthStore, LocalStateStore, emptyAuthRecord } = require('./state-store.cjs');

const USAGE_BATCH_LIMIT = 200;
const DASHBOARD_CACHE_TTL_MS = 5000;
const STATUS_BAR_DASHBOARD_TTL_MS = 45000;
const DEFAULT_OFFICIAL_QUOTA_INTERVAL_MS = 30 * 60 * 1000;

function hashCarpoolCodeFingerprint(code) {
  const norm = normalizeCarpoolCode(code);
  if (!norm) return '';
  return crypto.createHash('sha256').update(norm, 'utf8').digest('hex');
}

function formatIsoNow(nowMs) {
  return new Date(nowMs()).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function resolveAgentOs() {
  const goOs =
    process.platform === 'win32'
      ? 'windows'
      : process.platform === 'darwin'
        ? 'darwin'
        : process.platform;
  const goArch = process.arch === 'x64' ? 'amd64' : process.arch;
  return `${goOs}/${goArch}`;
}

function extractSelfSummary(dash, memberEmail) {
  if (!dash || !Array.isArray(dash.members)) return null;
  const targetEmail = normalizeEmail(memberEmail || '');
  const selfCard =
    dash.members.find((m) => m && m.is_self) ||
    (targetEmail ? dash.members.find((m) => m && normalizeEmail(m.email || '') === targetEmail) : null);
  if (!selfCard) return null;
  const usedPct =
    typeof selfCard.effective_used_pct === 'number' && Number.isFinite(selfCard.effective_used_pct)
      ? selfCard.effective_used_pct
      : Number.isFinite(selfCard.quota_usage_pct)
        ? selfCard.quota_usage_pct
        : 0;
  const capUsd =
    typeof selfCard.effective_cap_usd === 'number' &&
    Number.isFinite(selfCard.effective_cap_usd) &&
    selfCard.effective_cap_usd > 0
      ? selfCard.effective_cap_usd
      : Number(selfCard.quota_cap_usd || 0);
  return {
    usedPct,
    remainingPct: usedPct >= 100 ? 0 : Math.max(0, Math.min(100, 100 - usedPct)),
    costUsd: Number(selfCard.cost_usd || 0),
    capUsd,
    teamSharePct: Number(selfCard.team_share_pct || 0),
    status: String(selfCard.quota_status || 'ok'),
  };
}

function createCollector(deps = {}) {
  const nowMs = deps.nowMs || (() => Date.now());
  const deviceId =
    typeof deps.deviceId === 'string' && deps.deviceId.trim()
      ? deps.deviceId.trim().toLowerCase()
      : computeDeviceID();
  const apiClient = new QuotaApiClient(deps.transport || defaultHttpTransport);
  const officialQuotaRunner = deps.officialQuotaRunner || defaultOfficialQuotaRunner;
  const officialQuotaIntervalMs =
    Number.isFinite(deps.officialQuotaIntervalMs) && deps.officialQuotaIntervalMs > 0
      ? deps.officialQuotaIntervalMs
      : DEFAULT_OFFICIAL_QUOTA_INTERVAL_MS;
  const officialQuotaIdleIntervalMs =
    Number.isFinite(deps.officialQuotaIdleIntervalMs) && deps.officialQuotaIdleIntervalMs > 0
      ? deps.officialQuotaIdleIntervalMs
      : 2 * officialQuotaIntervalMs;
  const sourceRoots = deps.sourceRoots || defaultSourceRoots();
  const accountResolver = new AccountResolver({
    appStoragePath: deps.appStoragePath,
    tzOffsetMinutes: deps.tzOffsetMinutes,
    nowMs,
  });
  const stateStore = new LocalStateStore(deps.stateFilePath);
  const authStore = new LocalAuthStore(deps.authFilePath);
  const onStateChange = typeof deps.onStateChange === 'function' ? deps.onStateChange : null;

  let settings = { ...DEFAULT_SETTINGS };
  let auth = authStore.getAuth();
  const savedPanelPrefs = authStore.getPanelPrefs();
  let dashboardWindow = savedPanelPrefs.window;
  let dashboardPool = savedPanelPrefs.pool;
  let dashboardDisplayMode = savedPanelPrefs.displayMode;

  let connectionStatus =
    auth.serverUrl && auth.email && auth.deviceToken ? 'connected' : 'unconfigured';
  let lastError = '';
  let lastScanAt = '';
  let lastSyncAt = '';
  let lastDashboardAt = '';
  let lastDashboardFetchedAt = null;
  let lastDashboardFetchedWindow = null;
  let lastDashboardFetchedPool = null;
  let lastDashboard7dAtMs = 0;
  let filesDiscovered = 0;
  let dashboard = null;
  let dashboard7d = null;
  let dashboardError = '';
  let lastOfficialQuotaAttemptMs = 0;
  let officialHasNewUsage = false;
  let knownOfficialResetTimes = {};

  function replaceKnownOfficialResetTimes(raw) {
    const next = {};
    for (const [bucket, val] of Object.entries(raw)) {
      const bid = String(bucket || '').trim();
      const ms = Date.parse(String(val ?? '').trim());
      if (bid && Number.isFinite(ms)) {
        next[bid] = ms;
      }
    }
    knownOfficialResetTimes = next;
  }

  function updateKnownOfficialResetTimesFromRecords(records) {
    for (const r of records || []) {
      const bid = String(r && r.bucket_id ? r.bucket_id : '').trim();
      if (!bid) continue;
      const ms = r.reset_time ? Date.parse(String(r.reset_time).trim()) : NaN;
      if (Number.isFinite(ms)) {
        knownOfficialResetTimes[bid] = ms;
      } else {
        delete knownOfficialResetTimes[bid];
      }
    }
  }

  function hasDueOfficialReset(now) {
    const graceMs = officialQuotaIntervalMs < 60000 ? 0 : 60000;
    for (const rtMs of Object.values(knownOfficialResetTimes)) {
      if (rtMs > lastOfficialQuotaAttemptMs && now >= rtMs + graceMs) {
        return true;
      }
    }
    return false;
  }

  let syncInFlight = null;
  let pendingFollowUp = null;
  let dashboardRefreshInFlight = null;
  let pollTimer = null;
  let disposed = false;

  function hasCoreIdentity(s) {
    return Boolean(s.serverUrl && s.email && isValidEmail(s.email));
  }

  function hasMatchingToken() {
    return Boolean(
      auth.deviceToken &&
        hasCoreIdentity(settings) &&
        auth.serverUrl === settings.serverUrl &&
        auth.email === settings.email
    );
  }

  function getEffectiveBoundAccounts() {
    const configuredEmail = normalizeEmail(settings.email);
    if (configuredEmail) return [configuredEmail];
    if (auth.memberEmail) return [auth.memberEmail];
    return auth.boundAccounts;
  }

  function computeAccountMatchState() {
    const detected = accountResolver.currentAccount();
    const bound = getEffectiveBoundAccounts();
    if (bound.length === 0) {
      return {
        masked: detected.masked,
        source: detected.source,
        matchStatus: 'unconfigured',
      };
    }
    if (!detected.email) {
      return {
        masked: '',
        source: detected.source,
        matchStatus: 'unidentified',
      };
    }
    const matched = matchesBoundAccounts(detected.email, bound, auth.strictAccountMatch);
    return {
      // Privacy boundary: only show masked email if it matches the bound member email
      masked: matched ? maskEmail(detected.email) : '',
      source: detected.source,
      matchStatus: matched ? 'matched' : 'mismatched',
    };
  }

  function buildSnapshot() {
    const stats = stateStore.getStats();
    const memberEmail = auth.memberEmail || settings.email;
    const self7d = extractSelfSummary(dashboard7d || (dashboard && dashboard.window === '7d' ? dashboard : null), memberEmail);
    return buildCompactSnapshot({
      settings: { ...settings },
      connection: {
        status: connectionStatus,
        error: lastError,
        serverUrl: settings.serverUrl || auth.serverUrl,
        carpoolName: auth.carpoolName,
        memberName: auth.memberName,
        memberEmail,
        memberRole: auth.memberRole,
        tokenPrefix: auth.tokenPrefix,
        hasDeviceToken: Boolean(auth.deviceToken),
        strictAccountMatch: auth.strictAccountMatch,
        paused: settings.paused,
        lastScanAt,
        lastSyncAt,
        lastDashboardAt,
      },
      detectedAccount: computeAccountMatchState(),
      stats: {
        filesDiscovered,
        pendingUsage: stats.pendingUsage,
        syncedUsageTotal: stats.syncedUsageTotal,
        filteredCount: stats.filteredCount,
      },
      self7d,
      dashboard,
      dashboardWindow,
      dashboardPool,
      displayMode: dashboardDisplayMode,
      dashboardError,
      pluginVersion: PLUGIN_VERSION,
      deviceId,
    });
  }

  function emitStateChange() {
    if (disposed || !onStateChange) return;
    try {
      onStateChange(buildSnapshot());
    } catch {
      // Ignore notification errors
    }
  }

  function persistAuth() {
    authStore.saveAuth(auth);
  }

  function persistPanelPrefs() {
    authStore.savePanelPrefs({
      window: dashboardWindow,
      pool: dashboardPool,
      displayMode: dashboardDisplayMode,
    });
  }

  function scanLocalLogs() {
    accountResolver.refresh(sourceRoots);
    const { files } = discoverTranscripts(sourceRoots);
    filesDiscovered = files.length;

    const boundAccounts = getEffectiveBoundAccounts();
    const strict = auth.strictAccountMatch;

    for (const file of files) {
      const prev = stateStore.getFileOffset(file.path);
      if (file.size === prev.offset) {
        continue;
      }
      try {
        const scanned = scanFileIncremental(file.path, prev.offset, prev.lastModel);
        const usageWithAccount = scanned.usageRecords.map((rec) => ({
          ...rec,
          accountEmail: accountResolver.resolveAccountForTimeString(
            file.sourceKind,
            file.path,
            rec.created_at
          ),
        }));
        stateStore.enqueueScannedRecords(usageWithAccount, boundAccounts, strict);
        if (usageWithAccount.length > 0) {
          officialHasNewUsage = true;
        }
        stateStore.setFileOffset(file.path, scanned.newOffset, scanned.lastModel);
      } catch {
        // Skip unreadable single files
      }
    }

    lastScanAt = formatIsoNow(nowMs);
    stateStore.saveIfDirty();
  }

  async function pullRemoteConfig() {
    const cfg = await apiClient.fetchAgentConfig(auth.serverUrl, auth.deviceToken);
    if (
      cfg.official_reset_times &&
      typeof cfg.official_reset_times === 'object' &&
      !Array.isArray(cfg.official_reset_times)
    ) {
      replaceKnownOfficialResetTimes(cfg.official_reset_times);
    }
    const prevStrict = auth.strictAccountMatch;
    const prevBound = auth.boundAccounts.join(',');
    const nextEmail = normalizeEmail(cfg.member_email || auth.memberEmail || settings.email);
    const nextBound = nextEmail
      ? [nextEmail]
      : (Array.isArray(cfg.bound_accounts) ? cfg.bound_accounts : []).map(normalizeEmail).filter(Boolean);

    const nextCarpoolName = cfg.carpool_name || auth.carpoolName;
    const nextMemberName = cfg.member_name || auth.memberName;
    const nextMemberRole = cfg.member_role || auth.memberRole;
    const nextStrict = Boolean(cfg.strict_account_match);

    if (
      nextCarpoolName !== auth.carpoolName ||
      nextMemberName !== auth.memberName ||
      nextEmail !== auth.memberEmail ||
      nextMemberRole !== auth.memberRole ||
      nextStrict !== auth.strictAccountMatch ||
      nextBound.join(',') !== prevBound
    ) {
      auth = {
        ...auth,
        carpoolName: nextCarpoolName,
        memberName: nextMemberName,
        memberEmail: nextEmail,
        memberRole: nextMemberRole,
        strictAccountMatch: nextStrict,
        boundAccounts: nextBound,
        remoteConfigSyncedAt: formatIsoNow(nowMs),
      };
      persistAuth();
    }

    if (prevStrict !== nextStrict || prevBound !== nextBound.join(',')) {
      stateStore.resetForRescan(false);
      stateStore.save();
    }
  }

  async function collectOfficialQuotasIfDue(boundAccounts) {
    if (!settings.syncOfficialQuota) return [];
    if (!boundAccounts || boundAccounts.length === 0) return [];
    const now = nowMs();
    const isFirst = lastOfficialQuotaAttemptMs === 0;
    if (!isFirst) {
      const elapsed = now - lastOfficialQuotaAttemptMs;
      const resetMinIntervalMs = Math.min(5 * 60000, officialQuotaIntervalMs);
      const dueByUsage = officialHasNewUsage && elapsed >= officialQuotaIntervalMs;
      const dueByReset = hasDueOfficialReset(now) && elapsed >= resetMinIntervalMs;
      const dueByIdle = elapsed >= officialQuotaIdleIntervalMs;
      if (!dueByUsage && !dueByReset && !dueByIdle) return [];
    }
    lastOfficialQuotaAttemptMs = now;
    officialHasNewUsage = false;

    const preCli = accountResolver.cliAccountEmail();
    if (preCli && !matchesBoundAccounts(preCli, boundAccounts, true)) return [];

    const records = await collectOfficialQuotas(officialQuotaRunner, now);
    if (records.length === 0) return [];

    accountResolver.refresh(sourceRoots);
    const postCli = accountResolver.cliAccountEmail();
    if (!postCli || !matchesBoundAccounts(postCli, boundAccounts, true)) return [];
    updateKnownOfficialResetTimesFromRecords(records);
    return records;
  }

  async function uploadPendingBatches() {
    const boundAccounts = getEffectiveBoundAccounts();
    const strict = auth.strictAccountMatch;
    const detected = accountResolver.currentAccount();
    const detectedMatch =
      boundAccounts.length > 0 ? matchesBoundAccounts(detected.email, boundAccounts, strict) : undefined;
    const matchedMask = detectedMatch && detected.email ? maskEmail(detected.email) : undefined;
    const agentVersion = `cindy-plugin/${PLUGIN_VERSION}`;
    const agentOs = resolveAgentOs();

    if (settings.paused) {
      const stats = stateStore.getStats();
      const resp = await apiClient.postIngest(auth.serverUrl, auth.deviceToken, {
        agent_version: agentVersion,
        agent_os: agentOs,
        device_id: deviceId,
        usage: [],
        detected_account_match: detectedMatch,
        matched_account_mask: matchedMask,
        filtered_count: stats.filteredCount,
        paused: true,
      });
      if (resp.member_name) auth.memberName = resp.member_name;
      if (resp.carpool_name) auth.carpoolName = resp.carpool_name;
      lastSyncAt = formatIsoNow(nowMs);
      return 0;
    }

    const officialQuotas = await collectOfficialQuotasIfDue(boundAccounts);
    stateStore.prunePendingByAccountFilter(boundAccounts, strict);

    let sentAtLeastOnce = false;
    let uploaded = 0;

    while (true) {
      const batch = stateStore.peekPendingBatch(USAGE_BATCH_LIMIT);
      if (batch.usage.length === 0 && sentAtLeastOnce) break;
      const stats = stateStore.getStats();
      const usagePayload = batch.usage.map((item) => sanitizeUsageForUpload(item.record));

      const resp = await apiClient.postIngest(auth.serverUrl, auth.deviceToken, {
        agent_version: agentVersion,
        agent_os: agentOs,
        device_id: deviceId,
        usage: usagePayload,
        official_quotas: !sentAtLeastOnce && officialQuotas.length > 0 ? officialQuotas : undefined,
        detected_account_match: detectedMatch,
        matched_account_mask: matchedMask,
        filtered_count: stats.filteredCount,
        paused: false,
      });

      stateStore.markBatchSynced(batch.usage.map((item) => item.key));
      stateStore.saveIfDirty();

      if (batch.usage.length > 0) {
        const inserted =
          typeof resp.usage_inserted === 'number' && Number.isFinite(resp.usage_inserted)
            ? Math.max(0, resp.usage_inserted)
            : batch.usage.length;
        uploaded += inserted;
      }

      if (resp.member_name) auth.memberName = resp.member_name;
      if (resp.carpool_name) auth.carpoolName = resp.carpool_name;
      lastSyncAt = formatIsoNow(nowMs);
      sentAtLeastOnce = true;

      if (batch.usage.length < USAGE_BATCH_LIMIT) break;
    }

    return uploaded;
  }

  async function refreshDashboardInternal(win, pool) {
    if (!auth.serverUrl || !auth.deviceToken || disposed) return;
    const key = `${win}|${pool}`;
    if (dashboardRefreshInFlight && dashboardRefreshInFlight.key === key) {
      await dashboardRefreshInFlight.promise;
      return;
    }

    const task = (async () => {
      try {
        const data = await apiClient.fetchDashboard(auth.serverUrl, auth.deviceToken, win, pool);
        if (disposed) return;
        const fetchedAt = nowMs();
        if (win === '7d' && pool === 'all') {
          dashboard7d = data;
          lastDashboard7dAtMs = fetchedAt;
        }
        if (data.carpool && data.carpool.name) auth.carpoolName = data.carpool.name;
        if (data.current_member && data.current_member.name) auth.memberName = data.current_member.name;
        if (win === dashboardWindow && pool === dashboardPool) {
          dashboard = data;
          dashboardError = '';
          lastDashboardAt = formatIsoNow(() => fetchedAt);
          lastDashboardFetchedAt = fetchedAt;
          lastDashboardFetchedWindow = win;
          lastDashboardFetchedPool = pool;
        }
      } catch (err) {
        if (disposed) return;
        if (win === dashboardWindow && pool === dashboardPool) {
          dashboardError = err instanceof Error ? err.message : 'Failed to load dashboard';
        }
      }
    })();

    dashboardRefreshInFlight = { key, promise: task };
    try {
      await task;
    } finally {
      if (dashboardRefreshInFlight && dashboardRefreshInFlight.promise === task) {
        dashboardRefreshInFlight = null;
      }
    }
  }

  async function refresh7dForStatusBarIfNeeded() {
    if (!settings.statusBarEnabled || !auth.serverUrl || !auth.deviceToken) return;
    if (nowMs() - lastDashboard7dAtMs < STATUS_BAR_DASHBOARD_TTL_MS && dashboard7d) return;
    try {
      dashboard7d = await apiClient.fetchDashboard(auth.serverUrl, auth.deviceToken, '7d', 'all');
      const fetchedAt = nowMs();
      lastDashboard7dAtMs = fetchedAt;
      if (dashboardWindow === '7d' && dashboardPool === 'all') {
        dashboard = dashboard7d;
        lastDashboardAt = formatIsoNow(() => fetchedAt);
        lastDashboardFetchedAt = fetchedAt;
        lastDashboardFetchedWindow = '7d';
        lastDashboardFetchedPool = 'all';
        dashboardError = '';
      }
    } catch {
      // Ignore auxiliary status bar refresh errors
    }
  }

  function isDashboardStale(win, pool) {
    if (!dashboard || lastDashboardFetchedAt === null) return true;
    if (nowMs() - lastDashboardFetchedAt >= DASHBOARD_CACHE_TTL_MS) return true;
    if (lastDashboardFetchedWindow !== win || lastDashboardFetchedPool !== pool) return true;
    return false;
  }

  async function executeSingleSyncCycle(options = {}) {
    try {
      if (!hasMatchingToken()) {
        accountResolver.refresh(sourceRoots);
        const { files } = discoverTranscripts(sourceRoots);
        filesDiscovered = files.length;
        if (!hasCoreIdentity(settings)) {
          connectionStatus = 'unconfigured';
          lastError = '';
        } else if (!auth.deviceToken || auth.serverUrl !== settings.serverUrl || auth.email !== settings.email) {
          connectionStatus = 'unconfigured';
        }
        emitStateChange();
        return;
      }

      try {
        await pullRemoteConfig();
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          connectionStatus = 'error';
          lastError = 'Device token revoked or expired (401). Enter an admin-issued one-time enroll token to rebind.';
        }
        throw err;
      }

      scanLocalLogs();
      const uploaded = await uploadPendingBatches();

      connectionStatus = 'connected';
      lastError = '';

      const shouldRefreshForNewUpload =
        uploaded > 0 &&
        (lastDashboardFetchedAt === null || nowMs() - lastDashboardFetchedAt >= DASHBOARD_CACHE_TTL_MS);

      if (options.fetchDashboard || !dashboard || shouldRefreshForNewUpload) {
        await refreshDashboardInternal(dashboardWindow, dashboardPool);
      } else {
        await refresh7dForStatusBarIfNeeded();
      }
    } catch (err) {
      try {
        scanLocalLogs();
      } catch {
        // Ignore scan errors during offline fallback
      }
      if (err instanceof ApiError && err.status === 401) {
        connectionStatus = 'error';
        lastError =
          lastError ||
          'Device token revoked or expired (401). Enter an admin-issued one-time enroll token to rebind.';
      } else {
        connectionStatus = hasMatchingToken() ? 'error' : 'unconfigured';
        lastError = err instanceof Error ? err.message : String(err);
      }
    } finally {
      emitStateChange();
    }
  }

  async function runSyncCycle(options = {}) {
    if (disposed) return;
    if (syncInFlight) {
      if (options.rerunIfInFlight) {
        if (!pendingFollowUp) {
          let resolveFn;
          const promise = new Promise((resolve) => {
            resolveFn = resolve;
          });
          pendingFollowUp = {
            fetchDashboard: Boolean(options.fetchDashboard),
            promise,
            resolve: resolveFn,
          };
        } else {
          pendingFollowUp.fetchDashboard = pendingFollowUp.fetchDashboard || Boolean(options.fetchDashboard);
        }
        await pendingFollowUp.promise;
        return;
      }
      await syncInFlight;
      return;
    }

    const loop = async () => {
      let curOpts = options;
      let curResolve = null;
      while (!disposed) {
        try {
          await executeSingleSyncCycle(curOpts);
        } finally {
          if (curResolve) {
            const done = curResolve;
            curResolve = null;
            done();
          }
        }
        if (!disposed && pendingFollowUp) {
          const next = pendingFollowUp;
          pendingFollowUp = null;
          curOpts = { fetchDashboard: next.fetchDashboard };
          curResolve = next.resolve;
          continue;
        }
        break;
      }
      if (pendingFollowUp) {
        const done = pendingFollowUp.resolve;
        pendingFollowUp = null;
        done();
      }
    };

    syncInFlight = loop();
    try {
      await syncInFlight;
    } finally {
      syncInFlight = null;
    }
  }

  function restartPollTimer() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (disposed || deps.autoStartBackground === false) return;
    const intervalMs =
      typeof deps.pollIntervalMsOverride === 'number' && deps.pollIntervalMsOverride > 0
        ? deps.pollIntervalMsOverride
        : Math.max(10, Math.min(300, settings.syncIntervalSec)) * 1000;
    pollTimer = setInterval(() => {
      void runSyncCycle({ fetchDashboard: false });
    }, intervalMs);
    if (typeof pollTimer.unref === 'function') {
      pollTimer.unref();
    }
  }

  async function performJoin(nextPrefs, carpoolCode, opts = {}) {
    const prefs = normalizePrefs(nextPrefs);
    const code = normalizeCarpoolCode(carpoolCode);
    const enrollToken = String(opts.enrollToken || '').trim();
    const force = Boolean(opts.force);

    settings = prefs;
    if (!prefs.serverUrl || !prefs.email || !code) {
      connectionStatus = 'unconfigured';
      lastError = 'Missing serverUrl, email, or carpoolCode';
      emitStateChange();
      throw new Error('Missing serverUrl, email, or carpoolCode');
    }
    if (!isValidEmail(prefs.email)) {
      connectionStatus = 'error';
      lastError = 'Invalid Google email address';
      emitStateChange();
      throw new Error('Invalid Google email address');
    }

    const codeHash = hashCarpoolCodeFingerprint(code);
    const identityChanged = auth.serverUrl !== prefs.serverUrl || auth.email !== prefs.email;
    const needsJoin =
      force ||
      Boolean(enrollToken) ||
      !auth.deviceToken ||
      identityChanged ||
      auth.carpoolCodeHash !== codeHash;

    if (needsJoin) {
      connectionStatus = 'connecting';
      lastError = '';
      emitStateChange();

      const prevServer = auth.serverUrl;
      const prevEmail = auth.email;

      try {
        const joinRes = await apiClient.joinCarpool(
          prefs.serverUrl,
          code,
          prefs.email,
          deviceId,
          enrollToken ? { enrollToken } : undefined
        );
        const resolvedEmail = normalizeEmail(joinRes.member.email || prefs.email);
        auth = {
          serverUrl: prefs.serverUrl,
          email: prefs.email,
          carpoolCodeHash: codeHash,
          deviceToken: String(joinRes.device_token).trim(),
          tokenPrefix: maskToken(joinRes.device_token),
          carpoolName: (joinRes.carpool && joinRes.carpool.name) || '',
          memberName: (joinRes.member && joinRes.member.name) || '',
          memberEmail: resolvedEmail,
          memberRole: (joinRes.member && joinRes.member.role) || 'member',
          strictAccountMatch:
            joinRes.carpool && typeof joinRes.carpool.strict_account_match === 'boolean'
              ? joinRes.carpool.strict_account_match
              : true,
          boundAccounts: resolvedEmail ? [resolvedEmail] : [],
          remoteConfigSyncedAt: '',
        };
        persistAuth();

        if (prevServer && (prevServer !== prefs.serverUrl || prevEmail !== prefs.email)) {
          accountResolver.clearCache();
          stateStore.resetForRescan(true);
          stateStore.save();
          dashboard = null;
          dashboard7d = null;
          lastDashboardFetchedAt = null;
          lastDashboardFetchedWindow = null;
          lastDashboardFetchedPool = null;
          knownOfficialResetTimes = {};
        }
      } catch (err) {
        connectionStatus = 'error';
        lastError = err instanceof Error ? err.message : String(err);
        emitStateChange();
        throw err;
      }
    }

    restartPollTimer();
    await runSyncCycle({ fetchDashboard: true, rerunIfInFlight: true });
    return buildSnapshot();
  }

  async function updatePrefs(rawPrefs) {
    const prevInterval = settings.syncIntervalSec;
    const prevOfficial = settings.syncOfficialQuota;
    const prevPaused = settings.paused;
    const next = normalizePrefs({ ...settings, ...(rawPrefs || {}) });
    settings = next;

    if (!prevOfficial && next.syncOfficialQuota) {
      lastOfficialQuotaAttemptMs = 0;
    }

    if (!hasCoreIdentity(settings)) {
      connectionStatus = 'unconfigured';
      lastError = '';
    } else if (hasMatchingToken()) {
      if (connectionStatus === 'unconfigured') {
        connectionStatus = 'connected';
      }
    } else {
      connectionStatus = 'unconfigured';
    }

    if (prevInterval !== next.syncIntervalSec) {
      restartPollTimer();
    }

    if (hasMatchingToken() && prevPaused !== next.paused) {
      await runSyncCycle({ fetchDashboard: true, rerunIfInFlight: true });
    } else {
      emitStateChange();
    }
    return buildSnapshot();
  }

  async function disconnect() {
    auth = emptyAuthRecord();
    authStore.clearAuth();
    dashboard = null;
    dashboard7d = null;
    dashboardError = '';
    lastDashboardFetchedAt = null;
    lastDashboardFetchedWindow = null;
    lastDashboardFetchedPool = null;
    knownOfficialResetTimes = {};
    connectionStatus = 'unconfigured';
    lastError = '';
    emitStateChange();
    return buildSnapshot();
  }

  async function getState() {
    if (!lastScanAt) {
      try {
        accountResolver.refresh(sourceRoots);
        filesDiscovered = discoverTranscripts(sourceRoots).files.length;
      } catch {
        // Ignore initial scan probe error
      }
    }
    if (hasMatchingToken() && isDashboardStale(dashboardWindow, dashboardPool)) {
      await refreshDashboardInternal(dashboardWindow, dashboardPool);
      emitStateChange();
    }
    return buildSnapshot();
  }

  async function syncNow(params = {}) {
    if (params && params.rescan) {
      accountResolver.clearCache();
      stateStore.resetForRescan(false);
      stateStore.save();
    }
    await runSyncCycle({ fetchDashboard: true, rerunIfInFlight: true });
    return buildSnapshot();
  }

  async function syncOfficialQuota(params = {}) {
    const locale = (params && params.locale) || 'zh-CN';
    const zh = isZhLocale(locale);
    const makeResult = (ok, message, officialQuotas = []) => ({
      ok,
      message,
      officialQuotas,
      snapshot: buildSnapshot(),
    });

    try {
      if (!hasMatchingToken()) {
        return makeResult(
          false,
          zh
            ? '请先在设置中完成服务端地址、拼车码与邮箱配置并成功上车。'
            : 'Please configure Server URL, Carpool Code, and Google Email first.'
        );
      }

      accountResolver.refresh(sourceRoots);
      const boundAccounts = getEffectiveBoundAccounts();
      if (boundAccounts.length === 0) {
        return makeResult(
          false,
          zh ? '未绑定个人 Google 邮箱，无法校验本机 agy CLI 账号归属。' : 'No bound Google email configured.'
        );
      }

      const preCli = accountResolver.cliAccountEmail();
      if (preCli && !matchesBoundAccounts(preCli, boundAccounts, true)) {
        return makeResult(
          false,
          zh
            ? `当前本机 agy CLI 登录账号与绑定邮箱（${boundAccounts[0]}）不一致，为防串号已取消同步。`
            : `Local agy CLI account does not match bound email (${boundAccounts[0]}); aborted to prevent account mixup.`
        );
      }

      const now = nowMs();
      const usingDefaultRunner = officialQuotaRunner === defaultOfficialQuotaRunner;
      if (usingDefaultRunner && !resolveAgyBinaryPath()) {
        return makeResult(
          false,
          zh
            ? '未在本机找到 agy CLI，请先安装并登录 agy 后重试。'
            : 'agy CLI not found on this machine. Install and sign in to agy first.'
        );
      }

      const records = await collectOfficialQuotas(officialQuotaRunner, now);
      if (records.length === 0) {
        return makeResult(
          false,
          zh
            ? '未能获取到有效的官方余量数据，请确认本机 agy CLI 已登录且网络正常。'
            : 'Failed to read valid official quota data. Ensure agy CLI is signed in and reachable.'
        );
      }

      accountResolver.refresh(sourceRoots);
      const postCli = accountResolver.cliAccountEmail();
      if (!postCli || !matchesBoundAccounts(postCli, boundAccounts, true)) {
        return makeResult(
          false,
          zh
            ? `未检测到与绑定邮箱（${boundAccounts[0]}）一致的本机 agy CLI 登录账号，为防串号已取消上报。`
            : `Could not verify active agy CLI account matches ${boundAccounts[0]}; upload cancelled.`
        );
      }

      const detected = accountResolver.currentAccount();
      const strict = auth.strictAccountMatch;
      const detectedMatch = matchesBoundAccounts(detected.email, boundAccounts, strict);
      const matchedMask = detectedMatch && detected.email ? maskEmail(detected.email) : undefined;
      const stats = stateStore.getStats();

      let resp;
      try {
        resp = await apiClient.postIngest(auth.serverUrl, auth.deviceToken, {
          agent_version: `cindy-plugin/${PLUGIN_VERSION}`,
          agent_os: resolveAgentOs(),
          device_id: deviceId,
          usage: [],
          official_quotas: records,
          detected_account_match: detectedMatch,
          matched_account_mask: matchedMask,
          filtered_count: stats.filteredCount,
          paused: settings.paused,
        });
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          connectionStatus = 'error';
          lastError = 'Device token revoked or expired (401). Enter an admin-issued one-time enroll token to rebind.';
        }
        throw err;
      }

      if (resp.member_name) auth.memberName = resp.member_name;
      if (resp.carpool_name) auth.carpoolName = resp.carpool_name;
      const updatedCount = Number(resp.official_quotas_updated ?? 0);
      lastOfficialQuotaAttemptMs = now;
      officialHasNewUsage = false;
      updateKnownOfficialResetTimesFromRecords(records);
      lastSyncAt = formatIsoNow(nowMs);
      connectionStatus = 'connected';
      lastError = '';

      await refreshDashboardInternal(dashboardWindow, dashboardPool);
      emitStateChange();

      const summary = formatOfficialQuotaSummary(records, locale);
      if (updatedCount <= 0) {
        return makeResult(
          false,
          zh
            ? `服务端未更新官方余量（可能快照过旧或重复）：${summary}`
            : `Server did not update official quota (stale or duplicate): ${summary}`,
          records
        );
      }
      return makeResult(
        true,
        zh ? `${summary}（服务端更新 ${updatedCount} 个桶）` : `${summary} (${updatedCount} buckets updated)`,
        records
      );
    } catch (err) {
      return makeResult(false, err instanceof Error ? err.message : 'Official quota sync failed');
    }
  }

  async function fetchDashboard(params = {}) {
    const win = normalizeDashboardWindow(params.window !== undefined ? params.window : dashboardWindow);
    const pool = normalizeDashboardPool(params.pool !== undefined ? params.pool : dashboardPool);
    dashboardWindow = win;
    dashboardPool = pool;
    persistPanelPrefs();

    if (hasMatchingToken()) {
      await refreshDashboardInternal(win, pool);
    }
    const snap = buildSnapshot();
    emitStateChange();
    return snap;
  }

  async function setDisplayMode(mode) {
    dashboardDisplayMode = normalizeDisplayMode(mode);
    persistPanelPrefs();
    const snap = buildSnapshot();
    emitStateChange();
    return snap;
  }

  async function togglePaused(paused) {
    const nextPaused = typeof paused === 'boolean' ? paused : !settings.paused;
    return updatePrefs({ paused: nextPaused });
  }

  function requireConnectedAuth() {
    if (!hasMatchingToken()) {
      throw new Error('Please connect to a carpool first.');
    }
  }

  async function getTelegramStatus() {
    requireConnectedAuth();
    return apiClient.getTelegramStatus(auth.serverUrl, auth.deviceToken);
  }

  async function createTelegramBindToken() {
    requireConnectedAuth();
    return apiClient.createTelegramBindToken(auth.serverUrl, auth.deviceToken);
  }

  async function updateTelegramPrefs(patch) {
    requireConnectedAuth();
    const allowed = {};
    if (patch && typeof patch.notify_alerts === 'boolean') allowed.notify_alerts = patch.notify_alerts;
    if (patch && typeof patch.notify_digest === 'boolean') allowed.notify_digest = patch.notify_digest;
    if (patch && typeof patch.notify_pool_low === 'boolean') allowed.notify_pool_low = patch.notify_pool_low;
    if (patch && typeof patch.mute_duration === 'string') allowed.mute_duration = patch.mute_duration;
    return apiClient.updateTelegramPrefs(auth.serverUrl, auth.deviceToken, allowed);
  }

  async function unbindTelegram() {
    requireConnectedAuth();
    return apiClient.unbindTelegram(auth.serverUrl, auth.deviceToken);
  }

  async function listMemberDevices() {
    requireConnectedAuth();
    return apiClient.listMemberDevices(auth.serverUrl, auth.deviceToken);
  }

  async function createMemberEnrollGrant() {
    requireConnectedAuth();
    return apiClient.createMemberEnrollGrant(auth.serverUrl, auth.deviceToken);
  }

  async function revokeMemberDevice(tokenId) {
    requireConnectedAuth();
    const id = Number(tokenId);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new Error('Invalid device ID.');
    }
    return apiClient.revokeMemberDevice(auth.serverUrl, auth.deviceToken, id);
  }

  function start() {
    if (deps.autoStartBackground === false) return;
    restartPollTimer();
    void runSyncCycle({ fetchDashboard: false });
  }

  function dispose() {
    disposed = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    stateStore.saveIfDirty();
  }

  // Hydrate initial identity metadata from persisted auth record so resident restart resumes immediately
  if (auth.serverUrl && auth.email) {
    settings.serverUrl = auth.serverUrl;
    settings.email = auth.email;
  }

  return {
    start,
    dispose,
    getState,
    updatePrefs,
    joinWithCode: (prefs, carpoolCode) => performJoin(prefs, carpoolCode, { force: false }),
    rebindWithGrant: (prefs, carpoolCode, enrollToken) => {
      const grant = String(enrollToken || '').trim();
      if (!grant) {
        return Promise.reject(new Error('Missing one-time enroll token'));
      }
      return performJoin(prefs, carpoolCode, { force: true, enrollToken: grant });
    },
    disconnect,
    syncNow,
    syncOfficialQuota,
    fetchDashboard,
    setDisplayMode,
    togglePaused,
    getTelegramStatus,
    createTelegramBindToken,
    updateTelegramPrefs,
    unbindTelegram,
    listMemberDevices,
    createMemberEnrollGrant,
    revokeMemberDevice,
    runSyncCycle,
    _getSnapshot: buildSnapshot,
  };
}

module.exports = {
  hashCarpoolCodeFingerprint,
  createCollector,
};
