// Cindy sandbox brain for AGY Scout.
// Communicates with the resident Node worker via cindy.node.request,
// manages statusbar updates, BroadcastChannel UI bridge, and Agent tool calls.

const CHANNEL_NAME = 'agy-scout';
const DEFAULT_PREFS = {
  serverUrl: '',
  email: '',
  syncIntervalSec: 15,
  paused: false,
  statusBarEnabled: true,
  syncOfficialQuota: false,
};

let currentLocale = 'zh-CN';
let currentPrefs = { ...DEFAULT_PREFS };
let secretStatus = {
  carpool_code: { saved: false, tail: '' },
  enroll_token: { saved: false, tail: '' },
};
let lastSnapshot = null;
let lastPublishedKey = '';
let booted = false;

const seenReqIds = new Set();
const seenReqOrder = [];
const MAX_SEEN_REQS = 128;

const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;

function isZh(locale) {
  return String(locale || '').toLowerCase().startsWith('zh');
}

function normalizeServerUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return withScheme.replace(/\/+$/, '');
}

function normalizeEmail(raw) {
  return String(raw ?? '').trim().toLowerCase();
}

function clampSyncIntervalSec(raw) {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_PREFS.syncIntervalSec;
  return Math.max(10, Math.min(300, Math.round(n)));
}

function normalizePrefs(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawServer = typeof src.server_url === 'string' ? src.server_url : '';
  const rawInterval = src.sync_interval_sec;
  const rawStatusBar = src.status_bar_enabled;
  const rawOfficial = src.sync_official_quota;
  return {
    serverUrl: normalizeServerUrl(rawServer),
    email: normalizeEmail(typeof src.email === 'string' ? src.email : ''),
    syncIntervalSec: clampSyncIntervalSec(rawInterval),
    paused: typeof src.paused === 'boolean' ? src.paused : DEFAULT_PREFS.paused,
    statusBarEnabled:
      typeof rawStatusBar === 'boolean'
        ? rawStatusBar
        : DEFAULT_PREFS.statusBarEnabled,
    syncOfficialQuota:
      typeof rawOfficial === 'boolean'
        ? rawOfficial
        : DEFAULT_PREFS.syncOfficialQuota,
  };
}

function buildStatusBarTitle(snapshot, locale) {
  const zh = isZh(locale);
  const conn = snapshot && snapshot.connection ? snapshot.connection : {};
  const prefs = (snapshot && snapshot.settings) || currentPrefs;
  const mode = snapshot && snapshot.displayMode === 'used' ? 'used' : 'remaining';

  if (!prefs.serverUrl || !prefs.email || !secretStatus.carpool_code.saved && !conn.hasDeviceToken) {
    return zh ? 'AGY 未配置' : 'AGY Setup';
  }
  if (conn.status === 'unconfigured') {
    return zh ? 'AGY 未配置' : 'AGY Setup';
  }
  if (prefs.paused) {
    return zh ? 'AGY 已暂停' : 'AGY Paused';
  }
  if (conn.status === 'error') {
    return zh ? 'AGY 异常' : 'AGY Error';
  }
  if (conn.status === 'connecting' && !(snapshot && snapshot.self7d)) {
    return zh ? 'AGY 连接中' : 'AGY Syncing';
  }

  let self = snapshot && snapshot.self7d ? snapshot.self7d : null;
  if (!self && snapshot && snapshot.dashboard && snapshot.dashboard.window === '7d') {
    const members = Array.isArray(snapshot.dashboard.members) ? snapshot.dashboard.members : [];
    const found =
      members.find((m) => m && m.is_self) ||
      members.find((m) => m && normalizeEmail(m.email) === normalizeEmail(conn.memberEmail || prefs.email));
    if (found) {
      const usedPct =
        typeof found.effective_used_pct === 'number' && Number.isFinite(found.effective_used_pct)
          ? found.effective_used_pct
          : Number(found.quota_usage_pct || 0);
      self = {
        usedPct,
        remainingPct: usedPct >= 100 ? 0 : Math.max(0, Math.min(100, 100 - usedPct)),
      };
    }
  }
  if (!self) {
    return 'AGY 7d --';
  }
  const used = Number.isFinite(self.usedPct) ? self.usedPct : 0;
  if (mode === 'used') {
    const p = Math.max(0, Math.round(used));
    return zh ? `AGY 7d 用 ${p}%` : `AGY 7d ${p}%`;
  }
  if (used >= 100) {
    return zh ? `AGY 7d 超 +${Math.round(used - 100)}%` : `AGY 7d +${Math.round(used - 100)}%`;
  }
  const rem = Math.max(0, Math.min(100, Math.round(100 - used)));
  return zh ? `AGY 7d 剩 ${rem}%` : `AGY 7d ${rem}% left`;
}

