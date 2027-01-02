'use strict';

// Zero-dependency HTTP/HTTPS client for agy-scout server APIs + dashboard DTO normalization.
const http = require('node:http');
const https = require('node:https');
const { sanitizeForJsonRpc } = require('./protocol.cjs');

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15000;

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

function defaultHttpTransport(reqSpec) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(reqSpec.url);
    } catch {
      reject(new ApiError(400, `Invalid server URL: ${reqSpec.url}`));
      return;
    }

    const isHttps = parsed.protocol === 'https:';
    if (!isHttps && parsed.protocol !== 'http:') {
      reject(new ApiError(400, `Unsupported protocol: ${parsed.protocol}`));
      return;
    }

    const headers = {
      Accept: 'application/json',
      ...(reqSpec.headers || {}),
    };
    const bodyBuf = reqSpec.body ? Buffer.from(reqSpec.body, 'utf8') : null;
    if (bodyBuf) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = bodyBuf.length;
    }

    const mod = isHttps ? https : http;
    const timeoutMs = reqSpec.timeoutMs || DEFAULT_TIMEOUT_MS;
    let settled = false;

    const finish = (fn) => {
      if (settled) return;
      settled = true;
      fn();
    };

    const req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: reqSpec.method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let totalBytes = 0;
        res.on('data', (chunk) => {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
          totalBytes += buf.length;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            res.destroy();
            finish(() => reject(new ApiError(502, 'Server response exceeds 2 MiB limit')));
            return;
          }
          chunks.push(buf);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks, totalBytes).toString('utf8');
          finish(() => resolve({ status: res.statusCode || 0, body: text }));
        });
        res.on('error', (err) => {
          finish(() => reject(new ApiError(0, `Network read failed: ${err.message}`)));
        });
      }
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finish(() => reject(new ApiError(0, `Request timed out (>${Math.round(timeoutMs / 1000)}s)`)));
    });
    req.on('error', (err) => {
      finish(() => reject(new ApiError(0, `Failed to connect to server: ${err.message}`)));
    });
    if (bodyBuf) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

function parseJsonOrError(resp, fallbackErr) {
  let parsed = null;
  if (resp.body && resp.body.trim()) {
    try {
      parsed = JSON.parse(resp.body);
    } catch {
      parsed = null;
    }
  }
  if (resp.status < 200 || resp.status >= 300) {
    const serverMsg = parsed && typeof parsed.error === 'string' ? parsed.error.trim() : '';
    throw new ApiError(
      resp.status,
      serverMsg || `${fallbackErr} (HTTP ${resp.status || 'network error'})`
    );
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new ApiError(502, `${fallbackErr}: non-JSON server response`);
  }
  return parsed;
}

