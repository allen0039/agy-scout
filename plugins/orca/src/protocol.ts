// 面板与后台 Worker 共享的协议类型、配置默认值与规范化工具函数（纯跨环境实现，无 Node 依赖）。

export const PLUGIN_VERSION = '0.1.41'
export const PANEL_ID = 'agy-scout'
export const STATUS_BAR_ITEM_ID = 'agy-scout-status'

export const STORAGE_AUTH_KEY = 'agyScout.auth.v1'
export const STORAGE_PANEL_PREFS_KEY = 'agyScout.panelPrefs.v1'

export type DashboardWindow = '5h' | '7d' | 'today' | '30d'
export type DashboardPool = 'all' | 'gemini' | 'claude_gpt'
export type DisplayMode = 'remaining' | 'used'
/** 成员卡片密度：精简（C 风格指标块，默认）或详细（A 风格对齐行）。 */
export type MemberCardDensity = 'compact' | 'detail'

/** 插件设置项（与 orca-plugin.json contributes.settings 严格对齐）。 */
export interface PluginSettings {
  serverUrl: string
  carpoolCode: string
  email: string
  syncIntervalSec: number
  paused: boolean
  statusBarEnabled: boolean
  syncOfficialQuota: boolean
}

export const DEFAULT_SETTINGS: PluginSettings = {
  serverUrl: '',
  carpoolCode: '',
  email: '',
  syncIntervalSec: 15,
  paused: false,
  statusBarEnabled: false,
  syncOfficialQuota: false
}

/** 仅包含脱敏后的用量统计字段，绝不含对话正文、思维链、工具参数或文件路径。 */
export interface UsageRecordWire {
  session_hash: string
  step_index: number
  created_at: string
  model: string
  input_tokens: number
  cache_read_tokens: number
  output_tokens: number
}

/** 仅包含 `agy usage --json` 白名单官方配额桶数值。 */
export interface OfficialQuotaWire {
  bucket_id: string
  remaining_fraction: number
  reset_time?: string
  observed_at: string
}

/** 本机目录发现状态。 */
export interface SourceStatus {
  kind: 'agy_desktop' | 'agy_cli' | 'orca_sessions' | 'extra_dir'
  label: string
  path: string
  exists: boolean
  fileCount: number
}

/** 服务端看板模型统计。 */
export interface ModelBreakdown {
  model: string
  pool: string
  cost_usd: number
  spent_usd?: number
  share_pct?: number
  input_tokens: number
  cache_read_tokens: number
  output_tokens: number
  event_count: number
  unconfigured: boolean
}

/** 单个成员在某个独立配额池上的校准/推算/参考配额明细。 */
export interface MemberPoolQuota {
  pool: string
  window_key: string
  quota_pct: number
  cap_usd: number
  reference_cap_usd: number
  cap_source: 'calibrated' | 'estimated' | 'reference' | string
  cap_confidence?: 'live' | 'blended' | 'early' | 'historical' | 'reference' | string
  calibrated_sample_pct?: number
  learned_cap_usd?: number
  spent_usd: number
  used_pct: number
  remaining_pct: number
  remaining_usd: number
  status: 'ok' | 'warn' | 'critical' | string
}

/** 服务端看板单个成员进度卡片。 */
export interface MemberCard {
  id: number
  name: string
  email?: string
  email_mask?: string
  device_count: number
  is_self: boolean
  role: string
  enabled: boolean
  tg_bound?: boolean
  manual_adjustment_usd?: number
  share_weight: number
  share_pct: number
  quota_cap_usd: number
  effective_cap_usd?: number
  effective_cap_source?: 'calibrated' | 'estimated' | 'mixed' | 'reference' | string
  effective_cap_confidence?: 'live' | 'blended' | 'early' | 'historical' | 'mixed' | 'reference' | string
  calibrated_sample_pct?: number
  effective_used_pct?: number
  reference_cap_usd?: number
  pool_quotas?: Record<string, MemberPoolQuota>
  cost_usd: number
  team_share_pct: number
  quota_usage_pct: number
  quota_status: 'ok' | 'warn' | 'over' | string
  input_tokens: number
  cache_read_tokens: number
  output_tokens: number
  cache_hit_rate: number
  event_count: number
  heartbeat_status: 'online' | 'recent' | 'offline_warn' | 'never' | string
  last_heartbeat_at: string
  agent_version: string
  agent_os: string
  account_match_status: string
  account_masked: string
  filtered_count: number
  models?: ModelBreakdown[]
  rule_statuses?: Array<Record<string, unknown>>
}

