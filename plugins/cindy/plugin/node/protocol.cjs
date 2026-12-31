'use strict';

// Shared protocol helpers, normalization, masking, and JSON-RPC sanitization for the Cindy plugin.
// Keep this exact declaration format so release.yml can stamp versions reliably.
const PLUGIN_VERSION = '0.1.34';
const MAX_SNAPSHOT_BYTES = 240 * 1024;

const DEFAULT_SETTINGS = {
  serverUrl: '',
  email: '',
  syncIntervalSec: 15,
  paused: false,
  statusBarEnabled: true,
  syncOfficialQuota: false,
};

function isZhLocale(locale) {
  return String(locale || '').toLowerCase().startsWith('zh');
}

function normalizeServerUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return withScheme.replace(/\/+$/, '');
}

function normalizeCarpoolCode(raw) {
  const trimmed = String(raw ?? '').trim().toUpperCase();
  if (!trimmed) return '';
  let clean = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if ((ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9')) {
      clean += ch;
    }
  }
  if (clean.startsWith('AGYS') && clean.length === 16) {
    const body = clean.slice(4);
    return `AGYS-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}`;
  }
  if (clean.length === 12) {
    return `AGYS-${clean.slice(0, 4)}-${clean.slice(4, 8)}-${clean.slice(8, 12)}`;
  }
  return trimmed;
}

function normalizeEmail(raw) {
  return String(raw ?? '').trim().toLowerCase();
}

