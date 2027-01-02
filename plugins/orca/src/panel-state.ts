// 面板展示纯函数：金额/Token 格式化、进度条比例、表单校验与状态标签映射（无 DOM 依赖，便于单测）。
import {
  isValidEmail,
  normalizeCarpoolCode,
  normalizeDisplayMode,
  normalizeEmail,
  normalizeServerUrl,
  type AccountMatchState,
  type ConnectionState,
  type DashboardPool,
  type DashboardWindow,
  type DisplayMode,
  type MemberCard,
  type MemberCardDensity,
  type MemberPoolQuota,
  type PluginSettings,
  type PoolSummary,
  type WorkerStatusSnapshot
} from './protocol.ts'

export const PANEL_POLL_INTERVAL_MS = 20_000
export const PANEL_VISIBILITY_THROTTLE_MS = 5_000

export const WINDOW_OPTIONS: ReadonlyArray<{ value: DashboardWindow; label: string }> = [
  { value: '5h', label: '5h' },
  { value: '7d', label: '7d' },
  { value: 'today', label: '今日' },
  { value: '30d', label: '30d' }
]

export const POOL_OPTIONS: ReadonlyArray<{ value: DashboardPool; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'gemini', label: 'Gemini' },
  { value: 'claude_gpt', label: 'Claude' }
]

export const DISPLAY_MODE_OPTIONS: ReadonlyArray<{ value: DisplayMode; label: string }> = [
  { value: 'remaining', label: '剩余' },
  { value: 'used', label: '已用' }
]

export const CARD_DENSITY_OPTIONS: ReadonlyArray<{ value: MemberCardDensity; label: string }> = [
  { value: 'compact', label: '精简' },
  { value: 'detail', label: '详细' }
]

/** 默认护栏规则名的精简别名映射（Map 避免 constructor/toString 等原型键误命中）。 */
const RULE_SHORT_NAME_MAP: ReadonlyMap<string, string> = new Map([
  ['Claude/GPT 自然日限', '日限'],
  ['Claude/GPT 15分钟突增保护', '15m突增']
])

/** 将默认长规则名压缩为紧凑别名，未知/自定义/原型键名称原样返回。 */
export function resolveRuleShortName(name: string): string {
  const raw = String(name ?? '')
  return RULE_SHORT_NAME_MAP.get(raw) ?? raw
}

export interface GuardrailRuleView {
  name: string
  shortName: string
  usedPct: number
  limitPct: number
  status: 'warn' | 'critical'
  spentUsd: number
  baseUsd: number
}

/**
 * 仅预警冒泡策略：只保留 status 为 warn / critical 的护栏规则，
 * 完全隐藏正常 ok 规则（即使非零），避免 0.0% / 35.0% 进度条墙。
 */
export function toGuardrailRuleViews(raw: unknown): GuardrailRuleView[] {
  if (!Array.isArray(raw)) return []
  const out: GuardrailRuleView[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const status = String(rec.status ?? '')
    if (status !== 'warn' && status !== 'critical') continue
    const name = String(rec.name ?? '')
    const usedPct = Number(rec.used_pct ?? 0)
    const limitPct = Number(rec.limit_pct ?? 0)
    const spentUsd = Number(rec.spent_usd ?? 0)
    const baseUsd = Number(rec.base_usd ?? 0)
    out.push({
      name,
      shortName: resolveRuleShortName(name),
      usedPct: Number.isFinite(usedPct) ? usedPct : 0,
      limitPct: Number.isFinite(limitPct) ? limitPct : 0,
      status,
      spentUsd: Number.isFinite(spentUsd) ? spentUsd : 0,
      baseUsd: Number.isFinite(baseUsd) ? baseUsd : 0
    })
  }
  return out
}

export function formatUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '$0.00'
  if (amount < 0.01) return `$${amount.toFixed(4)}`
  return `$${amount.toFixed(2)}`
}

export function formatUsdCompact(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '$0'
  if (amount >= 100) return `$${Math.round(amount).toLocaleString('en-US')}`
  if (Math.abs(amount - Math.round(amount)) < 0.005) return `$${Math.round(amount)}`
  return `$${amount.toFixed(2)}`
}

/** 极简参考额/校准额格式化：$600 / $12.5 / $12.34（去掉多余末尾零）。 */
export function formatUsdRefShort(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '$0'
  if (amount >= 100 && Math.abs(amount - Math.round(amount)) < 0.005) {
    return `$${Math.round(amount)}`
  }
  if (Math.abs(amount - Math.round(amount)) < 0.005) return `$${Math.round(amount)}`
  return `$${Number(amount.toFixed(2))}`
}

export const CAP_MISMATCH_TOOLTIP =
  '当前实测池容与预设参考上限偏差超过 2.5 倍，建议检查是否存在未上报设备或调整池参考上限'