/** 服务端看板单配额池摘要（含官方实时快照与参考/反推双额度）。 */
export interface PoolSummary {
  pool: string
  label: string
  cost_usd: number
  cap_usd: number
  reference_cap_usd?: number
  effective_cap_usd?: number
  cap_source?: 'calibrated' | 'estimated' | 'reference' | string
  cap_confidence?: 'live' | 'blended' | 'early' | 'historical' | 'reference' | string
  calibrated_sample_pct?: number
  learned_cap_usd?: number
  usage_pct_of_cap: number
  event_count: number
  cap_5h_usd: number
  cap_7d_usd: number
  official_available?: boolean
  official_remaining_pct?: number
  official_used_pct?: number
  official_reset_at?: string
  official_observed_at?: string
  official_source?: string
  source?: string
  reset_time?: string
  observed_at?: string
  spent_usd?: number
  window?: string
  has_official_snapshot?: boolean
  implied_pool_usd?: number
  quota_source?: 'official_agy_usage' | 'manual_official' | 'static_reference' | string
  window_start?: string
  window_end?: string
  cycle_start_override?: string
  effective_cycle_start?: string
  cycle_start_is_override?: boolean
  cycle_reset_at?: string
  cycle_reset_reason?: string
  implied_pool_low_sample?: boolean
}

/** 服务端看板全队汇总。 */
export interface TeamSummary {
  total_cost_usd: number
  pool_cap_usd: number
  effective_pool_cap_usd?: number
  effective_cap_source?: 'calibrated' | 'estimated' | 'mixed' | 'reference' | string
  effective_cap_confidence?: 'live' | 'blended' | 'early' | 'historical' | 'mixed' | 'reference' | string
  calibrated_sample_pct?: number
  cap_label: string
  usage_pct_of_cap: number
  official_available?: boolean
  official_remaining_pct?: number
  official_used_pct?: number
  official_reset_at?: string
  official_observed_at?: string
  official_source?: string
  source?: string
  reset_time?: string
  observed_at?: string
  spent_usd?: number
  window?: string
  has_official_snapshot?: boolean
  implied_pool_usd?: number
  quota_source?: 'official_agy_usage' | 'manual_official' | 'static_reference' | string
  input_tokens: number
  cache_read_tokens: number
  output_tokens: number
  cache_hit_rate: number
  event_count: number
  enabled_members: number
  online_members?: number
  total_devices?: number
  warn_rules?: number
  critical_rules?: number
  pools: Record<string, PoolSummary>
}

export interface DashboardCarpool {
  id: number
  name: string
  code_hint: string
  max_seats: number
  used_seats: number
  remaining_seats: number
  locked: boolean
  strict_account_match: boolean
}

export interface DashboardCurrentMember {
  id: number
  email: string
  name: string
  role: string
}

/** GET /api/dashboard 完整响应结构（兼容 agy-scout v0.4.1+）。 */
export interface DashboardResponse {
  window: DashboardWindow | string
  pool: DashboardPool | string
  window_start: string
  window_end: string
  timezone: string
  role: string
  is_owner: boolean
  can_manage_carpool: boolean
  plan_name?: string
  plan_source?: string
  carpool?: DashboardCarpool | null
  current_member?: DashboardCurrentMember | null
  account_filter?: {
    strict_account_match: boolean
    updated_at: string
  }
  team: TeamSummary
  members: MemberCard[]
  models?: ModelBreakdown[]
  unconfigured_models?: string[]
}

export type ConnectionState = 'unconfigured' | 'connecting' | 'connected' | 'error'
export type AccountMatchState = 'matched' | 'mismatched' | 'unidentified' | 'unconfigured'

export interface WorkerStatusSnapshot {
  settings: PluginSettings
  connection: {
    status: ConnectionState
    error: string
    serverUrl: string
    carpoolName: string
    memberName: string
    memberEmail: string
    memberRole: string
    tokenPrefix: string
    strictAccountMatch: boolean
    paused: boolean
    lastScanAt: string
    lastSyncAt: string
    lastDashboardAt: string
  }
  detectedAccount: {
    masked: string
    source: string
    matchStatus: AccountMatchState
  }
  stats: {
    filesDiscovered: number
    pendingUsage: number
    syncedUsageTotal: number
    filteredCount: number
  }
  dashboard: DashboardResponse | null
  dashboardWindow: DashboardWindow
  dashboardPool: DashboardPool
  displayMode: DisplayMode
  cardDensity: MemberCardDensity
  dashboardError: string
}

export interface SaveSettingsInput {
  serverUrl?: string
  carpoolCode?: string
  email?: string
  syncIntervalSec?: number
  paused?: boolean
  statusBarEnabled?: boolean
  syncOfficialQuota?: boolean
}

export interface SyncOfficialQuotaResult {
  ok: boolean
  message: string
  officialQuotas: OfficialQuotaWire[]
  snapshot: WorkerStatusSnapshot
}