function publishStatusBar(force = false) {
  if (!cindy.ui || typeof cindy.ui.updateContribution !== 'function') return;
  const visible = currentPrefs.statusBarEnabled !== false;
  const title = buildStatusBarTitle(lastSnapshot, currentLocale);
  const key = `${visible}|${title}`;
  if (!force && key === lastPublishedKey) return;
  lastPublishedKey = key;
  void cindy.ui.updateContribution('status-bar', () => ({ title, visible }));
}

function broadcastSnapshot() {
  if (!bc) return;
  try {
    bc.postMessage({
      type: 'snapshot-updated',
      snapshot: lastSnapshot,
      locale: currentLocale,
      prefs: currentPrefs,
      secretStatus,
    });
  } catch {
    // Ignore broadcast failure
  }
}

function broadcastLocale() {
  if (!bc) return;
  try {
    bc.postMessage({
      type: 'locale-changed',
      locale: currentLocale,
    });
  } catch {
    // Ignore broadcast failure
  }
}

function markReqSeen(reqId) {
  if (!reqId) return false;
  if (seenReqIds.has(reqId)) return true;
  seenReqIds.add(reqId);
  seenReqOrder.push(reqId);
  if (seenReqOrder.length > MAX_SEEN_REQS) {
    const drop = seenReqOrder.shift();
    if (drop) seenReqIds.delete(drop);
  }
  return false;
}

async function readAppContextLocale() {
  try {
    const res = await cindy.request({ kind: 'app-context' });
    if (res && res.ok && res.context) {
      currentLocale = res.context.uiLocale || res.context.locale || currentLocale;
    }
  } catch {
    // Keep default locale
  }
  return currentLocale;
}

async function refreshHostMeta() {
  try {
    const kvResp = await fetch('/kv');
    if (kvResp.ok) {
      const kvData = await kvResp.json();
      currentPrefs = normalizePrefs(kvData);
    }
  } catch {
    // Keep cached prefs
  }

  try {
    const secResp = await fetch('/secrets');
    if (secResp.ok) {
      const list = await secResp.json();
      const next = {
        carpool_code: { saved: false, tail: '' },
        enroll_token: { saved: false, tail: '' },
      };
      if (Array.isArray(list)) {
        for (const item of list) {
          if (item && item.key === 'carpool_code') {
            next.carpool_code = { saved: Boolean(item.saved), tail: item.tail || '' };
          } else if (item && item.key === 'enroll_token') {
            next.enroll_token = { saved: Boolean(item.saved), tail: item.tail || '' };
          }
        }
      }
      secretStatus = next;
    }
  } catch {
    // Keep cached secret status
  }
  return { prefs: currentPrefs, secretStatus };
}

async function nodeCall(method, params = {}, timeoutMs = 30000) {
  const res = await cindy.node.request({
    method,
    params,
    timeoutMs,
  });
  if (!res || !res.ok) {
    const msg = (res && res.message) || `Node request failed: ${method}`;
    throw new Error(msg);
  }
  return res.result;
}

function needsAutoJoin(snap) {
  if (!currentPrefs.serverUrl || !currentPrefs.email || !secretStatus.carpool_code.saved) {
    return false;
  }
  if (!snap || !snap.connection) return true;
  const conn = snap.connection;
  if (!conn.hasDeviceToken) return true;
  if (conn.serverUrl !== currentPrefs.serverUrl) return true;
  if (normalizeEmail(conn.memberEmail) !== normalizeEmail(currentPrefs.email)) return true;
  return false;
}