function finiteNum(v, fallback = 0) {
  if (typeof v === 'symbol' || typeof v === 'bigint') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function combineCapSources(sources) {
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

function normalizeDashboardDTO(raw, fallbackWindow, fallbackPool) {
  if (!raw || !Array.isArray(raw.pools)) {
    return sanitizeForJsonRpc(raw);
  }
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
    totalSpent = finiteNum(totalSpent + spent, 0);
    totalCap = finiteNum(totalCap + effCap, 0);
    totalRefCap = finiteNum(totalRefCap + refCap, 0);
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
        bucket_id:
          poolKey === 'claude_gpt'
            ? (p.window_key === '5h' ? '3p-5h' : '3p-weekly')
            : (p.window_key === '5h' ? 'gemini-5h' : 'gemini-weekly'),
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
    const serverTeamShare = finiteNum(entry.team_share_pct, NaN);
    const teamSharePct =
      activePool === 'all' && entry.team_share_pct !== undefined && Number.isFinite(serverTeamShare)
        ? serverTeamShare
        : filteredTotalSpent > 0
          ? finiteNum((spent / filteredTotalSpent) * 100, 0)
          : 0;
    const quotas = Array.isArray(entry.quotas) ? entry.quotas : [];
    const rules = Array.isArray(entry.rule_statuses) ? entry.rule_statuses : [];

    let qCap = 0;
    let qSpent = spent;
    let quotaPct = 0;
    let quotaStatus = 'ok';
    const memberPoolQuotas = {};

    const directQuotas = quotas.filter(
      (q) => q.window_key === activeWindow && (q.pool === 'gemini' || q.pool === 'claude_gpt')
    );
    const useSynthesizedToday = activeWindow === 'today' && directQuotas.length === 0;
    const sourceQuotas = useSynthesizedToday
      ? quotas.filter((q) => q.window_key === '7d' && (q.pool === 'gemini' || q.pool === 'claude_gpt'))
      : directQuotas;

    for (const q of sourceQuotas) {
      const pk = String(q.pool ?? '');
      if (pk !== 'gemini' && pk !== 'claude_gpt') continue;
      const poolInfo = poolQuotas[pk];
      const capSource = String((poolInfo && poolInfo.cap_source) || 'reference');
      const capConfidence = poolInfo && poolInfo.cap_confidence !== undefined ? String(poolInfo.cap_confidence) : undefined;
      const calibratedSamplePct =
        poolInfo && poolInfo.calibrated_sample_pct !== undefined
          ? finiteNum(poolInfo.calibrated_sample_pct, 0)
          : undefined;
      const learnedCapUsd =
        poolInfo && poolInfo.learned_cap_usd !== undefined ? finiteNum(poolInfo.learned_cap_usd, 0) : undefined;
      const baseCapUsd = finiteNum(q.cap_usd, 0);
      const capUsd = useSynthesizedToday ? baseCapUsd / 7 : baseCapUsd;
      const quotaPctVal = finiteNum(q.quota_pct, 0);
      const poolRefCap = finiteNum(poolInfo && poolInfo.reference_cap_usd, 0);
      const referenceCapUsd =
        poolInfo && poolRefCap > 0 && quotaPctVal > 0
          ? finiteNum(poolRefCap * (quotaPctVal / 100), 0)
          : finiteNum(capUsd, 0);
      const spentUsd = useSynthesizedToday
        ? pk === 'claude_gpt'
          ? claudeSpent
          : geminiSpent
        : finiteNum(q.spent_usd, 0);
      const usedPct = capUsd > 0 ? finiteNum((spentUsd / capUsd) * 100, 0) : (useSynthesizedToday ? 0 : finiteNum(q.used_pct, 0));
      const remainingPct = usedPct >= 100 ? 0 : Math.max(0, Math.min(100, 100 - usedPct));
      const remainingUsd = Math.max(0, capUsd - spentUsd);
      const status = useSynthesizedToday
        ? capUsd > 0 && usedPct >= 100
          ? 'critical'
          : capUsd > 0 && usedPct >= 80
            ? 'warn'
            : 'ok'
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

    const matchingQuotas = Object.values(memberPoolQuotas).filter(
      (pq) => activePool === 'all' || pq.pool === activePool
    );
    if (matchingQuotas.length > 0) {
      qCap = matchingQuotas.reduce((acc, pq) => acc + finiteNum(pq.cap_usd, 0), 0);
      qSpent = matchingQuotas.reduce((acc, pq) => acc + finiteNum(pq.spent_usd, 0), 0);
      quotaPct = qCap > 0 ? finiteNum((qSpent / qCap) * 100, 0) : 0;
      if (matchingQuotas.some((pq) => pq.status === 'critical')) quotaStatus = 'critical';
      else if (matchingQuotas.some((pq) => pq.status === 'warn')) quotaStatus = 'warn';
    }

    if (activeWindow === 'today') {
      const dayRule = rules.find((r) => r.window_type === 'calendar_day' && r.pool === activePool);
      if (dayRule && finiteNum(dayRule.base_usd, 0) > 0 && finiteNum(dayRule.limit_pct, 0) > 0) {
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
    if (activePool !== 'all' && memberPoolQuotas[activePool]) {
      const activePq = memberPoolQuotas[activePool];
      const hasDayOverride =
        activeWindow === 'today' &&
        rules.some(
          (r) =>
            r.window_type === 'calendar_day' &&
            r.pool === activePool &&
            finiteNum(r.base_usd, 0) > 0 &&
            finiteNum(r.limit_pct, 0) > 0
        );
      if (!hasDayOverride) {
        effectiveCapUsd = activePq.cap_usd;
        referenceCapUsd = activePq.reference_cap_usd;
        effectiveCapSource = activePq.cap_source;
        effectiveCapConfidence = activePq.cap_confidence;
        effectiveSamplePct = activePq.calibrated_sample_pct;
        effectiveUsedPct = activePq.used_pct;
      }
    } else if (activePool === 'all') {
      effectiveCapUsd = qCap;
      referenceCapUsd =
        mpqValues.length > 0
          ? mpqValues.reduce((acc, pq) => acc + finiteNum(pq.reference_cap_usd, 0), 0)
          : qCap;
      effectiveCapSource = combineCapSources(mpqValues.map((pq) => pq.cap_source));
      effectiveCapConfidence = combineCapConfidences(
        effectiveCapSource,
        mpqValues.map((pq) => pq.cap_confidence)
      );
      effectiveUsedPct = quotaPct;
    }

    const enabled = m.enabled === undefined ? true : Boolean(m.enabled);
    const tgBound = Boolean(entry.tg_bound || String(m.tg_user_id ?? entry.tg_user_id ?? '').trim());
    const manualAdjustmentUsd = finiteNum(entry.manual_adjustment_usd, 0);
    const shareWeight = finiteNum(m.share_weight, 0);
    const quotaWK = activeWindow === 'today' ? '7d' : activeWindow;
    const benchQuota = quotas.find(
      (q) =>
        q.window_key === quotaWK &&
        (activePool === 'all' || q.pool === activePool) &&
        finiteNum(q.quota_pct, 0) > 0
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

    const poolTeleMap = entry.pool_telemetry && typeof entry.pool_telemetry === 'object' ? entry.pool_telemetry : null;
    const tele = activePool !== 'all' && poolTeleMap && poolTeleMap[activePool] ? poolTeleMap[activePool] : entry;
    const inputTokens = finiteNum(tele.input_tokens ?? entry.input_tokens, 0);
    const cacheReadTokens = finiteNum(tele.cache_read_tokens ?? entry.cache_read_tokens, 0);
    const outputTokens = finiteNum(tele.output_tokens ?? entry.output_tokens, 0);
    const eventCount = finiteNum(tele.event_count ?? entry.event_count, 0);
    const rawHitRate = finiteNum(tele.cache_hit_rate ?? entry.cache_hit_rate, 0);
    const cacheHitRate =
      rawHitRate > 0
        ? rawHitRate
        : inputTokens + cacheReadTokens > 0
          ? Math.round((cacheReadTokens / (inputTokens + cacheReadTokens)) * 10000) / 100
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
  const sumCritical = members.reduce(
    (a, m) => a + m.rule_statuses.filter((r) => r.status === 'critical').length,
    0
  );
  const teamInputTokens = finiteNum(rawTeamStats && rawTeamStats.input_tokens, sumIn);
  const teamCacheReadTokens = finiteNum(rawTeamStats && rawTeamStats.cache_read_tokens, sumCache);
  const teamOutputTokens = finiteNum(rawTeamStats && rawTeamStats.output_tokens, sumOut);
  const teamCacheHitRate =
    rawTeamStats && rawTeamStats.cache_hit_rate !== undefined
      ? finiteNum(rawTeamStats.cache_hit_rate, 0)
      : teamInputTokens + teamCacheReadTokens > 0
        ? Math.round((teamCacheReadTokens / (teamInputTokens + teamCacheReadTokens)) * 10000) / 100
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
  const activePoolInfo = poolQuotas[activePool];
  const teamEffectiveCapSource =
    activePool !== 'all'
      ? String((activePoolInfo && activePoolInfo.cap_source) || 'reference')
      : combineCapSources(pools.map((p) => p.cap_source ?? 'reference'));
  const teamEffectiveCapConfidence =
    activePool !== 'all'
      ? activePoolInfo && activePoolInfo.cap_confidence !== undefined
        ? String(activePoolInfo.cap_confidence)
        : undefined
      : combineCapConfidences(
          teamEffectiveCapSource,
          pools.map((p) => p.cap_confidence)
        );

  return sanitizeForJsonRpc({
    ...raw,
    window: String(raw.window ?? fallbackWindow),
    pool: String(raw.pool_filter ?? fallbackPool),
    ...(planName ? { plan_name: planName } : {}),
    ...(planSource ? { plan_source: planSource } : {}),
    team: {
      total_cost_usd:
        rawTeamStats && rawTeamStats.total_spent_usd !== undefined
          ? finiteNum(rawTeamStats.total_spent_usd, totalSpent)
          : finiteNum(totalSpent, 0),
      pool_cap_usd: finiteNum(totalCap, 0),
      effective_pool_cap_usd: finiteNum(totalCap, 0),
      effective_cap_usd: finiteNum(totalCap, 0),
      effective_cap_source: teamEffectiveCapSource,
      ...(teamEffectiveCapConfidence !== undefined
        ? { effective_cap_confidence: teamEffectiveCapConfidence }
        : {}),
      ...(activePool !== 'all' && activePoolInfo && activePoolInfo.calibrated_sample_pct !== undefined
        ? { calibrated_sample_pct: finiteNum(activePoolInfo.calibrated_sample_pct, 0) }
        : {}),
      reference_cap_usd: finiteNum(totalRefCap, 0),
      usage_pct_of_cap: totalCap > 0 ? finiteNum((totalSpent / totalCap) * 100, 0) : 0,
      input_tokens: teamInputTokens,
      cache_read_tokens: teamCacheReadTokens,
      output_tokens: teamOutputTokens,
      cache_hit_rate: teamCacheHitRate,
      event_count: finiteNum(rawTeamStats && rawTeamStats.event_count, sumEvents),
      online_members: finiteNum(rawTeamStats && rawTeamStats.online_members, sumOnline),
      total_devices: finiteNum(rawTeamStats && rawTeamStats.total_devices, sumDevices),
      warn_rules: finiteNum(rawTeamStats && rawTeamStats.warn_rules, sumWarn),
      critical_rules: finiteNum(rawTeamStats && rawTeamStats.critical_rules, sumCritical),
      member_count: members.length,
      active_member_count: members.filter((m) => m.enabled).length,
      enabled_members: finiteNum(
        rawTeamStats && rawTeamStats.enabled_members,
        members.filter((m) => m.enabled).length
      ),
      pools: teamPools,
    },
    pool_quotas: poolQuotas,
    official_quotas: officialQuotas,
    members,
  });
}

class QuotaApiClient {
  constructor(transport = defaultHttpTransport) {
    this.transport = transport;
  }

  async joinCarpool(serverUrl, code, email, deviceId, proof) {
    const bodyObj = {
      code,
      email,
      client_type: 'cindy',
      client: 'cindy',
    };
    if (deviceId && String(deviceId).trim()) {
      bodyObj.device_id = String(deviceId).trim();
    }
    if (proof && proof.enrollToken && String(proof.enrollToken).trim()) {
      bodyObj.enroll_token = String(proof.enrollToken).trim();
    }
    const headers = {};
    if (proof && proof.bearerToken && String(proof.bearerToken).trim()) {
      headers.Authorization = `Bearer ${String(proof.bearerToken).trim()}`;
    }
    const resp = await this.transport({
      method: 'POST',
      url: `${serverUrl}/api/carpool/join`,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      body: JSON.stringify(bodyObj),
    });
    const data = parseJsonOrError(resp, 'Join carpool failed');
    if (!data.device_token || !String(data.device_token).trim()) {
      throw new ApiError(502, 'Server did not return a valid device_token');
    }
    return data;
  }

  async fetchAgentConfig(serverUrl, token) {
    const resp = await this.transport({
      method: 'GET',
      url: `${serverUrl}/api/agent/config`,
      headers: { Authorization: `Bearer ${token}` },
    });
    return parseJsonOrError(resp, 'Fetch agent config failed');
  }

  async postIngest(serverUrl, token, payload) {
    const resp = await this.transport({
      method: 'POST',
      url: `${serverUrl}/api/ingest`,
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    });
    return parseJsonOrError(resp, 'Upload usage data failed');
  }

  async fetchDashboard(serverUrl, token, win, pool) {
    const qs = `window=${encodeURIComponent(win)}&pool=${encodeURIComponent(pool)}`;
    const resp = await this.transport({
      method: 'GET',
      url: `${serverUrl}/api/dashboard?${qs}`,
      headers: { Authorization: `Bearer ${token}` },
    });
    const raw = parseJsonOrError(resp, 'Fetch dashboard failed');
    return normalizeDashboardDTO(raw, win, pool);
  }

  async getTelegramStatus(serverUrl, token) {
    const resp = await this.transport({
      method: 'GET',
      url: `${serverUrl}/api/member/telegram`,
      headers: { Authorization: `Bearer ${token}` },
    });
    return sanitizeForJsonRpc(parseJsonOrError(resp, 'Fetch Telegram status failed'));
  }

  async createTelegramBindToken(serverUrl, token) {
    const resp = await this.transport({
      method: 'POST',
      url: `${serverUrl}/api/member/telegram/bind-token`,
      headers: { Authorization: `Bearer ${token}` },
    });
    return sanitizeForJsonRpc(parseJsonOrError(resp, 'Create Telegram bind token failed'));
  }

  async updateTelegramPrefs(serverUrl, token, patch) {
    const resp = await this.transport({
      method: 'PUT',
      url: `${serverUrl}/api/member/telegram/prefs`,
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(patch),
    });
    return sanitizeForJsonRpc(parseJsonOrError(resp, 'Update Telegram preferences failed'));
  }

  async unbindTelegram(serverUrl, token) {
    const resp = await this.transport({
      method: 'DELETE',
      url: `${serverUrl}/api/member/telegram`,
      headers: { Authorization: `Bearer ${token}` },
    });
    return sanitizeForJsonRpc(parseJsonOrError(resp, 'Unbind Telegram failed'));
  }

  async listMemberDevices(serverUrl, token) {
    const resp = await this.transport({
      method: 'GET',
      url: `${serverUrl}/api/member/devices`,
      headers: { Authorization: `Bearer ${token}` },
    });
    return sanitizeForJsonRpc(parseJsonOrError(resp, 'Fetch member devices failed'));
  }

  async createMemberEnrollGrant(serverUrl, token) {
    const resp = await this.transport({
      method: 'POST',
      url: `${serverUrl}/api/member/enroll-grant`,
      headers: { Authorization: `Bearer ${token}` },
    });
    return sanitizeForJsonRpc(parseJsonOrError(resp, 'Create enroll grant failed'));
  }

  async revokeMemberDevice(serverUrl, token, tokenId) {
    const id = Number(tokenId);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new ApiError(400, 'Invalid device ID');
    }
    const resp = await this.transport({
      method: 'DELETE',
      url: `${serverUrl}/api/member/devices/${id}`,
      headers: { Authorization: `Bearer ${token}` },
    });
    return sanitizeForJsonRpc(parseJsonOrError(resp, 'Revoke member device failed'));
  }
}

module.exports = {
  ApiError,
  defaultHttpTransport,
  finiteNum,
  combineCapSources,
  normalizeDashboardDTO,
  QuotaApiClient,
};