/** 将官方配额桶快照格式化为简洁易读的中文提示（如「已上传官方余量：Gemini 剩 69% · Claude/GPT 剩 100%」）。 */
export function formatOfficialQuotaSummary(records: readonly OfficialQuotaWire[]): string {
  if (!Array.isArray(records) || records.length === 0) {
    return '已上传官方余量'
  }
  const byId = new Map<string, number>()
  for (const r of records) {
    if (!r || typeof r.bucket_id !== 'string') continue
    const rf = Number(r.remaining_fraction)
    if (!Number.isFinite(rf)) continue
    byId.set(r.bucket_id, Math.max(0, Math.min(100, Math.round(rf * 100))))
  }
  const parts: string[] = []
  const geminiPct = byId.has('gemini-weekly') ? byId.get('gemini-weekly') : byId.get('gemini-5h')
  if (geminiPct !== undefined) {
    parts.push(`Gemini 剩 ${geminiPct}%`)
  }
  const claudePct = byId.has('3p-weekly') ? byId.get('3p-weekly') : byId.get('3p-5h')
  if (claudePct !== undefined) {
    parts.push(`Claude/GPT 剩 ${claudePct}%`)
  }
  return parts.length > 0 ? `已上传官方余量：${parts.join(' · ')}` : `已上传 ${records.length} 项官方余量`
}

export interface FetchDashboardInput {
  window: DashboardWindow
  pool: DashboardPool
}

export interface SetDisplayModeInput {
  displayMode: DisplayMode
}

export interface SetCardDensityInput {
  cardDensity: MemberCardDensity
}

export interface MemberTelegramPrefs {
  notify_alerts: boolean
  notify_digest: boolean
  notify_pool_low: boolean
  muted_until: string
}

export interface MemberTelegramStatus {
  bot_enabled: boolean
  allow_code_bind: boolean
  bound: boolean
  tg_user_id_mask: string
  prefs: MemberTelegramPrefs
}

export interface MemberTelegramBindToken {
  ok: boolean
  bind_token: string
  expires_at: string
  bot_username: string
  deep_link: string
  manual_command: string
}

export interface MemberDevice {
  id: number
  member_id: number
  carpool_id: number
  token_prefix: string
  client_type: string
  label: string
  device_id: string
  account_match: string
  last_usage_at: string
  agent_os: string
  agent_version: string
  created_at: string
  last_used_at: string
  is_current: boolean
}

export interface MemberDevicesStatus {
  ok: boolean
  allow_member_self_enroll: boolean
  max_member_devices: number
  device_count: number
  current_token_id: number
  devices: MemberDevice[]
}

export interface MemberEnrollGrant {
  ok: boolean
  enroll_token: string
  expires_at: string
  ttl_seconds: number
  device_count: number
  max_member_devices: number
  at_device_limit: boolean
}

/**
 * 规范化拼车服务端地址：
 * - 去除首尾空白；
 * - 仅填写域名（如 gg.example.com）时自动补全 https://；
 * - 去除末尾多余斜杠 /。
 */
export function normalizeServerUrl(raw: string): string {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return ''
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  return withScheme.replace(/\/+$/, '')
}

/**
 * 归一化拼车码（与 Go 服务端 storage.NormalizeCarpoolCode 保持 100% 一致）：
 * 去空白、去连字符、转大写，12 位或 AGY+12 位自动格式化为 AGYS-XXXX-XXXX-XXXX。
 */
export function normalizeCarpoolCode(raw: string): string {
  const trimmed = String(raw ?? '').trim().toUpperCase()
  if (!trimmed) return ''
  let clean = ''
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if ((ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9')) {
      clean += ch
    }
  }
  if (clean.startsWith('AGYS') && clean.length === 16) {
    const body = clean.slice(4)
    return `AGYS-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}`
  }
  if (clean.length === 12) {
    return `AGYS-${clean.slice(0, 4)}-${clean.slice(4, 8)}-${clean.slice(8, 12)}`
  }
  return trimmed
}

/** 统一将邮箱转为小写并去除首尾空白（与 Go scanner.NormalizeEmail 一致）。 */
export function normalizeEmail(raw: string): string {
  return String(raw ?? '').trim().toLowerCase()
}