async function syncConfigAndMaybeJoin(opts = {}) {
  await refreshHostMeta();
  let snap = await nodeCall('config/updatePrefs', currentPrefs, 30000);
  lastSnapshot = snap;

  if (opts.triggerRebind) {
    snap = await nodeCall('auth/rebind', currentPrefs, 30000);
    lastSnapshot = snap;
  } else if (opts.triggerJoin || needsAutoJoin(snap)) {
    if (currentPrefs.serverUrl && currentPrefs.email && secretStatus.carpool_code.saved) {
      snap = await nodeCall('auth/join', currentPrefs, 30000);
      lastSnapshot = snap;
    }
  }

  publishStatusBar();
  broadcastSnapshot();
  return lastSnapshot;
}

async function ensureReadyForTool() {
  try {
    await refreshHostMeta();
    const snap = await nodeCall('config/updatePrefs', currentPrefs, 15000);
    lastSnapshot = snap;
    if (needsAutoJoin(snap)) {
      lastSnapshot = await nodeCall('auth/join', currentPrefs, 30000);
    }
    publishStatusBar();
    return lastSnapshot;
  } catch (err) {
    publishStatusBar();
    throw err;
  }
}

function formatNumPct(v) {
  const n = Number(v);
  return Number.isFinite(n) ? `${n.toFixed(1)}%` : '--';
}

