// 零外部依赖的 agy-scout 服务端 HTTP 客户端（支持注入式 Mock Transport 便于单测）。
import http from 'node:http'
import https from 'node:https'
import type {
  DashboardPool,
  DashboardResponse,
  DashboardWindow,
  OfficialQuotaWire,
  UsageRecordWire
} from './protocol.ts'

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 15_000

export interface HttpRequestSpec {
  method: 'GET' | 'POST'
  url: string
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
}

export interface HttpResponseData {
  status: number
  body: string
}

export type HttpTransport = (req: HttpRequestSpec) => Promise<HttpResponseData>

export class ApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

export interface JoinCarpoolResponse {
  carpool: {
    id: number
    name: string
    code_hint?: string
    strict_account_match: boolean
  }
  member: {
    id: number
    email: string
    name: string
    role: string
  }
  device_token: string
  reclaimed: boolean
}

export interface AgentConfigResponse {
  carpool_id: number
  carpool_name: string
  member_name: string
  member_email: string
  member_role: string
  bound_accounts: string[]
  bound_accounts_raw: string
  bound_accounts_configured: boolean
  strict_account_match: boolean
  updated_at: string
}

export interface IngestPayload {
  agent_version: string
  agent_os: string
  device_id?: string
  usage: UsageRecordWire[]
  official_quotas?: OfficialQuotaWire[]
  detected_account_match?: boolean
  matched_account_mask?: string
  filtered_count: number
  paused: boolean
}

export interface IngestResponse {
  ok: boolean
  carpool_name: string
  member_name: string
  member_email: string
  usage_inserted: number
  agent_config?: {
    member_email: string
    bound_accounts: string[]
    bound_accounts_configured: boolean
    strict_account_match: boolean
    updated_at: string
  }
}

/** 基于 node:http / node:https 的默认请求实现（含超时与响应体大小上限保护）。 */
export const defaultHttpTransport: HttpTransport = (reqSpec) => {
  return new Promise<HttpResponseData>((resolve, reject) => {
    let parsed: URL
    try {
      parsed = new URL(reqSpec.url)
    } catch {
      reject(new ApiError(400, `服务端地址格式无效：${reqSpec.url}`))
      return
    }

    const isHttps = parsed.protocol === 'https:'
    if (!isHttps && parsed.protocol !== 'http:') {
      reject(new ApiError(400, `不支持的协议：${parsed.protocol}`))
      return
    }

    const headers: Record<string, string | number> = {
      Accept: 'application/json',
      ...(reqSpec.headers ?? {})
    }
    const bodyBuf = reqSpec.body ? Buffer.from(reqSpec.body, 'utf8') : null
    if (bodyBuf) {
      headers['Content-Type'] = 'application/json; charset=utf-8'
      headers['Content-Length'] = bodyBuf.length
    }

    const mod = isHttps ? https : http
    const timeoutMs = reqSpec.timeoutMs ?? DEFAULT_TIMEOUT_MS
    let settled = false

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      fn()
    }

    const req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: reqSpec.method,
        headers,
        timeout: timeoutMs
      },
      (res) => {
        const chunks: Uint8Array[] = []
        let totalBytes = 0
        res.on('data', (chunk) => {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
          totalBytes += buf.length
          if (totalBytes > MAX_RESPONSE_BYTES) {
            res.destroy()
            finish(() => reject(new ApiError(502, '服务端响应体超过 2 MiB 上限')))
            return
          }
          chunks.push(buf)
        })
        res.on('end', () => {
          const text = Buffer.concat(chunks, totalBytes).toString('utf8')
          finish(() => resolve({ status: res.statusCode ?? 0, body: text }))
        })
        res.on('error', (err) => {
          finish(() => reject(new ApiError(0, `网络读取失败：${err.message}`)))
        })
      }
    )

    req.setTimeout(timeoutMs, () => {
      req.destroy()
      finish(() => reject(new ApiError(0, `请求超时（>${Math.round(timeoutMs / 1000)}s）`)))
    })
    req.on('error', (err) => {
      finish(() => reject(new ApiError(0, `连接服务端失败：${err.message}`)))
    })
    if (bodyBuf) {
      req.write(bodyBuf)
    }
    req.end()
  })
}