function isValidEmail(raw) {
  const e = normalizeEmail(raw);
  if (e.length < 5 || e.length > 254) return false;
  const at = e.indexOf('@');
  if (at <= 0 || at !== e.lastIndexOf('@') || at >= e.length - 3) return false;
  if (/[\s<>"'\\]/.test(e)) return false;
  const local = e.slice(0, at);
  const domain = e.slice(at + 1);
  if (local.startsWith('.') || local.endsWith('.')) return false;
  if (
    !domain.includes('.') ||
    domain.startsWith('.') ||
    domain.endsWith('.') ||
    domain.startsWith('-') ||
    domain.endsWith('-')
  ) {
    return false;
  }
  const parts = domain.split('.');
  if (parts.length < 2 || parts[parts.length - 1].length < 2) return false;
  for (const part of parts) {
    if (!part) return false;
  }
  return true;
}

function maskEmail(raw) {
  const e = normalizeEmail(raw);
  if (!e) return '';
  const idx = e.indexOf('@');
  if (idx <= 0) {
    return e.length <= 2 ? `${e}***` : `${e.slice(0, 2)}***`;
  }
  const local = e.slice(0, idx);
  const domain = e.slice(idx);
  if (local.length <= 1) return `${local}***${domain}`;
  if (local.length <= 3) return `${local.slice(0, 1)}***${domain}`;
  return `${local.slice(0, 2)}***${domain}`;
}

function maskToken(token) {
  const t = String(token ?? '').trim();
  if (!t) return '';
  if (t.length <= 12) return `${t}...`;
  return `${t.slice(0, 12)}...`;
}

function clampSyncIntervalSec(raw) {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_SETTINGS.syncIntervalSec;
  return Math.max(10, Math.min(300, Math.round(n)));
}

function normalizePrefs(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    serverUrl: normalizeServerUrl(typeof src.serverUrl === 'string' ? src.serverUrl : ''),
    email: normalizeEmail(typeof src.email === 'string' ? src.email : ''),
    syncIntervalSec: clampSyncIntervalSec(src.syncIntervalSec),
    paused: typeof src.paused === 'boolean' ? src.paused : DEFAULT_SETTINGS.paused,
    statusBarEnabled:
      typeof src.statusBarEnabled === 'boolean'
        ? src.statusBarEnabled
        : DEFAULT_SETTINGS.statusBarEnabled,
    syncOfficialQuota:
      typeof src.syncOfficialQuota === 'boolean'
        ? src.syncOfficialQuota
        : DEFAULT_SETTINGS.syncOfficialQuota,
  };
}

function normalizeDashboardWindow(raw) {
  if (raw === '5h' || raw === '7d' || raw === 'today' || raw === '30d') return raw;
  return '7d';
}

function normalizeDashboardPool(raw) {
  if (raw === 'all' || raw === 'gemini' || raw === 'claude_gpt') return raw;
  return 'all';
}

function normalizeDisplayMode(raw) {
  return raw === 'used' ? 'used' : 'remaining';
}

function formatOfficialQuotaSummary(records, locale = 'zh-CN') {
  const zh = isZhLocale(locale);
  if (!Array.isArray(records) || records.length === 0) {
    return zh ? '已上传官方余量' : 'Official quota uploaded';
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
    parts.push(zh ? `Gemini 剩 ${geminiPct}%` : `Gemini ${geminiPct}% left`);
  }
  const claudePct = byId.has('3p-weekly') ? byId.get('3p-weekly') : byId.get('3p-5h');
  if (claudePct !== undefined) {
    parts.push(zh ? `Claude/GPT 剩 ${claudePct}%` : `Claude/GPT ${claudePct}% left`);
  }
  if (parts.length === 0) {
    return zh ? `已上传 ${records.length} 项官方余量` : `Uploaded ${records.length} official quota buckets`;
  }
  return zh ? `已上传官方余量：${parts.join(' · ')}` : `Official quota uploaded: ${parts.join(' · ')}`;
}

function sanitizeForJsonRpc(value) {
  const clean = (v) => {
    if (v === null) return null;
    const t = typeof v;
    if (t === 'number') {
      return Number.isFinite(v) ? v : 0;
    }
    if (t === 'string' || t === 'boolean') return v;
    if (t === 'undefined' || t === 'function' || t === 'symbol' || t === 'bigint') {
      return undefined;
    }
    if (Array.isArray(v)) {
      const arr = [];
      for (const item of v) {
        const cleaned = clean(item);
        arr.push(cleaned !== undefined ? cleaned : null);
      }
      return arr;
    }
    if (t === 'object') {
      const out = {};
      for (const [k, rawVal] of Object.entries(v)) {
        const cleaned = clean(rawVal);
        if (cleaned !== undefined) {
          out[k] = cleaned;
        }
      }
      return out;
    }
    return undefined;
  };
  return clean(value);
}

function buildCompactSnapshot(snapshot) {
  const safe = sanitizeForJsonRpc(snapshot);
  if (Buffer.byteLength(JSON.stringify(safe), 'utf8') <= MAX_SNAPSHOT_BYTES) {
    return safe;
  }
  if (!safe || !safe.dashboard) return safe;
  const compactDashboard = {
    ...safe.dashboard,
    ...(Array.isArray(safe.dashboard.models)
      ? { models: safe.dashboard.models.slice(0, 12) }
      : {}),
    members: Array.isArray(safe.dashboard.members)
      ? safe.dashboard.members.map((m) => ({
          ...m,
          ...(Array.isArray(m.models) ? { models: m.models.slice(0, 4) } : {}),
        }))
      : [],
  };
  const compact = sanitizeForJsonRpc({
    ...safe,
    dashboard: compactDashboard,
  });
  if (Buffer.byteLength(JSON.stringify(compact), 'utf8') <= MAX_SNAPSHOT_BYTES) {
    return compact;
  }
  return sanitizeForJsonRpc({
    ...compact,
    dashboard: {
      ...compactDashboard,
      models: [],
      members: compactDashboard.members.map((m) => ({ ...m, models: [] })),
    },
  });
}

function buildStatusBarTitle(snapshot, locale = 'zh-CN') {
  const zh = isZhLocale(locale);
  const conn = snapshot && snapshot.connection ? snapshot.connection : {};
  const settings = snapshot && snapshot.settings ? snapshot.settings : {};
  const displayMode = normalizeDisplayMode(snapshot && snapshot.displayMode);

  if (conn.status === 'unconfigured') {
    return zh ? 'AGY 未配置' : 'AGY Setup';
  }
  if (settings.paused) {
    return zh ? 'AGY 已暂停' : 'AGY Paused';
  }
  if (conn.status === 'error') {
    return zh ? 'AGY 异常' : 'AGY Error';
  }
  if (conn.status === 'connecting' && !snapshot.dashboard7d && !snapshot.dashboard) {
    return zh ? 'AGY 连接中' : 'AGY Syncing';
  }

  const dash = snapshot.dashboard7d || (snapshot.dashboard && snapshot.dashboard.window === '7d' ? snapshot.dashboard : null);
  const members = dash && Array.isArray(dash.members) ? dash.members : [];
  const memberEmail = normalizeEmail(conn.memberEmail || settings.email || '');
  const selfCard =
    members.find((m) => m && m.is_self) ||
    (memberEmail ? members.find((m) => m && normalizeEmail(m.email || '') === memberEmail) : null);

  if (!selfCard) {
    return 'AGY 7d --';
  }

  const usedPct =
    typeof selfCard.effective_used_pct === 'number' && Number.isFinite(selfCard.effective_used_pct)
      ? selfCard.effective_used_pct
      : Number.isFinite(selfCard.quota_usage_pct)
        ? selfCard.quota_usage_pct
        : 0;
  if (displayMode === 'used') {
    const pct = Math.max(0, Math.round(usedPct));
    return zh ? `AGY 7d 用 ${pct}%` : `AGY 7d ${pct}%`;
  }
  const rem = Math.max(0, Math.min(100, Math.round(100 - usedPct)));
  if (usedPct >= 100) {
    return zh ? `AGY 7d 超 +${Math.round(usedPct - 100)}%` : `AGY 7d +${Math.round(usedPct - 100)}% over`;
  }
  return zh ? `AGY 7d 剩 ${rem}%` : `AGY 7d ${rem}% left`;
}

module.exports = {
  PLUGIN_VERSION,
  MAX_SNAPSHOT_BYTES,
  DEFAULT_SETTINGS,
  isZhLocale,
  normalizeServerUrl,
  normalizeCarpoolCode,
  normalizeEmail,
  isValidEmail,
  maskEmail,
  maskToken,
  clampSyncIntervalSec,
  normalizePrefs,
  normalizeDashboardWindow,
  normalizeDashboardPool,
  normalizeDisplayMode,
  formatOfficialQuotaSummary,
  sanitizeForJsonRpc,
  buildCompactSnapshot,
  buildStatusBarTitle,
};