export function formatCapConfidenceLabel(conf?: string): string {
  const c = String(conf ?? '').trim().toLowerCase()
  if (c === 'live') return '实时'
  if (c === 'blended') return '融合'
  if (c === 'early') return '早期样本'
  if (c === 'historical') return '沿用基线'
  if (c === 'reference') return '参考'
  return ''
}

export function formatOfficialSourceLabel(src?: string): string {
  const s = String(src ?? '').trim().toLowerCase()
  if (s === 'cli' || s === 'official_agy_usage') return 'CLI'
  if (s === 'manual' || s === 'manual_official') return '手填'
  if (s === 'tg') return 'TG'
  return ''
}

export function hasCapMismatch(pool: Partial<PoolSummary> | undefined | null): boolean {
  const conf = String(pool?.cap_confidence || '')
  if (conf !== 'live' && conf !== 'blended') return false
  const ref = Number(pool?.reference_cap_usd || 0)
  const eff = Number(pool?.effective_cap_usd || 0)
  if (!Number.isFinite(ref) || !Number.isFinite(eff) || ref <= 0 || eff <= 0) return false
  const ratio = eff / ref
  return ratio > 2.5 || ratio < 0.4
}

export interface PoolMetaSummary {
  line1: string
  line2: string
  full: string
  mismatch: boolean
  mismatchLabel: string
  mismatchTitle: string
}

/** 格式化窄边栏双行池元信息摘要（完整单行字符串置于 title），并附带防误报偏差标识。 */
export function formatPoolMetaSummary(
  pool: PoolSummary | undefined,
  nowMs: number = Date.now(),
  opts?: { omitReset?: boolean }
): PoolMetaSummary {
  const p = pool
  const mismatch = hasCapMismatch(p)
  if (!p) {
    return {
      line1: '',
      line2: '',
      full: '',
      mismatch: false,
      mismatchLabel: '参考偏差',
      mismatchTitle: CAP_MISMATCH_TOOLTIP
    }
  }
  const spent = Number.isFinite(Number(p.spent_usd ?? p.cost_usd)) ? Number(p.spent_usd ?? p.cost_usd) : 0
  const refCap = Number.isFinite(Number(p.reference_cap_usd ?? p.cap_usd))
    ? Number(p.reference_cap_usd ?? p.cap_usd)
    : 0
  const rawEff =
    p.implied_pool_usd !== undefined && Number(p.implied_pool_usd) > 0
      ? Number(p.implied_pool_usd)
      : Number(p.effective_cap_usd ?? 0)
  const effCap = Number.isFinite(rawEff) ? rawEff : 0
  const capSource = String(p.cap_source ?? '')
  const isCal = capSource === 'calibrated'
  const isEst = capSource === 'estimated'
  const confLabel = formatCapConfidenceLabel(p.cap_confidence)
  const capVerb = isCal ? '实测' : p.cap_confidence === 'historical' ? '沿用' : '推算'

  const line1Parts: string[] = [`已报 ${formatUsd(spent)}`]
  const fullParts: string[] = [`已报 ${formatUsd(spent)}`]
  if (refCap > 0) {
    line1Parts.push(`参 ${formatUsdRefShort(refCap)}`)
    fullParts.push(`参考 ${formatUsd(refCap)}`)
  }
  if ((isCal || isEst) && effCap > 0) {
    line1Parts.push(`${capVerb}≈${formatUsdRefShort(effCap)}${confLabel ? `(${confLabel})` : ''}`)
    fullParts.push(`${capVerb} ≈ ${formatUsd(effCap)}${confLabel ? `（${confLabel}）` : ''}`)
  }

  const line2Parts: string[] = []
  if (p.cycle_start_is_override && p.effective_cycle_start) {
    const cs = formatResetShort(p.effective_cycle_start)
    if (cs) {
      line2Parts.push(`自 ${cs} 起算`)
      fullParts.push(`自 ${cs} 起算`)
    }
  }
  const resetIso = p.official_reset_at || p.reset_time || ''
  if (resetIso) {
    const abs = formatResetShort(resetIso)
    const cd = formatResetCountdown(resetIso, nowMs)
    if (abs) {
      fullParts.push(`重置 ${abs}`)
      if (!opts?.omitReset) {
        line2Parts.push(`重置 ${abs}`)
      }
    } else if (cd) {
      fullParts.push(cd)
      if (!opts?.omitReset) {
        line2Parts.push(cd)
      }
    }
  }
  const hasOfficial = Boolean(p.official_available || p.has_official_snapshot)
  const srcRaw = p.official_source || p.source || (hasOfficial ? p.quota_source : '')
  const srcLabel = hasOfficial || p.official_source || p.source ? formatOfficialSourceLabel(srcRaw) : ''
  if (srcLabel) {
    line2Parts.push(srcLabel)
    fullParts.push(srcLabel)
  }

  return {
    line1: line1Parts.join(' · '),
    line2: line2Parts.join(' · '),
    full: fullParts.join(' · '),
    mismatch,
    mismatchLabel: '参考偏差',
    mismatchTitle: CAP_MISMATCH_TOOLTIP
  }
}