function parseJsonOrError<T>(resp: HttpResponseData, fallbackErr: string): T {
  let parsed: Record<string, unknown> | null = null
  if (resp.body.trim()) {
    try {
      parsed = JSON.parse(resp.body) as Record<string, unknown>
    } catch {
      parsed = null
    }
  }

  if (resp.status < 200 || resp.status >= 300) {
    const serverMsg = parsed && typeof parsed.error === 'string' ? parsed.error.trim() : ''
    throw new ApiError(
      resp.status,
      serverMsg || `${fallbackErr}（HTTP ${resp.status || '网络错误'}）`
    )
  }
  if (!parsed) {
    throw new ApiError(502, `${fallbackErr}：服务端返回非 JSON 响应`)
  }
  return parsed as unknown as T
}

/** 封装 agy-scout v0.4.1+ 服务端全部交互接口。 */
export class QuotaApiClient {
  private readonly transport: HttpTransport

  constructor(transport: HttpTransport = defaultHttpTransport) {
    this.transport = transport
  }

  /** 通过 3 参数（服务端地址 + 拼车码 + 成员邮箱）静默换取独立 device_token；支持可选 enrollToken/bearerToken 显式重绑。 */
  async joinCarpool(
    serverUrl: string,
    code: string,
    email: string,
    deviceId?: string,
    proof?: { enrollToken?: string; bearerToken?: string }
  ): Promise<JoinCarpoolResponse> {
    const bodyObj: Record<string, string> = {
      code,
      email,
      client_type: 'orca',
      client: 'orca'
    }
    if (deviceId && deviceId.trim()) {
      bodyObj.device_id = deviceId.trim()
    }
    if (proof?.enrollToken && proof.enrollToken.trim()) {
      bodyObj.enroll_token = proof.enrollToken.trim()
    }
    const headers: Record<string, string> = {}
    if (proof?.bearerToken && proof.bearerToken.trim()) {
      headers.Authorization = `Bearer ${proof.bearerToken.trim()}`
    }
    const resp = await this.transport({
      method: 'POST',
      url: `${serverUrl}/api/carpool/join`,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      body: JSON.stringify(bodyObj)
    })
    const data = parseJsonOrError<JoinCarpoolResponse>(resp, '自动上车失败')
    if (!data.device_token || !data.device_token.trim()) {
      throw new ApiError(502, '服务端未返回有效的 device_token')
    }
    return data
  }

  /** 拉取服务端车队过滤开关与成员备注信息。 */
  async fetchAgentConfig(serverUrl: string, token: string): Promise<AgentConfigResponse> {
    const resp = await this.transport({
      method: 'GET',
      url: `${serverUrl}/api/agent/config`,
      headers: { Authorization: `Bearer ${token}` }
    })
    return parseJsonOrError<AgentConfigResponse>(resp, '拉取车队配置失败')
  }

  /** 批量幂等上报脱敏后的用量记录、官方配额快照与心跳状态。 */
  async postIngest(
    serverUrl: string,
    token: string,
    payload: IngestPayload
  ): Promise<IngestResponse> {
    const resp = await this.transport({
      method: 'POST',
      url: `${serverUrl}/api/ingest`,
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload)
    })
    return parseJsonOrError<IngestResponse>(resp, '上报配额数据失败')
  }

  /** 拉取服务端全队配额看板（使用 Bearer device_token 鉴权）。 */
  async fetchDashboard(
    serverUrl: string,
    token: string,
    window: DashboardWindow,
    pool: DashboardPool
  ): Promise<DashboardResponse> {
    const qs = `window=${encodeURIComponent(window)}&pool=${encodeURIComponent(pool)}`
    const resp = await this.transport({
      method: 'GET',
      url: `${serverUrl}/api/dashboard?${qs}`,
      headers: { Authorization: `Bearer ${token}` }
    })
    const raw = await parseJsonOrError<Record<string, unknown>>(resp, '加载全队看板失败')
    return normalizeDashboardDTO(raw, window, pool) as unknown as DashboardResponse
  }
}