/** 校验邮箱格式是否合法（与 Go scanner.IsValidEmail 规则一致）。 */
export function isValidEmail(raw: string): boolean {
  const e = normalizeEmail(raw)
  if (e.length < 5 || e.length > 254) return false
  const at = e.indexOf('@')
  if (at <= 0 || at !== e.lastIndexOf('@') || at >= e.length - 3) return false
  if (/[\s<>"'\\]/.test(e)) return false
  const local = e.slice(0, at)
  const domain = e.slice(at + 1)
  if (local.startsWith('.') || local.endsWith('.')) return false
  if (
    !domain.includes('.') ||
    domain.startsWith('.') ||
    domain.endsWith('.') ||
    domain.startsWith('-') ||
    domain.endsWith('-')
  ) {
    return false
  }
  const parts = domain.split('.')
  if (parts.length < 2 || parts[parts.length - 1].length < 2) return false
  for (const part of parts) {
    if (!part) return false
  }
  return true
}

/** 将邮箱脱敏为如 ad***@example.com 格式（与 Go scanner.MaskEmail 一致）。 */
export function maskEmail(raw: string): string {
  const e = normalizeEmail(raw)
  if (!e) return ''
  const idx = e.indexOf('@')
  if (idx <= 0) {
    return e.length <= 2 ? `${e}***` : `${e.slice(0, 2)}***`
  }
  const local = e.slice(0, idx)
  const domain = e.slice(idx)
  if (local.length <= 1) return `${local}***${domain}`
  if (local.length <= 3) return `${local.slice(0, 1)}***${domain}`
  return `${local.slice(0, 2)}***${domain}`
}

/** 返回设备 Token 脱敏前缀（与 Go storage.TokenDisplayPrefix 一致）。 */
export function maskToken(token: string): string {
  const t = String(token ?? '').trim()
  if (!t) return ''
  if (t.length <= 12) return `${t}...`
  return `${t.slice(0, 12)}...`
}

/** 约束同步间隔到合法区间 [10, 300] 秒。 */
export function clampSyncIntervalSec(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(n)) return DEFAULT_SETTINGS.syncIntervalSec
  return Math.max(10, Math.min(300, Math.round(n)))
}

/** 规范化完整插件设置。 */
export function normalizeSettings(raw: Partial<PluginSettings> | Record<string, unknown>): PluginSettings {
  return {
    serverUrl: normalizeServerUrl(typeof raw.serverUrl === 'string' ? raw.serverUrl : ''),
    carpoolCode: normalizeCarpoolCode(typeof raw.carpoolCode === 'string' ? raw.carpoolCode : ''),
    email: normalizeEmail(typeof raw.email === 'string' ? raw.email : ''),
    syncIntervalSec: clampSyncIntervalSec(raw.syncIntervalSec),
    paused: typeof raw.paused === 'boolean' ? raw.paused : DEFAULT_SETTINGS.paused,
    statusBarEnabled:
      typeof raw.statusBarEnabled === 'boolean' ? raw.statusBarEnabled : DEFAULT_SETTINGS.statusBarEnabled,
    syncOfficialQuota:
      typeof raw.syncOfficialQuota === 'boolean' ? raw.syncOfficialQuota : DEFAULT_SETTINGS.syncOfficialQuota
  }
}

export function normalizeDashboardWindow(raw: unknown): DashboardWindow {
  if (raw === '5h' || raw === '7d' || raw === 'today' || raw === '30d') return raw
  return '7d'
}

export function normalizeDashboardPool(raw: unknown): DashboardPool {
  if (raw === 'all' || raw === 'gemini' || raw === 'claude_gpt') return raw
  return 'all'
}

export function normalizeDisplayMode(raw: unknown): DisplayMode {
  return raw === 'used' ? 'used' : 'remaining'
}

/** 卡片密度归一化：仅当显式为 'detail' 时使用详细态，其余一律回退到默认精简态。 */
export function normalizeCardDensity(raw: unknown): MemberCardDensity {
  return raw === 'detail' ? 'detail' : 'compact'
}

/** 递归清洗载荷为严格合法的 JSON-RPC 值：省略 undefined 键、NaN/Infinity 归零、丢弃 function/symbol/bigint。 */
export function sanitizeForJsonRpc<T>(value: T): T {
  const clean = (v: unknown): unknown => {
    if (v === null) return null
    const t = typeof v
    if (t === 'number') {
      return Number.isFinite(v as number) ? v : 0
    }
    if (t === 'string' || t === 'boolean') return v
    if (t === 'undefined' || t === 'function' || t === 'symbol' || t === 'bigint') {
      return undefined
    }
    if (Array.isArray(v)) {
      const arr: unknown[] = []
      for (const item of v) {
        const cleaned = clean(item)
        arr.push(cleaned !== undefined ? cleaned : null)
      }
      return arr
    }
    if (t === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, rawVal] of Object.entries(v as Record<string, unknown>)) {
        const cleaned = clean(rawVal)
        if (cleaned !== undefined) {
          out[k] = cleaned
        }
      }
      return out
    }
    return undefined
  }
  return clean(value) as T
}