function formatUsd(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return '$0.00';
  return n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`;
}

function summarizeStatusText(snap, locale) {
  const zh = isZh(locale);
  const conn = (snap && snap.connection) || {};
  const stats = (snap && snap.stats) || {};
  const det = (snap && snap.detectedAccount) || {};
  if (conn.status === 'unconfigured') {
    return zh
      ? 'AGY Scout 尚未完成连接配置。请前往「插件 → AGY Scout → 设置」填写服务端地址、拼车码与 Google 邮箱。'
      : 'AGY Scout is not configured yet. Open Plugin Settings to enter Server URL, Carpool Code, and Google Email.';
  }
  const lines = [
    zh
      ? `状态：${conn.status}${conn.paused ? '（已暂停上报）' : ''}`
      : `Status: ${conn.status}${conn.paused ? ' (paused)' : ''}`,
    zh
      ? `车队：${conn.carpoolName || '-'} · 成员：${conn.memberName || conn.memberEmail || '-'}`
      : `Carpool: ${conn.carpoolName || '-'} · Member: ${conn.memberName || conn.memberEmail || '-'}`,
    zh
      ? `本机账号匹配：${det.matchStatus || 'unknown'}${det.masked ? ` (${det.masked})` : ''}`
      : `Local account match: ${det.matchStatus || 'unknown'}${det.masked ? ` (${det.masked})` : ''}`,
    zh
      ? `日志统计：发现 ${stats.filesDiscovered || 0} 个文件 · 已上传 ${stats.syncedUsageTotal || 0} 条 · 待传 ${stats.pendingUsage || 0} 条 · 跳过 ${stats.filteredCount || 0} 条`
      : `Stats: ${stats.filesDiscovered || 0} files · ${stats.syncedUsageTotal || 0} synced · ${stats.pendingUsage || 0} pending · ${stats.filteredCount || 0} skipped`,
  ];
  if (conn.error) {
    lines.push(zh ? `最近错误：${conn.error}` : `Last error: ${conn.error}`);
  }
  return lines.join('\n');
}

function compactDashboardForModel(snap) {
  const dash = snap && snap.dashboard;
  if (!dash) return null;
  const pools = {};
  const srcPools = (dash.team && dash.team.pools) || {};
  for (const [k, p] of Object.entries(srcPools)) {
    pools[k] = {
      pool: k,
      spent_usd: Number(p.spent_usd ?? p.cost_usd ?? 0),
      effective_cap_usd: Number(p.effective_cap_usd ?? p.pool_cap_usd ?? 0),
      reference_cap_usd: Number(p.reference_cap_usd ?? p.cap_usd ?? 0),
      cap_source: p.cap_source || 'reference',
      cap_confidence: p.cap_confidence || '',
      used_pct: Number(p.used_pct ?? p.usage_pct_of_cap ?? 0),
      remaining_pct: Number(p.remaining_pct ?? 100),
      has_official_snapshot: Boolean(p.has_official_snapshot),
      official_remaining_pct: p.official_remaining_pct,
      reset_time: p.official_reset_at || p.reset_time || '',
      observed_at: p.observed_at || '',
      source: p.source || '',
    };
  }
  const members = (Array.isArray(dash.members) ? dash.members : []).slice(0, 20).map((m) => ({
    name: m.name || '',
    email_mask: m.email_mask || '',
    is_self: Boolean(m.is_self),
    heartbeat_status: m.heartbeat_status || '',
    cost_usd: Number(m.cost_usd || 0),
    effective_cap_usd: Number(m.effective_cap_usd ?? m.quota_cap_usd ?? 0),
    effective_used_pct: Number(m.effective_used_pct ?? m.quota_usage_pct ?? 0),
    team_share_pct: Number(m.team_share_pct || 0),
    quota_status: m.quota_status || 'ok',
    alerts: (Array.isArray(m.rule_statuses) ? m.rule_statuses : [])
      .filter((r) => r && (r.status === 'warn' || r.status === 'critical'))
      .map((r) => ({ name: r.name, status: r.status, used_pct: r.used_pct, limit_pct: r.limit_pct })),
  }));
  return {
    window: dash.window,
    pool: dash.pool,
    carpool_name: (dash.carpool && dash.carpool.name) || (snap.connection && snap.connection.carpoolName) || '',
    team: {
      total_cost_usd: Number((dash.team && dash.team.total_cost_usd) || 0),
      effective_cap_usd: Number((dash.team && dash.team.effective_cap_usd) || 0),
      reference_cap_usd: Number((dash.team && dash.team.reference_cap_usd) || 0),
      online_members: Number((dash.team && dash.team.online_members) || 0),
      warn_rules: Number((dash.team && dash.team.warn_rules) || 0),
      critical_rules: Number((dash.team && dash.team.critical_rules) || 0),
    },
    pools,
    members,
  };
}

function summarizeDashboardText(compact, locale) {
  const zh = isZh(locale);
  if (!compact) {
    return zh ? '暂无看板数据，请确认已完成连接配置。' : 'No dashboard data available yet.';
  }
  const lines = [
    zh
      ? `${compact.carpool_name || 'AGY 车队'}（窗口 ${compact.window} · 池 ${compact.pool}）`
      : `${compact.carpool_name || 'AGY Carpool'} (window ${compact.window} · pool ${compact.pool})`,
  ];
  for (const [key, p] of Object.entries(compact.pools)) {
    const label = key === 'claude_gpt' ? 'Claude/GPT' : 'Gemini';
    const rem = p.has_official_snapshot && p.official_remaining_pct !== undefined
      ? p.official_remaining_pct
      : p.remaining_pct;
    const tag = p.has_official_snapshot ? (zh ? '官方' : 'official') : (zh ? '参考' : 'ref');
    lines.push(
      zh
        ? `- ${label}（${tag}）：剩 ${formatNumPct(rem)} · 已报 ${formatUsd(p.spent_usd)} / ${formatUsd(p.effective_cap_usd)}${p.reset_time ? ` · 重置 ${p.reset_time}` : ''}`
        : `- ${label} (${tag}): ${formatNumPct(rem)} left · ${formatUsd(p.spent_usd)} / ${formatUsd(p.effective_cap_usd)}${p.reset_time ? ` · reset ${p.reset_time}` : ''}`
    );
  }
  for (const m of compact.members.slice(0, 8)) {
    const meTag = m.is_self ? (zh ? '（我）' : ' (me)') : '';
    lines.push(
      zh
        ? `- ${m.name || m.email_mask || '成员'}${meTag}：已报 ${formatUsd(m.cost_usd)} · 配额已用 ${formatNumPct(m.effective_used_pct)} · 占全队 ${formatNumPct(m.team_share_pct)}`
        : `- ${m.name || m.email_mask || 'Member'}${meTag}: ${formatUsd(m.cost_usd)} · ${formatNumPct(m.effective_used_pct)} used · ${formatNumPct(m.team_share_pct)} team share`
    );
  }
  return lines.join('\n');
}

async function handleToolCall(msg) {
  const { callId, tool, args } = msg;
  const safeArgs = args && typeof args === 'object' ? args : {};

  try {
    if (tool === 'agy_scout_popover_state') {
      await refreshHostMeta();
      let snap = await nodeCall('config/updatePrefs', currentPrefs, 15000);
      if (needsAutoJoin(snap)) {
        try {
          snap = await nodeCall('auth/join', currentPrefs, 30000);
        } catch {
          // Return current state with error field so popover renders gracefully
          snap = await nodeCall('state/get', {}, 10000);
        }
      }
      if (safeArgs.displayMode === 'remaining' || safeArgs.displayMode === 'used') {
        snap = await nodeCall('prefs/setDisplayMode', { displayMode: safeArgs.displayMode }, 10000);
      }
      const hasFilter =
        safeArgs.window === '5h' ||
        safeArgs.window === '7d' ||
        safeArgs.window === 'today' ||
        safeArgs.window === '30d' ||
        safeArgs.pool === 'all' ||
        safeArgs.pool === 'gemini' ||
        safeArgs.pool === 'claude_gpt';
      if (hasFilter) {
        snap = await nodeCall('dashboard/fetch', { window: safeArgs.window, pool: safeArgs.pool }, 20000);
      } else {
        snap = await nodeCall('state/get', {}, 15000);
      }
      lastSnapshot = snap;
      publishStatusBar();
      const payload = {
        snapshot: snap,
        locale: currentLocale,
        prefs: currentPrefs,
        secretStatus,
      };
      cindy.send({
        type: 'tool-result',
        callId,
        ok: true,
        result: {
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          structuredContent: payload,
        },
      });
      return;
    }

    if (tool === 'agy_scout_status') {
      await ensureReadyForTool().catch(() => {});
      const snap = await nodeCall('state/get', {}, 15000);
      lastSnapshot = snap;
      publishStatusBar();
      const structured = {
        connection: snap.connection,
        detectedAccount: snap.detectedAccount,
        stats: snap.stats,
        self7d: snap.self7d,
        pluginVersion: snap.pluginVersion,
      };
      cindy.send({
        type: 'tool-result',
        callId,
        ok: true,
        result: {
          content: [{ type: 'text', text: summarizeStatusText(snap, currentLocale) }],
          structuredContent: structured,
        },
      });
      return;
    }

    if (tool === 'agy_scout_dashboard') {
      const win =
        safeArgs.window === '5h' ||
        safeArgs.window === '7d' ||
        safeArgs.window === 'today' ||
        safeArgs.window === '30d'
          ? safeArgs.window
          : '7d';
      const pool =
        safeArgs.pool === 'all' || safeArgs.pool === 'gemini' || safeArgs.pool === 'claude_gpt'
          ? safeArgs.pool
          : 'all';
      await ensureReadyForTool();
      const snap = await nodeCall('dashboard/fetch', { window: win, pool }, 25000);
      lastSnapshot = snap;
      publishStatusBar();
      broadcastSnapshot();
      const compact = compactDashboardForModel(snap);
      cindy.send({
        type: 'tool-result',
        callId,
        ok: true,
        result: {
          content: [{ type: 'text', text: summarizeDashboardText(compact, currentLocale) }],
          structuredContent: compact || { error: snap.dashboardError || 'Dashboard unavailable' },
        },
      });
      return;
    }

    if (tool === 'agy_scout_sync') {
      const rescan = safeArgs.rescan === true;
      await ensureReadyForTool();
      const snap = await nodeCall('sync/run', { rescan }, 60000);
      lastSnapshot = snap;
      publishStatusBar();
      broadcastSnapshot();
      const summary = summarizeStatusText(snap, currentLocale);
      cindy.send({
        type: 'tool-result',
        callId,
        ok: true,
        result: {
          content: [{ type: 'text', text: summary }],
          structuredContent: {
            connection: snap.connection,
            stats: snap.stats,
            self7d: snap.self7d,
          },
        },
      });
      return;
    }

    if (tool === 'agy_scout_sync_official') {
      await ensureReadyForTool();
      const result = await nodeCall('sync/official', { locale: currentLocale }, 90000);
      if (result && result.snapshot) {
        lastSnapshot = result.snapshot;
        publishStatusBar();
        broadcastSnapshot();
      }
      cindy.send({
        type: 'tool-result',
        callId,
        ok: Boolean(result && result.ok),
        ...(result && result.ok
          ? {
              result: {
                content: [{ type: 'text', text: result.message || 'Official quota synced.' }],
                structuredContent: {
                  ok: true,
                  message: result.message,
                  officialQuotas: result.officialQuotas || [],
                },
              },
            }
          : {
              errorCode: 'OFFICIAL_SYNC_FAILED',
              message: (result && result.message) || 'Official quota sync failed.',
            }),
      });
      return;
    }

    cindy.send({
      type: 'tool-result',
      callId,
      ok: false,
      errorCode: 'UNKNOWN_TOOL',
      message: `Unknown tool: ${tool}`,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    cindy.send({
      type: 'tool-result',
      callId,
      ok: false,
      errorCode: 'AGY_SCOUT_ERROR',
      message,
    });
  }
}

if (bc) {
  bc.onmessage = async (event) => {
    const data = event && event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type !== 'rpc' && data.type !== 'config-updated') return;

    const reqId = typeof data.reqId === 'string' ? data.reqId : '';
    if (reqId && markReqSeen(reqId)) return;

    try {
      let result;
      if (data.type === 'config-updated') {
        const snap = await syncConfigAndMaybeJoin({
          triggerJoin: Boolean(data.triggerJoin),
          triggerRebind: Boolean(data.triggerRebind),
        });
        result = {
          snapshot: snap,
          locale: currentLocale,
          prefs: currentPrefs,
          secretStatus,
        };
      } else {
        const method = String(data.method || '');
        const params = data.params && typeof data.params === 'object' ? data.params : {};
        if (method === 'host/getMeta') {
          await readAppContextLocale();
          await refreshHostMeta();
          result = { locale: currentLocale, prefs: currentPrefs, secretStatus };
        } else if (method === 'state/get') {
          await readAppContextLocale();
          await refreshHostMeta();
          const snap = await nodeCall('state/get', {}, 15000);
          lastSnapshot = snap;
          publishStatusBar();
          result = { snapshot: snap, locale: currentLocale, prefs: currentPrefs, secretStatus };
        } else if (method === 'sync/official') {
          const res = await nodeCall('sync/official', { ...params, locale: currentLocale }, 90000);
          if (res && res.snapshot) {
            lastSnapshot = res.snapshot;
            publishStatusBar();
            broadcastSnapshot();
          }
          result = res;
        } else if (method === 'sync/run') {
          const snap = await nodeCall('sync/run', params, 60000);
          lastSnapshot = snap;
          publishStatusBar();
          broadcastSnapshot();
          result = snap;
        } else if (method === 'auth/disconnect') {
          const snap = await nodeCall('auth/disconnect', {}, 15000);
          await refreshHostMeta();
          lastSnapshot = snap;
          publishStatusBar();
          broadcastSnapshot();
          result = snap;
        } else {
          result = await nodeCall(method, params, 30000);
          if (
            method === 'dashboard/fetch' ||
            method === 'prefs/setDisplayMode' ||
            method === 'prefs/togglePaused'
          ) {
            if (method === 'prefs/togglePaused') {
              await refreshHostMeta();
            }
            lastSnapshot = result;
            publishStatusBar();
            broadcastSnapshot();
          }
        }
      }

      if (reqId) {
        bc.postMessage({ type: 'rpc-reply', reqId, ok: true, result });
      }
    } catch (err) {
      if (reqId) {
        bc.postMessage({
          type: 'rpc-reply',
          reqId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };
}

cindy.onHostMessage((msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'tool-call') {
    void handleToolCall(msg);
    return;
  }
  if (msg.type === 'ui-consumers') {
    publishStatusBar(true);
    return;
  }
  if (msg.type === 'host-context-changed' && msg.context) {
    currentLocale = msg.context.uiLocale || msg.context.locale || currentLocale;
    publishStatusBar(true);
    broadcastLocale();
    return;
  }
  if (msg.type === 'event' && msg.name === 'node-notification') {
    if (msg.method === 'state/changed' && msg.params && msg.params.snapshot) {
      lastSnapshot = msg.params.snapshot;
      publishStatusBar();
      broadcastSnapshot();
    }
    return;
  }
  if (msg.type === 'event' && msg.name === 'node-status') {
    if (msg.state === 'running' && booted) {
      void syncConfigAndMaybeJoin().catch(() => {});
    }
  }
});

async function bootstrap() {
  try {
    await cindy.ping();
    await readAppContextLocale();
    await refreshHostMeta();
    booted = true;
    publishStatusBar(true);
    await syncConfigAndMaybeJoin().catch(() => {
      publishStatusBar(true);
    });
  } catch {
    booted = true;
    publishStatusBar(true);
  }
}

void bootstrap();