export function formatPercent(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '0.0%'
  return `${value.toFixed(1)}%`
}

export function formatTokensCompact(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0'
  if (count >= 1_000_000_000) return `${(count / 1_000_000_000).toFixed(2)}B`
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`
  return String(Math.trunc(count))
}

export function clampProgressPct(pct: number): number {
  if (!Number.isFinite(pct) || pct <= 0) return 0
  if (pct >= 100) return 100
  return Math.round(pct * 10) / 10
}

export function resolveProgressTone(pct: number, status?: string): 'ok' | 'warn' | 'over' {
  if (status === 'over' || pct >= 95) return 'over'
  if (status === 'warn' || pct >= 75) return 'warn'
  return 'ok'
}

export function resolveRemainingTone(remPct: number, status?: string): 'ok' | 'warn' | 'over' {
  if (status === 'over' || remPct < 5) return 'over'
  if (status === 'warn' || remPct <= 25) return 'warn'
  return 'ok'
}

export interface ResolvedPoolDisplay {
  mode: DisplayMode
  isRemaining: boolean
  hasOfficial: boolean
  usedPct: number
  remainingPct: number
  barWidthPct: number
  tone: 'ok' | 'warn' | 'over'
  heroPctText: string
  heroLabelText: string
  subBadgePrefix: string
}

/** 统一计算共享池在「剩余 / 已用」两种模式下的进度条宽度、色阶与主标文案。 */
export function resolvePoolDisplayState(
  pool: PoolSummary | undefined,
  displayMode: DisplayMode = 'remaining'
): ResolvedPoolDisplay {
  const mode = normalizeDisplayMode(displayMode)
  const isRemaining = mode === 'remaining'
  const hasOfficial = Boolean(
    pool?.official_available && pool.official_remaining_pct !== undefined
  )
  const usedPct = hasOfficial
    ? Number(pool?.official_used_pct ?? Math.max(0, 100 - Number(pool?.official_remaining_pct ?? 100)))
    : Number(pool?.usage_pct_of_cap ?? 0)
  const remainingPct = hasOfficial
    ? Number(pool?.official_remaining_pct ?? 100)
    : clampProgressPct(100 - usedPct)
  const barWidthPct = isRemaining ? clampProgressPct(remainingPct) : clampProgressPct(usedPct)
  const tone = isRemaining ? resolveRemainingTone(remainingPct) : resolveProgressTone(usedPct)
  const heroPctText = formatPercent(isRemaining ? remainingPct : usedPct)
  const heroLabelText = hasOfficial
    ? isRemaining
      ? '官方剩余'
      : '官方已用'
    : isRemaining
      ? '参考剩余'
      : '参考已用'
  const subBadgePrefix = isRemaining ? `剩余 ${formatPercent(remainingPct)}` : `已用 ${formatPercent(usedPct)}`
  return {
    mode,
    isRemaining,
    hasOfficial,
    usedPct,
    remainingPct,
    barWidthPct,
    tone,
    heroPctText,
    heroLabelText,
    subBadgePrefix
  }
}

export function resolveCapTag(capSource?: string): '实测' | '推算' | '混合' | '参考' {
  if (capSource === 'calibrated') return '实测'
  if (capSource === 'estimated') return '推算'
  if (capSource === 'mixed') return '混合'
  return '参考'
}

export function describeCapSource(
  capSource?: string,
  capConfidence?: string,
  samplePct?: number
): string {
  if (capSource === 'mixed') {
    return 'Gemini 与 Claude/GPT 池校准状态不同，请查看各池独立标记'
  }
  const sample =
    typeof samplePct === 'number' && Number.isFinite(samplePct) && samplePct > 0
      ? `样本 ${samplePct.toFixed(1)}%`
      : ''
  if (capSource === 'calibrated') {
    if (capConfidence === 'blended') {
      return sample ? `实测（${sample} · 融合历史基线）` : '实测（融合历史基线）'
    }
    return sample ? `实测（${sample}）` : '实测'
  }
  if (capSource === 'estimated') {
    if (capConfidence === 'historical') return '沿用上周期历史基线'
    if (capConfidence === 'blended') {
      return sample ? `推算（${sample} · 融合历史基线）` : '推算（融合历史基线）'
    }
    if (capConfidence === 'early') {
      return sample ? `推算（${sample}）` : '早期推算'
    }
    return sample ? `推算（${sample}）` : '推算'
  }
  return '参考容量'
}

export interface ResolvedMemberQuota {
  effectiveCapUsd: number
  referenceCapUsd: number
  effectiveUsedPct: number
  remainingPct: number
  remainingUsd: number
  isOver: boolean
  overPct: number
  isCalibrated: boolean
  isEstimated: boolean
  hasDynamicCap: boolean
  capTag: '实测' | '推算' | '混合' | '参考'
  tone: 'ok' | 'warn' | 'over'
  personalLabel: string
  teamSharePct: number
  benchmarkPct: number
}

export interface ResolvedMemberDisplay extends ResolvedMemberQuota {
  mode: DisplayMode
  isRemaining: boolean
  barWidthPct: number
  displayLabel: string
  displayValueText: string
  selfFocusValueText: string
  selfFocusLabelText: string
}

/** 统一解析成员真实可用额度与双比例（优先采用实测满池均摊，兼容旧版静态参考响应）。 */
export function resolveMemberEffectiveQuota(member: MemberCard): ResolvedMemberQuota {
  const hasEffectiveCap =
    typeof member.effective_cap_usd === 'number' &&
    Number.isFinite(member.effective_cap_usd) &&
    member.effective_cap_usd > 0
  const fallbackCap = Number.isFinite(member.quota_cap_usd) && member.quota_cap_usd > 0 ? member.quota_cap_usd : 0
  const effectiveCapUsd = hasEffectiveCap ? member.effective_cap_usd! : fallbackCap
  const referenceCapUsd =
    typeof member.reference_cap_usd === 'number' &&
    Number.isFinite(member.reference_cap_usd) &&
    member.reference_cap_usd > 0
      ? member.reference_cap_usd
      : fallbackCap
  const isCalibrated = member.effective_cap_source === 'calibrated' && hasEffectiveCap
  const isEstimated = member.effective_cap_source === 'estimated' && hasEffectiveCap
  const isMixed = member.effective_cap_source === 'mixed' && hasEffectiveCap
  const hasDynamicCap = isCalibrated || isEstimated || isMixed
  const capTag: '实测' | '推算' | '混合' | '参考' = isCalibrated ? '实测' : isEstimated ? '推算' : isMixed ? '混合' : '参考'
  const effectiveUsedPct =
    typeof member.effective_used_pct === 'number' && Number.isFinite(member.effective_used_pct)
      ? member.effective_used_pct
      : effectiveCapUsd > 0
        ? (member.cost_usd / effectiveCapUsd) * 100
        : Number.isFinite(member.quota_usage_pct)
          ? member.quota_usage_pct
          : 0
  const tone = resolveProgressTone(effectiveUsedPct, member.quota_status)
  const isOver = effectiveUsedPct >= 100
  const overPct = Math.max(0, effectiveUsedPct - 100)
  const remainingPct = isOver ? 0 : clampProgressPct(100 - effectiveUsedPct)
  const remainingUsd = Math.max(0, effectiveCapUsd - member.cost_usd)
  const teamSharePct = Number.isFinite(member.team_share_pct) ? member.team_share_pct : 0
  const sharePct = Number.isFinite(member.share_pct) && member.share_pct > 0 ? member.share_pct : 0
  const benchmarkPct = sharePct > 0 ? clampProgressPct(sharePct) : 0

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
    personalLabel: `个人${capTag}额度`,
    teamSharePct,
    benchmarkPct
  }
}

/** 按「剩余 / 已用」模式解析成员个人配额条的宽度、文案与聚焦指标（占全队比例始终不受影响）。 */
export function resolveMemberDisplayState(
  member: MemberCard,
  displayMode: DisplayMode = 'remaining'
): ResolvedMemberDisplay {
  const mode = normalizeDisplayMode(displayMode)
  const isRemaining = mode === 'remaining'
  const base = resolveMemberEffectiveQuota(member)
  const barWidthPct = isRemaining
    ? base.isOver
      ? 0
      : clampProgressPct(base.remainingPct)
    : clampProgressPct(base.effectiveUsedPct)
  const displayLabel = isRemaining
    ? `个人${base.capTag}剩余`
    : `个人${base.capTag}已用`
  const displayValueText = isRemaining
    ? base.isOver
      ? `已超额 +${formatPercent(base.overPct)}`
      : `剩 ${formatPercent(base.remainingPct)}`
    : formatPercent(base.effectiveUsedPct)
  const selfFocusValueText = isRemaining
    ? base.isOver
      ? `+${formatPercent(base.overPct)}`
      : formatPercent(base.remainingPct)
    : formatPercent(base.effectiveUsedPct)
  const selfFocusLabelText = isRemaining
    ? base.isOver
      ? '个人超额'
      : '个人剩余'
    : '个人已用'

  return {
    ...base,
    mode,
    isRemaining,
    barWidthPct,
    displayLabel,
    displayValueText,
    selfFocusValueText,
    selfFocusLabelText
  }
}

export interface ResolvedPoolQuotaDisplay {
  isRemaining: boolean
  isCalibrated: boolean
  isEstimated: boolean
  hasDynamicCap: boolean
  capTag: '实测' | '推算' | '混合' | '参考'
  capNote: string
  isOver: boolean
  overPct: number
  remainingPct: number
  remainingUsd: number
  usedPct: number
  barWidthPct: number
  tone: 'over' | 'warn' | 'gemini' | 'claude'
  label: string
  shortMetricLabel: string
  valueText: string
  focusValueText: string
}

/** 解析单个独立配额池（Gemini / Claude）在成员卡片与聚焦条上的展示状态。 */
export function resolvePoolQuotaDisplay(
  pq: MemberPoolQuota,
  displayMode: DisplayMode = 'remaining',
  poolKey: string = pq.pool
): ResolvedPoolQuotaDisplay {
  const isRemaining = normalizeDisplayMode(displayMode) === 'remaining'
  const isCalibrated = pq.cap_source === 'calibrated'
  const isEstimated = pq.cap_source === 'estimated'
  const hasDynamicCap = isCalibrated || isEstimated
  const capTag = resolveCapTag(pq.cap_source)
  const capNote = describeCapSource(pq.cap_source, pq.cap_confidence, pq.calibrated_sample_pct)
  const capUsd = Number.isFinite(pq.cap_usd) && pq.cap_usd > 0 ? pq.cap_usd : 0
  const spentUsd = Number.isFinite(pq.spent_usd) && pq.spent_usd > 0 ? pq.spent_usd : 0
  const usedPct = Number.isFinite(pq.used_pct)
    ? pq.used_pct
    : capUsd > 0
      ? (spentUsd / capUsd) * 100
      : 0
  const isOver = usedPct >= 100
  const overPct = Math.max(0, usedPct - 100)
  const remainingPct = isOver ? 0 : clampProgressPct(100 - usedPct)
  const remainingUsd = Math.max(0, capUsd - spentUsd)
  const barWidthPct = isRemaining ? (isOver ? 0 : clampProgressPct(remainingPct)) : clampProgressPct(usedPct)
  const tone: 'over' | 'warn' | 'gemini' | 'claude' =
    usedPct >= 95 || pq.status === 'critical' || pq.status === 'over'
      ? 'over'
      : usedPct >= 75 || pq.status === 'warn'
        ? 'warn'
        : poolKey === 'claude_gpt'
          ? 'claude'
          : 'gemini'
  const poolName = poolKey === 'claude_gpt' ? 'Claude' : 'Gemini'
  const letter = poolKey === 'claude_gpt' ? 'C' : 'G'
  const label = `${poolName} ${capTag}${isRemaining ? '剩余' : '已用'}`
  const shortMetricLabel = `${letter} ${capTag}${isRemaining ? '剩' : '用'}`
  const valueText = isRemaining
    ? isOver
      ? `超 +${formatPercent(overPct)}`
      : `剩 ${formatPercent(remainingPct)}`
    : `用 ${formatPercent(usedPct)}`
  const focusValueText = isRemaining
    ? isOver
      ? `+${formatPercent(overPct)}`
      : formatPercent(remainingPct)
    : formatPercent(usedPct)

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
    label,
    shortMetricLabel,
    valueText,
    focusValueText
  }
}

export function formatSelfFocusTitle(win: DashboardWindow): string {
  switch (win) {
    case '5h':
      return '我的 5h 配额'
    case 'today':
      return '我的今日账单'
    case '30d':
      return '我的 30d 账单'
    default:
      return '我的本周配额'
  }
}

export function formatConnectionBadge(
  status: ConnectionState,
  paused: boolean
): { label: string; tone: 'ok' | 'warn' | 'err' | 'muted' | 'info' } {
  if (status === 'unconfigured') return { label: '未配置', tone: 'muted' }
  if (status === 'connecting') return { label: '连接中', tone: 'info' }
  if (status === 'error') return { label: '连接异常', tone: 'err' }
  if (paused) return { label: '已暂停', tone: 'warn' }
  return { label: '已连接', tone: 'ok' }
}

export function formatAccountSourceLabel(source: string): string {
  switch (source) {
    case 'orca_log':
      return 'Orca 日志'
    case 'cli_log':
      return 'AGY CLI 日志'
    case 'desktop_app_storage':
      return 'AGY 桌面端'
    default:
      return '本机日志'
  }
}

export function formatAccountMatchBanner(
  matchStatus: AccountMatchState,
  masked: string,
  source: string
): { label: string; tone: 'ok' | 'warn' | 'muted' } {
  const srcLabel = formatAccountSourceLabel(source)
  if (matchStatus === 'matched') {
    return {
      label: masked ? `本机账号匹配 · ${masked} (${srcLabel})` : `本机账号匹配 (${srcLabel})`,
      tone: 'ok'
    }
  }
  if (matchStatus === 'mismatched') {
    return {
      label: `本机当前登录非绑定账号 · 本地已跳过 (${srcLabel})`,
      tone: 'warn'
    }
  }
  if (matchStatus === 'unidentified') {
    return {
      label: '暂未识别到本机 AGY 登录记录',
      tone: 'muted'
    }
  }
  return {
    label: '配置绑定邮箱后自动启用本地严格过滤',
    tone: 'muted'
  }
}

export function formatHeartbeatLabel(status: string): { label: string; tone: 'ok' | 'warn' | 'muted' } {
  switch (status) {
    case 'online':
      return { label: '在线', tone: 'ok' }
    case 'recent':
      return { label: '近期活跃', tone: 'muted' }
    case 'offline_warn':
      return { label: '离线', tone: 'warn' }
    default:
      return { label: '未上报', tone: 'muted' }
  }
}

export function formatRelativeTime(isoString: string, nowMs = Date.now()): string {
  if (!isoString) return '尚未同步'
  const ts = Date.parse(isoString)
  if (Number.isNaN(ts)) return '尚未同步'
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000))
  if (diffSec < 10) return '刚刚'
  if (diffSec < 60) return `${diffSec} 秒前`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return `${diffHour} 小时前`
  return `${Math.floor(diffHour / 24)} 天前`
}

export function formatResetShort(isoString?: string): string {
  if (!isoString) return ''
  const d = new Date(isoString)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function formatResetCountdown(isoString?: string, nowMs: number = Date.now()): string {
  if (!isoString || !isoString.trim()) return ''
  const targetMs = Date.parse(isoString)
  if (Number.isNaN(targetMs)) return ''
  const diffMs = targetMs - nowMs
  if (diffMs <= 0) return '即将重置'
  if (diffMs < 60_000) return '不足1分钟后重置'
  const totalMins = Math.floor(diffMs / 60_000)
  const days = Math.floor(totalMins / 1440)
  const hours = Math.floor((totalMins % 1440) / 60)
  const mins = totalMins % 60
  let body = ''
  if (days >= 1) {
    body = hours > 0 ? `${days}天 ${hours}小时` : `${days}天`
  } else if (hours >= 1) {
    body = mins > 0 ? `${hours}小时 ${mins}分钟` : `${hours}小时`
  } else {
    body = `${mins}分钟`
  }
  return `${body}后重置`
}

/** 统一生成池子周期归零/起算说明，供主池底部行与 Claude 副条复用。 */
export function formatPoolCycleResetTag(pool: PoolSummary | undefined): string {
  if (!pool) return ''
  if (pool.cycle_reset_at) {
    const resetShort = formatResetShort(pool.cycle_reset_at)
    if (resetShort) {
      if (pool.cycle_reset_reason === 'official_refill') return `已于 ${resetShort} 跟随重置`
      if (pool.cycle_reset_reason === 'official_rollover') return `已于 ${resetShort} 自然重置`
      if (pool.cycle_reset_reason === 'manual_reset') return `已于 ${resetShort} 手动归零`
    }
  }
  if (pool.cycle_start_is_override && pool.effective_cycle_start) {
    const cycleShort = formatResetShort(pool.effective_cycle_start)
    if (cycleShort) return `自 ${cycleShort} 起算`
  }
  return ''
}

function formatCommaInt(n: number): string {
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/** 格式化池容量（>=100 用千分位整数，如 $1,958；<100 保留两位小数，如 $50.00）。 */
export function formatUsdPoolCap(value: number | undefined): string {
  const n = Number(value ?? 0)
  if (!Number.isFinite(n) || n <= 0) return '$0.00'
  if (n >= 100) return `$${formatCommaInt(n)}`
  return formatUsd(n)
}

/** 格式化参考胶囊金额（>=100 用千分位整数，如 $2,400）。 */
export function formatUsdRefBadge(value: number | undefined): string {
  const n = Number(value ?? 0)
  if (!Number.isFinite(n) || n <= 0) return '$0'
  if (n >= 100) return `$${formatCommaInt(n)}`
  if (Math.abs(n - Math.round(n)) < 0.005) return `$${Math.round(n)}`
  return `$${n.toFixed(2)}`
}

/** 格式化双行池元信息第二行左侧「上次重置」文案（无数据返回空串）。 */
export function formatPoolLastResetLine(pool: PoolSummary | undefined): string {
  if (!pool) return ''
  if (pool.cycle_reset_at) {
    const resetShort = formatResetShort(pool.cycle_reset_at)
    if (resetShort) {
      const verb =
        pool.cycle_reset_reason === 'official_refill'
          ? '跟随重置'
          : pool.cycle_reset_reason === 'official_rollover'
            ? '自然重置'
            : '手动归零'
      return `上次重置 ${resetShort}（${verb}）`
    }
  }
  if (pool.cycle_start_is_override && pool.effective_cycle_start) {
    const cycleShort = formatResetShort(pool.effective_cycle_start)
    if (cycleShort) return `自 ${cycleShort} 起算`
  }
  return ''
}

/** 格式化池子卡片底部说明（兼容手动起算时间与动态容量推算说明）。 */
export function formatPoolFootLine(
  pool: PoolSummary | undefined,
  hasOfficial: boolean,
  costUsd: number,
  usedPct: number,
  refCapUsd: number,
  displayMode: DisplayMode = 'remaining'
): string {
  const mode = normalizeDisplayMode(displayMode)
  const cycleResetTag = formatPoolCycleResetTag(pool)
  const capSource = pool?.cap_source
  const capConfidence = pool?.cap_confidence
  const samplePct =
    typeof pool?.calibrated_sample_pct === 'number' && Number.isFinite(pool.calibrated_sample_pct)
      ? pool.calibrated_sample_pct
      : 0
  const remPct =
    hasOfficial && pool?.official_remaining_pct !== undefined
      ? Number(pool.official_remaining_pct)
      : clampProgressPct(100 - usedPct)
  const auxPctTxt = mode === 'used' ? `剩余 ${formatPercent(remPct)}` : `已用 ${formatPercent(usedPct)}`

  if (hasOfficial) {
    const capMeta =
      capSource === 'estimated' && capConfidence === 'historical'
        ? '沿用上周期基线'
        : capSource === 'estimated' && samplePct > 0
          ? `推算样本 ${samplePct.toFixed(1)}%`
          : ''
    return [
      cycleResetTag,
      capMeta,
      `全车已报 ${formatUsd(costUsd)}（${auxPctTxt}）`,
      `参考 ${formatUsdCompact(refCapUsd)}`
    ]
      .filter(Boolean)
      .join(' · ')
  }

  const winKey = pool?.window || (pool as unknown as Record<string, unknown> | undefined)?.window_key
  if (winKey === 'today' && (capSource === 'calibrated' || capSource === 'estimated')) {
    const basis =
      capSource === 'calibrated'
        ? '按周池实测 ÷ 7'
        : capConfidence === 'historical'
          ? '按上周期基线 ÷ 7'
          : '按周池推算 ÷ 7'
    return [cycleResetTag, basis, `参考 ${formatUsdCompact(refCapUsd)}`]
      .filter(Boolean)
      .join(' · ')
  }

  if (cycleResetTag) {
    return [cycleResetTag, `已报 ${formatUsd(costUsd)}（${auxPctTxt}）`]
      .filter(Boolean)
      .join(' · ')
  }
  return `已报 ${formatUsd(costUsd)}（${auxPctTxt}） · 参考 ${formatUsdCompact(refCapUsd)}`
}

export interface ConfigValidationResult {
  valid: boolean
  error: string
  normalized: {
    serverUrl: string
    carpoolCode: string
    email: string
  }
}

/** 校验并归一化 3 参数配置表单。 */
export function validateCoreConfigForm(input: {
  serverUrl: string
  carpoolCode: string
  email: string
}): ConfigValidationResult {
  const serverUrl = normalizeServerUrl(input.serverUrl)
  const carpoolCode = normalizeCarpoolCode(input.carpoolCode)
  const email = normalizeEmail(input.email)

  if (!serverUrl) {
    return {
      valid: false,
      error: '请填写拼车服务端域名或地址（如 gg.example.com）',
      normalized: { serverUrl, carpoolCode, email }
    }
  }
  try {
    const parsed = new URL(serverUrl)
    if (!parsed.hostname) {
      return {
        valid: false,
        error: '服务端地址格式无效，请检查域名或端口',
        normalized: { serverUrl, carpoolCode, email }
      }
    }
  } catch {
    return {
      valid: false,
      error: '服务端地址格式无效，请检查域名或端口',
      normalized: { serverUrl, carpoolCode, email }
    }
  }
  if (!carpoolCode) {
    return {
      valid: false,
      error: '请填写拼车码（如 AGYS-XXXX-XXXX-XXXX）',
      normalized: { serverUrl, carpoolCode, email }
    }
  }
  if (!email || !isValidEmail(email)) {
    return {
      valid: false,
      error: '请填写有效的 Google 邮箱（例如 member@gmail.com）',
      normalized: { serverUrl, carpoolCode, email }
    }
  }
  return {
    valid: true,
    error: '',
    normalized: { serverUrl, carpoolCode, email }
  }
}

export function shouldAutoExpandConfig(settings: PluginSettings, status: ConnectionState): boolean {
  return status === 'unconfigured' || !settings.serverUrl || !settings.carpoolCode || !settings.email
}

export interface PanelPollEligibilityInput {
  snapshot: WorkerStatusSnapshot | null
  configOpen: boolean
  saving: boolean
  syncing: boolean
  fetchingDashboard: boolean
}

/**
 * 判断面板当前是否满足轻量自动刷新条件：
 * - 已连接（或曾持有凭据短暂异常），未配置或初次连接中不空转；
 * - 处于看板视图（不在配置编辑表单中，避免打断输入）；
 * - 当前无保存/同步/看板请求进行中。
 */
export function isPanelDashboardRefreshEligible(input: PanelPollEligibilityInput): boolean {
  const { snapshot, configOpen, saving, syncing, fetchingDashboard } = input
  if (!snapshot || configOpen || saving || syncing || fetchingDashboard) {
    return false
  }
  const status = snapshot.connection.status
  if (status === 'connected') return true
  if (status === 'error' && Boolean(snapshot.connection.tokenPrefix)) return true
  return false
}

export interface PanelAutoRefreshOptions {
  intervalMs?: number
  visibilityThrottleMs?: number
  nowMs?: () => number
  isHidden: () => boolean
  canRefresh: () => boolean
  onRefresh: () => Promise<boolean>
  setIntervalFn?: (cb: () => void, ms: number) => ReturnType<typeof setInterval>
  clearIntervalFn?: (id: ReturnType<typeof setInterval>) => void
}

export interface PanelAutoRefreshController {
  start(): void
  dispose(): void
  markDashboardSynced(timestampMs?: number): void
  handleVisibilityChange(): void
  handleFocus(): void
  isTimerRunning(): boolean
}

/**
 * 面板可见态自动刷新控制器（对齐 Magpie 20s 轮询，隐藏零空转，切回/聚焦 5s 节流即时刷新）。
 */
export function createPanelAutoRefreshController(
  options: PanelAutoRefreshOptions
): PanelAutoRefreshController {
  const intervalMs = options.intervalMs ?? PANEL_POLL_INTERVAL_MS
  const visibilityThrottleMs = options.visibilityThrottleMs ?? PANEL_VISIBILITY_THROTTLE_MS
  const nowMs = options.nowMs ?? (() => Date.now())
  const setIntervalFn = options.setIntervalFn ?? ((cb, ms) => setInterval(cb, ms))
  const clearIntervalFn = options.clearIntervalFn ?? ((id) => clearInterval(id))

  let timer: ReturnType<typeof setInterval> | null = null
  let disposed = false
  let inFlight = false
  let lastSuccessAtMs: number | null = null
  let lastTriggerAtMs: number | null = null

  function stopTimer(): void {
    if (timer !== null) {
      clearIntervalFn(timer)
      timer = null
    }
  }

  function startTimer(): void {
    if (disposed || options.isHidden()) return
    if (timer !== null) return
    timer = setIntervalFn(() => {
      if (disposed || options.isHidden()) return
      void triggerRefresh('poll')
    }, intervalMs)
  }

  async function triggerRefresh(reason: 'poll' | 'visibility' | 'focus'): Promise<void> {
    if (disposed || inFlight || options.isHidden() || !options.canRefresh()) {
      return
    }
    const now = nowMs()
    if (reason === 'visibility' || reason === 'focus') {
      const lastRef =
        lastSuccessAtMs !== null && lastTriggerAtMs !== null
          ? Math.max(lastSuccessAtMs, lastTriggerAtMs)
          : (lastSuccessAtMs ?? lastTriggerAtMs)
      if (lastRef !== null && now - lastRef < visibilityThrottleMs) {
        return
      }
    } else if (lastSuccessAtMs !== null && now - lastSuccessAtMs < visibilityThrottleMs) {
      // 刚完成一次看板刷新（如切换筛选或刚切回可见）5 秒内不重复打满轮询
      return
    }

    inFlight = true
    lastTriggerAtMs = now
    try {
      const ok = await options.onRefresh()
      if (!disposed && ok) {
        lastSuccessAtMs = nowMs()
      }
    } catch {
      // 后台自动刷新异常静默忽略，等待下次周期
    } finally {
      inFlight = false
    }
  }

  return {
    start() {
      if (disposed) return
      if (options.isHidden()) {
        stopTimer()
      } else {
        startTimer()
      }
    },
    dispose() {
      disposed = true
      stopTimer()
    },
    markDashboardSynced(timestampMs?: number) {
      const ts =
        typeof timestampMs === 'number' && Number.isFinite(timestampMs) ? timestampMs : nowMs()
      if (lastSuccessAtMs === null || ts >= lastSuccessAtMs) {
        lastSuccessAtMs = ts
      }
    },
    handleVisibilityChange() {
      if (disposed) return
      if (options.isHidden()) {
        stopTimer()
        return
      }
      startTimer()
      void triggerRefresh('visibility')
    },
    handleFocus() {
      if (disposed || options.isHidden()) return
      startTimer()
      void triggerRefresh('focus')
    },
    isTimerRunning() {
      return timer !== null
    }
  }
}