export function normalizeDashboardDTO(
  raw: Record<string, unknown>,
  fallbackWindow: DashboardWindow,
  fallbackPool: DashboardPool
): Record<string, unknown> {
  if (!raw || !Array.isArray(raw.pools)) {
    return raw
  }
  const pools = raw.pools as Array<Record<string, unknown>>
  const membersRaw = Array.isArray(raw.members) ? (raw.members as Array<Record<string, unknown>>) : []

  let totalSpent = 0
  let totalCap = 0
  let totalRefCap = 0
  const poolQuotas: Record<string, unknown> = {}
  const officialQuotas: Array<Record<string, unknown>> = []

  for (const p of pools) {
    const spent = Number(p.spent_usd ?? 0)
    const effCap = Number(p.effective_cap_usd ?? 0)
    const refCap = Number(p.reference_cap_usd ?? effCap)
    totalSpent += spent
    totalCap += effCap
    totalRefCap += refCap
    const poolKey = String(p.pool ?? '')
    poolQuotas[poolKey] = {
      pool: poolKey,
      window: String(p.window_key ?? fallbackWindow),
      spent_usd: spent,
      effective_cap_usd: effCap,
      reference_cap_usd: refCap,
      cap_source: String(p.cap_source ?? 'reference'),
      used_pct: Number(p.used_pct ?? 0),
      remaining_pct: Number(p.remaining_pct ?? 100),
      official_remaining_pct: Number(p.official_remaining_pct ?? 100),
      has_official_snapshot: Boolean(p.has_official_snapshot),
      reset_time: String(p.reset_time ?? ''),
      observed_at: String(p.official_observed_at ?? ''),
      source: String(p.official_source ?? '')
    }
    if (p.has_official_snapshot) {
      officialQuotas.push({
        bucket_id: poolKey === 'claude_gpt' ? (p.window_key === '5h' ? '3p-5h' : '3p-weekly') : (p.window_key === '5h' ? 'gemini-5h' : 'gemini-weekly'),
        remaining_fraction: Number(p.official_remaining_pct ?? 100) / 100,
        reset_time: String(p.reset_time ?? ''),
        observed_at: String(p.official_observed_at ?? ''),
        source: String(p.official_source ?? '')
      })
    }
  }

  const activeWindow = String(raw.window ?? fallbackWindow)
  const activePool = String(raw.pool_filter ?? fallbackPool)
  const memberSpentForPool = (entry: Record<string, unknown>): number => {
    if (activePool === 'gemini') return Number(entry.gemini_spent_usd ?? 0)
    if (activePool === 'claude_gpt') return Number(entry.claude_spent_usd ?? 0)
    return Number(entry.total_spent_usd ?? 0)
  }
  const filteredTotalSpent = membersRaw.reduce((acc, entry) => acc + memberSpentForPool(entry), 0)

  const members = membersRaw.map((entry) => {
    const m = (entry.member ?? entry) as Record<string, unknown>
    const spent = memberSpentForPool(entry)
    const geminiSpent = Number(entry.gemini_spent_usd ?? 0)
    const claudeSpent = Number(entry.claude_spent_usd ?? 0)
    const teamSharePct = filteredTotalSpent > 0 ? (spent / filteredTotalSpent) * 100 : 0
    const quotas = Array.isArray(entry.quotas) ? (entry.quotas as Array<Record<string, unknown>>) : []
    const rules = Array.isArray(entry.rule_statuses) ? (entry.rule_statuses as Array<Record<string, unknown>>) : []

    let qCap = 0
    let qSpent = spent
    let quotaPct = 0
    let quotaStatus = 'ok'
    if (activeWindow === 'today') {
      const dayRule = rules.find((r) => r.window_type === 'calendar_day' && r.pool === activePool)
      if (dayRule && Number(dayRule.base_usd ?? 0) > 0 && Number(dayRule.limit_pct ?? 0) > 0) {
        qCap = (Number(dayRule.base_usd) * Number(dayRule.limit_pct)) / 100
        qSpent = Number(dayRule.spent_usd ?? spent)
        quotaPct = qCap > 0 ? (qSpent / qCap) * 100 : 0
        quotaStatus = String(dayRule.status ?? 'ok')
      }
    } else {
      const matchingQuotas = quotas.filter((q) => q.window_key === activeWindow && (activePool === 'all' || q.pool === activePool))
      qCap = matchingQuotas.reduce((acc, q) => acc + Number(q.cap_usd ?? 0), 0)
      qSpent = matchingQuotas.reduce((acc, q) => acc + Number(q.spent_usd ?? 0), 0)
      quotaPct = qCap > 0 ? (qSpent / qCap) * 100 : 0
      if (matchingQuotas.some((q) => q.status === 'critical')) quotaStatus = 'critical'
      else if (matchingQuotas.some((q) => q.status === 'warn')) quotaStatus = 'warn'
    }

    const configuredSharePct =
      activePool === 'gemini' && Number(m.share_gemini_pct ?? -1) >= 0
        ? Number(m.share_gemini_pct)
        : activePool === 'claude_gpt' && Number(m.share_3p_pct ?? -1) >= 0
          ? Number(m.share_3p_pct)
          : teamSharePct

    return {
      ...entry,
      id: Number(m.id ?? 0),
      name: String(m.name ?? ''),
      email: String(m.email ?? ''),
      role: String(m.role ?? 'member'),
      enabled: Boolean(m.enabled ?? true),
      online: Boolean(entry.online),
      is_self: Boolean(entry.is_self),
      cost_usd: spent,
      quota_spent_usd: qSpent,
      gemini_cost_usd: geminiSpent,
      claude_cost_usd: claudeSpent,
      share_pct: configuredSharePct,
      team_share_pct: teamSharePct,
      quota_used_pct: quotaPct,
      quota_usage_pct: quotaPct,
      quota_cap_usd: qCap,
      quota_status: quotaStatus,
      rule_statuses: rules,
      last_heartbeat_at: String(m.last_heartbeat_at ?? ''),
      device_count: Number(m.device_count ?? 0)
    }
  })

  const teamPools: Record<string, unknown> = {}
  for (const p of pools) {
    const poolKey = String(p.pool ?? '')
    const spent = Number(p.spent_usd ?? 0)
    const effCap = Number(p.effective_cap_usd ?? 0)
    const refCap = Number(p.reference_cap_usd ?? effCap)
    const hasOfficial = Boolean(p.has_official_snapshot)
    const usedPct = Number(p.used_pct ?? 0)
    const remPct = Number(p.remaining_pct ?? Math.max(0, 100 - usedPct))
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
      usage_pct_of_cap: usedPct,
      used_pct: usedPct,
      remaining_pct: remPct,
      official_available: hasOfficial,
      official_remaining_pct: hasOfficial ? Number(p.official_remaining_pct ?? remPct) : undefined,
      has_official_snapshot: hasOfficial,
      reset_time: String(p.reset_time ?? ''),
      official_reset_time: String(p.reset_time ?? ''),
      official_reset_at: String(p.reset_time ?? ''),
      observed_at: String(p.official_observed_at ?? ''),
      source: String(p.official_source ?? ''),
      implied_pool_usd: String(p.cap_source ?? '') === 'calibrated' ? effCap : 0
    }
  }

  return {
    ...raw,
    window: String(raw.window ?? fallbackWindow),
    pool: String(raw.pool_filter ?? fallbackPool),
    team: {
      total_cost_usd: totalSpent,
      pool_cap_usd: totalCap,
      effective_cap_usd: totalCap,
      reference_cap_usd: totalRefCap,
      usage_pct_of_cap: totalCap > 0 ? (totalSpent / totalCap) * 100 : 0,
      member_count: members.length,
      active_member_count: members.filter((m) => m.enabled).length,
      enabled_members: members.filter((m) => m.enabled).length,
      pools: teamPools
    },
    pool_quotas: poolQuotas,
    official_quotas: officialQuotas,
    members
  }
}
