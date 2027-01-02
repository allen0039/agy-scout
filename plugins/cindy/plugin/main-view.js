(function () {
  'use strict';

  // Option A Quiet Graphite mainView controller for Cindy AGY Scout plugin.
  // Follows host locale via /app-context + BroadcastChannel, keeps secrets strictly in /secrets vault.

  const CHANNEL_NAME = 'agy-scout';
  const TG_DEEP_LINK_RE = /^https:\/\/t\.me\/[A-Za-z0-9_]{3,64}\?start=bind_[A-Za-z0-9_-]{8,64}$/;
  const SAFE_HTTPS_RE = /^https:\/\/[^\s"'<>]+$/i;
  const CAP_MISMATCH_TOOLTIP_ZH =
    '当前实测池容与预设参考上限偏差超过 2.5 倍，建议检查是否存在未上报设备或调整池参考上限';
  const CAP_MISMATCH_TOOLTIP_EN =
    'Calibrated pool capacity differs from the reference cap by >2.5x. Check for unreported devices or update the reference cap.';

  const RULE_SHORT_NAME_MAP = new Map([
    ['Claude/GPT 自然日限', '日限'],
    ['Claude/GPT 15分钟突增保护', '15m突增'],
  ]);

  const SVG = {
    refresh:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>',
    gauge:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 14l4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/></svg>',
    settings:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/></svg>',
    external:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>',
    pause:
      '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4.5" height="16" rx="1.2"/><rect x="13.5" y="4" width="4.5" height="16" rx="1.2"/></svg>',
    play:
      '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>',
    clock:
      '<svg class="aq-pool-meta-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 4.6V8l2.3 1.4"/></svg>',
    resetIcon:
      '<svg class="aq-pool-meta-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.2 8a5.2 5.2 0 1 1-1.5-3.7"/><path d="M13.2 2.8v2.7h-2.7"/></svg>',
    info:
      '<svg class="aq-pool-meta-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 7.2v3.6"/><path d="M8 5.1h.01"/></svg>',
  };

  const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;
  const root = document.getElementById('app');

  let reqCounter = 0;
  const pendingReplies = new Map();
  let countdownTimer = null;
  let noticeTimer = null;

  const state = {
    loading: true,
    locale: 'zh-CN',
    snapshot: null,
    prefs: {
      serverUrl: '',
      email: '',
      syncIntervalSec: 15,
      paused: false,
      statusBarEnabled: true,
      syncOfficialQuota: false,
    },
    secretStatus: {
      carpool_code: { saved: false, tail: '' },
      enroll_token: { saved: false, tail: '' },
    },
    draftDirty: false,
    configOpen: false,
    configTouched: false,
    busy: false,
    syncing: false,
    syncingOfficial: false,
    saving: false,
    connectionTransitioning: false,
    notice: null,
    lastConnKey: '',
    tgStatus: null,
    tgBindToken: null,
    tgBusy: false,
    tgLoadedFor: '',
    tgOpGen: 0,
    devStatus: null,
    devEnrollGrant: null,
    devBusy: false,
    devLoadedFor: '',
    devOpGen: 0,
  };

  function isZh() {
    return String(state.locale || '').toLowerCase().startsWith('zh');
  }

  function esc(v) {
    return String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatUsd(amount) {
    const n = Number(amount);
    if (!Number.isFinite(n) || n <= 0) return '$0.00';
    if (n < 0.01) return `$${n.toFixed(4)}`;
    return `$${n.toFixed(2)}`;
  }

  function formatUsdCompact(amount) {
    const n = Number(amount);
    if (!Number.isFinite(n) || n <= 0) return '$0';
    if (n >= 100) return `$${Math.round(n).toLocaleString('en-US')}`;
    if (Math.abs(n - Math.round(n)) < 0.005) return `$${Math.round(n)}`;
    return `$${n.toFixed(2)}`;
  }

  function formatUsdRefShort(amount) {
    const n = Number(amount);
    if (!Number.isFinite(n) || n <= 0) return '$0';
    if (Math.abs(n - Math.round(n)) < 0.005) return `$${Math.round(n)}`;
    return `$${Number(n.toFixed(2))}`;
  }

  function formatPercent(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return '0.0%';
    return `${n.toFixed(1)}%`;
  }

  function clampProgressPct(pct) {
    const n = Number(pct);
    if (!Number.isFinite(n) || n <= 0) return 0;
    if (n >= 100) return 100;
    return Math.round(n * 10) / 10;
  }

  function formatRelativeTime(isoString) {
    if (!isoString) return isZh() ? '尚未同步' : 'Never synced';
    const ts = Date.parse(isoString);
    if (Number.isNaN(ts)) return isZh() ? '尚未同步' : 'Never synced';
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    const zh = isZh();
    if (diffSec < 10) return zh ? '刚刚' : 'just now';
    if (diffSec < 60) return zh ? `${diffSec} 秒前` : `${diffSec}s ago`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return zh ? `${diffMin} 分钟前` : `${diffMin}m ago`;
    const diffHour = Math.floor(diffMin / 60);
    if (diffHour < 24) return zh ? `${diffHour} 小时前` : `${diffHour}h ago`;
    return zh ? `${Math.floor(diffHour / 24)} 天前` : `${Math.floor(diffHour / 24)}d ago`;
  }

  function formatResetShort(isoString) {
    if (!isoString) return '';
    const d = new Date(isoString);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function formatResetCountdown(isoString) {
    if (!isoString || !String(isoString).trim()) return '';
    const targetMs = Date.parse(isoString);
    if (Number.isNaN(targetMs)) return '';
    const diffMs = targetMs - Date.now();
    const zh = isZh();
    if (diffMs <= 0) return zh ? '即将重置' : 'Resetting soon';
    if (diffMs < 60000) return zh ? '不足1分钟后重置' : '<1m to reset';
    const totalMins = Math.floor(diffMs / 60000);
    const days = Math.floor(totalMins / 1440);
    const hours = Math.floor((totalMins % 1440) / 60);
    const mins = totalMins % 60;
    let body = '';
    if (days >= 1) {
      body = hours > 0
        ? (zh ? `${days}天 ${hours}小时` : `${days}d ${hours}h`)
        : (zh ? `${days}天` : `${days}d`);
    } else if (hours >= 1) {
      body = mins > 0
        ? (zh ? `${hours}小时 ${mins}分钟` : `${hours}h ${mins}m`)
        : (zh ? `${hours}小时` : `${hours}h`);
    } else {
      body = zh ? `${mins}分钟` : `${mins}m`;
    }
    return zh ? `${body}后重置` : `Resets in ${body}`;
  }

  function resolveCapTag(capSource) {
    const zh = isZh();
    if (capSource === 'calibrated') return zh ? '实测' : 'Cal';
    if (capSource === 'estimated') return zh ? '推算' : 'Est';
    if (capSource === 'mixed') return zh ? '混合' : 'Mix';
    return zh ? '参考' : 'Ref';
  }

  function formatCapConfidenceLabel(conf) {
    const c = String(conf || '').trim().toLowerCase();
    const zh = isZh();
    if (c === 'live') return zh ? '实时' : 'live';
    if (c === 'blended') return zh ? '融合' : 'blended';
    if (c === 'early') return zh ? '早期样本' : 'early';
    if (c === 'historical') return zh ? '沿用基线' : 'baseline';
    if (c === 'reference') return zh ? '参考' : 'ref';
    return '';
  }

  function formatOfficialSourceLabel(src) {
    const s = String(src || '').trim().toLowerCase();
    const zh = isZh();
    if (s === 'cli' || s === 'official_agy_usage') return 'CLI';
    if (s === 'manual' || s === 'manual_official') return zh ? '手填' : 'Manual';
    if (s === 'tg') return 'TG';
    return '';
  }

  function describeCapSource(capSource, capConfidence, samplePct) {
    const zh = isZh();
    if (capSource === 'mixed') {
      return zh
        ? 'Gemini 与 Claude/GPT 池校准状态不同，请查看各池独立标记'
        : 'Gemini and Claude/GPT have different calibration states';
    }
    const sample =
      typeof samplePct === 'number' && Number.isFinite(samplePct) && samplePct > 0
        ? (zh ? `样本 ${samplePct.toFixed(1)}%` : `sample ${samplePct.toFixed(1)}%`)
        : '';
    if (capSource === 'calibrated') {
      if (capConfidence === 'blended') {
        return sample
          ? (zh ? `实测（${sample} · 融合历史基线）` : `Calibrated (${sample} · blended)`)
          : (zh ? '实测（融合历史基线）' : 'Calibrated (blended)');
      }
      return sample ? (zh ? `实测（${sample}）` : `Calibrated (${sample})`) : (zh ? '实测' : 'Calibrated');
    }
    if (capSource === 'estimated') {
      if (capConfidence === 'historical') return zh ? '沿用上周期历史基线' : 'Previous cycle baseline';
      if (capConfidence === 'blended') {
        return sample
          ? (zh ? `推算（${sample} · 融合历史基线）` : `Estimated (${sample} · blended)`)
          : (zh ? '推算（融合历史基线）' : 'Estimated (blended)');
      }
      if (capConfidence === 'early') return sample ? (zh ? `推算（${sample}）` : `Estimated (${sample})`) : (zh ? '早期推算' : 'Early estimate');
      return sample ? (zh ? `推算（${sample}）` : `Estimated (${sample})`) : (zh ? '推算' : 'Estimated');
    }
    return zh ? '参考容量' : 'Reference capacity';
  }

  function hasCapMismatch(pool) {
    const conf = String((pool && pool.cap_confidence) || '');
    if (conf !== 'live' && conf !== 'blended') return false;
    const ref = Number((pool && pool.reference_cap_usd) || 0);
    const eff = Number((pool && pool.effective_cap_usd) || 0);
    if (!Number.isFinite(ref) || !Number.isFinite(eff) || ref <= 0 || eff <= 0) return false;
    const ratio = eff / ref;
    return ratio > 2.5 || ratio < 0.4;
  }

  function resolveProgressTone(pct, status) {
    if (status === 'over' || status === 'critical' || pct >= 95) return 'over';
    if (status === 'warn' || pct >= 75) return 'warn';
    return 'ok';
  }

  function resolveRemainingTone(remPct, status) {
    if (status === 'over' || status === 'critical' || remPct < 5) return 'over';
    if (status === 'warn' || remPct <= 25) return 'warn';
    return 'ok';
  }

  function resolvePoolDisplayState(pool, displayMode) {
    const mode = displayMode === 'used' ? 'used' : 'remaining';
    const isRemaining = mode === 'remaining';
    const hasOfficial = Boolean(
      pool &&
        (pool.official_available || pool.has_official_snapshot) &&
        pool.official_remaining_pct !== undefined
    );
    const usedPct = hasOfficial
      ? Number(pool.official_used_pct ?? Math.max(0, 100 - Number(pool.official_remaining_pct ?? 100)))
      : Number((pool && (pool.usage_pct_of_cap ?? pool.used_pct)) || 0);
    const remainingPct = hasOfficial
      ? Number(pool.official_remaining_pct ?? 100)
      : clampProgressPct(100 - usedPct);
    const barWidthPct = isRemaining ? clampProgressPct(remainingPct) : clampProgressPct(usedPct);
    const tone = isRemaining ? resolveRemainingTone(remainingPct) : resolveProgressTone(usedPct);
    const zh = isZh();
    const heroPctText = formatPercent(isRemaining ? remainingPct : usedPct);
    const heroLabelText = hasOfficial
      ? (isRemaining ? (zh ? '官方剩余' : 'Official left') : (zh ? '官方已用' : 'Official used'))
      : (isRemaining ? (zh ? '参考剩余' : 'Ref left') : (zh ? '参考已用' : 'Ref used'));
    const subBadgePrefix = isRemaining
      ? (zh ? `剩余 ${formatPercent(remainingPct)}` : `${formatPercent(remainingPct)} left`)
      : (zh ? `已用 ${formatPercent(usedPct)}` : `${formatPercent(usedPct)} used`);
    return { mode, isRemaining, hasOfficial, usedPct, remainingPct, barWidthPct, tone, heroPctText, heroLabelText, subBadgePrefix };
  }

  function resolveMemberDisplayState(member, displayMode) {
    const mode = displayMode === 'used' ? 'used' : 'remaining';
    const isRemaining = mode === 'remaining';
    const hasEff =
      typeof member.effective_cap_usd === 'number' &&
      Number.isFinite(member.effective_cap_usd) &&
      member.effective_cap_usd > 0;
    const fallbackCap =
      Number.isFinite(member.quota_cap_usd) && member.quota_cap_usd > 0 ? member.quota_cap_usd : 0;
    const effectiveCapUsd = hasEff ? member.effective_cap_usd : fallbackCap;
    const referenceCapUsd =
      typeof member.reference_cap_usd === 'number' &&
      Number.isFinite(member.reference_cap_usd) &&
      member.reference_cap_usd > 0
        ? member.reference_cap_usd
        : fallbackCap;
    const isCalibrated = member.effective_cap_source === 'calibrated' && hasEff;
    const isEstimated = member.effective_cap_source === 'estimated' && hasEff;
    const isMixed = member.effective_cap_source === 'mixed' && hasEff;
    const hasDynamicCap = isCalibrated || isEstimated || isMixed;
    const capTag = resolveCapTag(member.effective_cap_source);
    const effectiveUsedPct =
      typeof member.effective_used_pct === 'number' && Number.isFinite(member.effective_used_pct)
        ? member.effective_used_pct
        : effectiveCapUsd > 0
          ? (Number(member.cost_usd || 0) / effectiveCapUsd) * 100
          : Number.isFinite(member.quota_usage_pct)
            ? member.quota_usage_pct
            : 0;
    const tone = resolveProgressTone(effectiveUsedPct, member.quota_status);
    const isOver = effectiveUsedPct >= 100;
    const overPct = Math.max(0, effectiveUsedPct - 100);
    const remainingPct = isOver ? 0 : clampProgressPct(100 - effectiveUsedPct);
    const remainingUsd = Math.max(0, effectiveCapUsd - Number(member.cost_usd || 0));
    const teamSharePct = Number.isFinite(member.team_share_pct) ? member.team_share_pct : 0;
    const benchmarkPct =
      Number.isFinite(member.share_pct) && member.share_pct > 0 ? clampProgressPct(member.share_pct) : 0;
    const barWidthPct = isRemaining ? (isOver ? 0 : clampProgressPct(remainingPct)) : clampProgressPct(effectiveUsedPct);
    const zh = isZh();
    const personalLabel = zh ? `个人${capTag}额度` : `Personal ${capTag}`;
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
      tone,
      personalLabel,
      teamSharePct,
      benchmarkPct,
      mode,
      isRemaining,
      barWidthPct,
    };
  }

  function resolvePoolQuotaDisplay(pq, displayMode, poolKey) {
    const isRemaining = (displayMode === 'used' ? 'used' : 'remaining') === 'remaining';
    const isCalibrated = pq.cap_source === 'calibrated';
    const isEstimated = pq.cap_source === 'estimated';
    const hasDynamicCap = isCalibrated || isEstimated;
    const capTag = resolveCapTag(pq.cap_source);
    const capNote = describeCapSource(pq.cap_source, pq.cap_confidence, pq.calibrated_sample_pct);
    const capUsd = Number.isFinite(pq.cap_usd) && pq.cap_usd > 0 ? pq.cap_usd : 0;
    const spentUsd = Number.isFinite(pq.spent_usd) && pq.spent_usd > 0 ? pq.spent_usd : 0;
    const usedPct = Number.isFinite(pq.used_pct) ? pq.used_pct : capUsd > 0 ? (spentUsd / capUsd) * 100 : 0;
    const isOver = usedPct >= 100;
    const overPct = Math.max(0, usedPct - 100);
    const remainingPct = isOver ? 0 : clampProgressPct(100 - usedPct);
    const remainingUsd = Math.max(0, capUsd - spentUsd);
    const barWidthPct = isRemaining ? (isOver ? 0 : clampProgressPct(remainingPct)) : clampProgressPct(usedPct);
    const tone =
      usedPct >= 95 || pq.status === 'critical' || pq.status === 'over'
        ? 'over'
        : usedPct >= 75 || pq.status === 'warn'
          ? 'warn'
          : poolKey === 'claude_gpt'
            ? 'claude'
            : 'gemini';
    const letter = poolKey === 'claude_gpt' ? 'C' : 'G';
    const zh = isZh();
    const shortMetricLabel = zh
      ? `${letter} ${capTag}${isRemaining ? '剩' : '用'}`
      : `${letter} ${capTag} ${isRemaining ? 'left' : 'used'}`;
    const focusValueText = isRemaining
      ? isOver
        ? `+${formatPercent(overPct)}`
        : formatPercent(remainingPct)
      : formatPercent(usedPct);
    return {
      isRemaining,
      isCalibrated,
      isEstimated,
      hasDynamicCap,
      capTag,
      capNote,
      isOver,
      overPct,
      remainingPct,
      remainingUsd,
      usedPct,
      barWidthPct,
      tone,
      shortMetricLabel,
      focusValueText,
    };
  }

  function formatPoolCycleResetTag(pool) {
    if (!pool) return '';
    const zh = isZh();
    if (pool.cycle_reset_at) {
      const resetShort = formatResetShort(pool.cycle_reset_at);
      if (resetShort) {
        if (pool.cycle_reset_reason === 'official_refill') {
          return zh ? `已于 ${resetShort} 跟随重置` : `Auto-reset at ${resetShort}`;
        }
        if (pool.cycle_reset_reason === 'official_rollover') {
          return zh ? `已于 ${resetShort} 自然重置` : `Natural reset at ${resetShort}`;
        }
        if (pool.cycle_reset_reason === 'manual_reset') {
          return zh ? `已于 ${resetShort} 手动归零` : `Manually reset at ${resetShort}`;
        }
      }
    }
    if (pool.cycle_start_is_override && pool.effective_cycle_start) {
      const cycleShort = formatResetShort(pool.effective_cycle_start);
      if (cycleShort) return zh ? `自 ${cycleShort} 起算` : `Since ${cycleShort}`;
    }
    return '';
  }

  function formatCommaInt(n) {
    return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function formatUsdPoolCap(value) {
    const n = Number(value || 0);
    if (!Number.isFinite(n) || n <= 0) return '$0.00';
    if (n >= 100) return `$${formatCommaInt(n)}`;
    return formatUsd(n);
  }

  function formatUsdRefBadge(value) {
    const n = Number(value || 0);
    if (!Number.isFinite(n) || n <= 0) return '$0';
    if (n >= 100) return `$${formatCommaInt(n)}`;
    if (Math.abs(n - Math.round(n)) < 0.005) return `$${Math.round(n)}`;
    return `$${n.toFixed(2)}`;
  }

  function formatPoolLastResetLine(pool) {
    if (!pool) return '';
    const zh = isZh();
    if (pool.cycle_reset_at) {
      const resetShort = formatResetShort(pool.cycle_reset_at);
      if (resetShort) {
        if (zh) {
          const verb =
            pool.cycle_reset_reason === 'official_refill'
              ? '跟随重置'
              : pool.cycle_reset_reason === 'official_rollover'
                ? '自然重置'
                : '手动归零';
          return `上次重置 ${resetShort}（${verb}）`;
        }
        const verbEn =
          pool.cycle_reset_reason === 'official_refill'
            ? 'Refill'
            : pool.cycle_reset_reason === 'official_rollover'
              ? 'Natural'
              : 'Manual';
        return `Last reset ${resetShort} (${verbEn})`;
      }
    }
    if (pool.cycle_start_is_override && pool.effective_cycle_start) {
      const cycleShort = formatResetShort(pool.effective_cycle_start);
      if (cycleShort) return zh ? `自 ${cycleShort} 起算` : `Since ${cycleShort}`;
    }
    return '';
  }

  function formatPoolFootLine(pool, hasOfficial, costUsd, usedPct, refCapUsd, displayMode) {
    const zh = isZh();
    const cycleResetTag = formatPoolCycleResetTag(pool);
    const capSource = pool && pool.cap_source;
    const capConfidence = pool && pool.cap_confidence;
    const samplePct =
      pool && typeof pool.calibrated_sample_pct === 'number' && Number.isFinite(pool.calibrated_sample_pct)
        ? pool.calibrated_sample_pct
        : 0;
    const remPct =
      hasOfficial && pool && pool.official_remaining_pct !== undefined
        ? Number(pool.official_remaining_pct)
        : clampProgressPct(100 - usedPct);
    const auxPctTxt =
      displayMode === 'used'
        ? (zh ? `剩余 ${formatPercent(remPct)}` : `${formatPercent(remPct)} left`)
        : (zh ? `已用 ${formatPercent(usedPct)}` : `${formatPercent(usedPct)} used`);

    if (hasOfficial) {
      const capMeta =
        capSource === 'estimated' && capConfidence === 'historical'
          ? (zh ? '沿用上周期基线' : 'Previous baseline')
          : capSource === 'estimated' && samplePct > 0
            ? (zh ? `推算样本 ${samplePct.toFixed(1)}%` : `Sample ${samplePct.toFixed(1)}%`)
            : '';
      return [
        cycleResetTag,
        capMeta,
        zh ? `全车已报 ${formatUsd(costUsd)}（${auxPctTxt}）` : `Team reported ${formatUsd(costUsd)} (${auxPctTxt})`,
        zh ? `参考 ${formatUsdCompact(refCapUsd)}` : `Ref ${formatUsdCompact(refCapUsd)}`,
      ]
        .filter(Boolean)
        .join(' · ');
    }

    const winKey = pool && (pool.window || pool.window_key);
    if (winKey === 'today' && (capSource === 'calibrated' || capSource === 'estimated')) {
      const basis =
        capSource === 'calibrated'
          ? (zh ? '按周池实测 ÷ 7' : 'Weekly cal ÷ 7')
          : capConfidence === 'historical'
            ? (zh ? '按上周期基线 ÷ 7' : 'Baseline ÷ 7')
            : (zh ? '按周池推算 ÷ 7' : 'Weekly est ÷ 7');
      return [cycleResetTag, basis, zh ? `参考 ${formatUsdCompact(refCapUsd)}` : `Ref ${formatUsdCompact(refCapUsd)}`]
        .filter(Boolean)
        .join(' · ');
    }

    if (cycleResetTag) {
      return [cycleResetTag, zh ? `已报 ${formatUsd(costUsd)}（${auxPctTxt}）` : `Reported ${formatUsd(costUsd)} (${auxPctTxt})`]
        .filter(Boolean)
        .join(' · ');
    }
    return zh
      ? `已报 ${formatUsd(costUsd)}（${auxPctTxt}） · 参考 ${formatUsdCompact(refCapUsd)}`
      : `Reported ${formatUsd(costUsd)} (${auxPctTxt}) · Ref ${formatUsdCompact(refCapUsd)}`;
  }

  function formatPoolMetaSummary(pool, opts) {
    const zh = isZh();
    const mismatch = hasCapMismatch(pool);
    const mismatchTitle = zh ? CAP_MISMATCH_TOOLTIP_ZH : CAP_MISMATCH_TOOLTIP_EN;
    const mismatchLabel = zh ? '参考偏差' : 'Cap drift';
    if (!pool) return { line1: '', line2: '', full: '', mismatch: false, mismatchLabel, mismatchTitle };

    const spent = Number.isFinite(Number(pool.spent_usd ?? pool.cost_usd)) ? Number(pool.spent_usd ?? pool.cost_usd) : 0;
    const refCap = Number.isFinite(Number(pool.reference_cap_usd ?? pool.cap_usd))
      ? Number(pool.reference_cap_usd ?? pool.cap_usd)
      : 0;
    const rawEff =
      pool.implied_pool_usd !== undefined && Number(pool.implied_pool_usd) > 0
        ? Number(pool.implied_pool_usd)
        : Number(pool.effective_cap_usd ?? 0);
    const effCap = Number.isFinite(rawEff) ? rawEff : 0;
    const capSource = String(pool.cap_source || '');
    const isCal = capSource === 'calibrated';
    const isEst = capSource === 'estimated';
    const confLabel = formatCapConfidenceLabel(pool.cap_confidence);
    const capVerb = isCal
      ? (zh ? '实测' : 'Cal')
      : pool.cap_confidence === 'historical'
        ? (zh ? '沿用' : 'Base')
        : (zh ? '推算' : 'Est');

    const line1Parts = [zh ? `已报 ${formatUsd(spent)}` : `Reported ${formatUsd(spent)}`];
    const fullParts = [zh ? `已报 ${formatUsd(spent)}` : `Reported ${formatUsd(spent)}`];
    if (refCap > 0) {
      line1Parts.push(zh ? `参 ${formatUsdRefShort(refCap)}` : `Ref ${formatUsdRefShort(refCap)}`);
      fullParts.push(zh ? `参考 ${formatUsd(refCap)}` : `Ref ${formatUsd(refCap)}`);
    }
    if ((isCal || isEst) && effCap > 0) {
      line1Parts.push(`${capVerb}≈${formatUsdRefShort(effCap)}${confLabel ? `(${confLabel})` : ''}`);
      fullParts.push(`${capVerb} ≈ ${formatUsd(effCap)}${confLabel ? ` (${confLabel})` : ''}`);
    }

    const line2Parts = [];
    if (pool.cycle_start_is_override && pool.effective_cycle_start) {
      const cs = formatResetShort(pool.effective_cycle_start);
      if (cs) {
        const s = zh ? `自 ${cs} 起算` : `Since ${cs}`;
        line2Parts.push(s);
        fullParts.push(s);
      }
    }
    const resetIso = pool.official_reset_at || pool.reset_time || '';
    if (resetIso) {
      const abs = formatResetShort(resetIso);
      const cd = formatResetCountdown(resetIso);
      if (abs) {
        fullParts.push(zh ? `重置 ${abs}` : `Reset ${abs}`);
        if (!(opts && opts.omitReset)) line2Parts.push(zh ? `重置 ${abs}` : `Reset ${abs}`);
      } else if (cd) {
        fullParts.push(cd);
        if (!(opts && opts.omitReset)) line2Parts.push(cd);
      }
    }
    const hasOfficial = Boolean(pool.official_available || pool.has_official_snapshot);
    const srcRaw = pool.official_source || pool.source || (hasOfficial ? pool.quota_source : '');
    const srcLabel = hasOfficial || pool.official_source || pool.source ? formatOfficialSourceLabel(srcRaw) : '';
    if (srcLabel) {
      line2Parts.push(srcLabel);
      fullParts.push(srcLabel);
    }

    return {
      line1: line1Parts.join(' · '),
      line2: line2Parts.join(' · '),
      full: fullParts.join(' · '),
      mismatch,
      mismatchLabel,
      mismatchTitle,
    };
  }

  function toGuardrailRuleViews(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const status = String(item.status || '');
      if (status !== 'warn' && status !== 'critical') continue;
      const name = String(item.name || '');
      out.push({
        name,
        shortName: RULE_SHORT_NAME_MAP.get(name) || name,
        usedPct: Number.isFinite(Number(item.used_pct)) ? Number(item.used_pct) : 0,
        limitPct: Number.isFinite(Number(item.limit_pct)) ? Number(item.limit_pct) : 0,
        status,
        spentUsd: Number.isFinite(Number(item.spent_usd)) ? Number(item.spent_usd) : 0,
        baseUsd: Number.isFinite(Number(item.base_usd)) ? Number(item.base_usd) : 0,
      });
    }
    return out;
  }

  function formatSelfFocusTitle(win) {
    const zh = isZh();
    switch (win) {
      case '5h':
        return zh ? '我的 5h 配额' : 'My 5h Quota';
      case 'today':
        return zh ? '我的今日账单' : 'My Today Usage';
      case '30d':
        return zh ? '我的 30d 账单' : 'My 30d Usage';
      default:
        return zh ? '我的本周配额' : 'My Weekly Quota';
    }
  }

  function formatHeartbeatLabel(status) {
    const zh = isZh();
    switch (status) {
      case 'online':
        return { label: zh ? '在线' : 'Online', tone: 'ok' };
      case 'recent':
        return { label: zh ? '近期活跃' : 'Recent', tone: 'muted' };
      case 'offline_warn':
        return { label: zh ? '离线' : 'Offline', tone: 'warn' };
      default:
        return { label: zh ? '未上报' : 'Never', tone: 'muted' };
    }
  }

  function formatConnectionBadge(status, paused) {
    const zh = isZh();
    if (status === 'unconfigured') return { label: zh ? '未配置' : 'Setup', tone: 'muted' };
    if (status === 'connecting') return { label: zh ? '连接中' : 'Syncing', tone: 'info' };
    if (status === 'error') return { label: zh ? '连接异常' : 'Error', tone: 'err' };
    if (paused) return { label: zh ? '已暂停' : 'Paused', tone: 'warn' };
    return { label: zh ? '已连接' : 'Connected', tone: 'ok' };
  }

  function formatAccountSourceLabel(source) {
    const zh = isZh();
    switch (source) {
      case 'orca_log':
        return zh ? 'Orca 日志' : 'Orca log';
      case 'cli_log':
        return zh ? 'AGY CLI 日志' : 'CLI log';
      case 'desktop_app_storage':
        return zh ? 'AGY 桌面端' : 'Desktop';
      default:
        return zh ? '本机日志' : 'Local log';
    }
  }

  function formatAccountMatchBanner(matchStatus, masked, source) {
    const zh = isZh();
    const src = formatAccountSourceLabel(source);
    if (matchStatus === 'matched') {
      return {
        label: masked
          ? (zh ? `本机账号匹配 · ${masked} (${src})` : `Matched · ${masked} (${src})`)
          : (zh ? `本机账号匹配 (${src})` : `Account matched (${src})`),
        tone: 'ok',
      };
    }
    if (matchStatus === 'mismatched') {
      return {
        label: zh ? `本机当前登录非绑定账号 · 本地已跳过 (${src})` : `Local account mismatch · skipped (${src})`,
        tone: 'warn',
      };
    }
    if (matchStatus === 'unidentified') {
      return {
        label: zh ? '暂未识别到本机 AGY 登录记录' : 'No local AGY sign-in detected',
        tone: 'muted',
      };
    }
    return {
      label: zh ? '配置绑定邮箱后自动启用本地严格过滤' : 'Bind email to enable strict local filtering',
      tone: 'muted',
    };
  }

  function showNotice(text, tone) {
    state.notice = { text, tone };
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      state.notice = null;
      render();
    }, 4500);
    render();
  }

  async function callBrain(payload, timeoutMs = 25000) {
    await fetch('/wake').catch(() => {});
    if (!bc) throw new Error('BroadcastChannel unavailable');
    const reqId = `mv-${Date.now()}-${++reqCounter}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingReplies.delete(reqId);
        reject(new Error(isZh() ? '请求超时' : 'Request timed out'));
      }, timeoutMs);
      pendingReplies.set(reqId, { resolve, reject, timer });
      bc.postMessage({ ...payload, reqId });
    });
  }

  async function rpc(method, params, timeoutMs) {
    return callBrain({ type: 'rpc', method, params: params || {} }, timeoutMs);
  }

  function isTransitioning() {
    return Boolean(state.saving || state.connectionTransitioning);
  }

  function resetTelegramState() {
    state.tgOpGen += 1;
    state.tgStatus = null;
    state.tgBindToken = null;
    state.tgBusy = false;
    state.tgLoadedFor = '';
  }

  function resetMemberDeviceState() {
    state.devOpGen += 1;
    state.devStatus = null;
    state.devEnrollGrant = null;
    state.devBusy = false;
    state.devLoadedFor = '';
  }

  function applyIncoming(data) {
    if (!data) return;
    if (data.locale) state.locale = data.locale;
    if (data.prefs) state.prefs = { ...state.prefs, ...data.prefs };
    if (data.secretStatus) state.secretStatus = data.secretStatus;
    if (data.snapshot) {
      state.snapshot = data.snapshot;
      const conn = data.snapshot.connection || {};
      if (!state.configTouched && conn.status === 'unconfigured') {
        state.configOpen = true;
      }
      const connKey = `${conn.status}|${conn.serverUrl || ''}|${conn.memberEmail || ''}|${conn.tokenPrefix || ''}`;
      const identityChanged = Boolean(state.lastConnKey && connKey !== state.lastConnKey);
      state.lastConnKey = connKey;
      if (conn.status !== 'connected') {
        resetTelegramState();
        resetMemberDeviceState();
      } else {
        if (identityChanged) {
          resetTelegramState();
          resetMemberDeviceState();
        }
        if (!isTransitioning()) {
          if (state.configOpen && state.tgLoadedFor !== connKey) {
            state.tgLoadedFor = connKey;
            void loadTelegramStatus();
          }
          if (state.configOpen && state.devLoadedFor !== connKey) {
            state.devLoadedFor = connKey;
            void loadMemberDevices();
          }
        }
      }
    }
    state.loading = false;
  }

  // Focus snapshot & restore across full re-renders
  const FOCUS_ATTRS = ['data-focus-key', 'data-field', 'data-tg-pref', 'data-action', 'data-window', 'data-pool', 'data-display-mode'];
  function captureFocusSnapshot() {
    const active = document.activeElement;
    if (!active || !root || !root.contains(active)) return null;
    for (const attr of FOCUS_ATTRS) {
      const val = active.getAttribute(attr);
      if (val === null) continue;
      const snap = { attr, val };
      if (attr === 'data-field') {
        try {
          if (typeof active.selectionStart === 'number') {
            snap.selectionStart = active.selectionStart;
            snap.selectionEnd = active.selectionEnd;
          }
        } catch {
          // number input etc.
        }
      }
      return snap;
    }
    return null;
  }

  function restoreFocusSnapshot(snap) {
    if (!snap || !root) return;
    const nodes = root.querySelectorAll(`[${snap.attr}]`);
    for (const el of nodes) {
      if (el.getAttribute(snap.attr) !== snap.val || el.disabled) continue;
      try {
        el.focus({ preventScroll: true });
      } catch {
        el.focus();
      }
      if (snap.attr === 'data-field' && typeof snap.selectionStart === 'number' && typeof el.setSelectionRange === 'function') {
        try {
          el.setSelectionRange(snap.selectionStart, snap.selectionEnd ?? snap.selectionStart);
        } catch {
          // ignore
        }
      }
      return;
    }
  }

  if (bc) {
    bc.onmessage = (event) => {
      const msg = event && event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'locale-changed' && msg.locale) {
        state.locale = msg.locale;
        render();
        return;
      }
      if (msg.type === 'snapshot-updated') {
        applyIncoming(msg);
        // Defer background re-render while user is editing config inputs
        if (state.configOpen && state.draftDirty) return;
        render();
        return;
      }
      if (msg.type === 'rpc-reply' && msg.reqId && pendingReplies.has(msg.reqId)) {
        const entry = pendingReplies.get(msg.reqId);
        pendingReplies.delete(msg.reqId);
        clearTimeout(entry.timer);
        if (msg.ok) entry.resolve(msg.result);
        else entry.reject(new Error(msg.error || 'Request failed'));
      }
    };
  }

  async function loadTelegramStatus() {
    if (isTransitioning()) return;
    const gen = state.tgOpGen;
    try {
      const res = await rpc('telegram/status', {}, 15000);
      if (gen !== state.tgOpGen || isTransitioning()) return;
      state.tgStatus = res;
      render();
    } catch {
      // Non-fatal
    }
  }

  async function loadMemberDevices() {
    if (isTransitioning()) return;
    const gen = state.devOpGen;
    try {
      const res = await rpc('devices/list', {}, 15000);
      if (gen !== state.devOpGen || isTransitioning()) return;
      state.devStatus = res;
      render();
    } catch {
      // Non-fatal
    }
  }

  function renderMemberDevicesCard() {
    const zh = isZh();
    const ds = state.devStatus;
    const devices = ds && Array.isArray(ds.devices) ? ds.devices : [];
    const count = ds ? Number(ds.device_count || devices.length) : 0;
    const maxDev = ds ? Number(ds.max_member_devices || 0) : 0;
    const badgeText = !ds
      ? (zh ? '未加载' : 'Not loaded')
      : maxDev > 0
        ? `${count} / ${maxDev}`
        : (zh ? `${count} 台` : `${count}`);
    const badgeTone = !ds ? 'tone-muted' : maxDev > 0 && count >= maxDev ? 'tone-warn' : 'tone-ok';
    const policyConfirmed = typeof ds?.allow_member_self_enroll === 'boolean';
    const allowSelfEnroll = ds?.allow_member_self_enroll === true;
    const grant = state.devEnrollGrant;
    const devDisabled = state.devBusy || state.busy || isTransitioning();

    const rowsHtml = devices
      .map((d) => {
        const osPart = d.agent_os ? ` · ${d.agent_os}` : '';
        const lastPart = d.last_used_at ? formatRelativeTime(d.last_used_at) : '';
        return `<div class="aq-dev-row">
          <div class="aq-dev-meta">
            <div class="aq-dev-title">
              <span>${esc(d.client_type || 'client')}${esc(osPart)}</span>
              ${d.is_current ? `<span class="aq-mini-pill tone-ok">${esc(zh ? '当前' : 'Current')}</span>` : ''}
            </div>
            <div class="aq-field-hint aq-num">${esc(d.token_prefix || `#${d.id}`)}${lastPart ? ` · ${esc(lastPart)}` : ''}</div>
          </div>
          ${
            d.is_current
              ? ''
              : `<button type="button" class="aq-btn-ghost aq-btn-xs tone-danger" data-action="dev-revoke" data-token-id="${esc(d.id)}" data-focus-key="dev:revoke:${esc(d.id)}" ${devDisabled ? 'disabled' : ''}>${esc(zh ? '解绑' : 'Revoke')}</button>`
          }
        </div>`;
      })
      .join('');

    return `
      <div class="aq-tg-card aq-dev-card">
        <div class="aq-tg-head">
          <span class="aq-tg-title">${esc(zh ? '我的设备与新设备授权码' : 'My Devices & Enroll Grant')}</span>
          <span class="aq-mini-pill ${badgeTone} aq-num">${esc(badgeText)}</span>
        </div>
        <div class="aq-tg-actions">
          <button type="button" class="aq-btn-ghost aq-btn-xs" data-action="dev-grant" data-focus-key="dev:grant" ${devDisabled || !allowSelfEnroll ? 'disabled' : ''}>${esc(zh ? '生成 15 分钟授权码' : 'Generate 15m code')}</button>
          <button type="button" class="aq-btn-ghost aq-btn-xs" data-action="dev-refresh" data-focus-key="dev:refresh" ${devDisabled ? 'disabled' : ''}>${esc(zh ? '刷新设备' : 'Refresh')}</button>
        </div>
        ${
          policyConfirmed && !allowSelfEnroll
            ? `<div class="aq-field-hint">${esc(zh ? '站长已关闭成员自助签发授权码，请联系管理员获取。' : 'Self-service enroll grants are disabled by the admin.')}</div>`
            : ''
        }
        ${
          grant
            ? `<div class="aq-tg-token-box">
                 <div class="aq-field-hint">${esc(zh ? '一次性授权码（15 分钟有效，仅内存展示）：' : 'One-time enroll code (15 min, in-memory only):')}</div>
                 <code class="aq-tg-cmd">${esc(grant.enroll_token)}</code>
                 ${grant.at_device_limit ? `<div class="aq-field-hint aq-dev-warn">${esc(zh ? '已达单成员设备上限，请先解绑一台旧设备后再使用此授权码。' : 'Device limit reached; revoke an old device before binding a new one.')}</div>` : ''}
                 <button type="button" class="aq-btn-ghost aq-btn-xs" data-action="dev-copy" data-focus-key="dev:copy">${esc(zh ? '复制授权码' : 'Copy code')}</button>
               </div>`
            : ''
        }
        ${
          devices.length > 0
            ? `<div class="aq-dev-list">${rowsHtml}</div>`
            : ds
              ? `<div class="aq-field-hint">${esc(zh ? '暂无其他已绑定设备。' : 'No other bound devices.')}</div>`
              : ''
        }
      </div>
    `;
  }

  function renderTopBar(snap) {
    const zh = isZh();
    const conn = snap.connection || {};
    const badge = formatConnectionBadge(conn.status, conn.paused);
    const version = snap.pluginVersion || '0.1.30';
    const dotTitle = [
      conn.status === 'connected' && conn.carpoolName ? conn.carpoolName : '',
      badge.label,
      conn.memberEmail || '',
    ]
      .filter(Boolean)
      .join(' · ');

    return `
      <header class="aq-topbar">
        <div class="aq-topbar-row-brand">
          <div class="aq-brand-group">
            <span class="aq-status-dot tone-${badge.tone}" title="${esc(dotTitle)}" aria-label="${esc(dotTitle)}"></span>
            <span class="aq-brand">AGY Scout</span>
            <span class="aq-ver-badge aq-num" title="${esc(`v${version}`)}">v${esc(version)}</span>
          </div>
        </div>
        <div class="aq-topbar-row-actions">
          ${
            conn.status !== 'unconfigured'
              ? `<button type="button" class="aq-btn-icon aq-btn-wide" data-action="sync-official" data-focus-key="topbar:sync-official" title="${esc(zh ? '单次只读采集 agy usage --json 并上传官方余量' : 'Run read-only agy usage --json and upload official quota')}" ${state.syncingOfficial ? 'disabled' : ''}>
                   <span class="${state.syncingOfficial ? 'aq-spin' : ''}">${SVG.gauge}</span>
                   <span>${esc(state.syncingOfficial ? (zh ? '上传中…' : 'Syncing…') : (zh ? '官方余量' : 'Official'))}</span>
                 </button>`
              : ''
          }
          <button type="button" class="aq-btn-icon" data-action="sync-now" data-focus-key="topbar:sync-now" title="${esc(zh ? '立即扫描并同步' : 'Scan and sync now')}" ${state.syncing ? 'disabled' : ''}>
            <span class="${state.syncing ? 'aq-spin' : ''}">${SVG.refresh}</span>
            <span>${esc(zh ? '同步' : 'Sync')}</span>
          </button>
          <button type="button" class="aq-btn-icon ${state.configOpen ? 'is-active' : ''}" data-action="toggle-config" data-focus-key="topbar:toggle-config" title="${esc(zh ? '展开或收起配置与本机详情' : 'Toggle settings and diagnostics')}">
            ${SVG.settings}
            <span>${esc(zh ? '配置' : 'Config')}</span>
          </button>
        </div>
      </header>
    `;
  }

  function renderPlanStrip(snap) {
    const conn = snap.connection || {};
    if (conn.status === 'unconfigured') return '';
    const dash = snap.dashboard;
    const planName = dash && typeof dash.plan_name === 'string' ? dash.plan_name.trim() : '';
    const carpoolName = conn.carpoolName || '';
    if (!planName && !carpoolName) return '';
    const zh = isZh();
    const primary = planName ? `✦ ${planName}` : carpoolName;
    const secondary = planName ? carpoolName : '';
    const title = planName
      ? (dash && dash.plan_source === 'configured'
          ? (zh ? `${planName} · 车主已配置套餐名称` : `${planName} · Configured plan`)
          : (zh ? `${planName} · 按 Gemini 实测 7d 容量推算` : `${planName} · Inferred from 7d capacity`))
      : carpoolName;
    return `
      <div class="aq-plan-strip" title="${esc(title)}">
        <span class="aq-plan-name">${esc(primary)}</span>
        ${secondary ? `<span class="aq-plan-carpool">${esc(secondary)}</span>` : ''}
      </div>
    `;
  }

  function renderAlertStrip(snap) {
    const zh = isZh();
    const conn = snap.connection || {};
    if (conn.error) {
      return `<div class="aq-alert-strip tone-err" title="${esc(conn.error)}"><span class="aq-alert-strip-text">${esc(conn.error)}</span></div>`;
    }
    if (conn.status !== 'unconfigured' && conn.paused) {
      return `
        <div class="aq-alert-strip tone-warn">
          <span class="aq-alert-strip-text">${esc(zh ? '已暂停上报（仅保持心跳）' : 'Uploads paused (heartbeat only)')}</span>
          <button type="button" class="aq-btn-ghost aq-btn-xs" data-action="toggle-paused" data-focus-key="alert:toggle-paused">${esc(zh ? '恢复' : 'Resume')}</button>
        </div>
      `;
    }
    if (conn.status === 'connected' && snap.detectedAccount && snap.detectedAccount.matchStatus === 'mismatched') {
      return `
        <div class="aq-alert-strip tone-warn" title="${esc(zh ? '当前本机 AGY 登录账号与绑定邮箱不一致，非绑定账号调用已自动跳过' : 'Local AGY account differs from bound email; records skipped')}">
          <span class="aq-alert-strip-text">${esc(zh ? '本机登录非绑定账号 · 非拼车调用已自动跳过' : 'Local account mismatch · skipped')}</span>
        </div>
      `;
    }
    return '';
  }

  function renderMemberTelegramCard() {
    const zh = isZh();
    const tg = state.tgStatus;
    const botEnabled = tg ? Boolean(tg.bot_enabled) : true;
    const bound = Boolean(tg && tg.bound);
    const badgeText = !botEnabled
      ? (zh ? '未启用 Bot' : 'Bot disabled')
      : bound
        ? (zh ? `已绑定 · ${tg.tg_user_id_mask || 'TG'}` : `Bound · ${tg.tg_user_id_mask || 'TG'}`)
        : (zh ? '未绑定' : 'Not bound');
    const badgeTone = !botEnabled ? 'tone-muted' : bound ? 'tone-ok' : 'tone-warn';
    const prefs = (tg && tg.prefs) || { notify_alerts: true, notify_digest: true, notify_pool_low: true };
    const safeLink =
      state.tgBindToken && state.tgBindToken.deep_link && TG_DEEP_LINK_RE.test(state.tgBindToken.deep_link)
        ? state.tgBindToken.deep_link
        : '';

    const tgDisabled = state.tgBusy || state.busy || isTransitioning();
    return `
      <div class="aq-tg-card">
        <div class="aq-tg-head">
          <span class="aq-tg-title">${esc(zh ? '个人 Telegram 推送' : 'Personal Telegram Alerts')}</span>
          <span class="aq-mini-pill ${badgeTone}">${esc(badgeText)}</span>
        </div>
        <div class="aq-tg-toggles">
          <label class="aq-check-label">
            <input type="checkbox" data-tg-pref="notify_alerts" ${prefs.notify_alerts ? 'checked' : ''} ${tgDisabled ? 'disabled' : ''} />
            <span>${esc(zh ? '个人告警' : 'Alerts')}</span>
          </label>
          <label class="aq-check-label">
            <input type="checkbox" data-tg-pref="notify_digest" ${prefs.notify_digest ? 'checked' : ''} ${tgDisabled ? 'disabled' : ''} />
            <span>${esc(zh ? '个人日报' : 'Digest')}</span>
          </label>
          <label class="aq-check-label">
            <input type="checkbox" data-tg-pref="notify_pool_low" ${prefs.notify_pool_low ? 'checked' : ''} ${tgDisabled ? 'disabled' : ''} />
            <span>${esc(zh ? '共享池低水位' : 'Pool low')}</span>
          </label>
        </div>
        <div class="aq-tg-actions">
          <button type="button" class="aq-btn-ghost aq-btn-xs" data-action="tg-bind" data-focus-key="tg:bind" ${tgDisabled ? 'disabled' : ''}>${esc(bound ? (zh ? '换绑 TG' : 'Rebind TG') : (zh ? '生成绑定链接' : 'Generate link'))}</button>
          <button type="button" class="aq-btn-ghost aq-btn-xs" data-action="tg-refresh" data-focus-key="tg:refresh" ${tgDisabled ? 'disabled' : ''}>${esc(zh ? '刷新状态' : 'Refresh')}</button>
          ${bound ? `<button type="button" class="aq-btn-ghost aq-btn-xs tone-danger" data-action="tg-unbind" data-focus-key="tg:unbind" ${tgDisabled ? 'disabled' : ''}>${esc(zh ? '解绑' : 'Unbind')}</button>` : ''}
        </div>
        ${
          state.tgBindToken
            ? `<div class="aq-tg-token-box">
                 <div class="aq-field-hint">${esc(zh ? '一次性绑定指令（10 分钟有效，仅内存展示）：' : 'One-time bind command (10 min, in-memory only):')}</div>
                 <code class="aq-tg-cmd">${esc(state.tgBindToken.manual_command || `/bind ${state.tgBindToken.bind_token}`)}</code>
                 ${safeLink ? `<a class="aq-tg-link" href="${esc(safeLink)}">${esc(safeLink)}</a>` : ''}
               </div>`
            : ''
        }
      </div>
    `;
  }

  function renderConfigCard(snap) {
    if (!state.configOpen) return '';
    const zh = isZh();
    const conn = snap.connection || {};
    const stats = snap.stats || {};
    const det = snap.detectedAccount || {};
    const matchBanner = formatAccountMatchBanner(det.matchStatus, det.masked, det.source);
    const carpoolDisplay = conn.carpoolName || (conn.status === 'connected' ? (zh ? '已接入车队' : 'Connected') : (zh ? '尚未接入车队' : 'Not connected'));
    const memberDisplay = conn.memberEmail
      ? (conn.memberName && conn.memberName !== conn.memberEmail ? `${conn.memberName} · ${conn.memberEmail}` : conn.memberEmail)
      : (zh ? '未绑定个人 Google 邮箱' : 'No Google email bound');
    const saved = Boolean(state.secretStatus.carpool_code && state.secretStatus.carpool_code.saved);
    const tail = (state.secretStatus.carpool_code && state.secretStatus.carpool_code.tail) || '';

    return `
      <section class="aq-card">
        ${
          conn.status !== 'unconfigured'
            ? `<div class="aq-ops-box">
                 <div class="aq-identity-row">
                   <div class="aq-identity-main">
                     <div class="aq-carpool-line">
                       <span class="aq-carpool-name" title="${esc(carpoolDisplay)}">${esc(carpoolDisplay)}</span>
                       ${conn.memberRole === 'captain' ? `<span class="aq-tag aq-tag-captain">${esc(zh ? '车主' : 'Owner')}</span>` : ''}
                     </div>
                     <div class="aq-member-line" title="${esc(memberDisplay)}">${esc(memberDisplay)}</div>
                   </div>
                   <button type="button" class="aq-btn-icon" data-action="toggle-paused" data-focus-key="config:toggle-paused" title="${esc(conn.paused ? (zh ? '恢复后台自动上报' : 'Resume uploads') : (zh ? '暂停后台上报' : 'Pause uploads'))}">
                     ${conn.paused ? SVG.play : SVG.pause}
                     <span>${esc(conn.paused ? (zh ? '恢复' : 'Resume') : (zh ? '暂停' : 'Pause'))}</span>
                   </button>
                 </div>
                 <div class="aq-match-strip tone-${matchBanner.tone}" title="${esc(matchBanner.label)}">
                   <span class="aq-match-text">${esc(matchBanner.label)}</span>
                 </div>
                 <div class="aq-sync-meta aq-num">
                   <span>${esc(zh
                     ? `发现 ${stats.filesDiscovered || 0} · 已传 ${stats.syncedUsageTotal || 0} · 待传 ${stats.pendingUsage || 0} · 跳过 ${stats.filteredCount || 0}`
                     : `Logs ${stats.filesDiscovered || 0} · Synced ${stats.syncedUsageTotal || 0} · Pending ${stats.pendingUsage || 0} · Skipped ${stats.filteredCount || 0}`)}</span>
                   <span>${esc(formatRelativeTime(conn.lastSyncAt || conn.lastScanAt))}</span>
                 </div>
               </div>`
            : ''
        }

        <form class="aq-form" id="mv-config-form" autocomplete="off">
          <div class="aq-form-title">
            <span>${esc(zh ? '3 参数极简上车配置' : '3-Param Onboarding')}</span>
            <span class="aq-mini-pill ${saved ? 'tone-ok' : 'tone-muted'}">${esc(saved ? (tail ? (zh ? `拼车码已存 · ****${tail}` : `Code saved · ****${tail}`) : (zh ? '拼车码已存' : 'Code saved')) : (zh ? '未保存拼车码' : 'No code'))}</span>
          </div>

          <div class="aq-field">
            <label for="mv-serverUrl">${esc(zh ? '拼车服务端域名 / 地址' : 'Server URL')}</label>
            <input id="mv-serverUrl" class="aq-input" type="text" data-field="serverUrl" value="${esc(state.prefs.serverUrl || '')}" placeholder="gg.example.com" />
            <span class="aq-field-hint">${esc(zh ? '仅填域名自动补 https:// 并去末尾 /' : 'Auto-prefixes https:// when omitted')}</span>
          </div>

          <div class="aq-field">
            <label for="mv-carpoolCode">${esc(zh ? '拼车码（存入系统安全保险库）' : 'Carpool Code (OS Safe Vault)')}</label>
            <input id="mv-carpoolCode" class="aq-input aq-input-mono" type="password" data-field="carpoolCode" placeholder="${esc(saved ? (zh ? '已保存（留空保留原拼车码）' : 'Saved (leave blank to keep)') : 'AGYS-XXXX-XXXX-XXXX')}" />
          </div>

          <div class="aq-field">
            <label for="mv-email">${esc(zh ? '我的 Google 邮箱' : 'Google Email')}</label>
            <input id="mv-email" class="aq-input" type="email" data-field="email" value="${esc(state.prefs.email || '')}" placeholder="member@gmail.com" />
            <span class="aq-field-hint">${esc(zh ? '用于车队身份合并，且作为本机 AGY 日志过滤白名单' : 'Used for identity binding and strict local log filtering')}</span>
          </div>

          <div class="aq-form-row">
            <label class="aq-check-label">
              <input id="mv-statusBarEnabled" type="checkbox" data-field="statusBarEnabled" ${state.prefs.statusBarEnabled !== false ? 'checked' : ''} />
              <span>${esc(zh ? '状态栏显示 7d 摘要' : 'Show 7d in status bar')}</span>
            </label>
            <div class="aq-interval-wrap">
              <span>${esc(zh ? '间隔' : 'Interval')}</span>
              <input id="mv-syncIntervalSec" class="aq-input aq-input-sm aq-num" type="number" min="10" max="300" step="1" data-field="syncIntervalSec" value="${esc(state.prefs.syncIntervalSec || 15)}" />
              <span>${esc(zh ? '秒' : 's')}</span>
            </div>
          </div>

          <div class="aq-toggle-card">
            <div class="aq-toggle-card-head">
              <label class="aq-check-label aq-check-strong">
                <input id="mv-syncOfficialQuota" type="checkbox" data-field="syncOfficialQuota" ${state.prefs.syncOfficialQuota ? 'checked' : ''} />
                <span>${esc(zh ? '自动低频上传官方余量 (agy usage)' : 'Auto-sync official quota')}</span>
              </label>
              <button type="button" class="aq-btn-ghost aq-btn-xs" data-action="sync-official" data-focus-key="config:sync-official" ${state.syncingOfficial ? 'disabled' : ''}>${esc(state.syncingOfficial ? (zh ? '上传中…' : 'Syncing…') : (zh ? '上传官方余量' : 'Sync now'))}</button>
            </div>
            <div class="aq-field-hint">${esc(zh ? '全车只需 1 人开启，默认关闭；有新用量 ≥30 分钟、reset_time 到点自动补查，空闲 60 分钟兜底检测重置' : 'Default off; ≥30m on usage, auto-check on reset_time, 60m idle fallback')}</div>
          </div>

          <div class="aq-form-actions">
            <button type="submit" class="aq-btn-primary" data-focus-key="config:submit" ${state.saving ? 'disabled' : ''}>${esc(state.saving ? (zh ? '正在连接…' : 'Connecting…') : (zh ? '保存并自动上车' : 'Save & Connect'))}</button>
            ${
              conn.status !== 'unconfigured'
                ? `<button type="button" class="aq-btn-ghost" data-action="rescan" data-focus-key="config:rescan" ${state.syncing ? 'disabled' : ''}>${esc(zh ? '全量重扫' : 'Rescan')}</button>
                   <button type="button" class="aq-btn-ghost tone-danger" data-action="disconnect" data-focus-key="config:disconnect" ${state.busy ? 'disabled' : ''}>${esc(zh ? '断开' : 'Disconnect')}</button>`
                : ''
            }
          </div>

          <div class="aq-field">
            <label for="mv-enrollToken">${esc(zh ? '一次性授权码重绑（仅 401 后使用，用后即焚）' : 'One-time enroll token rebind (cleared immediately)')}</label>
            <div class="aq-rebind-row">
              <input id="mv-enrollToken" type="password" class="aq-input aq-input-mono" data-field="enrollToken" placeholder="agys_enr_..." />
              <button type="button" class="aq-btn-ghost aq-btn-xs" data-action="rebind" data-focus-key="config:rebind">${esc(zh ? '授权码重绑' : 'Rebind')}</button>
            </div>
          </div>

          <div class="aq-privacy-note">
            ${esc(zh
              ? '纯只读扫描本地日志：仅上传脱敏 Token 计数，绝不读取对话正文、代码路径或非绑定账号信息。'
              : 'Read-only local scan: uploads anonymized token counts only—never prompts, paths, or other accounts.')}
          </div>
          ${conn.status !== 'unconfigured' ? renderMemberTelegramCard() : ''}
          ${conn.status !== 'unconfigured' ? renderMemberDevicesCard() : ''}
        </form>
      </section>
    `;
  }

  function renderSharedPoolHero(pool, geminiPool, claudePool, enabledMembers, displayMode) {
    const zh = isZh();
    const memberDivisor = Math.max(1, enabledMembers);
    const isClaudeOnly = pool === 'claude_gpt';
    const primaryPool = isClaudeOnly ? claudePool : geminiPool;
    const primaryLabel = isClaudeOnly
      ? (zh ? 'Claude & GPT 共享池' : 'Claude & GPT Pool')
      : (zh ? 'Gemini 共享池' : 'Gemini Pool');
    const primaryDotTone = isClaudeOnly ? 'tone-claude' : 'tone-gemini';

    const costUsd = Number((primaryPool && (primaryPool.cost_usd ?? primaryPool.spent_usd)) || 0);
    const refCapUsd = Number((primaryPool && (primaryPool.reference_cap_usd ?? primaryPool.cap_usd)) || 0);
    const disp = resolvePoolDisplayState(primaryPool, displayMode);
    const hasOfficial = disp.hasOfficial;
    const capSource = primaryPool && primaryPool.cap_source;
    const capConfidence = primaryPool && primaryPool.cap_confidence;
    const samplePct =
      primaryPool && typeof primaryPool.calibrated_sample_pct === 'number' && Number.isFinite(primaryPool.calibrated_sample_pct)
        ? primaryPool.calibrated_sample_pct
        : 0;
    const isCalibrated = capSource === 'calibrated';
    const isEstimated = capSource === 'estimated';
    const hasDynamicCap = isCalibrated || isEstimated;
    const capLabelText = isCalibrated
      ? (zh ? '实测满池' : 'Calibrated')
      : isEstimated
        ? (capConfidence === 'historical' ? (zh ? '沿用上周期' : 'Baseline') : (zh ? '推算满池' : 'Estimated'))
        : (zh ? '待用量推算' : 'Ref cap');
    const perMemberLabelText = isCalibrated
      ? (zh ? '人均可用' : 'Per member')
      : isEstimated
        ? (zh ? '人均推算' : 'Est / member')
        : (zh ? '人均参考' : 'Ref / member');
    const capTooltip = describeCapSource(capSource, capConfidence, samplePct);
    const impliedUsd =
      hasDynamicCap && primaryPool && typeof primaryPool.implied_pool_usd === 'number' && primaryPool.implied_pool_usd > 0
        ? primaryPool.implied_pool_usd
        : hasDynamicCap && primaryPool && typeof primaryPool.effective_cap_usd === 'number' && primaryPool.effective_cap_usd > 0
          ? primaryPool.effective_cap_usd
          : 0;
    const effectivePoolUsd = impliedUsd > 0 ? impliedUsd : Number((primaryPool && primaryPool.effective_cap_usd) || refCapUsd);
    const perMemberUsd = effectivePoolUsd > 0 ? effectivePoolUsd / memberDivisor : 0;
    const resetIso = hasOfficial && primaryPool ? (primaryPool.official_reset_at || primaryPool.reset_time || '') : '';
    const resetShort = formatResetShort(resetIso);
    const resetCountdown = formatResetCountdown(resetIso);
    const metaSummary = formatPoolMetaSummary(primaryPool, { omitReset: Boolean(hasOfficial && resetCountdown) });
    const primaryWin = primaryPool && (primaryPool.window || primaryPool.window_key);
    const isTodayLedger = !hasOfficial && primaryWin === 'today';
    const is30dLedger = !hasOfficial && primaryWin === '30d';
    const isLedger = isTodayLedger || is30dLedger;
    const totalBothCost = Number((geminiPool && geminiPool.cost_usd) || 0) + Number((claudePool && claudePool.cost_usd) || 0);
    const primarySharePct = pool === 'all' && totalBothCost > 0 ? clampProgressPct((costUsd / totalBothCost) * 100) : costUsd > 0 ? 100 : 0;

    const sourceLabel = isLedger
      ? (zh ? '账单统计' : 'Ledger')
      : hasOfficial
        ? isCalibrated
          ? (primaryPool.quota_source === 'manual_official' ? (zh ? '手填校准' : 'Manual cal') : (zh ? 'CLI 校准' : 'CLI cal'))
          : isEstimated
            ? (capConfidence === 'historical' ? (zh ? '沿用基线' : 'Baseline') : (zh ? '用量推算' : 'Estimated'))
            : (primaryPool.quota_source === 'manual_official' ? (zh ? '手填参考' : 'Manual ref') : (zh ? 'CLI 参考' : 'CLI ref'))
        : (zh ? '静态参考' : 'Static ref');

    const heroFootText = isTodayLedger
      ? [formatPoolCycleResetTag(primaryPool), zh ? '自然日账单 · 不随周重置清零' : 'Calendar day ledger', zh ? `参考日均 ${formatUsdCompact(refCapUsd)}` : `Ref/day ${formatUsdCompact(refCapUsd)}`]
          .filter(Boolean)
          .join(' · ')
      : is30dLedger
        ? [formatPoolCycleResetTag(primaryPool), zh ? '纯消费台账 · 不触发 Bot 告警' : '30d ledger · no alerts', zh ? `参考月均 ${formatUsdCompact(refCapUsd)}` : `Ref/mo ${formatUsdCompact(refCapUsd)}`]
            .filter(Boolean)
            .join(' · ')
        : formatPoolFootLine(primaryPool, hasOfficial, costUsd, disp.usedPct, refCapUsd, displayMode);

    const heroFillCls = isLedger
      ? (isClaudeOnly ? 'tone-claude' : 'tone-accent')
      : (disp.tone === 'ok' ? (isClaudeOnly ? 'tone-claude' : 'tone-accent') : `tone-${disp.tone}`);

    let claudeSubHtml = '';
    if (pool === 'all' && claudePool) {
      if (isLedger) {
        const cCost = Number(claudePool.cost_usd || 0);
        const cShare = totalBothCost > 0 ? clampProgressPct((cCost / totalBothCost) * 100) : 0;
        const cResetTag = formatPoolCycleResetTag(claudePool);
        const rightText = `${isTodayLedger ? (zh ? '今日' : 'Today') : '30d'} · ${formatUsd(cCost)} (${formatPercent(cShare)})`;
        claudeSubHtml = `
          <div class="aq-subpool-row">
            <span class="aq-subpool-name"><span class="aq-pool-dot tone-claude"></span>${esc(zh ? 'Claude 池' : 'Claude')}</span>
            <div class="aq-subpool-bar-wrap"><div class="aq-bar-track aq-bar-thin"><div class="aq-bar-fill tone-claude" style="width:${cShare}%"></div></div></div>
            <span class="aq-subpool-val aq-num">${esc(rightText)}</span>
            ${hasCapMismatch(claudePool) ? `<span class="aq-mini-pill tone-warn aq-mismatch-pill" title="${esc(metaSummary.mismatchTitle)}">${esc(metaSummary.mismatchLabel)}</span>` : ''}
            ${cResetTag ? `<span class="aq-subpool-val aq-num aq-subpool-reset">${esc(cResetTag)}</span>` : ''}
          </div>
        `;
      } else {
        const cDisp = resolvePoolDisplayState(claudePool, displayMode);
        const cFillCls = cDisp.tone === 'ok' ? 'tone-claude' : `tone-${cDisp.tone}`;
        const cTag = resolveCapTag(claudePool.cap_source);
        const cHasDyn = claudePool.cap_source === 'calibrated' || claudePool.cap_source === 'estimated';
        const cImplied =
          cHasDyn && typeof claudePool.implied_pool_usd === 'number' && claudePool.implied_pool_usd > 0
            ? claudePool.implied_pool_usd
            : cHasDyn && typeof claudePool.effective_cap_usd === 'number' && claudePool.effective_cap_usd > 0
              ? claudePool.effective_cap_usd
              : 0;
        const cResetTag = formatPoolCycleResetTag(claudePool);
        const cCapPart = cImplied > 0 ? `${cTag} ${formatUsdCompact(cImplied)}` : `${zh ? '参' : 'Ref'} ${formatUsdCompact(claudePool.cap_usd)}`;
        const rightText = `${cDisp.subBadgePrefix} · ${formatUsd(claudePool.cost_usd)} / ${cCapPart}`;
        const cResetCd =
          claudePool.official_available && claudePool.official_reset_at
            ? formatResetCountdown(claudePool.official_reset_at)
            : '';
        const cResetAbs =
          claudePool.official_available && claudePool.official_reset_at
            ? formatResetShort(claudePool.official_reset_at)
            : '';
        const cResetPart = cResetCd && cResetAbs ? `${cResetCd} (${cResetAbs})` : cResetCd || cResetAbs;
        claudeSubHtml = `
          <div class="aq-subpool-row">
            <span class="aq-subpool-name"><span class="aq-pool-dot tone-claude"></span>${esc(zh ? 'Claude 池' : 'Claude')}</span>
            <div class="aq-subpool-bar-wrap"><div class="aq-bar-track aq-bar-thin"><div class="aq-bar-fill ${cFillCls}" style="width:${cDisp.barWidthPct}%"></div></div></div>
            <span class="aq-subpool-val aq-num">${esc(rightText)}</span>
            ${hasCapMismatch(claudePool) ? `<span class="aq-mini-pill tone-warn aq-mismatch-pill" title="${esc(metaSummary.mismatchTitle)}">${esc(metaSummary.mismatchLabel)}</span>` : ''}
            ${cResetTag ? `<span class="aq-subpool-val aq-num aq-subpool-reset" title="${esc(cResetTag)}">${esc(cResetTag)}</span>` : ''}
            ${cResetCd ? `<span class="aq-subpool-cd aq-num" data-reset-iso="${esc(claudePool.official_reset_at || '')}" title="${esc(cResetPart)}">${SVG.clock}<span class="aq-hero-reset-cd">${esc(cResetCd)}</span></span>` : ''}
          </div>
        `;
      }
    }

    const displayCap = hasDynamicCap && impliedUsd > 0 ? impliedUsd : refCapUsd;
    const refPillText =
      hasDynamicCap && refCapUsd > 0 && Math.abs(displayCap - refCapUsd) > 0.5
        ? `${zh ? '参' : 'Ref'} ${formatUsdRefBadge(refCapUsd)}`
        : !hasDynamicCap && refCapUsd > 0
          ? (zh ? '参考' : 'Ref')
          : '';
    const line1Right =
      capConfidence === 'early' && samplePct > 0
        ? (zh ? `推算样本 ${samplePct.toFixed(1)}%` : `Sample ${samplePct.toFixed(1)}%`)
        : capConfidence === 'historical'
          ? (zh ? '沿用上周期基线' : 'Previous baseline')
          : displayMode === 'used'
            ? (zh ? `剩余 ${formatPercent(disp.remainingPct)}` : `${formatPercent(disp.remainingPct)} left`)
            : (zh ? `已用 ${formatPercent(disp.usedPct)}` : `${formatPercent(disp.usedPct)} used`);
    const lastResetLine = formatPoolLastResetLine(primaryPool);
    const srcRaw =
      primaryPool
        ? (primaryPool.official_source || primaryPool.source || (hasOfficial ? primaryPool.quota_source : ''))
        : '';
    const srcLabel = !isLedger ? formatOfficialSourceLabel(srcRaw) : '';

    return `
      <section class="aq-card aq-hero-card">
        <div class="aq-hero-head">
          <div class="aq-hero-title-wrap">
            <span class="aq-pool-dot ${primaryDotTone}"></span>
            <span class="aq-hero-title">${esc(primaryLabel)}</span>
            <span class="aq-mini-pill ${!isLedger && hasOfficial ? 'tone-ok' : 'tone-muted'}${!isLedger && hasDynamicCap ? ' has-info' : ''}" title="${esc(metaSummary.full)}">${esc(sourceLabel)}${!isLedger && hasDynamicCap ? SVG.info : ''}</span>
            ${!isLedger && metaSummary.mismatch ? `<span class="aq-mini-pill tone-warn aq-mismatch-pill" title="${esc(metaSummary.mismatchTitle)}">${esc(metaSummary.mismatchLabel)}</span>` : ''}
          </div>
          ${
            isLedger
              ? `<span class="aq-hero-reset aq-num">${esc(isTodayLedger ? (zh ? '自然日账单' : 'Today ledger') : (zh ? '近 30 天台账' : '30d ledger'))}</span>`
              : hasOfficial
                ? resetCountdown
                  ? `<div class="aq-hero-reset-stack" data-reset-iso="${esc(resetIso)}" title="${esc(resetShort || resetCountdown)}">
                       <span class="aq-hero-reset-cd-row">${SVG.clock}<span class="aq-hero-reset-cd">${esc(resetCountdown)}</span></span>
                       ${resetShort ? `<span class="aq-hero-reset-abs aq-num">${esc(zh ? `下次 ${resetShort}` : `Next ${resetShort}`)}</span>` : ''}
                     </div>`
                  : `<span class="aq-hero-reset aq-num">${esc(zh ? '实时校准' : 'Calibrated')}</span>`
                : `<button type="button" class="aq-btn-ghost aq-btn-xs" data-action="sync-official" data-focus-key="hero:sync-official" ${state.syncingOfficial ? 'disabled' : ''}>${esc(state.syncingOfficial ? (zh ? '上传中…' : 'Syncing…') : (zh ? '上传官方余量' : 'Sync official'))}</button>`
          }
        </div>

        <div class="aq-hero-body">
          <div class="aq-hero-primary">
            <span class="aq-hero-big ${isLedger ? 'tone-ok' : `tone-${disp.tone}`} aq-num">${esc(isLedger ? formatUsd(costUsd) : disp.heroPctText)}</span>
            <span class="aq-hero-big-label">${esc(isTodayLedger ? (zh ? '今日累计消费' : 'Today spend') : is30dLedger ? (zh ? '30d 累计消费' : '30d spend') : disp.heroLabelText)}</span>
          </div>
          <div class="aq-hero-caps">
            ${
              isLedger
                ? `<div class="aq-hero-cap-item">
                     <span class="aq-hero-cap-label">${esc(zh ? '人均累计' : 'Per member')}</span>
                     <span class="aq-hero-cap-val aq-num">${esc(formatUsd(costUsd / memberDivisor))}</span>
                   </div>
                   <div class="aq-hero-cap-item">
                     <span class="aq-hero-cap-label">${esc(isTodayLedger ? (zh ? '参考日均' : 'Ref/day') : (zh ? '参考月均' : 'Ref/mo'))}</span>
                     <span class="aq-hero-cap-val aq-num">${esc(formatUsdCompact(effectivePoolUsd))}</span>
                   </div>`
                : hasOfficial
                  ? `<div class="aq-hero-cap-item" title="${esc(capTooltip)}">
                       <span class="aq-hero-cap-label">${esc(capLabelText)}</span>
                       <span class="aq-hero-cap-val aq-num">${esc(impliedUsd > 0 ? `≈ ${formatUsdCompact(impliedUsd)}` : formatUsdCompact(refCapUsd))}</span>
                     </div>
                     <div class="aq-hero-cap-item">
                       <span class="aq-hero-cap-label">${esc(perMemberLabelText)}</span>
                       <span class="aq-hero-cap-val aq-num">${esc(impliedUsd > 0 ? `≈ ${formatUsdCompact(perMemberUsd)}` : formatUsdCompact(perMemberUsd))}</span>
                     </div>`
                  : `<div class="aq-hero-cap-item">
                       <span class="aq-hero-cap-label">${esc(zh ? '全车已报' : 'Reported')}</span>
                       <span class="aq-hero-cap-val aq-num">${esc(formatUsd(costUsd))}</span>
                     </div>
                     <div class="aq-hero-cap-item">
                       <span class="aq-hero-cap-label">${esc(zh ? '人均参考' : 'Ref / member')}</span>
                       <span class="aq-hero-cap-val aq-num">${esc(formatUsdCompact(perMemberUsd))}</span>
                     </div>`
            }
          </div>
        </div>

        <div class="aq-bar-track">
          <div class="aq-bar-fill ${heroFillCls}" style="width:${isLedger ? primarySharePct : disp.barWidthPct}%"></div>
        </div>

        ${
          isLedger
            ? `<div class="aq-hero-foot aq-num">
                 <span class="aq-hero-foot-text" title="${esc(heroFootText)}">${esc(heroFootText)}</span>
               </div>`
            : `<div class="aq-hero-meta-strip aq-num" title="${esc(metaSummary.full)}">
                 <div class="aq-pool-meta-line">
                   <span class="aq-pool-meta-left">
                     <span class="aq-pool-meta-spent">${esc(formatUsd(costUsd))}</span>
                     <span class="aq-pool-meta-sep">/</span>
                     <span class="aq-pool-meta-cap">${esc(formatUsdPoolCap(displayCap))}</span>
                     ${refPillText ? `<span class="aq-pool-meta-ref-pill" title="${esc(refCapUsd > 0 ? (zh ? `静态参考上限 ${formatUsd(refCapUsd)}` : `Ref cap ${formatUsd(refCapUsd)}`) : '')}">${esc(refPillText)}</span>` : ''}
                   </span>
                   <span class="aq-pool-meta-right">${esc(line1Right)}</span>
                 </div>
                 ${
                   lastResetLine || srcLabel
                     ? `<div class="aq-pool-meta-line is-sub">
                          ${lastResetLine ? `<span class="aq-pool-meta-left">${SVG.resetIcon}<span class="aq-pool-meta-reset-text">${esc(lastResetLine)}</span></span>` : ''}
                          ${srcLabel ? `<span class="aq-pool-meta-right${lastResetLine ? '' : ' is-solo'}"><span class="aq-micro-pill">${esc(srcLabel)}</span></span>` : ''}
                        </div>`
                     : ''
                 }
               </div>`
        }
        ${claudeSubHtml}
      </section>
    `;
  }

  function renderSelfFocusStrip(win, pool, members, memberEmail, displayMode) {
    const zh = isZh();
    const normEmail = String(memberEmail || '').trim().toLowerCase();
    const selfCard =
      members.find((m) => m.is_self) ||
      (normEmail ? members.find((m) => String(m.email || '').trim().toLowerCase() === normEmail) : null);
    if (!selfCard) return '';

    const q = resolveMemberDisplayState(selfCard, displayMode);
    const dualG = selfCard.pool_quotas && selfCard.pool_quotas.gemini;
    const dualC = selfCard.pool_quotas && selfCard.pool_quotas.claude_gpt;

    if (win === '30d' || win === 'today') {
      const isDualLedger = pool === 'all' && Boolean(dualG && dualC);
      return `
        <section class="aq-self-focus">
          <div class="aq-self-left">
            <div class="aq-self-kicker-row">
              <span class="aq-self-kicker">${esc(formatSelfFocusTitle(win))}</span>
              <span class="aq-self-name">· ${esc(selfCard.name)}</span>
            </div>
            <div class="aq-self-money">
              <span class="aq-self-cost aq-num">${esc(formatUsd(selfCard.cost_usd))}</span>
              <span class="aq-self-cap aq-num">${esc(win === 'today' ? (zh ? '自然日账单' : 'Today ledger') : (zh ? '纯账单记录' : 'Ledger only'))}</span>
            </div>
          </div>
          <div class="aq-self-ratios${isDualLedger ? ' is-dual' : ''}">
            ${
              isDualLedger
                ? `<div class="aq-self-metric"><span class="aq-self-pct tone-gemini aq-num">${esc(formatUsd(dualG.spent_usd))}</span><span class="aq-self-pct-label">${esc(zh ? 'G 累计' : 'G total')}</span></div>
                   <div class="aq-self-metric"><span class="aq-self-pct tone-claude aq-num">${esc(formatUsd(dualC.spent_usd))}</span><span class="aq-self-pct-label">${esc(zh ? 'C 累计' : 'C total')}</span></div>
                   <span class="aq-self-sep" aria-hidden="true"></span>
                   <div class="aq-self-metric"><span class="aq-self-pct tone-accent aq-num">${esc(formatPercent(q.teamSharePct))}</span><span class="aq-self-pct-label">${esc(zh ? '占全队' : 'Share')}</span></div>`
                : `<div class="aq-self-metric"><span class="aq-self-pct tone-accent aq-num">${esc(formatPercent(q.teamSharePct))}</span><span class="aq-self-pct-label">${esc(zh ? '占全队' : 'Share')}</span></div>
                   <span class="aq-self-sep" aria-hidden="true"></span>
                   <div class="aq-self-metric"><span class="aq-self-pct tone-muted aq-num">${esc(formatPercent(selfCard.share_pct))}</span><span class="aq-self-pct-label">${esc(zh ? '均摊基准' : 'Target')}</span></div>`
            }
          </div>
        </section>
      `;
    }

    if (pool === 'all' && dualG && dualC) {
      const gDisp = resolvePoolQuotaDisplay(dualG, displayMode, 'gemini');
      const cDisp = resolvePoolQuotaDisplay(dualC, displayMode, 'claude_gpt');
      const refWord = zh ? '参' : 'Ref ';
      const capText = `G ${gDisp.hasDynamicCap ? `${gDisp.capTag}≈` : refWord}${formatUsdCompact(dualG.cap_usd)} · C ${cDisp.hasDynamicCap ? `${cDisp.capTag}≈` : refWord}${formatUsdCompact(dualC.cap_usd)}`;
      return `
        <section class="aq-self-focus">
          <div class="aq-self-left">
            <div class="aq-self-kicker-row">
              <span class="aq-self-kicker">${esc(formatSelfFocusTitle(win))}</span>
              <span class="aq-self-name">· ${esc(selfCard.name)}</span>
            </div>
            <div class="aq-self-money">
              <span class="aq-self-cost aq-num">${esc(formatUsd(selfCard.cost_usd))}</span>
              <span class="aq-self-cap aq-num">${esc(capText)}</span>
            </div>
          </div>
          <div class="aq-self-ratios is-dual">
            <div class="aq-self-metric"><span class="aq-self-pct tone-${gDisp.tone} aq-num">${esc(gDisp.focusValueText)}</span><span class="aq-self-pct-label">${esc(gDisp.shortMetricLabel)}</span></div>
            <div class="aq-self-metric"><span class="aq-self-pct tone-${cDisp.tone} aq-num">${esc(cDisp.focusValueText)}</span><span class="aq-self-pct-label">${esc(cDisp.shortMetricLabel)}</span></div>
            <span class="aq-self-sep" aria-hidden="true"></span>
            <div class="aq-self-metric"><span class="aq-self-pct tone-accent aq-num">${esc(formatPercent(q.teamSharePct))}</span><span class="aq-self-pct-label">${esc(zh ? '占全队' : 'Share')}</span></div>
          </div>
        </section>
      `;
    }

    const capText = q.hasDynamicCap
      ? `/ ${zh ? `个人${q.capTag} ≈` : `${q.capTag} ≈`} ${formatUsdCompact(q.effectiveCapUsd)}`
      : `/ ${zh ? '个人参考' : 'Ref'} ${formatUsdCompact(q.effectiveCapUsd)}`;
    const focusVal = q.isRemaining ? (q.isOver ? `+${formatPercent(q.overPct)}` : formatPercent(q.remainingPct)) : formatPercent(q.effectiveUsedPct);
    const focusLbl = q.isRemaining ? (q.isOver ? (zh ? '个人超额' : 'Over') : (zh ? '个人剩余' : 'Left')) : (zh ? '个人已用' : 'Used');
    return `
      <section class="aq-self-focus">
        <div class="aq-self-left">
          <div class="aq-self-kicker-row">
            <span class="aq-self-kicker">${esc(formatSelfFocusTitle(win))}</span>
            <span class="aq-self-name">· ${esc(selfCard.name)}</span>
          </div>
          <div class="aq-self-money">
            <span class="aq-self-cost aq-num">${esc(formatUsd(selfCard.cost_usd))}</span>
            <span class="aq-self-cap aq-num">${esc(capText)}</span>
          </div>
        </div>
        <div class="aq-self-ratios">
          <div class="aq-self-metric"><span class="aq-self-pct tone-${q.tone} aq-num">${esc(focusVal)}</span><span class="aq-self-pct-label">${esc(focusLbl)}</span></div>
          <span class="aq-self-sep" aria-hidden="true"></span>
          <div class="aq-self-metric"><span class="aq-self-pct tone-accent aq-num">${esc(formatPercent(q.teamSharePct))}</span><span class="aq-self-pct-label">${esc(zh ? '占全队' : 'Share')}</span></div>
        </div>
      </section>
    `;
  }

  function renderDetailPoolRow(pq, key, displayMode) {
    const zh = isZh();
    const disp = resolvePoolQuotaDisplay(pq, displayMode, key);
    const letter = key === 'claude_gpt' ? 'C' : 'G';
    const idleMuted = !disp.isRemaining && disp.usedPct <= 0.001;
    const tone = idleMuted ? 'muted' : disp.tone;
    const pctText = formatPercent(disp.isRemaining ? disp.remainingPct : disp.usedPct);
    const capText = disp.isRemaining
      ? disp.isOver
        ? `${zh ? '超' : '+'} ${formatUsd(Math.max(0, Number(pq.spent_usd) - Number(pq.cap_usd)))}`
        : `${zh ? '剩' : 'L'} ${formatUsdCompact(disp.remainingUsd)}`
      : `${formatUsdCompact(pq.spent_usd)}/${formatUsdCompact(pq.cap_usd)}`;
    const title = `${key === 'claude_gpt' ? 'Claude' : 'Gemini'} ${disp.capNote} · ${formatUsd(pq.spent_usd)} / ${formatUsd(pq.cap_usd)} (${formatPercent(disp.usedPct)})`;
    return `<div class="aq-mc-hrow" title="${esc(title)}">
      <span class="aq-mc-hrow-label">${esc(`${letter} ${disp.capTag}`)}</span>
      <div class="aq-bar-track aq-bar-thin"><div class="aq-bar-fill tone-${esc(tone)}" style="width:${disp.barWidthPct}%"></div></div>
      <span class="aq-mc-hrow-val aq-num"><span class="aq-mc-hrow-pct tone-${esc(tone)}">${esc(pctText)}</span><span class="aq-mc-hrow-cap">${esc(capText)}</span></span>
    </div>`;
  }

  function renderDetailLedgerRow(spentUsd, memberTotalUsd, key) {
    const spent = Number.isFinite(spentUsd) && spentUsd > 0 ? spentUsd : 0;
    const share = memberTotalUsd > 0 ? clampProgressPct((spent / memberTotalUsd) * 100) : 0;
    const letter = key === 'claude_gpt' ? 'C' : 'G';
    const tone = spent <= 0.001 ? 'muted' : key === 'claude_gpt' ? 'claude' : 'gemini';
    return `<div class="aq-mc-hrow">
      <span class="aq-mc-hrow-label">${esc(`${letter} ${isZh() ? '累计' : 'sum'}`)}</span>
      <div class="aq-bar-track aq-bar-thin"><div class="aq-bar-fill tone-${esc(tone)}" style="width:${share}%"></div></div>
      <span class="aq-mc-hrow-val aq-num"><span class="aq-mc-hrow-pct tone-${esc(tone)}">${esc(formatPercent(share))}</span><span class="aq-mc-hrow-cap">${esc(formatUsdCompact(spent))}</span></span>
    </div>`;
  }

  function renderDetailShareRow(q) {
    const zh = isZh();
    const width = clampProgressPct(q.teamSharePct);
    const title = zh
      ? `占全队 ${formatPercent(q.teamSharePct)} · 均摊基准 ${formatPercent(q.benchmarkPct)}`
      : `Team share ${formatPercent(q.teamSharePct)} · Target ${formatPercent(q.benchmarkPct)}`;
    return `<div class="aq-mc-hrow" title="${esc(title)}">
      <span class="aq-mc-hrow-label">${esc(zh ? '占全队' : 'Share')}</span>
      <div class="aq-bar-track aq-bar-thin has-benchmark">
        <div class="aq-bar-fill tone-accent" style="width:${width}%"></div>
        ${q.benchmarkPct > 0 ? `<span class="aq-benchmark" style="left:${q.benchmarkPct}%"></span>` : ''}
      </div>
      <span class="aq-mc-hrow-val aq-num"><span class="aq-mc-hrow-pct tone-accent">${esc(formatPercent(q.teamSharePct))}</span><span class="aq-mc-hrow-cap">${esc(`${zh ? '均' : 'T'} ${Math.round(q.benchmarkPct)}%`)}</span></span>
    </div>`;
  }

  function renderMemberCard(member, displayMode, pool, win) {
    const zh = isZh();
    const isLedger = win === '30d' || win === 'today';
    const q = resolveMemberDisplayState(member, displayMode);
    const hb = formatHeartbeatLabel(member.heartbeat_status);
    const dualG = member.pool_quotas && member.pool_quotas.gemini;
    const dualC = member.pool_quotas && member.pool_quotas.claude_gpt;
    const isDual = pool === 'all' && Boolean(dualG && dualC);
    const rules = toGuardrailRuleViews(member.rule_statuses);

    const gDisp = dualG ? resolvePoolQuotaDisplay(dualG, displayMode, 'gemini') : null;
    const cDisp = dualC ? resolvePoolQuotaDisplay(dualC, displayMode, 'claude_gpt') : null;
    const singlePq = (pool === 'claude_gpt' ? dualC : dualG) || dualG || dualC || null;
    const singleKey = singlePq && singlePq === dualC && dualC ? 'claude_gpt' : (pool === 'claude_gpt' ? 'claude_gpt' : 'gemini');

    let toneClass = 'card-ok';
    const hasCritical =
      rules.some((r) => r.status === 'critical') ||
      (!isLedger &&
        (member.quota_status === 'critical' ||
          member.quota_status === 'over' ||
          (isDual && Boolean((gDisp && gDisp.tone === 'over') || (cDisp && cDisp.tone === 'over'))) ||
          (!isDual && q.tone === 'over')));
    const hasWarn =
      rules.some((r) => r.status === 'warn') ||
      (!isLedger &&
        (member.quota_status === 'warn' ||
          (isDual && Boolean((gDisp && gDisp.tone === 'warn') || (cDisp && cDisp.tone === 'warn'))) ||
          (!isDual && q.tone === 'warn')));
    if (hasCritical) toneClass = 'card-over';
    else if (hasWarn) toneClass = 'card-warn';

    const isEnabled = member.enabled === undefined ? true : Boolean(member.enabled);
    const isTgBound = Boolean(member.tg_bound || String(member.tg_user_id || '').trim());
    const adjUsd = Number(member.manual_adjustment_usd || 0);
    const disabledTag = !isEnabled ? `<span class="aq-tag aq-tag-disabled">${esc(zh ? '已停用' : 'Off')}</span>` : '';
    const selfTag = member.is_self ? `<span class="aq-tag aq-tag-self">${esc(zh ? '我' : 'Me')}</span>` : '';
    const calibTag =
      Number.isFinite(adjUsd) && Math.abs(adjUsd) >= 0.005
        ? `<span class="aq-tag aq-tag-calib aq-num">${esc(`${adjUsd >= 0 ? (zh ? '校+' : 'adj+') : (zh ? '校-' : 'adj-')}${formatUsdRefShort(Math.abs(adjUsd))}`)}</span>`
        : '';
    const tgTag = isTgBound ? '<span class="aq-tag aq-tag-tg">TG</span>' : '';

    let capLineHtml = '';
    if (!isLedger && isEnabled) {
      if (isDual && dualG && dualC && gDisp && cDisp) {
        const parts = [];
        for (const [letter, pq, disp] of [['G', dualG, gDisp], ['C', dualC, cDisp]]) {
          const eff = Number(pq.cap_usd || 0);
          const ref = Number(pq.reference_cap_usd || 0);
          if (disp.hasDynamicCap && eff > 0) {
            parts.push(`<strong>${letter}${esc(disp.capTag)}≈${esc(formatUsdRefShort(eff))}</strong>${ref > 0 ? `(${zh ? '参' : 'r'}${esc(formatUsdRefShort(ref))})` : ''}`);
          } else if (eff > 0 || ref > 0) {
            parts.push(`${letter}${zh ? '参' : 'r'}${esc(formatUsdRefShort(eff > 0 ? eff : ref))}`);
          }
        }
        if (parts.length > 0) capLineHtml = `<div class="aq-mc-cap-line aq-num">${parts.join(' · ')}</div>`;
      } else {
        const eff = singlePq ? Number(singlePq.cap_usd || 0) : q.effectiveCapUsd;
        const ref = singlePq ? Number(singlePq.reference_cap_usd || 0) : q.referenceCapUsd;
        const sDisp = singlePq ? resolvePoolQuotaDisplay(singlePq, displayMode, singleKey) : null;
        if ((sDisp ? sDisp.hasDynamicCap : q.hasDynamicCap) && eff > 0) {
          capLineHtml = `<div class="aq-mc-cap-line aq-num"><strong>${esc(sDisp ? sDisp.capTag : q.capTag)}${zh ? '均摊≈' : '≈'}${esc(formatUsdRefShort(eff))}</strong>${ref > 0 ? ` · ${zh ? '参' : 'r'}${esc(formatUsdRefShort(ref))}` : ''}</div>`;
        } else if (eff > 0) {
          capLineHtml = `<div class="aq-mc-cap-line aq-num">${esc(zh ? '参考均摊' : 'Ref cap')} ${esc(formatUsdRefShort(eff))}</div>`;
        }
      }
    }

    const rows = [];
    if (isLedger && isDual && dualG && dualC) {
      const mTotal = (Number(dualG.spent_usd) || 0) + (Number(dualC.spent_usd) || 0);
      rows.push(renderDetailLedgerRow(dualG.spent_usd, mTotal, 'gemini'));
      rows.push(renderDetailLedgerRow(dualC.spent_usd, mTotal, 'claude_gpt'));
    } else if (!isLedger && isDual && dualG && dualC) {
      rows.push(renderDetailPoolRow(dualG, 'gemini', displayMode));
      rows.push(renderDetailPoolRow(dualC, 'claude_gpt', displayMode));
    } else if (!isLedger && singlePq) {
      rows.push(renderDetailPoolRow(singlePq, singleKey, displayMode));
    }
    rows.push(renderDetailShareRow(q));

    const pillsHtml =
      rules.length > 0
        ? `<div class="aq-mc-pills-foot">${rules
            .map(
              (r) =>
                `<span class="aq-mc-alert-pill ${r.status === 'critical' ? 'is-critical' : 'is-warn'} aq-num" title="${esc(`${r.name}: ${formatPercent(r.usedPct)} / ${formatPercent(r.limitPct)}`)}">⚠ ${esc(r.name)} ${esc(formatPercent(r.usedPct))} / ${esc(formatPercent(r.limitPct))}</span>`
            )
            .join('')}</div>`
        : '';

    return `
      <article class="aq-member-card ${toneClass}${member.is_self ? ' is-self' : ''}${!isEnabled ? ' is-disabled' : ''}">
        <div class="aq-mc-top">
          <div class="aq-mc-left">
            <span class="aq-hb-dot tone-${hb.tone}" title="${esc(hb.label)}"></span>
            <span class="aq-member-name" title="${esc(member.name)}">${esc(member.name)}</span>
            ${disabledTag}${selfTag}${calibTag}${tgTag}
            ${isDual ? `<span class="aq-mc-share aq-num">${esc(zh ? `占 ${formatPercent(q.teamSharePct)}` : formatPercent(q.teamSharePct))}</span>` : ''}
          </div>
          <div class="aq-mc-right">
            <span class="aq-member-cost aq-num">${esc(formatUsd(member.cost_usd))}</span>
            <span class="aq-mc-events aq-num">${esc(`${member.event_count || 0}${zh ? ' 次' : ''}`)}</span>
          </div>
        </div>
        ${capLineHtml}
        <div class="aq-mc-rows">${rows.join('')}</div>
        ${pillsHtml}
      </article>
    `;
  }

  function renderDashboardArea(snap) {
    const zh = isZh();
    const conn = snap.connection || {};
    if (conn.status === 'unconfigured') return '';

    const win = snap.dashboardWindow || '7d';
    const pool = snap.dashboardPool || 'all';
    const displayMode = snap.displayMode === 'used' ? 'used' : 'remaining';

    const filtersHtml = `
      <div class="aq-filters">
        <div class="aq-seg aq-seg-4" role="tablist">
          ${[
            ['5h', '5h'],
            ['7d', '7d'],
            ['today', zh ? '今日' : 'Today'],
            ['30d', '30d'],
          ]
            .map(([v, l]) => `<button type="button" class="aq-seg-btn ${win === v ? 'is-active' : ''}" data-window="${v}">${esc(l)}</button>`)
            .join('')}
        </div>
        <div class="aq-filters-right">
          <div class="aq-seg aq-seg-3" role="tablist">
            ${[
              ['all', zh ? '全部' : 'All'],
              ['gemini', 'Gemini'],
              ['claude_gpt', 'Claude'],
            ]
              .map(([v, l]) => `<button type="button" class="aq-seg-btn ${pool === v ? 'is-active' : ''}" data-pool="${v}">${esc(l)}</button>`)
              .join('')}
          </div>
          <div class="aq-seg aq-seg-2" role="tablist">
            <button type="button" class="aq-seg-btn ${displayMode === 'remaining' ? 'is-active' : ''}" data-display-mode="remaining">${esc(zh ? '剩余' : 'Left')}</button>
            <button type="button" class="aq-seg-btn ${displayMode === 'used' ? 'is-active' : ''}" data-display-mode="used">${esc(zh ? '已用' : 'Used')}</button>
          </div>
        </div>
      </div>
    `;

    const dash = snap.dashboard;
    if (!dash) {
      return `
        ${filtersHtml}
        <section class="aq-card aq-empty">
          ${snap.dashboardError ? `<div class="aq-alert-err">${esc(snap.dashboardError)}</div>` : esc(zh ? '正在加载全队配额看板…' : 'Loading carpool dashboard…')}
        </section>
      `;
    }

    const team = dash.team || {};
    const members = Array.isArray(dash.members) ? [...dash.members] : [];
    members.sort((a, b) => {
      if (a.is_self && !b.is_self) return -1;
      if (!a.is_self && b.is_self) return 1;
      return Number(b.cost_usd || 0) - Number(a.cost_usd || 0);
    });
    const pools = team.pools || {};
    const enabledMembers = team.enabled_members || members.length || 1;
    const palette = ['var(--aq-mem-1)', 'var(--aq-mem-2)', 'var(--aq-mem-3)', 'var(--aq-mem-4)', 'var(--aq-mem-5)', 'var(--aq-mem-6)'];
    const sumSpend = members.reduce((acc, m) => acc + Number(m.cost_usd || 0), 0);
    const distBar =
      members.length > 1 && sumSpend > 0
        ? `<div class="aq-mini-dist">${members
            .map((m, i) => {
              const s = (Number(m.cost_usd || 0) / sumSpend) * 100;
              return s > 0
                ? `<span class="aq-mini-dist-seg" style="width:${s.toFixed(2)}%;background:${palette[i % palette.length]}" title="${esc(`${m.name}: ${formatUsd(m.cost_usd)} (${formatPercent(s)})`)}"></span>`
                : '';
            })
            .join('')}</div>`
        : '';

    const serverUrl = conn.serverUrl || state.prefs.serverUrl || '';
    const webLinkHtml =
      serverUrl && SAFE_HTTPS_RE.test(serverUrl)
        ? `<a class="aq-footer-link" href="${esc(serverUrl)}"><span>${esc(zh ? '在浏览器打开完整网页看板' : 'Open full web dashboard')}</span>${SVG.external}</a>`
        : '';

    return `
      ${filtersHtml}
      ${snap.dashboardError ? `<div class="aq-alert-err">${esc(snap.dashboardError)}</div>` : ''}
      ${renderSharedPoolHero(pool, pools.gemini, pools.claude_gpt, enabledMembers, displayMode)}
      ${renderSelfFocusStrip(win, pool, members, conn.memberEmail || state.prefs.email, displayMode)}

      <div class="aq-section-head">
        <span class="aq-section-title">${esc(zh ? `全队成员（${members.length}）` : `Members (${members.length})`)}</span>
        <span class="aq-field-hint aq-num">${esc(`${team.event_count || 0}${zh ? ' 次 · 缓存 ' : ' calls · cache '}${formatPercent(team.cache_hit_rate || 0)}`)}</span>
      </div>
      ${distBar}

      <div class="aq-member-list">
        ${
          members.length > 0
            ? members.map((m) => renderMemberCard(m, displayMode, pool, win)).join('')
            : `<div class="aq-card aq-empty">${esc(zh ? '当前时间窗口暂无成员用量记录' : 'No usage records in this window')}</div>`
        }
      </div>
      ${webLinkHtml}
    `;
  }

  function render() {
    if (!root) return;
    if (state.loading && !state.snapshot) {
      root.innerHTML = `<section class="aq-card aq-empty">${esc(isZh() ? '正在初始化 AGY Scout…' : 'Initializing AGY Scout…')}</section>`;
      return;
    }

    const snap = state.snapshot || { connection: { status: 'unconfigured' }, stats: {}, detectedAccount: {} };
    const focus = captureFocusSnapshot();
    root.innerHTML = `
      ${renderTopBar(snap)}
      ${renderPlanStrip(snap)}
      ${renderAlertStrip(snap)}
      ${state.notice ? `<div class="aq-notice tone-${state.notice.tone}" role="status">${esc(state.notice.text)}</div>` : ''}
      ${renderConfigCard(snap)}
      ${renderDashboardArea(snap)}
    `;
    restoreFocusSnapshot(focus);
    bindEvents();
  }

  function bindEvents() {
    root.querySelectorAll('[data-window]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const w = btn.getAttribute('data-window');
        const p = (state.snapshot && state.snapshot.dashboardPool) || 'all';
        void switchFilter(w, p);
      });
    });

    root.querySelectorAll('[data-pool]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const w = (state.snapshot && state.snapshot.dashboardWindow) || '7d';
        const p = btn.getAttribute('data-pool');
        void switchFilter(w, p);
      });
    });

    root.querySelectorAll('[data-display-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const m = btn.getAttribute('data-display-mode');
        void rpc('prefs/setDisplayMode', { displayMode: m })
          .then((snap) => {
            state.snapshot = snap;
            render();
          })
          .catch((err) => showNotice(err.message, 'err'));
      });
    });

    root.querySelectorAll('[data-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const act = btn.getAttribute('data-action');
        if (act === 'toggle-config') {
          state.configTouched = true;
          state.configOpen = !state.configOpen;
          if (state.configOpen && state.snapshot && state.snapshot.connection && state.snapshot.connection.status === 'connected') {
            if (state.tgLoadedFor !== state.lastConnKey) {
              state.tgLoadedFor = state.lastConnKey;
              void loadTelegramStatus();
            }
            if (state.devLoadedFor !== state.lastConnKey) {
              state.devLoadedFor = state.lastConnKey;
              void loadMemberDevices();
            }
          }
          render();
        } else if (act === 'sync-now') void runSync(false);
        else if (act === 'rescan') void runSync(true);
        else if (act === 'sync-official') void runSyncOfficial();
        else if (act === 'toggle-paused') void runTogglePause();
        else if (act === 'disconnect') void runDisconnect();
        else if (act === 'rebind') void runRebind();
        else if (act === 'tg-bind') void runTgBind();
        else if (act === 'tg-refresh') void loadTelegramStatus();
        else if (act === 'tg-unbind') void runTgUnbind();
        else if (act === 'dev-grant') void runDevEnrollGrant();
        else if (act === 'dev-refresh') void loadMemberDevices();
        else if (act === 'dev-copy') void copyDevEnrollGrant();
        else if (act === 'dev-revoke') {
          const tid = Number(btn.getAttribute('data-token-id') || 0);
          if (Number.isSafeInteger(tid) && tid > 0) void runDevRevoke(tid);
        }
      });
    });

    root.querySelectorAll('[data-field]').forEach((el) => {
      const eventName = el.type === 'checkbox' ? 'change' : 'input';
      el.addEventListener(eventName, () => {
        state.draftDirty = true;
      });
    });

    root.querySelectorAll('[data-tg-pref]').forEach((chk) => {
      chk.addEventListener('change', () => {
        void runTgPref(chk.getAttribute('data-tg-pref'), chk.checked);
      });
    });

    const form = document.getElementById('mv-config-form');
    if (form) {
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        void runSaveConfig();
      });
    }
  }

  async function switchFilter(win, pool) {
    if (state.snapshot) {
      state.snapshot = { ...state.snapshot, dashboardWindow: win, dashboardPool: pool };
      render();
    }
    try {
      state.snapshot = await rpc('dashboard/fetch', { window: win, pool }, 25000);
      render();
    } catch (err) {
      showNotice(err.message, 'err');
    }
  }

  async function runSync(rescan) {
    if (state.syncing) return;
    state.syncing = true;
    render();
    try {
      state.snapshot = await rpc('sync/run', { rescan: Boolean(rescan) }, 60000);
      showNotice(rescan ? (isZh() ? '已全量重扫并同步' : 'Rescanned and synced') : (isZh() ? '同步完成' : 'Sync complete'), 'ok');
    } catch (err) {
      showNotice(err.message, 'err');
    } finally {
      state.syncing = false;
      render();
    }
  }

  async function runSyncOfficial() {
    if (state.syncingOfficial) return;
    state.syncingOfficial = true;
    render();
    try {
      const res = await rpc('sync/official', {}, 90000);
      if (res && res.snapshot) state.snapshot = res.snapshot;
      showNotice((res && res.message) || 'OK', res && res.ok ? 'ok' : 'err');
    } catch (err) {
      showNotice(err.message, 'err');
    } finally {
      state.syncingOfficial = false;
      render();
    }
  }

  async function runTogglePause() {
    const nextPaused = !state.prefs.paused;
    state.busy = true;
    render();
    try {
      await fetch('/kv', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          server_url: state.prefs.serverUrl,
          email: state.prefs.email,
          sync_interval_sec: state.prefs.syncIntervalSec,
          paused: nextPaused,
          status_bar_enabled: state.prefs.statusBarEnabled !== false,
          sync_official_quota: Boolean(state.prefs.syncOfficialQuota),
        }),
      });
      state.prefs.paused = nextPaused;
      state.snapshot = await rpc('prefs/togglePaused', { paused: nextPaused }, 25000);
    } catch (err) {
      showNotice(err.message, 'err');
    } finally {
      state.busy = false;
      render();
    }
  }

  async function runSaveConfig() {
    if (state.busy || isTransitioning()) return;
    const zh = isZh();
    const rawServer = (document.getElementById('mv-serverUrl')?.value || '').trim();
    const serverUrl = rawServer
      ? (/^https?:\/\//i.test(rawServer) ? rawServer : `https://${rawServer}`).replace(/\/+$/, '')
      : '';
    const email = (document.getElementById('mv-email')?.value || '').trim().toLowerCase();
    const rawCode = (document.getElementById('mv-carpoolCode')?.value || '').trim();
    const intervalVal = Number(document.getElementById('mv-syncIntervalSec')?.value);
    const syncIntervalSec = Number.isFinite(intervalVal)
      ? Math.max(10, Math.min(300, Math.round(intervalVal)))
      : 15;
    const savedBefore = Boolean(state.secretStatus.carpool_code && state.secretStatus.carpool_code.saved);

    if (!serverUrl || !email.includes('@') || (!rawCode && !savedBefore)) {
      showNotice(zh ? '请完整填写服务端地址与有效邮箱（首次需填写拼车码）。' : 'Enter a valid Server URL, Email, and Carpool Code.', 'err');
      return;
    }

    resetTelegramState();
    resetMemberDeviceState();
    state.lastConnKey = '';
    state.connectionTransitioning = true;
    state.saving = true;
    state.busy = true;
    render();
    try {
      if (rawCode) {
        const sr = await fetch('/secrets/carpool_code', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ value: rawCode }),
        });
        if (!sr.ok) {
          showNotice(zh ? '当前页面无法写入保险库，请在「插件 → AGY Scout → 设置」中保存拼车码。' : 'Save carpool code in Plugin Settings.', 'err');
          return;
        }
      }
      const kvBody = {
        server_url: serverUrl,
        email,
        sync_interval_sec: syncIntervalSec,
        paused: Boolean(state.prefs.paused),
        status_bar_enabled: Boolean(document.getElementById('mv-statusBarEnabled')?.checked),
        sync_official_quota: Boolean(document.getElementById('mv-syncOfficialQuota')?.checked),
      };
      await fetch('/kv', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(kvBody),
      });
      const res = await callBrain({ type: 'config-updated', triggerJoin: true }, 30000);
      state.draftDirty = false;
      state.connectionTransitioning = false;
      state.saving = false;
      applyIncoming(res);
      state.configOpen = false;
      showNotice(zh ? '配置已保存并自动上车。' : 'Settings saved and connected.', 'ok');
    } catch (err) {
      showNotice(err.message, 'err');
    } finally {
      state.connectionTransitioning = false;
      state.saving = false;
      state.busy = false;
      if (state.configOpen && state.snapshot?.connection?.status === 'connected' && !state.devStatus) {
        void loadMemberDevices();
      }
      render();
    }
  }

  async function runRebind() {
    if (state.busy || isTransitioning()) return;
    const zh = isZh();
    const tokenInput = document.getElementById('mv-enrollToken');
    const token = (tokenInput ? tokenInput.value : '').trim();
    if (!token) {
      showNotice(zh ? '请先输入一次性授权码（agys_enr_...）。' : 'Enter the one-time enroll token.', 'err');
      return;
    }
    if (tokenInput) tokenInput.value = '';
    resetTelegramState();
    resetMemberDeviceState();
    state.lastConnKey = '';
    state.connectionTransitioning = true;
    state.busy = true;
    render();
    let staged = false;
    try {
      const sr = await fetch('/secrets/enroll_token', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: token }),
      });
      if (!sr.ok) {
        showNotice(zh ? '无法写入保险库，请在插件设置页重绑。' : 'Please rebind from Plugin Settings.', 'err');
        return;
      }
      staged = true;
      const res = await callBrain({ type: 'config-updated', triggerRebind: true }, 30000);
      state.draftDirty = false;
      state.connectionTransitioning = false;
      applyIncoming(res);
      showNotice(zh ? '设备重绑成功。' : 'Device rebound successfully.', 'ok');
    } catch (err) {
      showNotice(err.message, 'err');
    } finally {
      if (staged) {
        await fetch('/secrets/enroll_token', { method: 'DELETE' }).catch(() => {});
      }
      state.connectionTransitioning = false;
      state.busy = false;
      if (state.configOpen && state.snapshot?.connection?.status === 'connected' && !state.devStatus) {
        void loadMemberDevices();
      }
      render();
    }
  }

  async function runDisconnect() {
    if (state.busy || isTransitioning()) return;
    resetTelegramState();
    resetMemberDeviceState();
    state.lastConnKey = '';
    state.connectionTransitioning = true;
    state.busy = true;
    render();
    try {
      await fetch('/secrets/carpool_code', { method: 'DELETE' }).catch(() => {});
      const nextSnap = await rpc('auth/disconnect', {}, 15000);
      state.connectionTransitioning = false;
      applyIncoming({ snapshot: nextSnap });
      state.secretStatus.carpool_code = { saved: false, tail: '' };
      state.draftDirty = false;
      showNotice(isZh() ? '已清除凭据并断开连接。' : 'Secret cleared and disconnected.', 'ok');
    } catch (err) {
      showNotice(err.message, 'err');
    } finally {
      state.connectionTransitioning = false;
      state.busy = false;
      if (state.configOpen && state.snapshot?.connection?.status === 'connected' && !state.devStatus) {
        void loadMemberDevices();
      }
      render();
    }
  }

  async function runTgBind() {
    if (isTransitioning()) return;
    const gen = state.tgOpGen;
    state.tgBusy = true;
    render();
    try {
      const res = await rpc('telegram/bindToken', {}, 15000);
      if (gen !== state.tgOpGen || isTransitioning()) return;
      state.tgBindToken = res;
    } catch (err) {
      if (gen !== state.tgOpGen || isTransitioning()) return;
      showNotice(err.message, 'err');
    } finally {
      if (gen !== state.tgOpGen) return;
      state.tgBusy = false;
      render();
    }
  }

  async function runTgPref(key, value) {
    if (isTransitioning()) return;
    const gen = state.tgOpGen;
    state.tgBusy = true;
    render();
    try {
      const res = await rpc('telegram/updatePrefs', { [key]: Boolean(value) }, 15000);
      if (gen !== state.tgOpGen || isTransitioning()) return;
      state.tgStatus = res;
    } catch (err) {
      if (gen !== state.tgOpGen || isTransitioning()) return;
      showNotice(err.message, 'err');
    } finally {
      if (gen !== state.tgOpGen) return;
      state.tgBusy = false;
      render();
    }
  }

  async function runTgUnbind() {
    if (isTransitioning()) return;
    const gen = state.tgOpGen;
    state.tgBusy = true;
    render();
    try {
      await rpc('telegram/unbind', {}, 15000);
      if (gen !== state.tgOpGen || isTransitioning()) return;
      state.tgBindToken = null;
      await loadTelegramStatus();
    } catch (err) {
      if (gen !== state.tgOpGen || isTransitioning()) return;
      showNotice(err.message, 'err');
    } finally {
      if (gen !== state.tgOpGen) return;
      state.tgBusy = false;
      render();
    }
  }

  async function runDevEnrollGrant() {
    if (isTransitioning() || state.devStatus?.allow_member_self_enroll !== true) return;
    const gen = state.devOpGen;
    state.devBusy = true;
    render();
    try {
      const res = await rpc('devices/enrollGrant', {}, 15000);
      if (gen !== state.devOpGen || isTransitioning()) return;
      state.devEnrollGrant = res;
      showNotice(isZh() ? '已生成 15 分钟一次性授权码' : '15-min enroll code generated', 'ok');
    } catch (err) {
      if (gen !== state.devOpGen || isTransitioning()) return;
      showNotice(err.message, 'err');
      void loadMemberDevices();
    } finally {
      if (gen !== state.devOpGen) return;
      state.devBusy = false;
      render();
    }
  }

  async function copyDevEnrollGrant() {
    const code = (state.devEnrollGrant && state.devEnrollGrant.enroll_token) || '';
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      showNotice(isZh() ? '已复制一次性授权码' : 'Enroll code copied', 'ok');
    } catch {
      showNotice(isZh() ? '复制失败，请手动复制授权码' : 'Copy failed; copy manually', 'err');
    }
  }

  async function runDevRevoke(tokenId) {
    if (isTransitioning()) return;
    const gen = state.devOpGen;
    state.devBusy = true;
    render();
    try {
      await rpc('devices/revoke', { tokenId }, 15000);
      if (gen !== state.devOpGen || isTransitioning()) return;
      const next = await rpc('devices/list', {}, 15000);
      if (gen !== state.devOpGen || isTransitioning()) return;
      state.devStatus = next;
      showNotice(isZh() ? '已解绑该设备并立即吊销凭据' : 'Device revoked', 'ok');
    } catch (err) {
      if (gen !== state.devOpGen || isTransitioning()) return;
      showNotice(err.message, 'err');
    } finally {
      if (gen !== state.devOpGen) return;
      state.devBusy = false;
      render();
    }
  }

  function startCountdownTicker() {
    if (countdownTimer) clearInterval(countdownTimer);
    countdownTimer = setInterval(() => {
      if (document.hidden || !root) return;
      root.querySelectorAll('[data-reset-iso]').forEach((stack) => {
        const iso = stack.getAttribute('data-reset-iso');
        const cd = stack.querySelector('.aq-hero-reset-cd');
        if (iso && cd) cd.textContent = formatResetCountdown(iso);
      });
    }, 1000);
  }

  async function init() {
    try {
      const ctxResp = await fetch('/app-context');
      if (ctxResp.ok) {
        const ctx = await ctxResp.json();
        if (ctx && ctx.context) state.locale = ctx.context.uiLocale || ctx.context.locale || state.locale;
      }
    } catch {
      // Keep default locale
    }

    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        const res = await rpc('state/get', {}, 12000);
        applyIncoming(res);
        render();
        startCountdownTicker();
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 350));
      }
    }
    state.loading = false;
    render();
    startCountdownTicker();
  }

  if (typeof globalThis !== 'undefined') {
    globalThis.__agyScoutCindyMainView = {
      state,
      applyIncoming,
      render,
      runSaveConfig,
      runRebind,
      runDisconnect,
      runDevEnrollGrant,
      runDevRevoke,
      loadMemberDevices,
      renderSharedPoolHero,
    };
  }

  void init();
})();
