(function () {
  'use strict';

  const STATUS_TIMEOUT_MS = 8000;
  const ACTION_TIMEOUT_MS = 15000;
  const OFFICIAL_SYNC_TIMEOUT_MS = 70000;
  const TOKEN_HEADER_NAME = 'x-agy-scout-token';
  const TOKEN_META_NAME = 'agy-scout-token';
  const TOKEN_RELOAD_PARAM = '_r';
  const TOKEN_RELOAD_COOLDOWN_MS = 10000;
  const TAB_DASHBOARD = 'dashboard';
  const TAB_CONFIG = 'config';
  const DISPLAY_MODE_STORAGE_KEY = 'agy_scout_magpie_display_mode';
  const DISPLAY_MODE_REMAINING = 'remaining';
  const DISPLAY_MODE_USED = 'used';

  const TOKEN_CSS_VAR_MAP = {
    bg: '--bg',
    background: '--bg',
    bgSecondary: '--surface-subtle',
    surface: '--surface',
    surfaceSubtle: '--surface-subtle',
    card: '--surface',
    panel: '--surface',
    border: '--border',
    borderStrong: '--border-strong',
    text: '--text',
    foreground: '--text',
    textPrimary: '--text',
    textSecondary: '--text-secondary',
    textMuted: '--text-muted',
    muted: '--text-muted',
    accent: '--primary',
    primary: '--primary',
    primaryHover: '--primary-hover',
    danger: '--danger',
    warning: '--warn',
    success: '--ok',
  };

  const state = {
    activeTab: TAB_DASHBOARD,
    hasInitializedTab: false,
    userSwitchedTab: false,
    configured: false,
    serverUrl: '',
    window: '7d',
    pool: 'all',
    displayMode: DISPLAY_MODE_REMAINING,
    lastDashboardResp: null,
    paused: false,
    formHydrated: false,
    hasCarpoolCode: false,
    refreshTimer: null,
    countdownTimer: null,
    savingConfig: false,
    syncingOfficial: false,
    openingDashboard: false,
    reloadingForToken: false,
    lastStatusOk: false,
    lastStatus: null,
    lastMemberIdentityKey: '',
    connectionTransitioning: false,
  };

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * 计算首次打开页面时的默认激活 Tab：已配置默认进入配额看板，未配置默认进入连接配置。
   */
  function resolveInitialTab(configured) {
    return configured ? TAB_DASHBOARD : TAB_CONFIG;
  }

  function normalizeTab(tab) {
    return tab === TAB_CONFIG ? TAB_CONFIG : TAB_DASHBOARD;
  }

  function normalizeDisplayMode(raw) {
    return raw === DISPLAY_MODE_USED ? DISPLAY_MODE_USED : DISPLAY_MODE_REMAINING;
  }

  function getSafeLocalStorage() {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        return window.localStorage;
      }
    } catch {
      // 严格沙盒 iframe（null origin）访问 localStorage 会抛出 SecurityError，自动降级内存态
    }
    return null;
  }

  function loadDisplayMode(storage = getSafeLocalStorage()) {
    try {
      return normalizeDisplayMode(storage?.getItem?.(DISPLAY_MODE_STORAGE_KEY));
    } catch {
      return DISPLAY_MODE_REMAINING;
    }
  }

  function saveDisplayMode(mode, storage = getSafeLocalStorage()) {
    const norm = normalizeDisplayMode(mode);
    try {
      storage?.setItem?.(DISPLAY_MODE_STORAGE_KEY, norm);
    } catch {
      // 忽略受限沙盒存储异常，保留内存态
    }
    return norm;
  }

  function resolveCapTag(capSource) {
    if (capSource === 'calibrated') return '实测';
    if (capSource === 'estimated') return '推算';
    if (capSource === 'mixed') return '混合';
    return '参考';
  }

  function describeCapSource(capSource, capConfidence, samplePct) {
    if (capSource === 'mixed') {
      return 'Gemini 与 Claude/GPT 池校准状态不同，请查看各池独立标记';
    }
    const pct = Number.isFinite(Number(samplePct)) && Number(samplePct) > 0
      ? `样本 ${Number(samplePct).toFixed(1)}%`
      : '';
    if (capSource === 'calibrated') {
      if (capConfidence === 'blended') return pct ? `实测（${pct} · 融合历史基线）` : '实测（融合历史基线）';
      return pct ? `实测（${pct}）` : '实测';
    }
    if (capSource === 'estimated') {
      if (capConfidence === 'historical') return '沿用上周期历史基线';
      if (capConfidence === 'blended') return pct ? `推算（${pct} · 融合历史基线）` : '推算（融合历史基线）';
      if (capConfidence === 'early') return pct ? `推算（${pct}）` : '早期推算';
      return pct ? `推算（${pct}）` : '推算';
    }
    return '参考容量';
  }

  const CAP_MISMATCH_TOOLTIP = '当前实测池容与预设参考上限偏差超过 2.5 倍，建议检查是否存在未上报设备或调整池参考上限';

  function formatCapConfidenceLabel(conf) {
    const c = String(conf || '').trim().toLowerCase();
    if (c === 'live') return '实时';
    if (c === 'blended') return '融合';
    if (c === 'early') return '早期样本';
    if (c === 'historical') return '沿用基线';
    if (c === 'reference') return '参考';
    return '';
  }

  function formatOfficialSourceLabel(src) {
    const s = String(src || '').trim().toLowerCase();
    if (s === 'cli' || s === 'official_agy_usage') return 'CLI';
    if (s === 'manual' || s === 'manual_official') return '手填';
    if (s === 'tg') return 'TG';
    return '';
  }

  function hasCapMismatch(pool) {
    const conf = String(pool?.cap_confidence || '');
    if (conf !== 'live' && conf !== 'blended') return false;
    const ref = Number(pool?.reference_cap_usd || 0);
    const eff = Number(pool?.effective_cap_usd || 0);
    if (!Number.isFinite(ref) || !Number.isFinite(eff) || ref <= 0 || eff <= 0) return false;
    const ratio = eff / ref;
    return ratio > 2.5 || ratio < 0.4;
  }

  function fmtUsdRef(v) {
    const n = Number(v || 0);
    if (!Number.isFinite(n) || n <= 0) return '$0';
    if (Math.abs(n - Math.round(n)) < 0.005) return `$${Math.round(n)}`;
    return `$${n.toFixed(2)}`;
  }

  const POOL_ICON_CLOCK =
    '<svg class="pool-meta-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 4.6V8l2.3 1.4"/></svg>';
  const POOL_ICON_RESET =
    '<svg class="pool-meta-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.2 8a5.2 5.2 0 1 1-1.5-3.7"/><path d="M13.2 2.8v2.7h-2.7"/></svg>';
  const POOL_ICON_INFO =
    '<svg class="pool-meta-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 7.2v3.6"/><path d="M8 5.1h.01"/></svg>';

  function fmtCommaInt(n) {
    return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function fmtUsdComma(v) {
    const n = Number(v || 0);
    if (!Number.isFinite(n) || n <= 0) return '$0.00';
    if (n < 0.01) return `$${n.toFixed(4)}`;
    const fixed = n.toFixed(2);
    const parts = fixed.split('.');
    return `$${parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${parts[1]}`;
  }

  function fmtUsdPoolCap(v) {
    const n = Number(v || 0);
    if (!Number.isFinite(n) || n <= 0) return '$0.00';
    if (n >= 100) return `$${fmtCommaInt(n)}`;
    return fmtUSD(n);
  }

  function fmtUsdRefPill(v) {
    const n = Number(v || 0);
    if (!Number.isFinite(n) || n <= 0) return '$0';
    if (n >= 100) return `$${fmtCommaInt(n)}`;
    if (Math.abs(n - Math.round(n)) < 0.005) return `$${Math.round(n)}`;
    return `$${n.toFixed(2)}`;
  }

  function buildPoolMetaModel(poolData, nowMs = Date.now()) {
    const p = poolData || {};
    const hasOfficial = Boolean(p.official_available && p.official_remaining_pct !== undefined);
    const isToday = p.window === 'today' || p.window_key === 'today';
    const is30d = p.window === '30d' || p.window_key === '30d';
    const isLedger = (isToday || is30d) && !hasOfficial;
    const capSource = p.cap_source;
    const capConfidence = p.cap_confidence;
    const isCalibrated = capSource === 'calibrated';
    const isEstimated = capSource === 'estimated';
    const hasDynamicCap = isCalibrated || isEstimated;
    const cost = Math.max(0, Number(p.cost_usd ?? p.spent_usd ?? 0) || 0);
    const refCap = Math.max(0, Number(p.reference_cap_usd ?? p.cap_usd ?? 0) || 0);
    const effCap = Math.max(
      0,
      Number(p.implied_pool_usd && Number(p.implied_pool_usd) > 0 ? p.implied_pool_usd : (p.effective_cap_usd ?? 0)) || 0,
    );
    const displayCap = hasDynamicCap && effCap > 0 ? effCap : refCap;
    const tooltip = formatPoolMetaSummary(poolData, nowMs);

    const tags = [];
    const srcRaw = p.official_source || p.source || (hasOfficial ? p.quota_source : '');
    const srcLabel = !isLedger && (hasOfficial || p.official_source || p.source) ? formatOfficialSourceLabel(srcRaw) : '';
    if (srcLabel) {
      tags.push({ label: srcLabel, isCal: false, isWarn: false, hasInfoIcon: false, title: `官方来源：${srcLabel}` });
    }
    if (!isLedger) {
      if (isCalibrated) {
        tags.push({ label: '实测', isCal: true, isWarn: false, hasInfoIcon: true, title: tooltip });
      } else if (isEstimated) {
        tags.push({
          label: capConfidence === 'historical' ? '沿用' : '推算',
          isCal: true,
          isWarn: false,
          hasInfoIcon: true,
          title: tooltip,
        });
      } else if (!hasOfficial && refCap > 0) {
        tags.push({ label: '参考', isCal: false, isWarn: false, hasInfoIcon: false, title: tooltip });
      }
      if (hasCapMismatch(p)) {
        tags.push({ label: '参考偏差', isCal: false, isWarn: true, hasInfoIcon: false, title: CAP_MISMATCH_TOOLTIP });
      }
    }

    const cycleResetShort = p.cycle_reset_at ? fmtResetShort(p.cycle_reset_at) : '';
    const cycleResetVerb =
      p.cycle_reset_reason === 'official_refill'
        ? '跟随重置'
        : p.cycle_reset_reason === 'official_rollover'
          ? '自然重置'
          : '手动归零';
    const cycleStartShort = p.cycle_start_is_override && p.effective_cycle_start
      ? fmtResetShort(p.effective_cycle_start)
      : '';
    const resetIso = p.official_reset_at || p.reset_time || '';
    const resetCd = hasOfficial && resetIso ? fmtResetCountdown(resetIso, nowMs) : '';
    const resetAbs = hasOfficial && resetIso ? fmtResetShort(resetIso) : '';

    let line1;
    if (isLedger) {
      line1 = {
        isLedgerText: true,
        ledgerLabel: isToday ? '自然日账单' : '纯账单记录',
        spentText: '',
        capText: '',
        refPillText: effCap > 0 ? `${isToday ? '参日均' : '参月均'} ${fmtUsdRefPill(effCap)}` : '',
        refPillTitle: '仅供参考，不作为默认告警上限',
        rightText: isToday ? '不随周重置清零' : '不触发 Bot 告警',
        resetIso: '',
        hasClockIcon: false,
      };
    } else {
      const refPillText =
        hasDynamicCap && refCap > 0 && Math.abs(displayCap - refCap) > 0.5
          ? `参 ${fmtUsdRefPill(refCap)}`
          : !hasDynamicCap && refCap > 0
            ? '参考'
            : '';
      let rightText = '待上传官方余量';
      let hasClockIcon = false;
      let activeResetIso = '';
      if (hasOfficial && resetCd) {
        rightText = resetCd;
        hasClockIcon = true;
        activeResetIso = resetIso;
      } else if (hasOfficial && !hasDynamicCap) {
        rightText = '待用量推算';
      } else if (hasOfficial) {
        rightText = '实时校准';
      }
      line1 = {
        isLedgerText: false,
        ledgerLabel: '',
        spentText: fmtUSD(cost),
        capText: fmtUsdPoolCap(displayCap),
        refPillText,
        refPillTitle: refCap > 0 ? `静态参考上限 ${fmtUSD(refCap)}` : '',
        rightText,
        resetIso: activeResetIso,
        hasClockIcon,
      };
    }

    const line2Left = cycleResetShort
      ? `上次重置 ${cycleResetShort}（${cycleResetVerb}）`
      : cycleStartShort
        ? `自 ${cycleStartShort} 起算`
        : '';
    const line2Right = !isLedger && hasOfficial && resetAbs ? `下次 ${resetAbs}` : '';
    const line2 =
      line2Left || line2Right
        ? {
            leftText: line2Left,
            hasResetIcon: Boolean(line2Left),
            rightText: line2Right,
          }
        : null;

    return { tags, line1, line2, tooltip };
  }

  function updatePoolMetaElement(metaEl, poolData, tagsEl = null, nowMs = Date.now()) {
    if (!metaEl) return;
    const model = buildPoolMetaModel(poolData, nowMs);
    if (tagsEl) {
      if ('innerHTML' in tagsEl) {
        tagsEl.innerHTML = model.tags
          .map((t) => {
            const cls = t.isWarn ? 'pool-micro-pill is-warn' : t.isCal ? 'pool-micro-pill is-cal' : 'pool-micro-pill';
            return `<span class="${cls}" title="${escapeHTML(t.title || '')}">${escapeHTML(t.label)}${t.hasInfoIcon ? POOL_ICON_INFO : ''}</span>`;
          })
          .join('');
      } else {
        tagsEl.textContent = model.tags.map((t) => t.label).join(' ');
      }
    }
    metaEl.title = model.tooltip;
    if (!('innerHTML' in metaEl)) {
      metaEl.textContent = model.tooltip;
      return;
    }
    const l1 = model.line1;
    const left1HTML = l1.isLedgerText
      ? `<span class="pool-meta-cap">${escapeHTML(l1.ledgerLabel)}</span>${l1.spentText ? `<span class="pool-meta-spent">${escapeHTML(l1.spentText)}</span>` : ''}${l1.refPillText ? `<span class="pool-meta-ref-pill" title="${escapeHTML(l1.refPillTitle)}">${escapeHTML(l1.refPillText)}</span>` : ''}`
      : `<span class="pool-meta-spent">${escapeHTML(l1.spentText)}</span><span class="pool-meta-sep">/</span><span class="pool-meta-cap">${escapeHTML(l1.capText)}</span>${l1.refPillText ? `<span class="pool-meta-ref-pill" title="${escapeHTML(l1.refPillTitle)}">${escapeHTML(l1.refPillText)}</span>` : ''}`;
    const right1TextHTML = l1.resetIso
      ? `<span data-reset-iso="${escapeHTML(l1.resetIso)}">${escapeHTML(l1.rightText)}</span>`
      : `<span>${escapeHTML(l1.rightText)}</span>`;
    const line1HTML = `<div class="pool-meta-line"><span class="pool-meta-left">${left1HTML}</span><span class="pool-meta-right">${l1.hasClockIcon ? POOL_ICON_CLOCK : ''}${right1TextHTML}</span></div>`;

    let line2HTML = '';
    if (model.line2) {
      const l2 = model.line2;
      const left2HTML = l2.leftText
        ? `<span class="pool-meta-left">${l2.hasResetIcon ? POOL_ICON_RESET : ''}<span>${escapeHTML(l2.leftText)}</span></span>`
        : '';
      const right2HTML = l2.rightText
        ? `<span class="pool-meta-right${l2.leftText ? '' : ' is-solo'}">${escapeHTML(l2.rightText)}</span>`
        : '';
      line2HTML = `<div class="pool-meta-line pool-meta-line2">${left2HTML}${right2HTML}</div>`;
    }
    metaEl.innerHTML = `${line1HTML}${line2HTML}`;
  }

  /** 仅预警冒泡：保留 warn / critical 规则，隐藏全部 ok 规则。 */
  function filterAlertRules(rawRules) {
    const list = Array.isArray(rawRules) ? rawRules : [];
    return list.filter((r) => r && (r.status === 'warn' || r.status === 'critical'));
  }

  /** 默认护栏规则名精简别名（自定义名称原样保留）。 */
  const RULE_SHORT_NAMES = new Map([
    ['Claude/GPT 自然日限', '日限'],
    ['Claude/GPT 15分钟突增保护', '15m突增'],
  ]);

  function shortRuleName(name) {
    const raw = String(name || '');
    return RULE_SHORT_NAMES.get(raw) ?? raw;
  }

  /** 判断点击目标是否落在卡片内嵌交互元素（按钮/链接/输入等），此类点击不得触发展开。 */
  function isInteractiveTarget(target) {
    if (!target || typeof target.closest !== 'function') return false;
    return Boolean(target.closest('button, a, input, select, textarea, label'));
  }

  function syncDisplayModeButtons(mode = state.displayMode) {
    const norm = normalizeDisplayMode(mode);
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    document.querySelectorAll('#display-mode-toggle button[data-display-mode]').forEach((btn) => {
      const active = btn.dataset.displayMode === norm;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  }

  function base64UrlToUtf8(encoded) {
    const raw = String(encoded || '').trim();
    if (!raw || raw.length > 4096) return '';
    const std = raw.replace(/-/g, '+').replace(/_/g, '/');
    const padded = std + '='.repeat((4 - (std.length % 4)) % 4);
    try {
      if (typeof atob === 'function' && typeof TextDecoder === 'function') {
        const binary = atob(padded);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
          bytes[i] = binary.charCodeAt(i);
        }
        return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      }
      if (typeof Buffer !== 'undefined') {
        return Buffer.from(padded, 'base64').toString('utf8');
      }
    } catch {
      return '';
    }
    return '';
  }

  function isSafeCssValue(val) {
    if (typeof val !== 'string') return false;
    const trimmed = val.trim();
    if (!trimmed || trimmed.length > 128) return false;
    return !/[;{}<>]|url\(|expression\(/i.test(trimmed);
  }

  /**
   * 解析桥接页透传的 ?theme=dark|light&lang=...&tokens=<base64json> 参数。
   */
  function parseHostThemeParams(searchStr) {
    const params = new URLSearchParams(typeof searchStr === 'string' ? searchStr : '');
    const rawTheme = String(params.get('theme') || '').trim().toLowerCase();
    const theme = rawTheme === 'dark' || rawTheme === 'light' ? rawTheme : '';
    const lang = String(params.get('lang') || '').trim().slice(0, 32);

    const tokens = {};
    const rawTokens = params.get('tokens');
    if (rawTokens) {
      const jsonText = base64UrlToUtf8(rawTokens);
      if (jsonText) {
        try {
          const parsed = JSON.parse(jsonText);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            for (const [k, v] of Object.entries(parsed)) {
              const key = String(k || '').trim();
              if (!/^[a-zA-Z0-9_-]{1,64}$/.test(key)) continue;
              if (!isSafeCssValue(v)) continue;
              tokens[key] = v.trim();
            }
          }
        } catch {
          // 忽略格式损坏的 tokens
        }
      }
    }

    return { theme, lang, tokens };
  }

  function parseRgbColor(value) {
    const raw = String(value || '').trim();
    const hex3 = /^#([0-9a-f]{3})$/i.exec(raw);
    if (hex3) {
      const h = hex3[1];
      return {
        r: parseInt(h[0] + h[0], 16),
        g: parseInt(h[1] + h[1], 16),
        b: parseInt(h[2] + h[2], 16),
      };
    }
    const hex6 = /^#([0-9a-f]{6})$/i.exec(raw);
    if (hex6) {
      const h = hex6[1];
      return {
        r: parseInt(h.slice(0, 2), 16),
        g: parseInt(h.slice(2, 4), 16),
        b: parseInt(h.slice(4, 6), 16),
      };
    }
    const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(raw);
    if (rgb) {
      const r = Number(rgb[1]);
      const g = Number(rgb[2]);
      const b = Number(rgb[3]);
      const a = rgb[4] === undefined ? 1 : Number(rgb[4]);
      if (r <= 255 && g <= 255 && b <= 255 && a >= 0.9) {
        return { r, g, b };
      }
    }
    return null;
  }

  function relativeLuminance(rgb) {
    const toLin = (c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * toLin(rgb.r) + 0.7152 * toLin(rgb.g) + 0.0722 * toLin(rgb.b);
  }

  function contrastRatio(rgbA, rgbB) {
    const l1 = relativeLuminance(rgbA);
    const l2 = relativeLuminance(rgbB);
    const hi = Math.max(l1, l2);
    const lo = Math.min(l1, l2);
    return (hi + 0.05) / (lo + 0.05);
  }

  function rgbToHex(rgb) {
    const clamp = (n) => Math.max(0, Math.min(255, Math.round(n)));
    return '#' + [rgb.r, rgb.g, rgb.b].map((n) => clamp(n).toString(16).padStart(2, '0')).join('');
  }

  function mixRgb(rgb, target, amount) {
    return {
      r: rgb.r + (target.r - rgb.r) * amount,
      g: rgb.g + (target.g - rgb.g) * amount,
      b: rgb.b + (target.b - rgb.b) * amount,
    };
  }

  function resolveHostButtonColors(primaryVal, surfaceVal, themeHint) {
    const bg = parseRgbColor(primaryVal);
    if (!bg) return null;
    const defaultSurface = themeHint === 'light' ? { r: 255, g: 255, b: 255 } : { r: 18, g: 20, b: 23 };
    const surface = parseRgbColor(surfaceVal) || defaultSurface;
    if (contrastRatio(bg, surface) < 1.8) return null;

    const white = { r: 255, g: 255, b: 255 };
    const ink = { r: 11, g: 12, b: 14 };
    const cWhite = contrastRatio(bg, white);
    const cInk = contrastRatio(bg, ink);
    const useLightFg = cWhite >= cInk;
    const bestContrast = useLightFg ? cWhite : cInk;
    if (bestContrast < 4.5) return null;

    const fgRgb = useLightFg ? white : ink;
    const hoverBase = useLightFg ? mixRgb(bg, ink, 0.14) : mixRgb(bg, white, 0.14);
    const hoverRgb = contrastRatio(hoverBase, fgRgb) >= 4.5 ? hoverBase : bg;
    return {
      bg: rgbToHex(bg),
      fg: useLightFg ? '#FFFFFF' : '#0B0C0E',
      hover: rgbToHex(hoverRgb),
    };
  }

  function applyHostTheme(searchStr, doc = typeof document !== 'undefined' ? document : null) {
    const parsed = parseHostThemeParams(searchStr);
    if (!doc || !doc.documentElement) return parsed;

    const root = doc.documentElement;
    if (parsed.theme) {
      root.dataset.theme = parsed.theme;
      if (root.style) {
        root.style.colorScheme = parsed.theme;
      }
    }
    if (parsed.lang) {
      root.lang = parsed.lang;
    }

    if (root.style && typeof root.style.setProperty === 'function') {
      let hostPrimaryVal = '';
      let hostSurfaceVal = '';
      for (const [key, val] of Object.entries(parsed.tokens)) {
        if (key.startsWith('--')) {
          root.style.setProperty(key, val);
          const stripped = key.replace(/^--(?:magpie-)?/, '');
          const mapped = TOKEN_CSS_VAR_MAP[stripped];
          if (mapped) {
            root.style.setProperty(mapped, val);
            if (mapped === '--primary') hostPrimaryVal = val;
            if (mapped === '--surface') hostSurfaceVal = val;
          }
        } else {
          root.style.setProperty(`--magpie-${key}`, val);
          const mapped = TOKEN_CSS_VAR_MAP[key];
          if (mapped) {
            root.style.setProperty(mapped, val);
            if (mapped === '--primary') hostPrimaryVal = val;
            if (mapped === '--surface') hostSurfaceVal = val;
          }
        }
      }
      if (hostPrimaryVal) {
        const pair = resolveHostButtonColors(hostPrimaryVal, hostSurfaceVal, parsed.theme);
        if (pair) {
          root.style.setProperty('--btn-primary-bg', pair.bg);
          root.style.setProperty('--btn-primary-fg', pair.fg);
          root.style.setProperty('--btn-primary-hover', pair.hover);
        }
      }
    }

    return parsed;
  }

  function readAuthToken(doc = typeof document !== 'undefined' ? document : null) {
    if (!doc || typeof doc.querySelector !== 'function') return '';
    const meta = doc.querySelector(`meta[name="${TOKEN_META_NAME}"]`);
    const content = String(meta?.getAttribute?.('content') || '').trim();
    if (!content || content === '__AGY_SCOUT_TOKEN__') return '';
    return content;
  }

  /**
   * 构造同源相对 API 路径，同时兼容根路径 /、/dashboard 与 Magpie 反向代理前缀 /_magpie/service/agy-scout/。
   */
  function buildSameOriginApiUrl(pathname) {
    const clean = String(pathname || '').replace(/^\/+/, '');
    return `./${clean}`;
  }

  /**
   * 判断错误是否为本地随机访问令牌失效/缺失（例如 Magpie 插件宿主重启后旧页面持有过期令牌）。
   */
  function isInvalidTokenError(err) {
    if (!err || err.status !== 403) return false;
    if (err.code === 'invalid_token') return true;
    return /令牌/.test(String(err.message || ''));
  }

  /**
   * 为本地令牌失效自动刷新构造带防死循环时间戳参数 `_r` 的新 URL：
   * - 不依赖浏览器持久化存储，完全兼容严格沙盒 iframe（不透明 null origin）
   * - 若当前 URL 已携带 `_r` 且距今小于 cooldownMs（默认 10 秒），返回 null 停止自动刷新
   */
  function buildTokenReloadUrl(currentHref, nowMs = Date.now(), cooldownMs = TOKEN_RELOAD_COOLDOWN_MS) {
    if (typeof currentHref !== 'string' || !currentHref) return null;
    let parsed;
    try {
      parsed = new URL(currentHref);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

    const prevRaw = parsed.searchParams.get(TOKEN_RELOAD_PARAM);
    if (prevRaw !== null && /^\d+$/.test(prevRaw)) {
      const prevTs = Number(prevRaw);
      if (Number.isFinite(prevTs) && prevTs > 0 && nowMs >= prevTs && nowMs - prevTs < cooldownMs) {
        return null;
      }
    }

    parsed.searchParams.set(TOKEN_RELOAD_PARAM, String(Math.floor(nowMs)));
    return parsed.toString();
  }

  /**
   * 检测到本地令牌 403 失效时尝试静默重载页面获取新令牌（10 秒内最多自动刷新一次）。
   * 返回 true 表示已触发页面刷新；返回 false 表示在冷却窗口内或非令牌错误，需向用户展示提示。
   */
  function maybeAutoReloadOnInvalidToken(err, locationObj = typeof window !== 'undefined' ? window.location : null, nowMs = Date.now()) {
    if (!isInvalidTokenError(err)) return false;
    if (state.reloadingForToken) {
      err.tokenReloadTriggered = true;
      return true;
    }
    const href = locationObj?.href;
    const nextUrl = buildTokenReloadUrl(href, nowMs, TOKEN_RELOAD_COOLDOWN_MS);
    if (!nextUrl || typeof locationObj?.replace !== 'function') {
      err.tokenReloadExhausted = true;
      return false;
    }
    state.reloadingForToken = true;
    err.tokenReloadTriggered = true;
    if (state.refreshTimer) {
      clearInterval(state.refreshTimer);
      state.refreshTimer = null;
    }
    try {
      locationObj.replace(nextUrl);
      return true;
    } catch {
      state.reloadingForToken = false;
      err.tokenReloadTriggered = false;
      err.tokenReloadExhausted = true;
      return false;
    }
  }

  async function fetchJsonWithTimeout(url, options = {}, timeoutMs = STATUS_TIMEOUT_MS, fetchFn = globalThis.fetch) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const externalSignal = options.signal || null;
    let timedOut = false;
    const onExternalAbort = () => {
      if (controller && !controller.signal.aborted) {
        controller.abort(externalSignal?.reason);
      }
    };
    if (controller && externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    const timer = controller && !controller.signal.aborted
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;
    const token = readAuthToken();
    try {
      const headers = {
        Accept: 'application/json',
        ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { [TOKEN_HEADER_NAME]: token } : {}),
        ...(options.headers || {}),
      };
      const resp = await fetchFn(url, {
        cache: 'no-store',
        credentials: 'same-origin',
        ...options,
        signal: controller ? controller.signal : externalSignal,
        headers,
      });
      let data = {};
      try {
        data = await resp.json();
      } catch (parseErr) {
        if (timedOut || externalSignal?.aborted || controller?.signal?.aborted || (parseErr && parseErr.name === 'AbortError')) {
          throw parseErr;
        }
        data = {};
      }
      if (!resp.ok) {
        const err = new Error(data?.error || `请求失败 (${resp.status})`);
        err.status = resp.status;
        if (typeof data?.code === 'string' && data.code) {
          err.code = data.code;
        }
        throw err;
      }
      return data;
    } catch (err) {
      if (timedOut) {
        const timeoutErr = new Error('连接本地插件服务超时，请稍后重试');
        timeoutErr.isNetworkError = true;
        throw timeoutErr;
      }
      if ((err && err.name === 'AbortError') || externalSignal?.aborted) {
        const abortErr = new Error('请求已取消');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      if (!err?.status) {
        err.isNetworkError = true;
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      if (externalSignal && controller) {
        try {
          externalSignal.removeEventListener('abort', onExternalAbort);
        } catch (_) {}
      }
    }
  }

  async function apiFetch(pathname, options = {}, timeoutMs = STATUS_TIMEOUT_MS) {
    const url = buildSameOriginApiUrl(pathname);
    try {
      return await fetchJsonWithTimeout(url, options, timeoutMs);
    } catch (err) {
      maybeAutoReloadOnInvalidToken(err);
      throw err;
    }
  }

  function byId(id) {
    return document.getElementById(id);
  }

  function escapeHTML(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /** 严格把不可信计数强制为有限非负整数，防止标记字符串混入模板。 */
  function safeCount(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
  }

  /** 严格把不可信数值强制为有限数字，非数字回落 0。 */
  function safeNum(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  function fmtUSD(v) {
    const n = Number(v || 0);
    if (n > 0 && n < 0.01) return `$${n.toFixed(4)}`;
    return `$${n.toFixed(2)}`;
  }

  function fmtTokens(n) {
    const v = Number(n || 0);
    if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`;
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
    if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
    return String(v);
  }

  function fmtPct(v) {
    return `${Number(v || 0).toFixed(1)}%`;
  }

  function fmtRelativeTime(iso) {
    if (!iso) return '尚未同步';
    const t = Date.parse(iso);
    if (Number.isNaN(t)) return iso;
    const diffSec = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (diffSec < 60) return '刚刚';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
    return `${Math.floor(diffSec / 86400)} 天前`;
  }

  function fmtResetShort(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function fmtResetCountdown(iso, nowMs = Date.now()) {
    if (!iso || !String(iso).trim()) return '';
    const targetMs = Date.parse(iso);
    if (Number.isNaN(targetMs)) return '';
    const diffMs = targetMs - nowMs;
    if (diffMs <= 0) return '即将重置';
    if (diffMs < 60_000) return '不足1分钟后重置';
    const totalMins = Math.floor(diffMs / 60_000);
    const days = Math.floor(totalMins / 1440);
    const hours = Math.floor((totalMins % 1440) / 60);
    const mins = totalMins % 60;
    let body = '';
    if (days >= 1) {
      body = hours > 0 ? `${days}天 ${hours}小时` : `${days}天`;
    } else if (hours >= 1) {
      body = mins > 0 ? `${hours}小时 ${mins}分钟` : `${hours}小时`;
    } else {
      body = `${mins}分钟`;
    }
    return `${body}后重置`;
  }

  function sourceLabel(src) {
    switch (src) {
      case 'desktop_app_storage': return '桌面端';
      case 'orca_log': return 'Orca 日志';
      case 'cli_log': return 'CLI 日志';
      case 'extra_log': return '自定义日志';
      default: return '未识别';
    }
  }

  function showToast(msg, isError = false) {
    const box = byId('toast-container');
    if (!box) return;
    const el = document.createElement('div');
    el.className = `toast${isError ? ' toast-error' : ''}`;
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => el.remove(), 3200);
  }

  /**
   * 切换顶部主 Tab（配额看板 / 连接配置），纯内存状态管理，不依赖浏览器持久化存储以兼容严格沙盒 iframe。
   */
  function setActiveTab(tab, opts = {}) {
    const target = normalizeTab(tab);
    state.activeTab = target;
    if (opts.byUser) {
      state.userSwitchedTab = true;
      state.hasInitializedTab = true;
    }

    const dashTab = byId('tab-dashboard');
    const cfgTab = byId('tab-config');
    const dashPanel = byId('panel-dashboard');
    const cfgPanel = byId('panel-config');

    const isDash = target === TAB_DASHBOARD;
    if (dashTab) {
      dashTab.classList.toggle('active', isDash);
      dashTab.setAttribute('aria-selected', isDash ? 'true' : 'false');
    }
    if (cfgTab) {
      cfgTab.classList.toggle('active', !isDash);
      cfgTab.setAttribute('aria-selected', !isDash ? 'true' : 'false');
    }
    if (dashPanel) {
      dashPanel.classList.toggle('hidden', !isDash);
    }
    if (cfgPanel) {
      cfgPanel.classList.toggle('hidden', isDash);
    }

    if (!isDash && state.configured) {
      void refreshMemberDevices();
    }
    if (!isDash && opts.focusInput) {
      const serverInput = byId('input-server-url');
      const codeInput = byId('input-carpool-code');
      const targetInput = serverInput && !serverInput.value.trim() ? serverInput : codeInput || serverInput;
      if (targetInput && typeof targetInput.focus === 'function') {
        targetInput.focus();
      }
    }
  }

  function renderConnectionFailure(errMsg) {
    const rawOrigin = typeof window !== 'undefined' ? window.location?.origin : '';
    const origin =
      rawOrigin && rawOrigin !== 'null'
        ? rawOrigin
        : typeof window !== 'undefined' && window.location?.host
          ? `${window.location.protocol}//${window.location.host}`
          : 'http://127.0.0.1:3498';
    const banner = byId('alert-banner');
    if (banner) {
      banner.className = 'banner banner-danger';
      banner.textContent = `无法连接本地插件服务（${origin}）：${errMsg}。请确认 Magpie 中 AGY Scout 插件已启用后点击右上角「立即同步」重试。`;
      banner.classList.remove('hidden');
    }
    const detectedEmailEl = byId('detected-email');
    const detectedSourceEl = byId('detected-source');
    if (detectedEmailEl && !state.lastStatusOk) {
      detectedEmailEl.textContent = '本地服务未连接';
    }
    if (detectedSourceEl && !state.lastStatusOk) {
      detectedSourceEl.textContent = '离线';
      detectedSourceEl.className = 'badge badge-danger';
    }
    const metaEl = byId('dashboard-meta');
    if (metaEl && !state.lastStatusOk) {
      metaEl.textContent = '等待本地插件服务就绪...';
    }
    const loadingTitle = byId('dashboard-loading-title');
    const loadingDesc = byId('dashboard-loading-desc');
    if (loadingTitle && !state.lastStatusOk) {
      loadingTitle.textContent = '本地插件服务暂未就绪';
    }
    if (loadingDesc && !state.lastStatusOk) {
      loadingDesc.textContent = '请确认 Magpie 中 AGY Scout 插件已启用后点击右上角「立即同步」重试。';
    }
  }

  function renderStatus(status) {
    state.lastStatusOk = true;
    state.lastStatus = status;
    const cfg = status.config || {};
    const auth = status.auth || {};
    const rt = status.runtime || {};
    const acct = status.accountStatus || {};
    const stats = status.syncStats || {};

    const nextIdentityKey = status.configured
      ? `${String(cfg.serverUrl || '').trim()}|${String(cfg.email || '').trim().toLowerCase()}|${String(auth.tokenPrefix || '').trim()}`
      : '';
    if (nextIdentityKey !== state.lastMemberIdentityKey) {
      state.lastMemberIdentityKey = nextIdentityKey;
      cancelPendingDeviceOps();
      clearMemberDevicesUI();
      cancelPendingTelegramOps();
      clearTelegramBindBox();
    }

    state.configured = Boolean(status.configured);
    state.paused = Boolean(cfg.paused);
    state.hasCarpoolCode = Boolean(cfg.hasCarpoolCode);

    // 首次拉取状态时按配置状态决定默认激活 Tab：已配置→配额看板，未配置→连接配置
    if (!state.hasInitializedTab && !state.userSwitchedTab) {
      state.hasInitializedTab = true;
      setActiveTab(resolveInitialTab(state.configured), { byUser: false });
    }

    // 插件版本徽章
    const verBadge = byId('plugin-version-badge');
    if (verBadge) {
      const rawVer = String(status?.version ?? '').trim();
      if (rawVer) {
        verBadge.textContent = `v${rawVer.replace(/^v/i, '')}`;
        verBadge.classList.remove('hidden');
      } else {
        verBadge.textContent = '';
        verBadge.classList.add('hidden');
      }
    }

    // 顶部车队徽章
    const carpoolPill = byId('carpool-pill');
    if (auth.carpoolName) {
      carpoolPill.textContent = auth.carpoolName;
      carpoolPill.className = 'badge badge-gemini';
    } else if (status.configured) {
      carpoolPill.textContent = '待连接车队';
      carpoolPill.className = 'badge badge-warn';
    } else {
      carpoolPill.textContent = '未上车';
      carpoolPill.className = 'badge badge-neutral';
    }

    // 账号匹配与上报状态徽章（绿色匹配 / 橙色跳过或暂停 / 灰色未配置）
    const badge = byId('account-status-badge');
    if (cfg.paused) {
      badge.className = 'badge badge-warn';
      badge.innerHTML = '<span class="dot dot-warn"></span><span>已暂停上报</span>';
    } else if (!status.configured) {
      badge.className = 'badge badge-neutral';
      badge.innerHTML = '<span class="dot dot-neutral"></span><span>未配置</span>';
    } else if (acct.matchStatus === 'matched') {
      badge.className = 'badge badge-ok';
      badge.innerHTML = '<span class="dot dot-ok"></span><span>已匹配 · 上报中</span>';
    } else {
      badge.className = 'badge badge-warn';
      badge.innerHTML = '<span class="dot dot-warn"></span><span>其他账号 · 已跳过</span>';
    }

    // 顶栏紧凑已同步笔数徽章
    const syncedCount = Number(stats.synced_usage ?? 0);
    const pendingCount = Number(stats.pending_usage ?? 0);
    const topbarSyncedCount = byId('topbar-synced-count');
    const topbarSyncedPill = byId('topbar-synced-pill');
    if (topbarSyncedCount) {
      topbarSyncedCount.textContent = String(syncedCount);
    }
    if (topbarSyncedPill) {
      topbarSyncedPill.title = `已计入 ${stats.included_usage ?? 0} 笔 · 已同步 ${syncedCount} 笔 · 待同步 ${pendingCount} 笔 · 已跳过他号 ${stats.account_filtered_usage ?? 0} 笔`;
    }

    // 连接配置 Tab 状态提醒圆点（未配置或存在账号不匹配/同步异常时亮起）
    const cfgDot = byId('tab-config-dot');
    if (cfgDot) {
      const needAttention = !status.configured || Boolean(rt.lastSyncError) || acct.matchStatus === 'mismatched';
      cfgDot.classList.toggle('hidden', !needAttention);
    }

    // 暂停按钮
    const pauseDot = byId('pause-dot');
    const pauseLabel = byId('pause-label');
    if (cfg.paused) {
      pauseDot.className = 'dot dot-warn';
      pauseLabel.textContent = '恢复上报';
    } else {
      pauseDot.className = 'dot dot-ok';
      pauseLabel.textContent = '暂停上报';
    }

    // 打开完整网页看板按钮（经本地后端 POST /api/open-dashboard 调起系统默认浏览器，绕开沙盒弹窗拦截）
    state.serverUrl = String(cfg.serverUrl || '').trim();
    const fullBtn = byId('link-full-dashboard');
    if (fullBtn) {
      if (state.serverUrl) {
        fullBtn.dataset.url = state.serverUrl;
        fullBtn.title = `在默认浏览器打开 ${state.serverUrl}`;
        fullBtn.classList.remove('hidden');
      } else {
        delete fullBtn.dataset.url;
        fullBtn.removeAttribute('title');
        fullBtn.classList.add('hidden');
      }
    }

    // 告警横幅
    const banner = byId('alert-banner');
    if (rt.lastSyncError) {
      banner.className = 'banner banner-danger';
      banner.textContent = `远端同步异常：${rt.lastSyncError}（本地扫描数据已安全缓存，恢复后自动补传）`;
      banner.classList.remove('hidden');
    } else if (cfg.paused) {
      banner.className = 'banner banner-warn';
      banner.textContent = '当前处于暂停上报模式（个人号模式）：本机不再向拼车账本上传任何用量数据。';
      banner.classList.remove('hidden');
    } else if (status.configured && acct.matchStatus === 'mismatched') {
      banner.className = 'banner banner-warn';
      banner.textContent = `当前本机识别到的 AGY 账号与绑定邮箱（${cfg.email}）不一致，非本人拼车调用将自动跳过、绝不上传。`;
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }

    // 本机识别到的 AGY 邮箱
    const detectedEmailEl = byId('detected-email');
    const detectedSourceEl = byId('detected-source');
    detectedEmailEl.textContent = acct.detectedMask || acct.detectedEmail || '尚未检测到登录记录';
    detectedSourceEl.textContent = sourceLabel(acct.detectedSource);
    detectedSourceEl.className = acct.detectedEmail ? 'badge badge-ok' : 'badge badge-neutral';

    // 表单回填（仅首次或保存后刷新时回填，避免打断用户输入）
    if (!state.formHydrated) {
      byId('input-server-url').value = cfg.serverUrl || '';
      byId('input-email').value = cfg.email || '';
      const codeInput = byId('input-carpool-code');
      codeInput.value = '';
      codeInput.placeholder = cfg.hasCarpoolCode
        ? `已保存 (${cfg.carpoolCodeMasked})，留空沿用`
        : 'AGYS-XXXX-XXXX-XXXX';
      const officialCheckbox = byId('input-sync-official-quota');
      if (officialCheckbox) {
        officialCheckbox.checked = Boolean(cfg.syncOfficialQuota);
      }
      state.formHydrated = true;
    }

    byId('code-saved-hint').classList.toggle('hidden', !cfg.hasCarpoolCode);
    byId('btn-disconnect').classList.toggle('hidden', !auth.hasToken && !cfg.hasCarpoolCode);

    // 同步计数
    byId('stat-included').textContent = String(stats.included_usage ?? 0);
    byId('stat-synced').textContent = String(syncedCount);
    byId('stat-pending').textContent = String(pendingCount);
    byId('stat-filtered').textContent = String(stats.account_filtered_usage ?? 0);

    // 扫描与同步时间元信息
    const metaParts = [];
    if (rt.lastScanAt) metaParts.push(`扫描：${fmtRelativeTime(rt.lastScanAt)}`);
    if (rt.lastSyncAt) metaParts.push(`同步：${fmtRelativeTime(rt.lastSyncAt)}`);
    if (auth.tokenPrefix) metaParts.push(`凭据：${auth.tokenPrefix}`);
    const syncMetaSummary = metaParts.join(' · ') || '等待首次扫描';
    byId('sync-meta-text').textContent = syncMetaSummary;

    const topbarSyncMeta = byId('topbar-sync-meta');
    if (topbarSyncMeta) {
      const shortParts = [];
      if (rt.lastSyncAt) shortParts.push(`同步：${fmtRelativeTime(rt.lastSyncAt)}`);
      else if (rt.lastScanAt) shortParts.push(`扫描：${fmtRelativeTime(rt.lastScanAt)}`);
      if (pendingCount > 0) shortParts.push(`待同步 ${pendingCount} 笔`);
      topbarSyncMeta.textContent = shortParts.join(' · ') || '只读增量扫描 · 按个人邮箱过滤';
    }

    // 3 个只读目录状态
    const sources = Array.isArray(status.sources) ? status.sources : [];
    byId('sources-list').innerHTML = sources
      .map(
        (s) => `
      <div class="source-item">
        <div class="source-head">
          <span class="source-name">${escapeHTML(s.label)}</span>
          <span class="badge ${s.exists ? 'badge-ok' : 'badge-neutral'} num">
            ${s.exists ? `${s.file_count} 个会话` : '未发现'}
          </span>
        </div>
        <div class="source-path" title="${escapeHTML(s.path)}">${escapeHTML(s.path)}</div>
      </div>
    `,
      )
      .join('');

    // 未上车时的本机预览条
    const local = status.localSummary || {};
    byId('empty-local-strip').innerHTML = `
    <span class="mini-chip">本机窗口估算 <strong class="num">${fmtUSD(local.total_cost_usd)}</strong></span>
    <span class="mini-chip">本机调用 <strong class="num">${local.event_count ?? 0} 次</strong></span>
    <span class="mini-chip">已发现目录 <strong class="num">${sources.filter((x) => x.exists).length}/${sources.length}</strong></span>
  `;

    // 若未配置，立刻切换掉加载占位，避免出现残留加载态
    if (!status.configured) {
      byId('dashboard-loading')?.classList.add('hidden');
      byId('empty-state')?.classList.remove('hidden');
      byId('dashboard-content')?.classList.add('hidden');
      byId('dashboard-meta').textContent = '完成连接配置后自动拉取全队进度';
    }
  }

  function renderHeartbeatBadge(status, lastAt) {
    if (status === 'online') {
      return '<span class="badge badge-ok"><span class="dot dot-ok"></span>在线</span>';
    }
    if (status === 'recent') {
      return `<span class="badge badge-neutral"><span class="dot dot-ok"></span>${escapeHTML(fmtRelativeTime(lastAt))}</span>`;
    }
    if (status === 'offline_warn') {
      return '<span class="badge badge-warn"><span class="dot dot-warn"></span>离线超 1h</span>';
    }
    return '<span class="badge badge-neutral"><span class="dot dot-neutral"></span>未上报</span>';
  }

  function renderQuotaStatusBadge(status, pct) {
    const p = Number(pct || 0);
    if (status === 'over' || p >= 95) return `<span class="badge badge-danger num">接近/超额 ${fmtPct(p)}</span>`;
    if (status === 'warn' || p >= 75) return `<span class="badge badge-warn num">偏高警戒 ${fmtPct(p)}</span>`;
    return `<span class="badge badge-ok num">健康 ${fmtPct(p)}</span>`;
  }

  /** 解析成员真实可用额度（优先采用实测计算满池均摊，兼容未校准与旧版响应）。 */
  function resolveMemberQuota(m) {
    const hasEff = typeof m?.effective_cap_usd === 'number' && Number.isFinite(m.effective_cap_usd) && m.effective_cap_usd > 0;
    const fallbackCap = Number(m?.quota_cap_usd || 0);
    const effectiveCapUsd = hasEff ? m.effective_cap_usd : fallbackCap;
    const referenceCapUsd =
      typeof m?.reference_cap_usd === 'number' && Number.isFinite(m.reference_cap_usd) && m.reference_cap_usd > 0
        ? m.reference_cap_usd
        : fallbackCap;
    const isCalibrated = m?.effective_cap_source === 'calibrated' && hasEff;
    const isEstimated = m?.effective_cap_source === 'estimated' && hasEff;
    const isMixed = m?.effective_cap_source === 'mixed' && hasEff;
    const hasDynamicCap = isCalibrated || isEstimated || isMixed;
    const capTag = isCalibrated ? '实测' : isEstimated ? '推算' : isMixed ? '混合' : '参考';
    const costUsd = Number(m?.cost_usd || 0);
    const effectiveUsedPct =
      typeof m?.effective_used_pct === 'number' && Number.isFinite(m.effective_used_pct)
        ? m.effective_used_pct
        : effectiveCapUsd > 0
          ? (costUsd / effectiveCapUsd) * 100
          : Number(m?.quota_usage_pct || 0);
    const isOver = effectiveUsedPct >= 100;
    const overPct = Math.max(0, effectiveUsedPct - 100);
    const remainingPct = isOver ? 0 : Math.min(100, Math.max(0, 100 - effectiveUsedPct));
    const remainingUsd = Math.max(0, effectiveCapUsd - costUsd);
    const status = effectiveUsedPct >= 95 || m?.quota_status === 'over'
      ? 'over'
      : effectiveUsedPct >= 75 || m?.quota_status === 'warn'
        ? 'warn'
        : 'ok';
    return {
      effectiveCapUsd,
      referenceCapUsd,
      effectiveUsedPct,
      remainingPct,
      remainingUsd,
      isOver,
      overPct,
      isCalibrated,
      isEstimated,
      hasDynamicCap,
      capTag,
      status,
    };
  }

  /** 按「剩余 / 已用」模式解析共享池进度条宽度、颜色与主标文案。 */
  function resolvePoolDisplayMetrics(poolData, displayMode = DISPLAY_MODE_REMAINING, defaultFillCls = 'fill-gemini') {
    const p = poolData || {};
    const mode = normalizeDisplayMode(displayMode);
    const isRemaining = mode === DISPLAY_MODE_REMAINING;
    const hasOfficial = Boolean(p.official_available && p.official_remaining_pct !== undefined);
    const usedPct = hasOfficial
      ? Number(p.official_used_pct ?? Math.max(0, 100 - Number(p.official_remaining_pct ?? 100)))
      : Number(p.usage_pct_of_cap || 0);
    const remPct = hasOfficial
      ? Number(p.official_remaining_pct ?? 100)
      : Math.min(100, Math.max(0, 100 - usedPct));
    const barWidthPct = isRemaining
      ? Math.min(100, Math.max(0, remPct))
      : Math.min(100, Math.max(0, usedPct));
    const isDanger = isRemaining ? remPct < 5 : usedPct >= 95;
    const isWarn = !isDanger && (isRemaining ? remPct <= 25 : usedPct >= 75);
    const fillCls = isDanger ? 'fill-danger' : isWarn ? 'fill-warn' : defaultFillCls;
    const valueText = isRemaining
      ? hasOfficial
        ? `剩余 ${fmtPct(remPct)} · 已用 ${fmtPct(usedPct)}`
        : `剩余 ${fmtPct(remPct)} · 已报 ${fmtUSD(p.cost_usd)}`
      : hasOfficial
        ? `已用 ${fmtPct(usedPct)} · 剩余 ${fmtPct(remPct)}`
        : `已用 ${fmtPct(usedPct)} · 已报 ${fmtUSD(p.cost_usd)}`;
    return {
      mode,
      isRemaining,
      hasOfficial,
      usedPct,
      remPct,
      barWidthPct,
      fillCls,
      valueText,
    };
  }

  /** 按「剩余 / 已用」模式解析成员个人配额条的宽度、色阶与文案（占全队消耗比例不受影响）。 */
  function resolveMemberDisplayMetrics(m, displayMode = DISPLAY_MODE_REMAINING) {
    const mode = normalizeDisplayMode(displayMode);
    const isRemaining = mode === DISPLAY_MODE_REMAINING;
    const q = resolveMemberQuota(m);
    const fillCls = q.status === 'over' ? 'fill-danger' : q.status === 'warn' ? 'fill-warn' : 'fill-ok';
    const barWidthPct = isRemaining
      ? q.isOver
        ? 0
        : q.remainingPct
      : Math.min(100, Math.max(0, q.effectiveUsedPct));
    const label = isRemaining
      ? `个人${q.capTag}剩余额度`
      : `个人${q.capTag}额度进度`;
    let badgeHTML = '';
    if (isRemaining) {
      if (q.isOver) {
        badgeHTML = `<span class="badge badge-danger num">已超额 +${fmtPct(q.overPct)}</span>`;
      } else if (q.status === 'over') {
        badgeHTML = `<span class="badge badge-danger num">告急 · 剩 ${fmtPct(q.remainingPct)}</span>`;
      } else if (q.status === 'warn') {
        badgeHTML = `<span class="badge badge-warn num">偏低 · 剩 ${fmtPct(q.remainingPct)}</span>`;
      } else {
        badgeHTML = `<span class="badge badge-ok num">剩 ${fmtPct(q.remainingPct)} · ${fmtUSD(q.remainingUsd)}</span>`;
      }
    } else {
      badgeHTML = renderQuotaStatusBadge(q.status, q.effectiveUsedPct);
    }
    return {
      ...q,
      mode,
      isRemaining,
      fillCls,
      barWidthPct,
      label,
      badgeHTML,
    };
  }

  function renderMemberMatchBadge(m) {
    const st = m?.account_match_status || '';
    if (st === 'matched') return '<span class="badge badge-ok">已匹配</span>';
    if (st === 'mismatched') return '<span class="badge badge-warn">非拼车号</span>';
    if (st === 'paused') return '<span class="badge badge-warn">已暂停</span>';
    return '';
  }

  function resolveMemberPoolDisplay(pq, displayMode = DISPLAY_MODE_REMAINING, poolKey = pq?.pool) {
    const mode = normalizeDisplayMode(displayMode);
    const isRemaining = mode === DISPLAY_MODE_REMAINING;
    const isCalibrated = pq?.cap_source === 'calibrated';
    const isEstimated = pq?.cap_source === 'estimated';
    const hasDynamicCap = isCalibrated || isEstimated;
    const capTag = resolveCapTag(pq?.cap_source);
    const capNote = describeCapSource(pq?.cap_source, pq?.cap_confidence, pq?.calibrated_sample_pct);
    const capUsd = Number(pq?.cap_usd || 0);
    const spentUsd = Number(pq?.spent_usd || 0);
    const usedPct = Number.isFinite(Number(pq?.used_pct))
      ? Number(pq.used_pct)
      : capUsd > 0
        ? (spentUsd / capUsd) * 100
        : 0;
    const isOver = usedPct >= 100;
    const overPct = Math.max(0, usedPct - 100);
    const remainingPct = isOver ? 0 : Math.min(100, Math.max(0, 100 - usedPct));
    const remainingUsd = Math.max(0, capUsd - spentUsd);
    const status = usedPct >= 95 || pq?.status === 'critical' || pq?.status === 'over'
      ? 'over'
      : usedPct >= 75 || pq?.status === 'warn'
        ? 'warn'
        : 'ok';
    const defaultFillCls = poolKey === 'claude_gpt' ? 'fill-claude' : 'fill-gemini';
    const fillCls = status === 'over' ? 'fill-danger' : status === 'warn' ? 'fill-warn' : defaultFillCls;
    const barWidthPct = isRemaining ? (isOver ? 0 : remainingPct) : Math.min(100, Math.max(0, usedPct));
    const poolName = poolKey === 'claude_gpt' ? 'Claude' : 'Gemini';
    const label = `${poolName} ${capTag}${isRemaining ? '剩余额度' : '额度进度'}`;
    let badgeHTML = '';
    if (isRemaining) {
      if (isOver) {
        badgeHTML = `<span class="badge badge-danger num">已超额 +${fmtPct(overPct)}</span>`;
      } else if (status === 'over') {
        badgeHTML = `<span class="badge badge-danger num">告急 · 剩 ${fmtPct(remainingPct)}</span>`;
      } else if (status === 'warn') {
        badgeHTML = `<span class="badge badge-warn num">偏低 · 剩 ${fmtPct(remainingPct)}</span>`;
      } else {
        badgeHTML = `<span class="badge badge-ok num">剩 ${fmtPct(remainingPct)} · ${fmtUSD(remainingUsd)}</span>`;
      }
    } else {
      badgeHTML = renderQuotaStatusBadge(status, usedPct);
    }
    return {
      isRemaining,
      isCalibrated,
      isEstimated,
      hasDynamicCap,
      capTag,
      capNote,
      isOver,
      overPct,
      usedPct,
      remainingPct,
      remainingUsd,
      capUsd,
      spentUsd,
      status,
      fillCls,
      barWidthPct,
      label,
      badgeHTML,
    };
  }

  function mcRulePills(rules) {
    if (!rules.length) return '';
    const pills = rules
      .map((r) => {
        const st = r.status === 'critical' ? 'critical' : 'warn';
        const name = String(r.name || '');
        const used = Number(r.used_pct || 0);
        const limit = Number(r.limit_pct || 0);
        const val = `${fmtPct(used)} / ${fmtPct(limit)}`;
        const title = `${name}：${fmtPct(used)} / ${fmtPct(limit)} · ${fmtUSD(r.spent_usd)} / ${fmtUSD(r.base_usd)}`;
        return `<span class="mc-alert-pill is-${st} num" title="${escapeHTML(title)}">⚠ ${escapeHTML(name)} ${escapeHTML(val)}</span>`;
      })
      .join('');
    return `<div class="mc-pills-foot">${pills}</div>`;
  }

  function mcDetailRow(pd, poolKey) {
    const idleMuted = !pd.isRemaining && pd.usedPct <= 0.001;
    const status = pd.status === 'over' ? 'over' : pd.status === 'warn' ? 'warn' : 'ok';
    const tone = idleMuted ? 'muted' : status !== 'ok' ? status : poolKey === 'claude_gpt' ? 'claude' : 'gemini';
    const poolName = poolKey === 'claude_gpt' ? 'Claude' : 'Gemini';
    const letter = poolKey === 'claude_gpt' ? 'C' : 'G';
    const pctText = fmtPct(pd.isRemaining ? pd.remainingPct : pd.usedPct);
    const capText = pd.isRemaining
      ? pd.isOver
        ? `超 ${fmtUSD(Math.max(0, pd.spentUsd - pd.capUsd))}`
        : `剩 ${fmtUSD(pd.remainingUsd)}`
      : `${fmtUSD(pd.spentUsd)} / ${fmtUSD(pd.capUsd)}`;
    const title = `${poolName} ${pd.capNote} · 已用 ${fmtUSD(pd.spentUsd)} / ${fmtUSD(pd.capUsd)} (${fmtPct(pd.usedPct)})`;
    return `<div class="mc-hrow" title="${escapeHTML(title)}">
      <span class="mc-hrow-label">${escapeHTML(`${letter} ${pd.capTag}`)}</span>
      <div class="progress-track"><div class="progress-fill ${pd.fillCls}" style="width:${pd.barWidthPct}%"></div></div>
      <span class="mc-hrow-val num"><span class="mc-hrow-pct mc-tone-${tone}">${escapeHTML(pctText)}</span><span class="mc-hrow-cap">${escapeHTML(capText)}</span></span>
    </div>`;
  }

  function mcDetailShareRow(teamSharePct, hasBench, benchPct) {
    const width = Math.min(100, Math.max(0, Number(teamSharePct || 0)));
    const title = `占全队 ${fmtPct(teamSharePct)} · 均摊基准 ${fmtPct(benchPct)}`;
    return `<div class="mc-hrow" title="${escapeHTML(title)}">
      <span class="mc-hrow-label">占全队</span>
      <div class="progress-track has-benchmark">
        <div class="progress-fill fill-primary" style="width:${width}%"></div>
        ${hasBench ? `<span class="benchmark-line" style="left:${benchPct}%"></span>` : ''}
      </div>
      <span class="mc-hrow-val num"><span class="mc-hrow-pct mc-tone-accent">${escapeHTML(fmtPct(teamSharePct))}</span><span class="mc-hrow-cap">${escapeHTML('均 ' + Math.round(benchPct) + '%')}</span></span>
    </div>`;
  }

  function mcDetailLedgerRow(spentUsd, memberTotalUsd, poolKey, winLabel = '30d') {
    const spent = Math.max(0, safeNum(spentUsd));
    const share = memberTotalUsd > 0 ? Math.min(100, Math.max(0, (spent / memberTotalUsd) * 100)) : 0;
    const idleMuted = spent <= 0.001;
    const tone = idleMuted ? 'muted' : poolKey === 'claude_gpt' ? 'claude' : 'gemini';
    const fillCls = poolKey === 'claude_gpt' ? 'fill-claude' : 'fill-gemini';
    const poolName = poolKey === 'claude_gpt' ? 'Claude' : 'Gemini';
    const letter = poolKey === 'claude_gpt' ? 'C' : 'G';
    const title = `${poolName} ${winLabel} 累计 ${fmtUSD(spent)}（占本人 ${fmtPct(share)}）`;
    return `<div class="mc-hrow" title="${escapeHTML(title)}">
      <span class="mc-hrow-label">${escapeHTML(`${letter} 累计`)}</span>
      <div class="progress-track"><div class="progress-fill ${fillCls}" style="width:${share}%"></div></div>
      <span class="mc-hrow-val num"><span class="mc-hrow-pct mc-tone-${tone}">${escapeHTML(fmtPct(share))}</span><span class="mc-hrow-cap">${escapeHTML(fmtUSD(spent))}</span></span>
    </div>`;
  }

  function renderMemberCard(m, displayMode = state.displayMode, poolOverride = state.pool, windowOverride = state.window) {
    const activeWin = windowOverride ?? state.window;
    const isLedger = activeWin === '30d' || activeWin === 'today';
    const ledgerLabel = activeWin === 'today' ? '今日' : '30d';
    const dm = resolveMemberDisplayMetrics(m, displayMode);
    const activePool = poolOverride ?? state.pool;
    const dualPools =
      activePool === 'all' && m?.pool_quotas?.gemini && m?.pool_quotas?.claude_gpt
        ? m.pool_quotas
        : null;
    const rawBench = Number(m.share_pct);
    const hasBench = Number.isFinite(rawBench) && rawBench > 0;
    const benchVal = hasBench ? rawBench : 0;
    const benchPct = hasBench ? Math.max(0, Math.min(100, rawBench)) : 0;
    const delta = benchVal > 0 ? Number(m.team_share_pct || 0) - benchVal : 0;
    const emailDisplay = m.email || m.email_mask || '';
    const rulesAll = Array.isArray(m.rule_statuses) ? m.rule_statuses : [];
    const alertRules = filterAlertRules(rulesAll);
    const memberKey = String(m.id ?? '');
    const deviceCount = safeCount(m.device_count);
    const eventCount = safeCount(m.event_count);

    const gDm = dualPools ? resolveMemberPoolDisplay(dualPools.gemini, displayMode, 'gemini') : null;
    const cDm = dualPools ? resolveMemberPoolDisplay(dualPools.claude_gpt, displayMode, 'claude_gpt') : null;

    const preferredKey = activePool === 'claude_gpt' ? 'claude_gpt' : 'gemini';
    const singlePools = m?.pool_quotas || {};
    const singleKey = singlePools[preferredKey] ? preferredKey : singlePools.gemini ? 'gemini' : singlePools.claude_gpt ? 'claude_gpt' : preferredKey;
    const singlePq = singlePools[singleKey] || null;
    const singlePd = singlePq ? resolveMemberPoolDisplay(singlePq, displayMode, singleKey) : null;

    let cardTone = 'is-ok';
    const over = Boolean(
      rulesAll.some((r) => r.status === 'critical') ||
      (!isLedger && (
        (gDm && gDm.status === 'over') ||
        (cDm && cDm.status === 'over') ||
        (!dualPools && dm.status === 'over') ||
        m.quota_status === 'critical' ||
        m.quota_status === 'over'
      ))
    );
    const warn = Boolean(
      rulesAll.some((r) => r.status === 'warn') ||
      (!isLedger && (
        (gDm && gDm.status === 'warn') ||
        (cDm && cDm.status === 'warn') ||
        (!dualPools && dm.status === 'warn') ||
        m.quota_status === 'warn'
      ))
    );
    if (over) cardTone = 'is-danger';
    else if (warn) cardTone = 'is-warn';

    const verdictHTML = benchVal > 0 && Number(m.team_share_pct || 0) > 0
      ? (delta > 5
          ? `<span class="badge ${delta >= 20 ? 'badge-danger' : 'badge-warn'} num">高于基准 +${delta.toFixed(1)}%</span>`
          : delta < -2
            ? `<span class="badge badge-ok num">低于基准 ${delta.toFixed(1)}%</span>`
            : '<span class="badge badge-neutral">接近基准</span>')
      : '';
    const modelList = Array.isArray(m.models) ? m.models.slice(0, 6) : [];
    const modelTotal = modelList.reduce((acc, md) => acc + Number(md.cost_usd || md.spent_usd || 0), 0);
    const modelStripHTML = modelList.length > 0 && modelTotal > 0
      ? `<div class="model-strip-bar">${modelList.map((md) => {
          const val = Number(md.cost_usd || md.spent_usd || 0);
          const pct = (val / modelTotal) * 100;
          const color = md.pool === 'claude_gpt' ? 'var(--claude)' : 'var(--gemini)';
          return pct > 0 ? `<div class="model-strip-seg" style="width: ${pct.toFixed(2)}%; background: ${color}" title="${escapeHTML(md.model)}: ${fmtUSD(val)} (${fmtPct(pct)})"></div>` : '';
        }).join('')}</div>`
      : '';
    const modelsHTML =
      modelList.length > 0
        ? modelList
            .map(
              (md) => `
        <span class="model-chip">
          <span class="dot ${md.pool === 'claude_gpt' ? 'dot-claude' : 'dot-gemini'}"></span>
          <span class="model-chip-name" title="${escapeHTML(md.model)}">${escapeHTML(md.model)}</span>
          <strong class="num">${fmtUSD(md.cost_usd ?? md.spent_usd)}</strong>
        </span>`,
            )
            .join('')
        : '<span class="card-subtitle">当前窗口暂无调用记录</span>';

    const isEnabled = m?.enabled === undefined ? true : Boolean(m.enabled);
    const isTgBound = Boolean(m?.tg_bound || String(m?.member?.tg_user_id ?? m?.tg_user_id ?? '').trim());
    const adjUsd = Number(m?.manual_adjustment_usd || 0);
    const disabledBadge = !isEnabled ? '<span class="badge badge-neutral">已停用</span>' : '';
    const tgBadge = isTgBound ? '<span class="badge badge-tg" title="已绑定 Telegram 个人通知">TG</span>' : '';
    const calibBadge =
      Number.isFinite(adjUsd) && Math.abs(adjUsd) >= 0.005
        ? `<span class="badge badge-neutral num" title="当前窗口包含站长手动校准金额，切换周期后自动过期">校准 ${adjUsd >= 0 ? '+' : '-'}${escapeHTML(fmtUSD(Math.abs(adjUsd)))}</span>`
        : '';
    const roleBadge = m.role === 'captain' || m.role === 'admin' ? '<span class="badge badge-gemini">管理员</span>' : '';
    const selfBadge = m.is_self ? '<span class="badge badge-ok">我</span>' : '';

    const rows = [];
    if (isLedger) {
      if (dualPools) {
        const mTotal = Math.max(0, safeNum(dualPools.gemini.spent_usd)) + Math.max(0, safeNum(dualPools.claude_gpt.spent_usd));
        rows.push(mcDetailLedgerRow(dualPools.gemini.spent_usd, mTotal, 'gemini', ledgerLabel));
        rows.push(mcDetailLedgerRow(dualPools.claude_gpt.spent_usd, mTotal, 'claude_gpt', ledgerLabel));
      }
    } else if (dualPools) {
      rows.push(mcDetailRow(gDm, 'gemini'));
      rows.push(mcDetailRow(cDm, 'claude_gpt'));
    } else if (singlePd) {
      rows.push(mcDetailRow(singlePd, singleKey));
    } else {
      const pctText = fmtPct(dm.isRemaining ? (dm.isOver ? 0 : dm.remainingPct) : dm.effectiveUsedPct);
      const capText = dm.isRemaining
        ? dm.isOver
          ? `超 ${fmtUSD(Math.max(0, Number(m.cost_usd || 0) - Number(dm.effectiveCapUsd || 0)))}`
          : `剩 ${fmtUSD(dm.remainingUsd)}`
        : `${fmtUSD(m.cost_usd)} / ${fmtUSD(dm.effectiveCapUsd)}`;
      rows.push(`<div class="mc-hrow" title="${escapeHTML(dm.label)}">
        <span class="mc-hrow-label">${escapeHTML(`个人${dm.capTag}`)}</span>
        <div class="progress-track"><div class="progress-fill ${dm.fillCls}" style="width:${dm.barWidthPct}%"></div></div>
        <span class="mc-hrow-val num"><span class="mc-hrow-pct mc-tone-${dm.status === 'over' || dm.status === 'critical' ? 'over' : dm.status === 'warn' ? 'warn' : 'gemini'}">${escapeHTML(pctText)}</span><span class="mc-hrow-cap">${escapeHTML(capText)}</span></span>
      </div>`);
    }
    rows.push(mcDetailShareRow(m.team_share_pct, hasBench, benchPct));

    let capSummary = '';
    if (isLedger) {
      capSummary = `<div class="member-cap num">${ledgerLabel} 账单 · 占全队 ${fmtPct(m.team_share_pct)}</div>`;
    } else if (isEnabled) {
      if (dualPools) {
        const parts = [];
        const titleParts = [];
        for (const [letter, label, pq, pd] of [
          ['G', 'Gemini', dualPools.gemini, gDm],
          ['C', 'Claude/GPT', dualPools.claude_gpt, cDm],
        ]) {
          const eff = Number(pq?.cap_usd || 0);
          const ref = Number(pq?.reference_cap_usd || 0);
          if (pd && pd.hasDynamicCap && eff > 0) {
            parts.push(`<strong>${letter} ${escapeHTML(pd.capTag)}≈${fmtUsdRef(eff)}</strong>${ref > 0 ? `(参${fmtUsdRef(ref)})` : ''}`);
            titleParts.push(`${label} ${pd.capNote}均摊 ${fmtUSD(eff)}${ref > 0 ? `（参考 ${fmtUSD(ref)}）` : ''}`);
          } else if (eff > 0 || ref > 0) {
            const val = eff > 0 ? eff : ref;
            parts.push(`${letter} 参${fmtUsdRef(val)}`);
            titleParts.push(`${label} 参考均摊 ${fmtUSD(val)}`);
          }
        }
        if (parts.length > 0) {
          capSummary = `<div class="member-cap num" title="${escapeHTML(titleParts.join(' · '))}">${parts.join(' · ')}</div>`;
        }
      } else {
        const usePoolQuota = Boolean(singlePq && singlePd);
        const effCap = usePoolQuota ? Number(singlePq.cap_usd || dm.effectiveCapUsd || 0) : dm.effectiveCapUsd;
        const refCap = usePoolQuota ? Number(singlePq.reference_cap_usd || dm.referenceCapUsd || 0) : dm.referenceCapUsd;
        const hasDynamic = usePoolQuota ? Boolean(singlePd.hasDynamicCap && effCap > 0) : Boolean(dm.hasDynamicCap && effCap > 0);
        const capTag = usePoolQuota ? singlePd.capTag : dm.capTag;
        const capTitle = usePoolQuota
          ? `${singleKey === 'claude_gpt' ? 'Claude/GPT' : 'Gemini'} ${singlePd.capNote}均摊 ${fmtUSD(effCap)}${refCap > 0 ? `（参考 ${fmtUSD(refCap)}）` : ''}`
          : dm.isCalibrated
            ? '按官方实时校准反推满池均摊'
            : '按用量与历史基线推算满池均摊';
        if (hasDynamic) {
          capSummary = `<div class="member-cap num" title="${escapeHTML(capTitle)}"><strong>${escapeHTML(capTag)}均摊 ≈ ${fmtUsdRef(effCap)}</strong>${refCap > 0 ? ` · 参考 ${fmtUsdRef(refCap)}` : ''}</div>`;
        } else if (effCap > 0) {
          capSummary = `<div class="member-cap num">参考均摊 ${fmtUsdRef(effCap)}</div>`;
        }
      }
    }

    return `
    <article id="member-card-${escapeHTML(memberKey)}" data-member-card-id="${escapeHTML(memberKey)}" class="card member-card mc-detail ${cardTone}${m.is_self ? ' is-self' : ''}${!isEnabled ? ' is-disabled' : ''}">
      <div class="member-top">
        <div class="member-row-top">
          <div class="member-name-row">
            <span class="member-name">${escapeHTML(m.name)}</span>
            ${disabledBadge}
            ${selfBadge}
            ${roleBadge}
            ${renderHeartbeatBadge(m.heartbeat_status, m.last_heartbeat_at)}
            ${renderMemberMatchBadge(m)}
            ${tgBadge}
            ${calibBadge}
          </div>
          <div class="member-cost-row">
            ${verdictHTML}
            <div class="member-cost num">${fmtUSD(m.cost_usd)}</div>
          </div>
        </div>
        <div class="member-row-meta">
          <div class="member-email-line">
            ${emailDisplay ? `<span class="member-email-code">${escapeHTML(emailDisplay)}</span>` : ''}
            ${deviceCount > 0 ? `<span class="badge badge-neutral num">${deviceCount} 台设备</span>` : ''}
            ${m.agent_os ? `<span class="card-subtitle">${escapeHTML(m.agent_os)}</span>` : ''}
            <span class="card-subtitle">均摊基准 ${fmtPct(m.share_pct)}</span>
          </div>
          ${capSummary}
        </div>
      </div>

      <div class="mc-rows">${rows.join('')}</div>

      <div class="token-strip">
        <div>
          <div class="token-cell-label">输入 Token</div>
          <div class="token-cell-val num">${fmtTokens(m.input_tokens)}</div>
        </div>
        <div>
          <div class="token-cell-label">缓存读取</div>
          <div class="token-cell-val num">${fmtTokens(m.cache_read_tokens)} (${Math.round(safeNum(m.cache_hit_rate))}%)</div>
        </div>
        <div>
          <div class="token-cell-label">输出 Token</div>
          <div class="token-cell-val num">${fmtTokens(m.output_tokens)}</div>
        </div>
        <div>
          <div class="token-cell-label">调用次数</div>
          <div class="token-cell-val num">${eventCount} 次</div>
        </div>
      </div>

      <div>${modelStripHTML}<div class="model-chips">${modelsHTML}</div></div>
      ${mcRulePills(alertRules)}
    </article>
  `;
  }

  function formatPoolMetaSummary(poolData, nowMs = Date.now()) {
    const p = poolData || {};
    const hasOfficial = Boolean(p.official_available && p.official_remaining_pct !== undefined);
    const isToday = p.window === 'today' || p.window_key === 'today';
    const capSource = p.cap_source;
    const capConfidence = p.cap_confidence;
    const samplePct = Number.isFinite(Number(p.calibrated_sample_pct)) ? Number(p.calibrated_sample_pct) : 0;
    const isCalibrated = capSource === 'calibrated';
    const isEstimated = capSource === 'estimated';
    const hasDynamicCap = isCalibrated || isEstimated;
    const refCap = p.reference_cap_usd ?? p.cap_usd;
    const effCap = p.implied_pool_usd && Number(p.implied_pool_usd) > 0 ? p.implied_pool_usd : p.effective_cap_usd;
    const confLabel = formatCapConfidenceLabel(capConfidence);
    let impliedTxt = '待用量推算';
    if (isToday && !hasOfficial) {
      impliedTxt = hasDynamicCap
        ? `周池${isCalibrated ? '实测' : capConfidence === 'historical' ? '历史基线' : '推算'} ÷ 7 (${fmtUSD(effCap)})`
        : '静态参考';
    } else if (isCalibrated && effCap && Number(effCap) > 0) {
      if (confLabel && samplePct > 0) {
        impliedTxt = `实测 ≈ ${fmtUSD(effCap)}（${confLabel} · 样本 ${samplePct.toFixed(1)}%）`;
      } else if (confLabel) {
        impliedTxt = `实测 ≈ ${fmtUSD(effCap)}（${confLabel}）`;
      } else if (samplePct > 0) {
        impliedTxt = `实测 ≈ ${fmtUSD(effCap)}（样本 ${samplePct.toFixed(1)}%）`;
      } else {
        impliedTxt = `实测 ≈ ${fmtUSD(effCap)}`;
      }
    } else if (isEstimated && effCap && Number(effCap) > 0) {
      if (capConfidence === 'historical') {
        impliedTxt = `沿用上周期 ≈ ${fmtUSD(effCap)}`;
      } else if (samplePct > 0) {
        impliedTxt = `推算 ≈ ${fmtUSD(effCap)}（样本 ${samplePct.toFixed(1)}%）${confLabel ? ` · ${confLabel}` : ''}`;
      } else {
        impliedTxt = `推算 ≈ ${fmtUSD(effCap)}${confLabel ? `（${confLabel}）` : ''}`;
      }
    }
    const cycleStartTxt =
      p.cycle_start_is_override && p.effective_cycle_start
        ? ` · 自 ${fmtResetShort(p.effective_cycle_start)} 起算`
        : '';
    const cycleResetShort = p.cycle_reset_at ? fmtResetShort(p.cycle_reset_at) : '';
    const cycleResetVerb =
      p.cycle_reset_reason === 'official_refill'
        ? '跟随重置'
        : p.cycle_reset_reason === 'official_rollover'
          ? '自然重置'
          : '手动归零';
    const cycleResetTxt = cycleResetShort
      ? ` · 已于 ${cycleResetShort} ${cycleResetVerb}`
      : '';
    const is30d = p.window === '30d' || p.window_key === '30d';
    if (is30d && !hasOfficial) {
      return `30d 累计 ${fmtUSD(p.cost_usd)} · 纯账单记录（不触发 Bot 告警）${cycleResetTxt}`;
    }
    if (isToday && !hasOfficial) {
      return `今日累计 ${fmtUSD(p.cost_usd)} · 自然日账单（不随周重置清零）${cycleResetTxt}`;
    }
    const srcRaw = p.official_source || p.source || (hasOfficial ? p.quota_source : '');
    const srcLabel = hasOfficial || p.official_source || p.source ? formatOfficialSourceLabel(srcRaw) : '';
    const srcTxt = srcLabel ? ` · ${srcLabel}` : '';
    let resetTxt = '';
    const resetIso = p.official_reset_at || p.reset_time || '';
    if (hasOfficial && resetIso) {
      const cd = fmtResetCountdown(resetIso, nowMs);
      const abs = fmtResetShort(resetIso);
      if (cd && abs) {
        resetTxt = ` · ${cd} (${abs})`;
      } else if (abs) {
        resetTxt = ` · 重置 ${abs}`;
      } else if (cd) {
        resetTxt = ` · ${cd}`;
      }
    }
    return `已报 ${fmtUSD(p.cost_usd)} · 参考 ${fmtUSD(refCap)} · ${impliedTxt}${cycleStartTxt}${cycleResetTxt}${resetTxt}${srcTxt}`;
  }

  function resolveTeamSummaryTiles(team = {}, memberCount = 0, isLedger = false, isTodayLedger = false) {
    const t = team || {};
    const teamEffDynamic =
      (t.effective_cap_source === 'calibrated' || t.effective_cap_source === 'estimated' || t.effective_cap_source === 'mixed') &&
      Number(t.effective_pool_cap_usd || 0) > 0;
    const teamEffCap = teamEffDynamic ? Number(t.effective_pool_cap_usd) : Number(t.pool_cap_usd || 0);
    const teamRefCap = Number(t.reference_cap_usd ?? t.pool_cap_usd ?? 0);
    const memberDivisor = Math.max(1, Number(t.enabled_members || memberCount || 1));
    const totalTeamSpend = Number(t.total_cost_usd || 0);
    const enabledCount = Number(t.enabled_members || 0);
    if (isLedger) {
      return {
        capSubTitle: '仅供参考，不作为默认告警上限',
        stat1Label: '人均消耗',
        stat1Val: fmtUsdComma(totalTeamSpend / memberDivisor),
        stat1Sub: `${enabledCount} 人启用`,
        stat2Label: isTodayLedger ? '参考日均' : '参考月均',
        stat2Val: fmtUsdPoolCap(teamEffCap),
        stat2Sub: '仅供参考',
      };
    }
    const staticRefNote = teamRefCap > 0 ? `静态参考满池 ${fmtUSD(teamRefCap)}` : '';
    const capSubTitle =
      t.effective_cap_source === 'mixed'
        ? [describeCapSource('mixed'), staticRefNote].filter(Boolean).join(' · ')
        : teamEffDynamic
          ? staticRefNote
          : '';
    const estRem = Math.max(0, teamEffCap - totalTeamSpend);
    return {
      capSubTitle,
      stat1Label: teamEffDynamic ? '剩余估算' : '剩余参考',
      stat1Val: fmtUsdComma(estRem),
      stat1Sub:
        teamEffDynamic && teamRefCap > 0
          ? `参 ${fmtUsdRefPill(teamRefCap)}`
          : teamRefCap > 0
            ? `满池 ${fmtUsdRefPill(teamRefCap)}`
            : '',
      stat2Label: '人均已用',
      stat2Val: fmtUsdComma(totalTeamSpend / memberDivisor),
      stat2Sub: `${enabledCount} 人均摊`,
    };
  }

  function renderDashboard(resp) {
    state.lastDashboardResp = resp || null;
    const loadingEl = byId('dashboard-loading');
    const emptyEl = byId('empty-state');
    const contentEl = byId('dashboard-content');
    const metaEl = byId('dashboard-meta');

    loadingEl?.classList.add('hidden');

    if (!resp || !resp.configured || !resp.dashboard) {
      const planPillEmpty = byId('plan-pill');
      if (planPillEmpty) {
        planPillEmpty.textContent = '';
        planPillEmpty.removeAttribute('title');
        planPillEmpty.removeAttribute('aria-label');
        planPillEmpty.classList.add('hidden');
      }
      emptyEl.classList.remove('hidden');
      contentEl.classList.add('hidden');
      metaEl.textContent = '完成连接配置后自动拉取全队进度';
      return;
    }

    emptyEl.classList.add('hidden');
    contentEl.classList.remove('hidden');

    const d = resp.dashboard;
    const planPill = byId('plan-pill');
    if (planPill) {
      const planName = typeof d?.plan_name === 'string' ? d.plan_name.trim() : '';
      if (planName) {
        const isConfigured = d?.plan_source === 'configured';
        const sourceNote = isConfigured ? '车主已配置套餐名称' : '按当前 Gemini 实测 7d 容量自动推算';
        planPill.textContent = `✦ ${planName}`;
        planPill.title = `${planName} · ${sourceNote}`;
        planPill.setAttribute('aria-label', planName);
        planPill.classList.remove('hidden');
      } else {
        planPill.textContent = '';
        planPill.removeAttribute('title');
        planPill.removeAttribute('aria-label');
        planPill.classList.add('hidden');
      }
    }
    const team = d.team || {};
    const pools = team.pools || {};
    const gPool = pools.gemini || {};
    const cPool = pools.claude_gpt || {};
    const displayMode = normalizeDisplayMode(state.displayMode);
    const isRemaining = displayMode === DISPLAY_MODE_REMAINING;

    metaEl.textContent = `${d.carpool?.name || '车队'} · ${d.timezone || 'UTC+8'}`;

    const anyOfficial = Boolean(gPool.official_available || cPool.official_available);
    const anyManualOnly =
      anyOfficial &&
      gPool.quota_source !== 'official_agy_usage' &&
      cPool.quota_source !== 'official_agy_usage';
    const anyDynamic =
      gPool.cap_source === 'calibrated' ||
      cPool.cap_source === 'calibrated' ||
      gPool.cap_source === 'estimated' ||
      cPool.cap_source === 'estimated';
    const isTodayLedger = state.window === 'today';
    const is30dLedger = state.window === '30d';
    const isLedger = is30dLedger || isTodayLedger;
    const calBadge = byId('team-cal-badge');
    calBadge.textContent = isLedger
      ? '账单统计'
      : anyOfficial
        ? anyManualOnly
          ? '手动填入官方 %'
          : '官方 agy 同步'
        : '静态参考池';
    calBadge.className = (!isLedger && anyOfficial) ? 'badge badge-ok' : 'badge badge-neutral';

    const teamEffDynamic =
      (team.effective_cap_source === 'calibrated' || team.effective_cap_source === 'estimated' || team.effective_cap_source === 'mixed') &&
      Number(team.effective_pool_cap_usd || 0) > 0;
    const teamCapTag = resolveCapTag(team.effective_cap_source);
    const teamEffCap = teamEffDynamic ? Number(team.effective_pool_cap_usd) : Number(team.pool_cap_usd || 0);
    const teamEffPct =
      teamEffCap > 0 ? (Number(team.total_cost_usd || 0) / teamEffCap) * 100 : Number(team.usage_pct_of_cap || 0);

    const members = Array.isArray(d.members) ? d.members : [];
    const tiles = resolveTeamSummaryTiles(team, members.length, isLedger, isTodayLedger);

    byId('team-total-cost').textContent = fmtUSD(team.total_cost_usd);
    const capSubEl = byId('team-cap-sub');
    capSubEl.title = tiles.capSubTitle;
    if (isLedger) {
      capSubEl.textContent = `${isTodayLedger ? '参考日均' : '参考月均'} ${fmtUSD(teamEffCap)}`;
      byId('team-cap-label').textContent = isTodayLedger
        ? '今日累计消费（自然日账单，不随周重置清零）'
        : '30d 累计消费（纯账单记录，不触发 Bot 告警）';
      byId('team-cap-pct').textContent = isTodayLedger ? '自然日账单' : '仅记录 · 不告警';
      const teamBar = byId('team-cap-bar');
      teamBar.style.width = `${Number(team.total_cost_usd || 0) > 0 ? 100 : 0}%`;
      teamBar.className = 'progress-fill fill-primary';
    } else {
      capSubEl.textContent = teamEffDynamic
        ? (team.effective_cap_source === 'mixed'
            ? `/ 混合估算 ≈ ${fmtUSD(teamEffCap)}`
            : `/ ${teamCapTag} ≈ ${fmtUSD(teamEffCap)}`)
        : `/ 参考 ${fmtUSD(team.pool_cap_usd)}`;
      byId('team-cap-label').textContent =
        state.pool === 'all' ? '全队已上报消耗（两池独立计额）' : team.cap_label || '总池子容量';

      const teamUsedPct =
        state.pool !== 'all' && team.official_available && team.official_used_pct !== undefined
          ? Number(team.official_used_pct || 0)
          : teamEffPct;
      const teamRemPct =
        state.pool !== 'all' && team.official_available && team.official_remaining_pct !== undefined
          ? Number(team.official_remaining_pct || 0)
          : Math.min(100, Math.max(0, 100 - teamUsedPct));
      byId('team-cap-pct').textContent = isRemaining ? `剩余 ${fmtPct(teamRemPct)}` : `已用 ${fmtPct(teamUsedPct)}`;

      const teamBarWidth = isRemaining
        ? Math.min(100, Math.max(0, teamRemPct))
        : Math.min(100, Math.max(0, teamUsedPct));
      const teamDanger = isRemaining ? teamRemPct < 5 : teamUsedPct >= 95;
      const teamWarn = !teamDanger && (isRemaining ? teamRemPct <= 25 : teamUsedPct >= 75);
      const teamBar = byId('team-cap-bar');
      teamBar.style.width = `${teamBarWidth}%`;
      teamBar.className = `progress-fill ${teamDanger ? 'fill-danger' : teamWarn ? 'fill-warn' : 'fill-primary'}`;
    }

    const setText = (id, text) => {
      const el = byId(id);
      if (el) el.textContent = text;
    };
    setText('team-stat-1-label', tiles.stat1Label);
    setText('team-stat-1-val', tiles.stat1Val);
    setText('team-stat-1-sub', tiles.stat1Sub);
    setText('team-stat-2-label', tiles.stat2Label);
    setText('team-stat-2-val', tiles.stat2Val);
    setText('team-stat-2-sub', tiles.stat2Sub);

    const bothCost = Math.max(0, safeNum(gPool.cost_usd)) + Math.max(0, safeNum(cPool.cost_usd));
    const renderPoolRow = (poolData, valId, barId, metaId, tagsId, defaultFillCls) => {
      const barEl = byId(barId);
      if (isLedger) {
        const pCost = Math.max(0, safeNum(poolData?.cost_usd));
        const share = bothCost > 0 ? Math.min(100, Math.max(0, (pCost / bothCost) * 100)) : 0;
        byId(valId).textContent = `${fmtUSD(pCost)} (${fmtPct(share)})`;
        barEl.style.width = `${share}%`;
        barEl.className = `progress-fill ${defaultFillCls}`;
      } else {
        const m = resolvePoolDisplayMetrics(poolData, displayMode, defaultFillCls);
        byId(valId).textContent = m.valueText;
        barEl.style.width = `${m.barWidthPct}%`;
        barEl.className = `progress-fill ${m.fillCls}`;
      }

      const poolMetaEl = byId(metaId);
      if (poolMetaEl) {
        updatePoolMetaElement(poolMetaEl, poolData, byId(tagsId));
      }
    };

    byId('team-events-badge').textContent = `${team.event_count ?? 0} 次调用`;
    renderPoolRow(gPool, 'pool-gemini-val', 'pool-gemini-bar', 'pool-gemini-meta', 'pool-gemini-tags', 'fill-gemini');
    renderPoolRow(cPool, 'pool-claude-val', 'pool-claude-bar', 'pool-claude-meta', 'pool-claude-tags', 'fill-claude');

    byId('team-members-badge').textContent = `${team.enabled_members ?? 0} 人启用`;
    byId('team-cache-hit').textContent = fmtPct(team.cache_hit_rate);
    byId('team-in-tokens').textContent = fmtTokens(team.input_tokens);
    byId('team-cache-tokens').textContent = fmtTokens(team.cache_read_tokens);
    byId('team-out-tokens').textContent = fmtTokens(team.output_tokens);

    const distEl = byId('team-distribution-card');
    if (distEl) {
      if (members.length > 0) {
        const memColors = ['var(--mem-1)', 'var(--mem-2)', 'var(--mem-3)', 'var(--mem-4)', 'var(--mem-5)', 'var(--mem-6)'];
        const sumSpend = members.reduce((acc, m) => acc + Number(m.cost_usd || 0), 0);
        const segsHTML = members.map((m, idx) => {
          const share = sumSpend > 0 ? (Number(m.cost_usd || 0) / sumSpend) * 100 : 0;
          if (share <= 0) return '';
          return `<div class="dist-seg" style="width:${share.toFixed(2)}%;background:${memColors[idx % memColors.length]}" title="${escapeHTML(m.name)}: ${fmtUSD(m.cost_usd)} (${fmtPct(share)})"></div>`;
        }).join('');
        const chipsHTML = members.map((m, idx) => {
          const share = sumSpend > 0 ? (Number(m.cost_usd || 0) / sumSpend) * 100 : 0;
          const bench = Number(m.share_pct || 0);
          const delta = sumSpend > 0 && bench > 0 ? share - bench : 0;
          const deltaTxt = sumSpend > 0 && bench > 0 ? `${delta >= 0 ? '+' : ''}${delta.toFixed(1)}%` : `基准 ${fmtPct(bench)}`;
          return `<button type="button" class="dist-chip" data-member-id="${escapeHTML(String(m.id ?? ''))}">
            <div class="dist-chip-top">
              <span class="dist-chip-ident"><span class="dist-dot" style="background:${memColors[idx % memColors.length]}"></span><span class="dist-chip-name">${escapeHTML(m.name)}</span></span>
              <strong class="num">${fmtPct(share)}</strong>
            </div>
            <div class="dist-chip-sub"><span>${fmtUSD(m.cost_usd)}</span><span>${escapeHTML(deltaTxt)}</span></div>
          </button>`;
        }).join('');
        distEl.classList.remove('hidden');
        distEl.innerHTML = `<div class="dist-head">
          <div class="dist-head-left"><span class="dist-title">全队成员消耗分布</span><span class="badge badge-neutral">${members.length} 名成员</span></div>
          <span class="dist-head-right num">合计 ${fmtUSD(sumSpend)} · 点击成员定位卡片</span>
        </div>
        <div class="dist-bar">${segsHTML}</div>
        <div class="dist-chips">${chipsHTML}</div>`;
        distEl.querySelectorAll('button.dist-chip').forEach((btn) => {
          btn.addEventListener('click', () => {
            const target = byId(`member-card-${btn.dataset.memberId}`);
            if (!target) return;
            target.scrollIntoView({ behavior: 'smooth', block: 'center' });
            target.classList.remove('is-highlighted');
            void target.offsetWidth;
            target.classList.add('is-highlighted');
            setTimeout(() => target.classList.remove('is-highlighted'), 1200);
          });
        });
      } else {
        distEl.classList.add('hidden');
        distEl.innerHTML = '';
      }
    }

    const memberCountMeta = byId('member-count-meta');
    if (memberCountMeta) memberCountMeta.textContent = `${members.length} 名成员`;
    const membersGridEl = byId('members-grid');
    membersGridEl.innerHTML =
      members.length > 0
        ? members
            .map((m) => renderMemberCard(m, displayMode, state.pool, state.window))
            .join('')
        : '<div class="card empty-card" style="grid-column:1/-1">车队暂无成员用量记录</div>';
  }

  let refreshSeq = 0;

  async function refreshAll(opts = {}) {
    const seq = ++refreshSeq;
    const retryDelays = opts.retryOnConnectError ? [400, 800, 1500] : [];
    const qs = `window=${encodeURIComponent(state.window)}&pool=${encodeURIComponent(state.pool)}`;

    let statusRes = null;
    let lastStatusErr = null;
    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      if (seq !== refreshSeq) return;
      try {
        statusRes = await apiFetch(`/api/status?${qs}`, { method: 'GET' }, STATUS_TIMEOUT_MS);
        lastStatusErr = null;
        break;
      } catch (err) {
        lastStatusErr = err;
        if (err?.tokenReloadTriggered || isInvalidTokenError(err)) {
          break;
        }
        if (attempt < retryDelays.length) {
          const detectedEl = byId('detected-email');
          if (detectedEl && !state.lastStatusOk) {
            detectedEl.textContent = '连接本地服务中...';
          }
          await sleep(retryDelays[attempt]);
        }
      }
    }

    if (seq !== refreshSeq) return;

    if (statusRes) {
      renderStatus(statusRes);
    } else {
      if (lastStatusErr?.tokenReloadTriggered) return;
      const msg = lastStatusErr?.tokenReloadExhausted
        ? '本地访问令牌已失效且自动刷新未恢复，请关闭并重新打开插件窗口重试'
        : lastStatusErr?.message || '未知错误';
      renderConnectionFailure(msg);
      showToast(`读取插件状态失败：${msg}`, true);
      return;
    }

    if (!statusRes.configured) {
      renderDashboard({ configured: false });
      return;
    }

    try {
      const dashRes = await apiFetch(`/api/dashboard?${qs}`, { method: 'GET' }, ACTION_TIMEOUT_MS);
      if (seq !== refreshSeq) return;
      renderDashboard(dashRes);
    } catch (err) {
      if (seq !== refreshSeq || err?.tokenReloadTriggered) return;
      const errMsg = err?.tokenReloadExhausted
        ? '本地访问令牌已失效且自动刷新未恢复，请关闭并重新打开插件窗口重试'
        : err?.message || '未知错误';
      byId('dashboard-meta').textContent = `拉取看板失败：${errMsg}`;
      const loadingEl = byId('dashboard-loading');
      const contentEl = byId('dashboard-content');
      if (loadingEl && contentEl && contentEl.classList.contains('hidden')) {
        const titleEl = byId('dashboard-loading-title');
        const descEl = byId('dashboard-loading-desc');
        if (titleEl) titleEl.textContent = '拉取全队看板失败';
        if (descEl) descEl.textContent = `${errMsg}。请检查拼车服务端可达性后点击「立即同步」重试。`;
        loadingEl.classList.remove('hidden');
      }
    }
  }

  async function handleSaveConfig() {
    if (isConnectionTransitioning()) return;
    const errEl = byId('form-error');
    const btn = byId('btn-save-config');
    const codeEl = byId('input-carpool-code');
    errEl.classList.add('hidden');

    const serverUrl = byId('input-server-url').value.trim();
    const carpoolCode = codeEl.value.trim();
    const email = byId('input-email').value.trim();
    const syncOfficialQuota = Boolean(byId('input-sync-official-quota')?.checked);

    if (!serverUrl) {
      errEl.textContent = '请填写拼车服务端域名';
      errEl.classList.remove('hidden');
      return;
    }
    if (!carpoolCode && !state.hasCarpoolCode) {
      errEl.textContent = '请填写拼车码';
      errEl.classList.remove('hidden');
      return;
    }
    if (!email) {
      errEl.textContent = '请填写你的 Google 邮箱';
      errEl.classList.remove('hidden');
      return;
    }

    beginConnectionTransition();
    state.savingConfig = true;
    btn.disabled = true;
    btn.textContent = '保存并上车中...';
    try {
      const res = await apiFetch(
        '/api/config',
        {
          method: 'POST',
          body: JSON.stringify({ serverUrl, carpoolCode, email, syncOfficialQuota }),
        },
        ACTION_TIMEOUT_MS,
      );
      state.formHydrated = false;
      if (res.status) renderStatus(res.status);
      const cpName = res.join?.carpool_name || res.status?.auth?.carpoolName || '车队';
      showToast(`已成功连接「${cpName}」，后台静默上报已开启`);
      // 保存并上车成功后自动切回「配额看板」Tab 并刷新全队数据
      setActiveTab(TAB_DASHBOARD, { byUser: false });
      await refreshAll();
    } catch (err) {
      if (err?.tokenReloadTriggered) return;
      errEl.textContent = err?.tokenReloadExhausted
        ? '本地访问令牌已失效，请重新打开插件窗口后再保存'
        : err?.message || '保存配置失败';
      errEl.classList.remove('hidden');
    } finally {
      state.savingConfig = false;
      endConnectionTransition();
      btn.disabled = false;
      btn.textContent = '保存并上车';
    }
  }

  async function handleSyncOfficialQuota() {
    if (state.syncingOfficial) return;
    const cfgBtn = byId('btn-sync-official-config');
    const boardBtn = byId('btn-sync-official-board');
    const cfgOrig = cfgBtn?.textContent || '立即上传官方余量';
    const boardOrig = boardBtn?.textContent || '上传官方余量';

    state.syncingOfficial = true;
    if (cfgBtn) {
      cfgBtn.disabled = true;
      cfgBtn.textContent = '上传中…';
    }
    if (boardBtn) {
      boardBtn.disabled = true;
      boardBtn.textContent = '上传中…';
    }
    try {
      const res = await apiFetch('/api/sync-official', { method: 'POST', body: '{}' }, OFFICIAL_SYNC_TIMEOUT_MS);
      if (res.status) renderStatus(res.status);
      showToast(res.message || '已上传官方余量');
      await refreshAll();
    } catch (err) {
      if (err?.tokenReloadTriggered) return;
      showToast(err?.message || '上传官方余量失败', true);
    } finally {
      state.syncingOfficial = false;
      if (cfgBtn) {
        cfgBtn.disabled = false;
        cfgBtn.textContent = cfgOrig;
      }
      if (boardBtn) {
        boardBtn.disabled = false;
        boardBtn.textContent = boardOrig;
      }
    }
  }

  function bindEvents() {
    // 顶部 2-Tab 分页切换（鼠标点击 + 左右方向键）
    const mainTabs = byId('main-tabs');
    if (mainTabs) {
      mainTabs.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-tab]');
        if (!btn) return;
        setActiveTab(btn.dataset.tab, { byUser: true });
      });
      mainTabs.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        const nextTab = state.activeTab === TAB_DASHBOARD ? TAB_CONFIG : TAB_DASHBOARD;
        e.preventDefault();
        setActiveTab(nextTab, { byUser: true });
        const nextBtn = byId(nextTab === TAB_DASHBOARD ? 'tab-dashboard' : 'tab-config');
        nextBtn?.focus?.();
      });
    }

    // 未配置态「配额看板」引导按钮 → 跳转至「连接配置」Tab
    const goConfigBtn = byId('btn-go-config');
    if (goConfigBtn) {
      goConfigBtn.addEventListener('click', () => {
        setActiveTab(TAB_CONFIG, { byUser: true, focusInput: true });
      });
    }

    const codeEl = byId('input-carpool-code');
    codeEl.addEventListener('input', () => {
      const pos = codeEl.selectionStart;
      const norm = codeEl.value.toUpperCase().replace(/\s+/g, '');
      if (codeEl.value !== norm) {
        codeEl.value = norm;
        try {
          codeEl.setSelectionRange(pos, pos);
        } catch {
          // 忽略
        }
      }
    });

    // 通过按钮 click 与回车直接提交，避免缺少 allow-forms 的受限 iframe 拦截表单提交
    byId('btn-save-config').addEventListener('click', () => {
      cancelPendingTelegramOps();
      handleSaveConfig().catch(() => {});
    });
    for (const inputId of ['input-server-url', 'input-carpool-code', 'input-email']) {
      const el = byId(inputId);
      if (el) {
        el.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            handleSaveConfig().catch(() => {});
          }
        });
      }
    }

    byId('btn-sync').addEventListener('click', async () => {
      const btn = byId('btn-sync');
      btn.disabled = true;
      btn.textContent = '同步中...';
      try {
        const res = await apiFetch('/api/sync', { method: 'POST', body: '{}' }, ACTION_TIMEOUT_MS);
        if (res.syncError) {
          showToast(`同步失败：${res.syncError}`, true);
        } else {
          showToast('扫描并同步完成');
        }
        await refreshAll();
      } catch (err) {
        if (err?.tokenReloadTriggered) return;
        const msg = err?.tokenReloadExhausted
          ? '本地访问令牌已失效，请关闭并重新打开插件窗口重试'
          : err?.message || '同步失败';
        showToast(msg, true);
        if (!state.lastStatusOk) {
          renderConnectionFailure(msg);
        }
      } finally {
        btn.disabled = false;
        btn.textContent = '立即同步';
      }
    });

    const fullDashboardBtn = byId('link-full-dashboard');
    if (fullDashboardBtn) {
      fullDashboardBtn.addEventListener('click', async () => {
        if (state.openingDashboard) return;
        state.openingDashboard = true;
        fullDashboardBtn.disabled = true;
        try {
          await apiFetch('/api/open-dashboard', { method: 'POST', body: '{}' }, ACTION_TIMEOUT_MS);
          showToast('已在默认浏览器打开完整看板');
        } catch (err) {
          if (err?.tokenReloadTriggered) return;
          const fallbackUrl = state.serverUrl || fullDashboardBtn.dataset.url || '';
          let opened = null;
          if (fallbackUrl && typeof window !== 'undefined' && typeof window.open === 'function') {
            try {
              opened = window.open(fallbackUrl, '_blank', 'noopener,noreferrer');
            } catch {
              opened = null;
            }
          }
          if (opened) {
            showToast('已在默认浏览器打开完整看板');
          } else {
            const detail = err?.message || '本地服务暂不可用';
            const hint = fallbackUrl ? `，请手动访问：${fallbackUrl}` : '';
            showToast(`无法自动打开完整看板（${detail}）${hint}`, true);
          }
        } finally {
          state.openingDashboard = false;
          fullDashboardBtn.disabled = false;
        }
      });
    }

    byId('btn-pause').addEventListener('click', async () => {
      const nextPaused = !state.paused;
      try {
        await apiFetch(
          '/api/pause',
          {
            method: 'POST',
            body: JSON.stringify({ paused: nextPaused }),
          },
          ACTION_TIMEOUT_MS,
        );
        showToast(nextPaused ? '已暂停上报（个人号模式）' : '已恢复拼车上报');
        await refreshAll();
      } catch (err) {
        if (err?.tokenReloadTriggered) return;
        showToast(err?.message || '切换暂停状态失败', true);
      }
    });

    for (const officialBtnId of ['btn-sync-official-config', 'btn-sync-official-board']) {
      const btn = byId(officialBtnId);
      if (btn) {
        btn.addEventListener('click', () => {
          handleSyncOfficialQuota().catch(() => {});
        });
      }
    }

    byId('btn-rescan').addEventListener('click', async () => {
      const btn = byId('btn-rescan');
      btn.disabled = true;
      btn.textContent = '重扫中...';
      try {
        const res = await apiFetch('/api/rescan', { method: 'POST', body: '{}' }, ACTION_TIMEOUT_MS);
        const inc = res.scanSummary?.usage_included ?? 0;
        const flt = res.scanSummary?.usage_filtered ?? 0;
        showToast(`重扫完成：已计入 ${inc} 笔，跳过他号 ${flt} 笔`);
        await refreshAll();
      } catch (err) {
        if (err?.tokenReloadTriggered) return;
        showToast(err?.message || '重扫失败', true);
      } finally {
        btn.disabled = false;
        btn.textContent = '重扫本机';
      }
    });

    byId('btn-disconnect').addEventListener('click', async () => {
      if (isConnectionTransitioning()) return;
      beginConnectionTransition();
      try {
        await apiFetch('/api/disconnect', { method: 'POST', body: '{}' }, ACTION_TIMEOUT_MS);
        state.formHydrated = false;
        cancelPendingTelegramOps();
        clearTelegramBindBox();
        cancelPendingDeviceOps();
        clearMemberDevicesUI();
        renderTelegramStatus({ bot_enabled: false, bound: false, tg_user_id_mask: '', prefs: { notify_alerts: true, notify_digest: true, notify_pool_low: true } });
        showToast('已退出当前车队，可重新填写拼车码上车');
        await refreshAll();
      } catch (err) {
        if (err?.tokenReloadTriggered) return;
        showToast(err?.message || '退出车队失败', true);
      } finally {
        endConnectionTransition();
      }
    });

    const rebindBtn = byId('btn-rebind-grant');
    if (rebindBtn) {
      rebindBtn.addEventListener('click', async () => {
        if (isConnectionTransitioning()) return;
        const input = byId('input-enroll-token');
        const grantToken = input ? input.value.trim() : '';
        if (!grantToken) {
          showToast('请先输入管理员或本人生成的一次性授权码', true);
          return;
        }
        if (input) input.value = '';
        beginConnectionTransition();
        rebindBtn.disabled = true;
        rebindBtn.textContent = '重绑中…';
        try {
          await apiFetch('/api/rebind', {
            method: 'POST',
            body: JSON.stringify({ enroll_token: grantToken }),
          }, ACTION_TIMEOUT_MS);
          showToast('已使用一次性授权码完成重新绑定');
          await refreshAll();
        } catch (err) {
          if (err?.tokenReloadTriggered) return;
          showToast(err?.message || '授权码重绑失败', true);
        } finally {
          endConnectionTransition();
          rebindBtn.disabled = false;
          rebindBtn.textContent = '使用授权码重绑';
        }
      });
    }

    byId('window-filter').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-window]');
      if (!btn) return;
      state.window = btn.dataset.window;
      document.querySelectorAll('#window-filter .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      refreshAll().catch(() => {});
    });

    byId('pool-filter').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-pool]');
      if (!btn) return;
      state.pool = btn.dataset.pool;
      document.querySelectorAll('#pool-filter .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      refreshAll().catch(() => {});
    });

    const displayModeToggle = byId('display-mode-toggle');
    if (displayModeToggle) {
      displayModeToggle.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-display-mode]');
        if (!btn) return;
        const nextMode = normalizeDisplayMode(btn.dataset.displayMode);
        if (nextMode === state.displayMode) return;
        state.displayMode = saveDisplayMode(nextMode);
        syncDisplayModeButtons(state.displayMode);
        if (state.lastDashboardResp) {
          renderDashboard(state.lastDashboardResp);
        }
      });
    }

    bindTelegramEvents();
    bindMemberDevicesEvents();
  }

  const TG_DEEP_LINK_RE = /^https:\/\/t\.me\/[A-Za-z0-9_]{3,64}\?start=bind_[A-Za-z0-9_-]{8,64}$/;
  function isValidTelegramDeepLink(url) {
    return typeof url === 'string' && TG_DEEP_LINK_RE.test(url.trim());
  }

  let currentTgDeepLink = '';
  let currentTgManualCmd = '';
  let tgOpGeneration = 0;
  let tgAbortController = null;

  function isConnectionTransitioning() {
    return Boolean(state.savingConfig || state.connectionTransitioning);
  }

  function beginConnectionTransition() {
    state.connectionTransitioning = true;
    cancelPendingTelegramOps();
    clearTelegramBindBox();
    cancelPendingDeviceOps();
    clearMemberDevicesUI();
  }

  function endConnectionTransition() {
    state.connectionTransitioning = false;
    resetDeviceControlsEnabled();
    resetTelegramControlsEnabled();
    if (state.configured) {
      void refreshMemberDevices();
    }
  }

  function resetTelegramControlsEnabled() {
    const blocked = isConnectionTransitioning();
    for (const id of ['btn-tg-bind', 'btn-tg-refresh', 'btn-tg-unbind', 'tg-pref-alerts', 'tg-pref-digest', 'tg-pref-pool-low']) {
      const el = byId(id);
      if (el) el.disabled = blocked;
    }
  }

  function cancelPendingTelegramOps() {
    tgOpGeneration += 1;
    if (tgAbortController) {
      try {
        tgAbortController.abort();
      } catch (_) {}
      tgAbortController = null;
    }
    resetTelegramControlsEnabled();
  }

  function startTelegramOp() {
    cancelPendingTelegramOps();
    const gen = tgOpGeneration;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    tgAbortController = ctrl;
    return { gen, signal: ctrl ? ctrl.signal : undefined };
  }

  function isTelegramOpStale(gen) {
    return gen !== tgOpGeneration || isConnectionTransitioning() || Boolean(state.lastStatusOk && state.lastStatus && !state.lastStatus.configured);
  }

  function clearTelegramBindBox() {
    currentTgDeepLink = '';
    currentTgManualCmd = '';
    const box = byId('tg-bind-result');
    const cmdEl = byId('tg-manual-cmd');
    const linkRow = byId('tg-deep-link-row');
    const linkText = byId('tg-deep-link-text');
    if (box) box.classList.add('hidden');
    if (cmdEl) cmdEl.textContent = '';
    if (linkRow) linkRow.classList.add('hidden');
    if (linkText) linkText.textContent = '';
  }

  function renderTelegramStatus(data) {
    const pill = byId('tg-status-pill');
    const unbindBtn = byId('btn-tg-unbind');
    const bindBtn = byId('btn-tg-bind');
    const aEl = byId('tg-pref-alerts');
    const dEl = byId('tg-pref-digest');
    const pEl = byId('tg-pref-pool-low');
    if (!pill) return;
    const botEnabled = Boolean(data?.bot_enabled);
    const bound = Boolean(data?.bound);
    if (!botEnabled) {
      pill.textContent = '未启用 Bot';
      pill.className = 'badge badge-neutral';
    } else if (bound) {
      pill.textContent = `已绑定 · ${data?.tg_user_id_mask || 'TG'}`;
      pill.className = 'badge badge-ok';
    } else {
      pill.textContent = '未绑定';
      pill.className = 'badge badge-warn';
    }
    if (unbindBtn) unbindBtn.classList.toggle('hidden', !bound);
    if (bindBtn) bindBtn.textContent = bound ? '换绑 TG' : '生成绑定链接';
    const prefs = data?.prefs || {};
    if (aEl && typeof prefs.notify_alerts === 'boolean') aEl.checked = prefs.notify_alerts;
    if (dEl && typeof prefs.notify_digest === 'boolean') dEl.checked = prefs.notify_digest;
    if (pEl && typeof prefs.notify_pool_low === 'boolean') pEl.checked = prefs.notify_pool_low;
  }

  async function refreshTelegramStatus() {
    if (isConnectionTransitioning()) return;
    const { gen, signal } = startTelegramOp();
    try {
      const data = await apiFetch('/api/telegram/status', { method: 'GET', signal }, ACTION_TIMEOUT_MS);
      if (isTelegramOpStale(gen)) return;
      renderTelegramStatus(data);
    } catch (err) {
      if (err?.name === 'AbortError' || isTelegramOpStale(gen)) return;
      // 未配置车队时保持静默
    }
  }

  function bindTelegramEvents() {
    const bindBtn = byId('btn-tg-bind');
    const refreshBtn = byId('btn-tg-refresh');
    const unbindBtn = byId('btn-tg-unbind');
    const copyCmdBtn = byId('btn-tg-copy-cmd');
    const openLinkBtn = byId('btn-tg-open-link');
    const aEl = byId('tg-pref-alerts');
    const dEl = byId('tg-pref-digest');
    const pEl = byId('tg-pref-pool-low');

    if (bindBtn) {
      bindBtn.addEventListener('click', async () => {
        if (isConnectionTransitioning()) return;
        const { gen, signal } = startTelegramOp();
        bindBtn.disabled = true;
        try {
          const res = await apiFetch('/api/telegram/bind-token', { method: 'POST', body: '{}', signal }, ACTION_TIMEOUT_MS);
          if (isTelegramOpStale(gen)) return;
          const box = byId('tg-bind-result');
          const cmdEl = byId('tg-manual-cmd');
          const linkRow = byId('tg-deep-link-row');
          const linkText = byId('tg-deep-link-text');
          currentTgManualCmd = String(res?.manual_command || (res?.bind_token ? `/bind ${res.bind_token}` : ''));
          if (cmdEl) cmdEl.textContent = currentTgManualCmd;
          if (isValidTelegramDeepLink(res?.deep_link)) {
            currentTgDeepLink = res.deep_link.trim();
            if (linkText) linkText.textContent = currentTgDeepLink;
            if (linkRow) linkRow.classList.remove('hidden');
          } else {
            currentTgDeepLink = '';
            if (linkRow) linkRow.classList.add('hidden');
          }
          if (box) box.classList.remove('hidden');
          showToast('已生成 10 分钟一次性绑定码');
        } catch (err) {
          if (err?.name === 'AbortError' || isTelegramOpStale(gen) || err?.tokenReloadTriggered) return;
          showToast(err?.message || '生成绑定码失败', true);
        } finally {
          if (gen === tgOpGeneration) bindBtn.disabled = false;
        }
      });
    }

    if (refreshBtn) {
      refreshBtn.addEventListener('click', async () => {
        if (isConnectionTransitioning()) return;
        await refreshTelegramStatus();
        showToast('已刷新 Telegram 绑定状态');
      });
    }

    if (unbindBtn) {
      unbindBtn.addEventListener('click', async () => {
        if (isConnectionTransitioning()) return;
        const { gen, signal } = startTelegramOp();
        unbindBtn.disabled = true;
        try {
          await apiFetch('/api/telegram/bind', { method: 'DELETE', signal }, ACTION_TIMEOUT_MS);
          if (isTelegramOpStale(gen)) return;
          clearTelegramBindBox();
          await refreshTelegramStatus();
          showToast('已解除个人 Telegram 绑定');
        } catch (err) {
          if (err?.name === 'AbortError' || isTelegramOpStale(gen) || err?.tokenReloadTriggered) return;
          showToast(err?.message || '解绑失败', true);
        } finally {
          if (gen === tgOpGeneration) unbindBtn.disabled = false;
        }
      });
    }

    if (copyCmdBtn) {
      copyCmdBtn.addEventListener('click', async () => {
        if (!currentTgManualCmd) return;
        try {
          await navigator.clipboard.writeText(currentTgManualCmd);
          showToast('已复制 /bind 指令');
        } catch (_) {
          showToast('复制失败，请手动复制指令', true);
        }
      });
    }

    if (openLinkBtn) {
      openLinkBtn.addEventListener('click', async () => {
        if (!isValidTelegramDeepLink(currentTgDeepLink)) return;
        try {
          await apiFetch('/api/open-telegram-link', {
            method: 'POST',
            body: JSON.stringify({ url: currentTgDeepLink }),
          }, ACTION_TIMEOUT_MS);
        } catch (err) {
          if (err?.tokenReloadTriggered) return;
          showToast(err?.message || '打开 Telegram 链接失败', true);
        }
      });
    }

    const wirePref = (el, key) => {
      if (!el) return;
      el.addEventListener('change', async () => {
        if (isConnectionTransitioning()) return;
        const { gen, signal } = startTelegramOp();
        try {
          const data = await apiFetch('/api/telegram/prefs', {
            method: 'PUT',
            body: JSON.stringify({ [key]: el.checked }),
            signal,
          }, ACTION_TIMEOUT_MS);
          if (isTelegramOpStale(gen)) return;
          renderTelegramStatus(data);
          showToast('已更新个人 Telegram 推送偏好');
        } catch (err) {
          if (err?.name === 'AbortError' || isTelegramOpStale(gen) || err?.tokenReloadTriggered) return;
          el.checked = !el.checked;
          showToast(err?.message || '更新偏好失败', true);
        }
      });
    };
    wirePref(aEl, 'notify_alerts');
    wirePref(dEl, 'notify_digest');
    wirePref(pEl, 'notify_pool_low');
  }

  let currentEnrollToken = '';
  let lastSelfEnrollAllowed = false;
  let devPolicyConfirmed = false;
  let devOpGeneration = 0;
  let devAbortController = null;

  function isGrantButtonAllowed() {
    return Boolean(devPolicyConfirmed && lastSelfEnrollAllowed && !isConnectionTransitioning());
  }

  function resetDeviceControlsEnabled() {
    const blocked = isConnectionTransitioning();
    for (const id of ['btn-dev-grant', 'btn-dev-refresh']) {
      const el = byId(id);
      if (el) el.disabled = id === 'btn-dev-grant' ? !isGrantButtonAllowed() : blocked;
    }
    const listEl = byId('member-devices-list');
    if (listEl && typeof listEl.querySelectorAll === 'function') {
      listEl.querySelectorAll('button[data-dev-revoke]').forEach((b) => {
        b.disabled = blocked;
      });
    }
  }

  function cancelPendingDeviceOps() {
    devOpGeneration += 1;
    if (devAbortController) {
      try {
        devAbortController.abort();
      } catch (_) {}
      devAbortController = null;
    }
    resetDeviceControlsEnabled();
  }

  function startDeviceOp() {
    cancelPendingDeviceOps();
    const gen = devOpGeneration;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    devAbortController = ctrl;
    return { gen, signal: ctrl ? ctrl.signal : undefined };
  }

  function isDeviceOpStale(gen) {
    return gen !== devOpGeneration || isConnectionTransitioning() || Boolean(state.lastStatusOk && state.lastStatus && !state.lastStatus.configured);
  }

  function clearMemberDevicesUI() {
    currentEnrollToken = '';
    lastSelfEnrollAllowed = false;
    devPolicyConfirmed = false;
    const box = byId('dev-enroll-result');
    const codeEl = byId('dev-enroll-code');
    const metaEl = byId('dev-enroll-meta');
    const listEl = byId('member-devices-list');
    const pillEl = byId('dev-count-pill');
    const hintEl = byId('dev-self-enroll-hint');
    if (codeEl) codeEl.textContent = '';
    if (metaEl) metaEl.textContent = '';
    if (box) box.classList.add('hidden');
    if (listEl) listEl.innerHTML = '';
    if (hintEl) hintEl.classList.add('hidden');
    if (pillEl) {
      pillEl.textContent = '未加载';
      pillEl.className = 'badge badge-neutral num';
    }
    resetDeviceControlsEnabled();
  }

  function renderMemberDevices(data) {
    const pillEl = byId('dev-count-pill');
    const grantBtn = byId('btn-dev-grant');
    const hintEl = byId('dev-self-enroll-hint');
    const listEl = byId('member-devices-list');
    const devices = Array.isArray(data?.devices) ? data.devices : [];
    const count = Number(data?.device_count ?? devices.length);
    const maxDev = Number(data?.max_member_devices ?? 0);
    const hasPolicy = typeof data?.allow_member_self_enroll === 'boolean';
    const allowed = data?.allow_member_self_enroll === true;
    devPolicyConfirmed = hasPolicy;
    lastSelfEnrollAllowed = allowed;

    if (pillEl) {
      pillEl.textContent = maxDev > 0 ? `${count} / ${maxDev} 台` : `${count} 台`;
      pillEl.className = `badge num ${maxDev > 0 && count >= maxDev ? 'badge-warn' : 'badge-ok'}`;
    }
    const blocked = isConnectionTransitioning();
    if (grantBtn) grantBtn.disabled = !isGrantButtonAllowed();
    const refreshBtn = byId('btn-dev-refresh');
    if (refreshBtn) refreshBtn.disabled = blocked;
    if (hintEl) hintEl.classList.toggle('hidden', !(hasPolicy && !allowed));
    if (!listEl) return;

    if (devices.length === 0) {
      listEl.innerHTML = '<div class="card-subtitle">暂无已绑定设备。</div>';
      return;
    }
    listEl.innerHTML = devices
      .map((d) => {
        const osPart = d.agent_os ? ` · ${escapeHTML(d.agent_os)}` : '';
        const prefix = escapeHTML(d.token_prefix || `#${d.id}`);
        const client = escapeHTML(d.client_type || 'client');
        const lastUsed = d.last_used_at ? ` · ${escapeHTML(String(d.last_used_at).slice(0, 16).replace('T', ' '))}` : '';
        const curBadge = d.is_current ? '<span class="badge badge-ok">当前设备</span>' : '';
        const revokeBtn = d.is_current
          ? ''
          : `<button type="button" class="btn btn-xs btn-ghost-danger" data-dev-revoke="${escapeHTML(d.id)}"${blocked ? ' disabled' : ''}>解绑</button>`;
        return `<div class="dev-row">
          <div class="dev-meta">
            <div class="dev-title"><span>${client}${osPart}</span>${curBadge}</div>
            <div class="card-subtitle num">${prefix}${lastUsed}</div>
          </div>
          ${revokeBtn}
        </div>`;
      })
      .join('');
  }

  async function refreshMemberDevices() {
    if (isConnectionTransitioning()) return;
    const { gen, signal } = startDeviceOp();
    try {
      const data = await apiFetch('/api/devices', { method: 'GET', signal }, ACTION_TIMEOUT_MS);
      if (isDeviceOpStale(gen)) return;
      renderMemberDevices(data);
    } catch (err) {
      if (err?.name === 'AbortError' || isDeviceOpStale(gen)) return;
      // 未配置车队时保持静默
    }
  }

  function bindMemberDevicesEvents() {
    const grantBtn = byId('btn-dev-grant');
    const refreshBtn = byId('btn-dev-refresh');
    const copyBtn = byId('btn-dev-copy');
    const listEl = byId('member-devices-list');
    resetDeviceControlsEnabled();

    if (grantBtn) {
      grantBtn.addEventListener('click', async () => {
        if (!isGrantButtonAllowed()) return;
        const { gen, signal } = startDeviceOp();
        grantBtn.disabled = true;
        try {
          const res = await apiFetch('/api/devices/enroll-grant', { method: 'POST', body: '{}', signal }, ACTION_TIMEOUT_MS);
          if (isDeviceOpStale(gen)) return;
          currentEnrollToken = String(res?.enroll_token || '');
          const box = byId('dev-enroll-result');
          const codeEl = byId('dev-enroll-code');
          const metaEl = byId('dev-enroll-meta');
          if (codeEl) codeEl.textContent = currentEnrollToken;
          if (metaEl) {
            const limitStr = Number(res?.max_member_devices || 0) > 0 ? `${res.max_member_devices} 台` : '不限';
            metaEl.textContent = `当前设备：${Number(res?.device_count || 0)} / ${limitStr}${res?.at_device_limit ? ' · 已达上限，请先解绑旧设备后再绑定新设备' : ''}`;
          }
          if (box) box.classList.remove('hidden');
          showToast('已生成 15 分钟一次性授权码');
        } catch (err) {
          if (err?.name === 'AbortError' || isDeviceOpStale(gen) || err?.tokenReloadTriggered) return;
          if (err?.status === 403) {
            devPolicyConfirmed = true;
            lastSelfEnrollAllowed = false;
            const hintEl = byId('dev-self-enroll-hint');
            if (hintEl) hintEl.classList.remove('hidden');
            showToast(err?.message || '当前车队不允许自助签发授权码', true);
            void refreshMemberDevices();
            return;
          }
          showToast(err?.message || '生成授权码失败', true);
        } finally {
          if (gen === devOpGeneration) grantBtn.disabled = !isGrantButtonAllowed();
        }
      });
    }

    if (refreshBtn) {
      refreshBtn.addEventListener('click', async () => {
        if (isConnectionTransitioning()) return;
        await refreshMemberDevices();
        showToast('已刷新设备列表');
      });
    }

    if (copyBtn) {
      copyBtn.addEventListener('click', async () => {
        if (!currentEnrollToken) return;
        try {
          await navigator.clipboard.writeText(currentEnrollToken);
          showToast('已复制一次性授权码');
        } catch (_) {
          showToast('复制失败，请手动复制授权码', true);
        }
      });
    }

    if (listEl) {
      listEl.addEventListener('click', async (e) => {
        if (isConnectionTransitioning()) return;
        const btn = e.target?.closest?.('button[data-dev-revoke]');
        if (!btn) return;
        const tokenId = Number(btn.getAttribute('data-dev-revoke') || 0);
        if (!Number.isSafeInteger(tokenId) || tokenId <= 0) return;
        const { gen, signal } = startDeviceOp();
        btn.disabled = true;
        try {
          await apiFetch(`/api/devices/${tokenId}`, { method: 'DELETE', signal }, ACTION_TIMEOUT_MS);
          if (isDeviceOpStale(gen)) return;
          showToast('已解绑设备并立即吊销凭据');
          await refreshMemberDevices();
        } catch (err) {
          if (err?.name === 'AbortError' || isDeviceOpStale(gen) || err?.tokenReloadTriggered) return;
          showToast(err?.message || '解绑设备失败', true);
          btn.disabled = false;
        }
      });
    }
  }

  function refreshSinglePoolCountdown(metaEl, poolData, tagsEl = null, nowMs = Date.now()) {
    if (!metaEl || !poolData) return false;
    const hasOfficial = Boolean(poolData.official_available && poolData.official_remaining_pct !== undefined);
    const resetIso = hasOfficial ? (poolData.official_reset_at || poolData.reset_time || '') : '';
    const cdText = resetIso ? fmtResetCountdown(resetIso, nowMs) : '';
    if (!cdText) return false;
    const cdEl = typeof metaEl.querySelector === 'function' ? metaEl.querySelector('[data-reset-iso]') : null;
    if (cdEl) {
      cdEl.textContent = cdText;
      metaEl.title = formatPoolMetaSummary(poolData, nowMs);
      return true;
    }
    updatePoolMetaElement(metaEl, poolData, tagsEl, nowMs);
    return true;
  }

  function refreshPoolMetaCountdowns() {
    if (typeof document === 'undefined' || document.hidden || state.activeTab !== TAB_DASHBOARD) return;
    if (!state.lastDashboardResp || !state.lastDashboardResp.configured) return;
    const contentEl = byId('dashboard-content');
    if (!contentEl || contentEl.classList.contains('hidden')) return;
    const pools = state.lastDashboardResp.dashboard?.team?.pools;
    if (!pools) return;
    refreshSinglePoolCountdown(byId('pool-gemini-meta'), pools.gemini, byId('pool-gemini-tags'));
    refreshSinglePoolCountdown(byId('pool-claude-meta'), pools.claude_gpt, byId('pool-claude-tags'));
  }

  function startTimers() {
    if (!state.refreshTimer) {
      state.refreshTimer = setInterval(() => {
        if (!document.hidden) {
          refreshAll().catch(() => {});
        }
      }, 20000);
    }
    if (!state.countdownTimer) {
      state.countdownTimer = setInterval(refreshPoolMetaCountdowns, 60000);
    }
  }

  function cleanupTimers() {
    if (state.refreshTimer) {
      clearInterval(state.refreshTimer);
      state.refreshTimer = null;
    }
    if (state.countdownTimer) {
      clearInterval(state.countdownTimer);
      state.countdownTimer = null;
    }
  }

  function init() {
    state.displayMode = loadDisplayMode();
    applyHostTheme(window.location?.search || '', document);
    bindEvents();
    syncDisplayModeButtons(state.displayMode);
    refreshAll({ retryOnConnectError: true }).catch(() => {});
    startTimers();
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) refreshPoolMetaCountdowns();
    });
    window.addEventListener('pageshow', (event) => {
      if (event && event.persisted) {
        startTimers();
        refreshPoolMetaCountdowns();
      }
    });
    window.addEventListener('pagehide', cleanupTimers);
    window.addEventListener('beforeunload', cleanupTimers);
  }

  const exportedHelpers = {
    TOKEN_HEADER_NAME,
    TOKEN_META_NAME,
    TOKEN_RELOAD_PARAM,
    TOKEN_RELOAD_COOLDOWN_MS,
    TAB_DASHBOARD,
    TAB_CONFIG,
    DISPLAY_MODE_STORAGE_KEY,
    DISPLAY_MODE_REMAINING,
    DISPLAY_MODE_USED,
    resolveInitialTab,
    normalizeTab,
    normalizeDisplayMode,
    loadDisplayMode,
    saveDisplayMode,
    resolveCapTag,
    describeCapSource,
    filterAlertRules,
    shortRuleName,
    isInteractiveTarget,
    parseHostThemeParams,
    resolveHostButtonColors,
    applyHostTheme,
    readAuthToken,
    buildSameOriginApiUrl,
    isInvalidTokenError,
    buildTokenReloadUrl,
    maybeAutoReloadOnInvalidToken,
    resolveMemberQuota,
    resolvePoolDisplayMetrics,
    resolveMemberDisplayMetrics,
    resolveMemberPoolDisplay,
    renderMemberCard,
    renderStatus,
    fmtResetCountdown,
    formatPoolMetaSummary,
    buildPoolMetaModel,
    resolveTeamSummaryTiles,
    updatePoolMetaElement,
    refreshSinglePoolCountdown,
    formatCapConfidenceLabel,
    formatOfficialSourceLabel,
    hasCapMismatch,
    isValidTelegramDeepLink,
    fetchJsonWithTimeout,
    bindTelegramEvents,
    cancelPendingTelegramOps,
    clearTelegramBindBox,
    renderTelegramStatus,
    refreshTelegramStatus,
    bindMemberDevicesEvents,
    beginConnectionTransition,
    endConnectionTransition,
    cancelPendingDeviceOps,
    clearMemberDevicesUI,
    renderMemberDevices,
    refreshMemberDevices,
  };

  if (typeof globalThis !== 'undefined') {
    globalThis.__agyScoutMagpiePage = exportedHelpers;
  }

  if (typeof document !== 'undefined' && typeof window !== 'undefined' && document.getElementById) {
    applyHostTheme(window.location?.search || '', document);
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', init, { once: true });
    } else {
      init();
    }
  }
})();
