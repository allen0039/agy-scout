// 面板状态纯函数、自动刷新控制器与样式契约单元测试。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from './test-helpers.ts'
import type { HttpRequestSpec, HttpResponseData, HttpTransport } from './api-client.ts'
import {
  CARD_DENSITY_OPTIONS,
  clampProgressPct,
  createPanelAutoRefreshController,
  formatAccountMatchBanner,
  formatConnectionBadge,
  formatHeartbeatLabel,
  formatPercent,
  formatPoolCycleResetTag,
  formatPoolFootLine,
  formatRelativeTime,
  formatResetCountdown,
  formatResetShort,
  formatSelfFocusTitle,
  formatTokensCompact,
  formatUsd,
  formatUsdCompact,
  isPanelDashboardRefreshEligible,
  PANEL_POLL_INTERVAL_MS,
  PANEL_VISIBILITY_THROTTLE_MS,
  POOL_OPTIONS,
  resolveMemberDisplayState,
  resolveMemberEffectiveQuota,
  resolvePoolDisplayState,
  resolveProgressTone,
  resolveRuleShortName,
  shouldAutoExpandConfig,
  toGuardrailRuleViews,
  validateCoreConfigForm
} from './panel-state.ts'
import { PANEL_CSS } from './panel-styles.ts'
import {
  DEFAULT_SETTINGS,
  formatOfficialQuotaSummary,
  normalizeCardDensity,
  PLUGIN_VERSION,
  STORAGE_AUTH_KEY,
  STORAGE_PANEL_PREFS_KEY,
  type MemberCard,
  type WorkerStatusSnapshot
} from './protocol.ts'
import { createWorkerActivation, deactivate } from './worker.ts'

test('validateCoreConfigForm 正确校验并规范化 3 参数表单', () => {
  const ok = validateCoreConfigForm({
    serverUrl: 'quota.example.com/',
    carpoolCode: 'agys abcd 2345 wxyz',
    email: '  Alice@Gmail.COM '
  })
  assert.equal(ok.valid, true)
  assert.equal(ok.normalized.serverUrl, 'https://quota.example.com')
  assert.equal(ok.normalized.carpoolCode, 'AGYS-ABCD-2345-WXYZ')
  assert.equal(ok.normalized.email, 'alice@gmail.com')

  const badEmail = validateCoreConfigForm({
    serverUrl: 'quota.example.com',
    carpoolCode: 'AGYS-ABCD-2345-WXYZ',
    email: 'not-an-email'
  })
  assert.equal(badEmail.valid, false)
  assert.match(badEmail.error, /邮箱/)

  const missingCode = validateCoreConfigForm({
    serverUrl: 'quota.example.com',
    carpoolCode: '',
    email: 'alice@gmail.com'
  })
  assert.equal(missingCode.valid, false)
  assert.match(missingCode.error, /拼车码/)
})

test('格式化函数与进度条色调边界正确', () => {
  assert.equal(formatUsd(0), '$0.00')
  assert.equal(formatUsd(0.0034), '$0.0034')
  assert.equal(formatUsd(12.345), '$12.35')
  assert.equal(formatPercent(25.67), '25.7%')
  assert.equal(formatTokensCompact(850), '850')
  assert.equal(formatTokensCompact(12_500), '12.5K')
  assert.equal(formatTokensCompact(3_400_000), '3.4M')
  assert.equal(clampProgressPct(-5), 0)
  assert.equal(clampProgressPct(135), 100)
  assert.equal(resolveProgressTone(50), 'ok')
  assert.equal(resolveProgressTone(74.9), 'ok')
  assert.equal(resolveProgressTone(75), 'warn')
  assert.equal(resolveProgressTone(85), 'warn')
  assert.equal(resolveProgressTone(94.9), 'warn')
  assert.equal(resolveProgressTone(95), 'over')
  assert.equal(resolveProgressTone(105), 'over')
  assert.equal(formatUsdCompact(1526.5), '$1,527')
  assert.equal(formatUsdCompact(381.63), '$382')
  assert.equal(formatUsdCompact(50), '$50')
  assert.equal(formatUsdCompact(12.5), '$12.50')
  assert.equal(formatSelfFocusTitle('7d'), '我的本周配额')
  assert.equal(formatSelfFocusTitle('5h'), '我的 5h 配额')
  assert.deepEqual(
    POOL_OPTIONS.map((o) => o.label),
    ['全部', 'Gemini', 'Claude']
  )
})

test('resolveMemberEffectiveQuota 在已校准与未校准状态下精确解析双比例口径', () => {
  const baseMember: MemberCard = {
    id: 1,
    name: 'Alice',
    device_count: 1,
    is_self: true,
    role: 'member',
    enabled: true,
    share_weight: 1,
    share_pct: 25,
    quota_cap_usd: 612.5,
    cost_usd: 169.13,
    team_share_pct: 34.8,
    quota_usage_pct: 27.61,
    quota_status: 'ok',
    input_tokens: 1000,
    cache_read_tokens: 2000,
    output_tokens: 500,
    cache_hit_rate: 66.7,
    event_count: 120,
    heartbeat_status: 'online',
    last_heartbeat_at: '2026-12-24T00:00:00Z',
    agent_version: '0.6.2',
    agent_os: 'windows/amd64',
    account_match_status: 'matched',
    account_masked: 'al***@gmail.com',
    filtered_count: 0
  }

  // 1. 已校准：优先采用实测均摊额度 $381.63 与 effective_used_pct=44.32%
  const calibrated = resolveMemberEffectiveQuota({
    ...baseMember,
    effective_cap_usd: 381.63,
    effective_cap_source: 'calibrated',
    effective_used_pct: 44.32,
    reference_cap_usd: 612.5
  })
  assert.equal(calibrated.isCalibrated, true)
  assert.equal(calibrated.effectiveCapUsd, 381.63)
  assert.equal(calibrated.referenceCapUsd, 612.5)
  assert.equal(calibrated.effectiveUsedPct, 44.32)
  assert.equal(calibrated.personalLabel, '个人实测额度')
  assert.equal(calibrated.tone, 'ok')
  assert.equal(calibrated.teamSharePct, 34.8)
  assert.equal(calibrated.benchmarkPct, 25)

  // 2. 未校准：回退静态参考均摊 $612.50
  const reference = resolveMemberEffectiveQuota({
    ...baseMember,
    effective_cap_usd: 612.5,
    effective_cap_source: 'reference',
    effective_used_pct: 27.61,
    reference_cap_usd: 612.5
  })
  assert.equal(reference.isCalibrated, false)
  assert.equal(reference.effectiveCapUsd, 612.5)
  assert.equal(reference.personalLabel, '个人参考额度')

  // 3. 兼容旧服务端（不含新字段）：自动回退 quota_cap_usd
  const legacy = resolveMemberEffectiveQuota(baseMember)
  assert.equal(legacy.isCalibrated, false)
  assert.equal(legacy.effectiveCapUsd, 612.5)
  assert.ok(Math.abs(legacy.effectiveUsedPct - 27.61) < 0.05)

  // 4. 真实零基准 share_pct: 0 不得回退为伪造的 25%
  const zeroBench = resolveMemberEffectiveQuota({ ...baseMember, share_pct: 0 })
  assert.equal(zeroBench.benchmarkPct, 0)
  const validBench = resolveMemberEffectiveQuota({ ...baseMember, share_pct: 25 })
  assert.equal(validBench.benchmarkPct, 25)
})

test('连接状态、本机账号匹配横幅与相对时间展示正确', () => {
  assert.equal(formatConnectionBadge('connected', false).tone, 'ok')
  assert.equal(formatConnectionBadge('connected', true).tone, 'warn')
  assert.equal(formatConnectionBadge('error', false).tone, 'err')

  const matched = formatAccountMatchBanner('matched', 'al***@gmail.com', 'orca_log')
  assert.equal(matched.tone, 'ok')
  assert.ok(matched.label.includes('al***@gmail.com'))

  const mismatched = formatAccountMatchBanner('mismatched', '', 'cli_log')
  assert.equal(mismatched.tone, 'warn')
  assert.ok(mismatched.label.includes('已跳过'))

  assert.equal(formatHeartbeatLabel('online').tone, 'ok')
  assert.equal(formatRelativeTime('2026-12-23T00:00:00Z', Date.parse('2026-12-23T00:00:05Z')), '刚刚')
  assert.equal(formatRelativeTime('2026-12-23T00:00:00Z', Date.parse('2026-12-23T00:03:00Z')), '3 分钟前')
  assert.equal(shouldAutoExpandConfig(DEFAULT_SETTINGS, 'unconfigured'), true)
})

test('PANEL_CSS 包含 Orca 双主题变量、极简顶栏、共享池主卡、我的配额条与双列双比例成员卡规则', () => {
  assert.ok(PANEL_CSS.includes('var(--orca-background'))
  assert.ok(PANEL_CSS.includes('html.dark'))
  assert.ok(PANEL_CSS.includes('overflow-x: hidden'))
  assert.ok(PANEL_CSS.includes('.aq-topbar'))
  assert.ok(PANEL_CSS.includes('.aq-hero-card'))
  assert.ok(PANEL_CSS.includes('.aq-subpool-row'))
  assert.ok(PANEL_CSS.includes('.aq-self-focus'))
  assert.ok(PANEL_CSS.includes('.aq-benchmark'))
  assert.ok(PANEL_CSS.includes('justify-content: space-between'))
  assert.ok(PANEL_CSS.includes('repeat(2, minmax(0, 1fr))'))
  assert.ok(PANEL_CSS.includes('@media (min-width: 460px)'))
  assert.ok(PANEL_CSS.includes('.aq-toggle-card'))
  assert.ok(PANEL_CSS.includes('.aq-seg'))
  assert.ok(PANEL_CSS.includes('.aq-seg-btn'))
  assert.ok(PANEL_CSS.includes('.aq-seg-2'))
  assert.ok(!PANEL_CSS.includes('.aq-mode-pill'))
  assert.ok(!PANEL_CSS.includes('.aq-mode-btn'))
  assert.ok(PANEL_CSS.includes('.aq-bar-track.aq-bar-thin'))
  assert.ok(PANEL_CSS.includes('.aq-member-rules'))
  const subpoolRowMatch = PANEL_CSS.match(/\.aq-subpool-row\s*\{[^}]+\}/)
  assert.ok(subpoolRowMatch && subpoolRowMatch[0].includes('flex-wrap: wrap'), '.aq-subpool-row 必须允许换行')
  const subpoolValMatch = PANEL_CSS.match(/\.aq-subpool-val\s*\{[^}]+\}/)
  assert.ok(
    subpoolValMatch &&
      subpoolValMatch[0].includes('flex-shrink: 1') &&
      subpoolValMatch[0].includes('text-overflow: ellipsis'),
    '.aq-subpool-val 必须允许收缩并省略截断'
  )
  assert.ok(PANEL_CSS.includes('@media (max-width: 319px)'))
  assert.ok(PANEL_CSS.includes('@container (max-width: 319px)'))
})

test('Orca 成员卡使用已定义的 tone-*、aq-bar-thin 与统一详细样式类', () => {
  const panelSrc = fs.readFileSync(new URL('./panel.ts', import.meta.url), 'utf8')
  assert.ok(!panelSrc.includes("'is-danger'"))
  assert.ok(!panelSrc.includes("'is-ok'"))
  assert.ok(panelSrc.includes('aq-bar-track aq-bar-thin'))
  assert.ok(panelSrc.includes('aq-mc-detail'))
  assert.ok(panelSrc.includes('aq-mc-hrow-pct'))
  assert.ok(panelSrc.includes('aq-mc-alert-pill'))
  assert.ok(!panelSrc.includes('data-card-density'), '统一详细视图不应再渲染密度切换')
  assert.ok(!panelSrc.includes('aq-mc-chev'), '统一详细视图不应再渲染展开箭头')
  assert.ok(!panelSrc.includes('aq-member-rule-row'), '仅预警冒泡后不应再渲染全量规则进度条行')
})

test('formatOfficialQuotaSummary 正确格式化官方余量提示', () => {
  assert.equal(
    formatOfficialQuotaSummary([
      { bucket_id: 'gemini-weekly', remaining_fraction: 0.69, observed_at: '2026-12-24T00:00:00Z' },
      { bucket_id: '3p-weekly', remaining_fraction: 0.48, observed_at: '2026-12-24T00:00:00Z' }
    ]),
    '已上传官方余量：Gemini 剩 69% · Claude/GPT 剩 48%'
  )
  assert.equal(
    formatOfficialQuotaSummary([
      { bucket_id: 'gemini-5h', remaining_fraction: 0.82, observed_at: '2026-12-24T00:00:00Z' }
    ]),
    '已上传官方余量：Gemini 剩 82%'
  )
  assert.equal(formatOfficialQuotaSummary([]), '已上传官方余量')
})

test('formatPoolFootLine 兼容手动周期起算时间与 <5% 低样本防抖提示', () => {
  const lowSampleLine = formatPoolFootLine(
    {
      pool: 'gemini',
      label: 'Gemini 池',
      cost_usd: 18.5,
      cap_usd: 2400,
      usage_pct_of_cap: 0.77,
      event_count: 12,
      cap_5h_usd: 600,
      cap_7d_usd: 2400,
      official_available: true,
      official_remaining_pct: 98.4,
      official_used_pct: 1.6,
      cycle_start_override: '2026-12-25T00:00:00Z',
      effective_cycle_start: '2026-12-25T00:00:00Z',
      cycle_start_is_override: true,
      implied_pool_low_sample: true
    },
    true,
    18.5,
    1.6,
    2400
  )
  assert.ok(lowSampleLine.includes('起算'))
  assert.ok(!lowSampleLine.includes('已用不足 5%'), 'dead-end low sample copy must be removed')
  assert.ok(lowSampleLine.includes('$18.50'))

  const normalLine = formatPoolFootLine(
    {
      pool: 'claude_gpt',
      label: 'Claude & GPT 池',
      cost_usd: 20,
      cap_usd: 50,
      usage_pct_of_cap: 40,
      event_count: 10,
      cap_5h_usd: 25,
      cap_7d_usd: 50,
      official_available: true,
      official_remaining_pct: 66.7,
      official_used_pct: 33.3,
      cycle_start_is_override: false,
      implied_pool_low_sample: false
    },
    true,
    20,
    33.3,
    50
  )
  assert.ok(!normalLine.includes('起算'))
  assert.ok(!normalLine.includes('已用不足 5%'))
  assert.ok(normalLine.includes('全车已报 $20.00'))
})

test('isPanelDashboardRefreshEligible 准确门控配置态、未连接态与进行中请求', () => {
  const baseSnap: WorkerStatusSnapshot = {
    settings: {
      ...DEFAULT_SETTINGS,
      serverUrl: 'https://quota.example.com',
      carpoolCode: 'AGYS-ABCD-2345-WXYZ',
      email: 'alice@gmail.com'
    },
    connection: {
      status: 'connected',
      error: '',
      serverUrl: 'https://quota.example.com',
      carpoolName: '测试车队',
      memberName: 'Alice',
      memberEmail: 'alice@gmail.com',
      memberRole: 'member',
      tokenPrefix: 'agys_dev_1234...',
      strictAccountMatch: true,
      paused: false,
      lastScanAt: '',
      lastSyncAt: '',
      lastDashboardAt: ''
    },
    detectedAccount: { masked: 'al***@gmail.com', source: 'orca_log', matchStatus: 'matched' },
    stats: { filesDiscovered: 0, pendingUsage: 0, syncedUsageTotal: 0, filteredCount: 0 },
    dashboard: null,
    dashboardWindow: '7d',
    dashboardPool: 'all',
    dashboardError: ''
  }

  assert.equal(
    isPanelDashboardRefreshEligible({
      snapshot: baseSnap,
      configOpen: false,
      saving: false,
      syncing: false,
      fetchingDashboard: false
    }),
    true
  )
  assert.equal(
    isPanelDashboardRefreshEligible({
      snapshot: baseSnap,
      configOpen: true,
      saving: false,
      syncing: false,
      fetchingDashboard: false
    }),
    false
  )
  assert.equal(
    isPanelDashboardRefreshEligible({
      snapshot: baseSnap,
      configOpen: false,
      saving: false,
      syncing: false,
      fetchingDashboard: true
    }),
    false
  )
  assert.equal(
    isPanelDashboardRefreshEligible({
      snapshot: { ...baseSnap, connection: { ...baseSnap.connection, status: 'unconfigured' } },
      configOpen: false,
      saving: false,
      syncing: false,
      fetchingDashboard: false
    }),
    false
  )
  assert.equal(
    isPanelDashboardRefreshEligible({
      snapshot: { ...baseSnap, connection: { ...baseSnap.connection, status: 'error', tokenPrefix: '' } },
      configOpen: false,
      saving: false,
      syncing: false,
      fetchingDashboard: false
    }),
    false
  )
  assert.equal(
    isPanelDashboardRefreshEligible({
      snapshot: { ...baseSnap, connection: { ...baseSnap.connection, status: 'error' } },
      configOpen: false,
      saving: false,
      syncing: false,
      fetchingDashboard: false
    }),
    true
  )
})

test('面板可见时按 20s 轻量轮询、隐藏停止跳过、切回可见超 5s 即时刷新且零多余 storage.set', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-scout-panel-poll-'))
  try {
    let dashboardCalls = 0
    let ingestCalls = 0
    let currentNow = Date.UTC(2026, 11, 25, 2, 0, 0)

    const transport: HttpTransport = async (req: HttpRequestSpec): Promise<HttpResponseData> => {
      const urlObj = new URL(req.url)
      if (urlObj.pathname === '/api/carpool/join') {
        return {
          status: 201,
          body: JSON.stringify({
            carpool: { id: 1, name: '家庭组', strict_account_match: true },
            member: { id: 1, email: 'alice@gmail.com', name: 'Alice', role: 'member' },
            device_token: 'agys_dev_panel_poll_token',
            reclaimed: false
          })
        }
      }
      if (urlObj.pathname === '/api/agent/config') {
        return {
          status: 200,
          body: JSON.stringify({
            carpool_id: 1,
            carpool_name: '家庭组',
            member_name: 'Alice',
            member_email: 'alice@gmail.com',
            member_role: 'member',
            bound_accounts: ['alice@gmail.com'],
            bound_accounts_raw: 'alice@gmail.com',
            bound_accounts_configured: true,
            strict_account_match: true,
            updated_at: '2026-12-25T02:00:00Z'
          })
        }
      }
      if (urlObj.pathname === '/api/ingest') {
        ingestCalls += 1
        return {
          status: 200,
          body: JSON.stringify({
            ok: true,
            carpool_name: '家庭组',
            member_name: 'Alice',
            member_email: 'alice@gmail.com',
            usage_inserted: 0
          })
        }
      }
      if (urlObj.pathname === '/api/dashboard') {
        dashboardCalls += 1
        return {
          status: 200,
          body: JSON.stringify({
            window: urlObj.searchParams.get('window') || '7d',
            pool: urlObj.searchParams.get('pool') || 'all',
            window_start: '2026-12-18T00:00:00Z',
            window_end: '2026-12-25T00:00:00Z',
            timezone: 'Asia/Shanghai (UTC+8)',
            role: 'member',
            is_owner: false,
            can_manage_carpool: false,
            carpool: {
              id: 1,
              name: '家庭组',
              code_hint: 'AGYS-****-WXYZ',
              max_seats: 4,
              used_seats: 2,
              remaining_seats: 2,
              locked: false,
              strict_account_match: true
            },
            current_member: { id: 1, email: 'alice@gmail.com', name: 'Alice', role: 'member' },
            team: {
              total_cost_usd: 10 * dashboardCalls,
              pool_cap_usd: 200,
              cap_label: '7d',
              usage_pct_of_cap: 5 * dashboardCalls,
              input_tokens: 1000,
              cache_read_tokens: 0,
              output_tokens: 200,
              cache_hit_rate: 0,
              event_count: dashboardCalls,
              enabled_members: 2,
              pools: {}
            },
            members: []
          })
        }
      }
      return { status: 404, body: JSON.stringify({ error: 'not found' }) }
    }

    const host = mockHost({
      capabilities: ['storage:own', 'settings:own'],
      settings: {
        serverUrl: 'quota.example.com',
        carpoolCode: 'AGYS-ABCD-2345-WXYZ',
        email: 'alice@gmail.com',
        syncIntervalSec: 15,
        paused: false,
        statusBarEnabled: false
      }
    })

    const storageSetCalls: Array<{ key: string; value: unknown }> = []
    const baseActivate = createWorkerActivation({
      transport,
      sourceRoots: [],
      appStoragePath: path.join(dir, 'missing-app-storage.json'),
      stateFilePath: path.join(dir, 'state.json'),
      tzOffsetMinutes: 0,
      nowMs: () => currentNow,
      autoStartBackground: false
    })

    const worker = await mountWorker(
      {
        default: async (orca) => {
          const origSet = orca.storage.set.bind(orca.storage)
          return baseActivate({
            ...orca,
            storage: {
              ...orca.storage,
              set: async (key, value) => {
                storageSetCalls.push({ key, value })
                return origSet(key, value)
              }
            }
          })
        },
        deactivate
      },
      { host }
    )

    try {
      // 1. 首次同步完成上车与首屏看板（join 写入 1 次 auth，panelPrefs 0 次写入）
      let latestSnap = (await worker.request('quota.syncNow')) as WorkerStatusSnapshot
      assert.equal(dashboardCalls, 1)
      assert.equal(ingestCalls, 1)
      assert.equal(storageSetCalls.filter((c) => c.key === STORAGE_AUTH_KEY).length, 1)
      assert.equal(storageSetCalls.filter((c) => c.key === STORAGE_PANEL_PREFS_KEY).length, 0)

      // 2. 用可控虚拟定时器与真实 Worker 联动测试面板自动刷新控制器
      let hidden = false
      let configOpen = false
      let fetchingDashboard = false
      let registeredIntervalMs = 0
      let intervalCb: (() => void) | null = null
      let fakeTimerSeq = 0
      const activeTimers = new Set<number>()

      const flushMicrotasks = async () => {
        for (let i = 0; i < 6; i++) {
          await new Promise((r) => setTimeout(r, 5))
        }
      }

      const controller = createPanelAutoRefreshController({
        intervalMs: PANEL_POLL_INTERVAL_MS,
        visibilityThrottleMs: PANEL_VISIBILITY_THROTTLE_MS,
        nowMs: () => currentNow,
        isHidden: () => hidden,
        canRefresh: () =>
          isPanelDashboardRefreshEligible({
            snapshot: latestSnap,
            configOpen,
            saving: false,
            syncing: false,
            fetchingDashboard
          }),
        onRefresh: async () => {
          fetchingDashboard = true
          try {
            latestSnap = (await worker.request('quota.fetchDashboard', {
              window: latestSnap.dashboardWindow,
              pool: latestSnap.dashboardPool
            })) as WorkerStatusSnapshot
            return Boolean(latestSnap.dashboard && !latestSnap.dashboardError)
          } finally {
            fetchingDashboard = false
          }
        },
        setIntervalFn: (cb, ms) => {
          registeredIntervalMs = ms
          intervalCb = cb
          fakeTimerSeq += 1
          activeTimers.add(fakeTimerSeq)
          return fakeTimerSeq as unknown as ReturnType<typeof setInterval>
        },
        clearIntervalFn: (id) => {
          activeTimers.delete(id as unknown as number)
          intervalCb = null
        }
      })

      controller.markDashboardSynced(currentNow)
      controller.start()
      assert.equal(registeredIntervalMs, 20_000)
      assert.equal(controller.isTimerRunning(), true)

      // 3. 面板可见且满 20s -> 轻量拉取 quota.fetchDashboard（不触发 syncNow / ingest）
      currentNow += 20_000
      intervalCb?.()
      await flushMicrotasks()
      assert.equal(dashboardCalls, 2)
      assert.equal(ingestCalls, 1)
      assert.equal(latestSnap.dashboard?.team.total_cost_usd, 20)

      // 4. 页面隐藏时停止定时器（零空转）
      hidden = true
      controller.handleVisibilityChange()
      assert.equal(controller.isTimerRunning(), false)
      assert.equal(activeTimers.size, 0)

      // 5. 距上次成功拉取仅 3 秒后切回可见（未超 5s 节流）-> 重启定时器，但不重复发请求
      currentNow += 3_000
      hidden = false
      controller.handleVisibilityChange()
      await flushMicrotasks()
      assert.equal(controller.isTimerRunning(), true)
      assert.equal(dashboardCalls, 2)

      // 6. 隐藏并超过 5s 后切回可见，且紧接 focus -> 仅触发 1 次即时刷新（5s 防抖防连发）
      hidden = true
      controller.handleVisibilityChange()
      currentNow += 6_000
      hidden = false
      controller.handleVisibilityChange()
      controller.handleFocus()
      await flushMicrotasks()
      assert.equal(dashboardCalls, 3)
      assert.equal(latestSnap.dashboard?.team.total_cost_usd, 30)

      // 7. 配置编辑表单展开时跳过 20s 轮询，不打断输入
      configOpen = true
      currentNow += 20_000
      intervalCb?.()
      await flushMicrotasks()
      assert.equal(dashboardCalls, 3)
      configOpen = false

      // 8. 卸载清理停止定时器且后续事件全部忽略
      controller.dispose()
      assert.equal(controller.isTimerRunning(), false)
      currentNow += 30_000
      controller.handleVisibilityChange()
      controller.handleFocus()
      await flushMicrotasks()
      assert.equal(dashboardCalls, 3)

      // 9. 全程 20s 轮询与切回刷新绝不产生多余 storage.set 写入，且绝不触发全量 syncNow
      assert.equal(ingestCalls, 1)
      assert.equal(storageSetCalls.filter((c) => c.key === STORAGE_AUTH_KEY).length, 1)
      assert.equal(storageSetCalls.filter((c) => c.key === STORAGE_PANEL_PREFS_KEY).length, 0)
    } finally {
      await worker.deactivate()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('resolvePoolDisplayState 与 resolveMemberDisplayState 在剩余/已用双模式下精确联动且不影响占全队', () => {
  const pool = {
    pool: 'gemini',
    label: 'Gemini 池',
    cost_usd: 442.37,
    cap_usd: 2400,
    usage_pct_of_cap: 18.43,
    event_count: 88,
    cap_5h_usd: 600,
    cap_7d_usd: 2400,
    official_available: true,
    official_remaining_pct: 79.6,
    official_used_pct: 20.4
  }
  const remPool = resolvePoolDisplayState(pool, 'remaining')
  assert.equal(remPool.barWidthPct, 79.6)
  assert.equal(remPool.tone, 'ok')
  assert.equal(remPool.heroPctText, '79.6%')
  assert.equal(remPool.heroLabelText, '官方剩余')

  const usedPool = resolvePoolDisplayState(pool, 'used')
  assert.equal(usedPool.barWidthPct, 20.4)
  assert.equal(usedPool.tone, 'ok')
  assert.equal(usedPool.heroPctText, '20.4%')
  assert.equal(usedPool.heroLabelText, '官方已用')

  const warnPool = resolvePoolDisplayState({ ...pool, official_remaining_pct: 18, official_used_pct: 82 }, 'remaining')
  assert.equal(warnPool.tone, 'warn')
  const critPool = resolvePoolDisplayState({ ...pool, official_remaining_pct: 4.2, official_used_pct: 95.8 }, 'remaining')
  assert.equal(critPool.tone, 'over')

  const member: MemberCard = {
    id: 1,
    name: 'Alice',
    device_count: 1,
    is_self: true,
    role: 'member',
    enabled: true,
    share_weight: 1,
    share_pct: 25,
    quota_cap_usd: 600,
    effective_cap_usd: 500,
    effective_cap_source: 'calibrated',
    effective_used_pct: 21.8,
    reference_cap_usd: 600,
    cost_usd: 109,
    team_share_pct: 35.0,
    quota_usage_pct: 18.17,
    quota_status: 'ok',
    input_tokens: 1000,
    cache_read_tokens: 2000,
    output_tokens: 500,
    cache_hit_rate: 66.7,
    event_count: 42,
    heartbeat_status: 'online',
    last_heartbeat_at: '2026-12-25T00:00:00Z',
    agent_version: '0.6.2',
    agent_os: 'windows/amd64',
    account_match_status: 'matched',
    account_masked: 'al***@gmail.com',
    filtered_count: 0
  }

  const mRem = resolveMemberDisplayState(member, 'remaining')
  assert.equal(mRem.barWidthPct, 78.2)
  assert.equal(mRem.displayLabel, '个人实测剩余')
  assert.equal(mRem.displayValueText, '剩 78.2%')
  assert.equal(mRem.selfFocusValueText, '78.2%')
  assert.equal(mRem.selfFocusLabelText, '个人剩余')
  assert.equal(mRem.teamSharePct, 35.0)

  const mUsed = resolveMemberDisplayState(member, 'used')
  assert.equal(mUsed.barWidthPct, 21.8)
  assert.equal(mUsed.displayLabel, '个人实测已用')
  assert.equal(mUsed.displayValueText, '21.8%')
  assert.equal(mUsed.selfFocusValueText, '21.8%')
  assert.equal(mUsed.selfFocusLabelText, '个人已用')
  assert.equal(mUsed.teamSharePct, 35.0)

  const mOver = resolveMemberDisplayState({ ...member, cost_usd: 620, effective_used_pct: 124.0, quota_status: 'over' }, 'remaining')
  assert.equal(mOver.barWidthPct, 0)
  assert.equal(mOver.displayValueText, '已超额 +24.0%')
  assert.equal(mOver.selfFocusValueText, '+24.0%')
  assert.equal(mOver.selfFocusLabelText, '个人超额')
})

test('Orca Worker displayMode 切换按需持久化、重复点击零多余 storage.set 且重启自动恢复', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-orca-display-mode-'))
  try {
    const storageSetCalls: Array<{ key: string; value: unknown }> = []
    const persistedStorage = new Map<string, unknown>()
    const host = mockHost({
      capabilities: ['storage:own', 'settings:own'],
      settings: {
        serverUrl: 'quota.example.com',
        carpoolCode: 'AGYS-ABCD-2345-WXYZ',
        email: 'alice@gmail.com',
        syncIntervalSec: 15,
        paused: false,
        statusBarEnabled: false
      }
    })

    const transport: HttpTransport = async (req: HttpRequestSpec): Promise<HttpResponseData> => {
      const u = new URL(req.url)
      if (u.pathname === '/api/carpool/join') {
        return {
          status: 201,
          body: JSON.stringify({
            carpool: { id: 1, name: '家庭组', strict_account_match: true },
            member: { id: 1, email: 'alice@gmail.com', name: 'Alice', role: 'captain' },
            device_token: 'agys_dev_mode_tok',
            reclaimed: false
          })
        }
      }
      if (u.pathname === '/api/agent/config') {
        return {
          status: 200,
          body: JSON.stringify({
            carpool_id: 1,
            carpool_name: '家庭组',
            member_name: 'Alice',
            member_email: 'alice@gmail.com',
            member_role: 'captain',
            bound_accounts: ['alice@gmail.com'],
            bound_accounts_raw: 'alice@gmail.com',
            bound_accounts_configured: true,
            strict_account_match: true,
            updated_at: '2026-12-25T00:00:00Z'
          })
        }
      }
      return { status: 200, body: JSON.stringify({ ok: true, usage_inserted: 0 }) }
    }

    const mountWithSpy = async () => {
      const baseActivate = createWorkerActivation({
        transport,
        sourceRoots: [],
        appStoragePath: path.join(dir, 'missing.json'),
        stateFilePath: path.join(dir, 'state.json'),
        autoStartBackground: false
      })
      return mountWorker(
        {
          default: async (orca) =>
            baseActivate({
              ...orca,
              storage: {
                ...orca.storage,
                get: async (key) => (persistedStorage.has(key) ? (persistedStorage.get(key) as never) : undefined),
                set: async (key, value) => {
                  storageSetCalls.push({ key, value })
                  persistedStorage.set(key, value)
                }
              }
            }),
          deactivate
        },
        { host }
      )
    }

    const w1 = await mountWithSpy()
    try {
      const initSnap = (await w1.request('quota.getState')) as WorkerStatusSnapshot
      assert.equal(initSnap.displayMode, 'remaining')
      assert.equal(storageSetCalls.filter((c) => c.key === STORAGE_PANEL_PREFS_KEY).length, 0)

      // 点击已处于激活态的 remaining -> 零写入
      await w1.request('quota.setDisplayMode', { displayMode: 'remaining' })
      assert.equal(storageSetCalls.filter((c) => c.key === STORAGE_PANEL_PREFS_KEY).length, 0)

      // 切换为 used -> 持久化写入 1 次
      const usedSnap = (await w1.request('quota.setDisplayMode', { displayMode: 'used' })) as WorkerStatusSnapshot
      assert.equal(usedSnap.displayMode, 'used')
      assert.equal(storageSetCalls.filter((c) => c.key === STORAGE_PANEL_PREFS_KEY).length, 1)

      // 再次点击 used 或同筛选拉取看板 -> 绝不重复写入 storage.set
      await w1.request('quota.setDisplayMode', { displayMode: 'used' })
      assert.equal(storageSetCalls.filter((c) => c.key === STORAGE_PANEL_PREFS_KEY).length, 1)
    } finally {
      await w1.deactivate()
    }

    // 重启恢复：自动读出已持久化的 displayMode='used'
    const w2 = await mountWithSpy()
    try {
      const restored = (await w2.request('quota.getState')) as WorkerStatusSnapshot
      assert.equal(restored.displayMode, 'used')
      assert.equal(storageSetCalls.filter((c) => c.key === STORAGE_PANEL_PREFS_KEY).length, 1)
    } finally {
      await w2.deactivate()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('normalizeDashboardDTO 覆盖 4 窗口 × 3 池过滤、today 独立语义、team_share_pct 与 rule_statuses', async () => {
  const { normalizeDashboardDTO } = await import('./api-client.ts')
  const { formatPoolFootLine, resolvePoolDisplayState, formatResetShort } = await import('./panel-state.ts')
  const fixture = {
    window: '7d',
    pool_filter: 'claude_gpt',
    pools: [
      { pool: 'gemini', window_key: '7d', reference_cap_usd: 2400, effective_cap_usd: 2000, cap_source: 'calibrated', spent_usd: 100, used_pct: 5, remaining_pct: 95, has_official_snapshot: true, official_remaining_pct: 95, reset_time: '2026-12-30T12:00:00Z' },
      { pool: 'claude_gpt', window_key: '7d', reference_cap_usd: 50, effective_cap_usd: 100, cap_source: 'calibrated', spent_usd: 20, used_pct: 20, remaining_pct: 80, has_official_snapshot: true, official_remaining_pct: 80, reset_time: '2026-12-30T12:00:00Z' }
    ],
    members: [
      {
        member: { id: 1, name: 'Alice', email: 'alice@gmail.com', role: 'admin', enabled: true, device_count: 1 },
        online: true,
        is_self: true,
        gemini_spent_usd: 15,
        claude_spent_usd: 10,
        total_spent_usd: 25,
        quotas: [
          { pool: 'claude_gpt', window_key: '5h', cap_usd: 25, spent_usd: 2, used_pct: 8, status: 'ok' },
          { pool: 'claude_gpt', window_key: '7d', cap_usd: 50, spent_usd: 10, used_pct: 20, status: 'ok' },
          { pool: 'claude_gpt', window_key: '30d', cap_usd: 200, spent_usd: 10, used_pct: 5, status: 'ok' }
        ],
        rule_statuses: [
          { rule_id: 1, name: 'Claude/GPT 自然日限', pool: 'claude_gpt', window_type: 'calendar_day', base_usd: 50, spent_usd: 10, used_pct: 20, limit_pct: 35, status: 'warn' }
        ]
      }
    ]
  }

  const norm = normalizeDashboardDTO(fixture, '7d', 'claude_gpt') as Record<string, any>
  assert.equal(norm.members[0].cost_usd, 10)
  assert.equal(norm.members[0].team_share_pct, 100)
  assert.equal(norm.members[0].quota_cap_usd, 50)
  assert.equal(norm.members[0].is_self, true)
  assert.equal(norm.members[0].rule_statuses.length, 1)
  assert.equal(norm.team.enabled_members, 1)
  assert.equal(norm.team.pools.claude_gpt.spent_usd, 20)

  // 12-case matrix: 4 windows x 3 pool filters + production formatter/display assertions
  for (const w of ['5h', '7d', '30d', 'today']) {
    for (const p of ['all', 'gemini', 'claude_gpt']) {
      const n = normalizeDashboardDTO({ ...fixture, window: w, pool_filter: p }, w, p) as Record<string, any>
      assert.equal(n.window, w)
      assert.equal(n.pool_filter, p)
      assert.ok(Array.isArray(n.members) && n.members.length === 1)
      const gem = n.team?.pools?.gemini
      const cla = n.team?.pools?.claude_gpt
      assert.equal(gem.cap_usd, 2400)
      assert.equal(gem.effective_cap_usd, 2000)
      assert.equal(cla.cap_usd, 50)
      assert.equal(cla.effective_cap_usd, 100)
      assert.equal(gem.official_reset_at, '2026-12-30T12:00:00Z')
      assert.equal(cla.official_reset_at, '2026-12-30T12:00:00Z')

      const targetPool = p === 'claude_gpt' ? cla : gem
      const disp = resolvePoolDisplayState(targetPool, 'remaining')
      assert.equal(disp.hasOfficial, true)
      assert.ok(formatResetShort(targetPool.official_reset_at).length > 0)
      const foot = formatPoolFootLine(targetPool, disp.hasOfficial, targetPool.cost_usd, targetPool.used_pct, targetPool.cap_usd, 'remaining')
      assert.ok(foot.includes(p === 'claude_gpt' ? '50' : '2,400') || foot.includes(p === 'claude_gpt' ? '50' : '2400'), `expected ref cap in footLine for ${w}/${p}: ${foot}`)
      assert.ok(n.members[0].rule_statuses[0].name === 'Claude/GPT 自然日限')
    }
  }

  // Today window synthesizes 1/7 daily quotas from 7d when server omits today quotas, and applies explicit calendar_day rule override only on exact pool match
  const normTodayAll = normalizeDashboardDTO({ ...fixture, window: 'today', pool_filter: 'all' }, 'today', 'all') as Record<string, any>
  assert.equal(normTodayAll.members[0].pool_quotas.claude_gpt.cap_usd, 50 / 7)
  assert.ok(Math.abs(normTodayAll.members[0].quota_cap_usd - 50 / 7) < 0.01)
  const normTodayGem = normalizeDashboardDTO({ ...fixture, window: 'today', pool_filter: 'gemini' }, 'today', 'gemini') as Record<string, any>
  assert.equal(normTodayGem.members[0].quota_cap_usd, 0)
  const normTodayClaude = normalizeDashboardDTO({ ...fixture, window: 'today', pool_filter: 'claude_gpt' }, 'today', 'claude_gpt') as Record<string, any>
  assert.equal(normTodayClaude.members[0].quota_cap_usd, 17.5)
  assert.equal(normTodayClaude.members[0].quota_status, 'warn')

  // Telemetry, heartbeat_status, benchmark share_pct (never falling back to team_share_pct), top_models & metadata
  const teleFixture = {
    window: '7d',
    pool_filter: 'all',
    pools: fixture.pools,
    team_stats: {
      total_spent_usd: 100,
      input_tokens: 1000,
      cache_read_tokens: 3000,
      output_tokens: 500,
      cache_hit_rate: 75,
      event_count: 14,
      online_members: 1,
      enabled_members: 4,
      total_devices: 5,
      warn_rules: 1,
      critical_rules: 0
    },
    members: [
      {
        member: {
          id: 1,
          name: 'Alice',
          email: 'alice@gmail.com',
          role: 'admin',
          enabled: true,
          device_count: 2,
          share_weight: 1,
          account_match_status: 'matched',
          detected_account_mask: 'al***@gmail.com',
          agent_os: 'darwin/arm64',
          agent_version: '0.6.2',
          filtered_count: 3
        },
        online: true,
        heartbeat_status: 'online',
        share_benchmark_pct: 25,
        team_share_pct: 100,
        is_self: true,
        gemini_spent_usd: 60,
        claude_spent_usd: 40,
        total_spent_usd: 100,
        input_tokens: 1000,
        cache_read_tokens: 3000,
        output_tokens: 500,
        cache_hit_rate: 75,
        event_count: 14,
        pool_telemetry: {
          gemini: { input_tokens: 400, cache_read_tokens: 1600, output_tokens: 200, cache_hit_rate: 80, event_count: 6 },
          claude_gpt: { input_tokens: 600, cache_read_tokens: 1400, output_tokens: 300, cache_hit_rate: 70, event_count: 8 }
        },
        top_models: [
          { model: 'gemini-4-neon-high', pool: 'gemini', spent_usd: 60, share_pct: 60, event_count: 6 },
          { model: 'claude-opus-5-5', pool: 'claude_gpt', spent_usd: 40, share_pct: 40, event_count: 8 }
        ],
        quotas: [],
        rule_statuses: []
      }
    ]
  }
  const normTele = normalizeDashboardDTO(teleFixture, '7d', 'all') as Record<string, any>
  assert.equal(normTele.members[0].heartbeat_status, 'online')
  assert.equal(normTele.members[0].event_count, 14)
  assert.equal(normTele.members[0].input_tokens, 1000)
  assert.equal(normTele.members[0].cache_read_tokens, 3000)
  assert.equal(normTele.members[0].output_tokens, 500)
  assert.equal(normTele.members[0].cache_hit_rate, 75)
  assert.equal(normTele.members[0].share_pct, 25)
  assert.equal(normTele.members[0].team_share_pct, 100)
  assert.equal(normTele.members[0].account_match_status, 'matched')
  assert.equal(normTele.members[0].agent_os, 'darwin/arm64')
  assert.equal(normTele.members[0].filtered_count, 3)
  assert.equal(normTele.members[0].models.length, 2)
  assert.equal(normTele.members[0].models[0].cost_usd, 60)
  assert.equal(normTele.members[0].models[0].pool, 'gemini')
  assert.equal(normTele.team.event_count, 14)
  assert.equal(normTele.team.online_members, 1)
  assert.equal(normTele.team.total_devices, 5)
})

test('双池独立展示与校准状态透传（7d + all + remaining 实测场景：70.0% vs 100.0%，杜绝 74.0% / $377 混算）', async () => {
  const { normalizeDashboardDTO } = await import('./api-client.ts')
  const { resolvePoolQuotaDisplay } = await import('./panel-state.ts')
  const { renderDashboardArea } = await import('./panel.ts')

  const liveFixture = {
    window: '7d',
    pool_filter: 'all',
    window_start: '2026-12-19T00:00:00Z',
    window_end: '2026-12-26T00:00:00Z',
    timezone: 'Asia/Shanghai (UTC+8)',
    carpool: { id: 1, name: '家庭组', code_hint: 'AGYS-****-WXYZ', max_seats: 4, used_seats: 1, remaining_seats: 3, locked: false, strict_account_match: true },
    pools: [
      {
        pool: 'gemini',
        window_key: '7d',
        reference_cap_usd: 2400,
        effective_cap_usd: 326.67,
        cap_source: 'calibrated',
        spent_usd: 98.0,
        used_pct: 30.0,
        remaining_pct: 70.0,
        has_official_snapshot: true,
        official_remaining_pct: 70.0,
        reset_time: '2026-12-30T12:00:00Z'
      },
      {
        pool: 'claude_gpt',
        window_key: '7d',
        reference_cap_usd: 50,
        effective_cap_usd: 50,
        cap_source: 'reference',
        spent_usd: 0.0,
        used_pct: 0.0,
        remaining_pct: 100.0,
        has_official_snapshot: false,
        reset_time: ''
      }
    ],
    members: [
      {
        member: { id: 1, name: 'Alice', email: 'alice@gmail.com', role: 'captain', enabled: true, device_count: 1, share_weight: 1 },
        online: true,
        heartbeat_status: 'online',
        is_self: true,
        gemini_spent_usd: 98.0,
        claude_spent_usd: 0.0,
        total_spent_usd: 98.0,
        team_share_pct: 100.0,
        share_benchmark_pct: 100.0,
        event_count: 42,
        quotas: [
          { pool: 'gemini', window_key: '7d', quota_pct: 100, cap_usd: 326.67, spent_usd: 98.0, used_pct: 30.0, status: 'ok' },
          { pool: 'claude_gpt', window_key: '7d', quota_pct: 100, cap_usd: 50, spent_usd: 0.0, used_pct: 0.0, status: 'ok' }
        ],
        rule_statuses: []
      }
    ]
  }

  // 1. pool_filter='all'
  const normAll = normalizeDashboardDTO(liveFixture, '7d', 'all') as Record<string, any>
  assert.equal(normAll.team.effective_cap_source, 'mixed')
  assert.equal(normAll.team.effective_cap_confidence, 'mixed')
  const mAll = normAll.members[0]
  assert.equal(mAll.effective_cap_source, 'mixed')
  assert.equal(mAll.effective_cap_confidence, 'mixed')
  assert.equal(mAll.pool_quotas.gemini.cap_source, 'calibrated')
  assert.ok(Math.abs(mAll.pool_quotas.gemini.remaining_pct - 70.0) < 0.05)
  assert.equal(mAll.pool_quotas.gemini.reference_cap_usd, 2400)
  assert.equal(mAll.pool_quotas.claude_gpt.cap_source, 'reference')
  assert.equal(mAll.pool_quotas.claude_gpt.remaining_pct, 100.0)
  assert.equal(mAll.pool_quotas.claude_gpt.cap_usd, 50)

  // 2. pool_filter='gemini'
  const normGem = normalizeDashboardDTO({ ...liveFixture, pool_filter: 'gemini' }, '7d', 'gemini') as Record<string, any>
  assert.equal(normGem.team.effective_cap_source, 'calibrated')
  const mGem = normGem.members[0]
  assert.equal(mGem.effective_cap_source, 'calibrated')
  assert.equal(mGem.effective_cap_usd, 326.67)
  assert.equal(mGem.reference_cap_usd, 2400)
  assert.ok(Math.abs(mGem.effective_used_pct - 30.0) < 0.05)

  // 3. resolvePoolQuotaDisplay (remaining / used / warn / over)
  const gDisp = resolvePoolQuotaDisplay(mAll.pool_quotas.gemini, 'remaining', 'gemini')
  assert.equal(gDisp.label, 'Gemini 实测剩余')
  assert.equal(gDisp.shortMetricLabel, 'G 实测剩')
  assert.equal(gDisp.valueText, '剩 70.0%')
  assert.equal(gDisp.tone, 'gemini')
  const gRefDisp = resolvePoolQuotaDisplay({ ...mAll.pool_quotas.gemini, cap_source: 'reference' }, 'remaining', 'gemini')
  assert.equal(gRefDisp.shortMetricLabel, 'G 参考剩')
  const gRefUsed = resolvePoolQuotaDisplay({ ...mAll.pool_quotas.gemini, cap_source: 'reference' }, 'used', 'gemini')
  assert.equal(gRefUsed.shortMetricLabel, 'G 参考用')

  const cDisp = resolvePoolQuotaDisplay(mAll.pool_quotas.claude_gpt, 'remaining', 'claude_gpt')
  assert.equal(cDisp.label, 'Claude 参考剩余')
  assert.equal(cDisp.shortMetricLabel, 'C 参考剩')
  assert.equal(cDisp.valueText, '剩 100.0%')
  assert.equal(cDisp.tone, 'claude')
  const cCalDisp = resolvePoolQuotaDisplay({ ...mAll.pool_quotas.claude_gpt, cap_source: 'calibrated' }, 'remaining', 'claude_gpt')
  assert.equal(cCalDisp.shortMetricLabel, 'C 实测剩')
  const cCalUsed = resolvePoolQuotaDisplay({ ...mAll.pool_quotas.claude_gpt, cap_source: 'calibrated' }, 'used', 'claude_gpt')
  assert.equal(cCalUsed.shortMetricLabel, 'C 实测用')
  const cRefUsed = resolvePoolQuotaDisplay(mAll.pool_quotas.claude_gpt, 'used', 'claude_gpt')
  assert.equal(cRefUsed.shortMetricLabel, 'C 参考用')

  const gUsed = resolvePoolQuotaDisplay(mAll.pool_quotas.gemini, 'used', 'gemini')
  assert.equal(gUsed.label, 'Gemini 实测已用')
  assert.equal(gUsed.shortMetricLabel, 'G 实测用')
  assert.equal(gUsed.valueText, '用 30.0%')

  const gWarn = resolvePoolQuotaDisplay({ ...mAll.pool_quotas.gemini, used_pct: 80, status: 'warn' }, 'remaining', 'gemini')
  assert.equal(gWarn.tone, 'warn')
  const gOver = resolvePoolQuotaDisplay({ ...mAll.pool_quotas.gemini, spent_usd: 359.34, used_pct: 110, status: 'critical' }, 'remaining', 'gemini')
  assert.equal(gOver.tone, 'over')
  assert.equal(gOver.isOver, true)
  assert.equal(gOver.barWidthPct, 0)
  assert.equal(gOver.valueText, '超 +10.0%')

  // 4. Rendered dashboard HTML contains independent pools and NEVER mixed 74.0% or $377
  const snap: WorkerStatusSnapshot = {
    settings: { ...DEFAULT_SETTINGS, serverUrl: 'https://quota.example.com', carpoolCode: 'AGYS-ABCD-2345-WXYZ', email: 'alice@gmail.com' },
    connection: {
      status: 'connected',
      error: '',
      serverUrl: 'https://quota.example.com',
      carpoolName: '家庭组',
      memberName: 'Alice',
      memberEmail: 'alice@gmail.com',
      memberRole: 'captain',
      tokenPrefix: 'agys_dev_123...',
      strictAccountMatch: true,
      paused: false,
      lastScanAt: '',
      lastSyncAt: '',
      lastDashboardAt: ''
    },
    detectedAccount: { masked: 'al***@gmail.com', source: 'orca_log', matchStatus: 'matched' },
    stats: { filesDiscovered: 1, pendingUsage: 0, syncedUsageTotal: 42, filteredCount: 0 },
    dashboard: normAll as any,
    dashboardWindow: '7d',
    dashboardPool: 'all',
    displayMode: 'remaining',
    dashboardError: ''
  }
  const html = renderDashboardArea(snap)
  assert.ok(html.includes('aq-mc-detail') && html.includes('aq-mc-hrow'), '应统一渲染详细对齐三列行')
  assert.ok(!html.includes('aq-mc-compact'), '不应渲染精简卡片')
  assert.ok(!html.includes('data-card-density='), '不应渲染精简/详细分段切换')
  assert.ok(!html.includes('aq-mc-chev'), '不应渲染展开箭头')
  assert.ok(!html.includes('data-card-toggle='), '不应带单卡展开交互')
  assert.ok(html.includes('G 实测') && html.includes('C 参考'), 'expected symmetric G 实测 / C 参考 row labels')
  assert.ok(html.includes('70.0%') && html.includes('100.0%'), 'expected remaining pcts in detailed rows')
  assert.ok(html.includes('aq-bar-fill tone-gemini') && html.includes('aq-bar-fill tone-claude'), '双池应分别使用对称 Gemini/Claude 进度条')
  assert.ok(html.includes('占 100.0%'), 'expected dual 占 全队 muted share in header')
  assert.ok(!html.includes('3P'), 'must NOT contain 3P in rendered HTML')
  assert.ok(!html.includes('74.0%'), 'must NOT contain mixed 74.0%')
  assert.ok(!html.includes('$377'), 'must NOT contain mixed $377')

  const usedHtml = renderDashboardArea({ ...snap, displayMode: 'used' })
  assert.ok(usedHtml.includes('30.0%') && usedHtml.includes('$98/$327') && usedHtml.includes('$0/$50'), '已用模式应展示对称 G/C 已用/额度')
  assert.ok(usedHtml.includes('tone-muted'), '0% 空闲 Claude 池应柔和静默为灰色')
  assert.ok(usedHtml.includes('占全队') && usedHtml.includes('均 100%'), '详细态应展示占全队与均摊基准')
  assert.ok(!usedHtml.includes('aq-mc-tiles'), '不应渲染精简指标块')
  assert.ok(!usedHtml.includes('3P'), 'must NOT contain 3P in rendered used-mode HTML')

  // 5. cap_usd: 0 边界兜底：无 NaN/Infinity，且回退 q.used_pct
  const zeroCapFixture = {
    ...liveFixture,
    members: [
      {
        ...liveFixture.members[0],
        quotas: [
          { pool: 'gemini', window_key: '7d', quota_pct: 100, cap_usd: 0, spent_usd: 10, used_pct: 42.5, status: 'ok' },
          { pool: 'claude_gpt', window_key: '7d', quota_pct: 100, cap_usd: 0, spent_usd: 0, used_pct: 0, status: 'ok' }
        ]
      }
    ]
  }
  const normZero = normalizeDashboardDTO(zeroCapFixture, '7d', 'all') as Record<string, any>
  const gZero = normZero.members[0].pool_quotas.gemini
  const cZero = normZero.members[0].pool_quotas.claude_gpt
  assert.equal(Number.isFinite(gZero.used_pct), true)
  assert.equal(Number.isFinite(gZero.remaining_pct), true)
  assert.equal(Number.isFinite(gZero.remaining_usd), true)
  assert.equal(gZero.used_pct, 42.5)
  assert.equal(gZero.remaining_pct, 57.5)
  assert.equal(gZero.remaining_usd, 0)
  assert.equal(Number.isFinite(cZero.used_pct), true)
  assert.equal(cZero.used_pct, 0)
  assert.equal(cZero.remaining_pct, 100)
})

test('formatResetCountdown 覆盖 9 种边界且 renderSharedPoolHero 输出双行倒计时堆栈与实时校准回退', async () => {
  const { renderSharedPoolHero } = await import('./panel.ts')
  const nowMs = Date.parse('2026-12-27T12:00:00Z')
  assert.equal(formatResetCountdown('', nowMs), '')
  assert.equal(formatResetCountdown('not-a-date', nowMs), '')
  assert.equal(formatResetCountdown('2026-12-27T11:59:59Z', nowMs), '即将重置')
  assert.equal(formatResetCountdown('2026-12-27T12:00:00Z', nowMs), '即将重置')
  assert.equal(formatResetCountdown('2026-12-27T12:00:30Z', nowMs), '不足1分钟后重置')
  assert.equal(formatResetCountdown('2026-12-27T12:41:00Z', nowMs), '41分钟后重置')
  assert.equal(formatResetCountdown('2026-12-27T14:00:00Z', nowMs), '2小时后重置')
  assert.equal(formatResetCountdown('2026-12-27T13:41:00Z', nowMs), '1小时 41分钟后重置')
  assert.equal(formatResetCountdown('2026-12-30T12:00:00Z', nowMs), '3天后重置')
  assert.equal(formatResetCountdown('2026-12-31T03:00:00Z', nowMs), '3天 15小时后重置')

  const gemWithReset = {
    pool: 'gemini',
    label: 'Gemini 池',
    cost_usd: 100,
    cap_usd: 2400,
    usage_pct_of_cap: 4.17,
    event_count: 10,
    cap_5h_usd: 600,
    cap_7d_usd: 2400,
    official_available: true,
    official_remaining_pct: 70,
    official_used_pct: 30,
    official_reset_at: '2026-12-31T03:00:00Z'
  }
  const claudeWithReset = {
    pool: 'claude_gpt',
    label: 'Claude & GPT 池',
    cost_usd: 20,
    cap_usd: 50,
    usage_pct_of_cap: 40,
    event_count: 5,
    cap_5h_usd: 25,
    cap_7d_usd: 50,
    official_available: true,
    official_remaining_pct: 60,
    official_used_pct: 40,
    official_reset_at: '2026-12-27T13:41:00Z'
  }

  const heroHtml = renderSharedPoolHero('all', gemWithReset, claudeWithReset, 4, 'remaining', nowMs)
  assert.ok(heroHtml.includes('aq-hero-reset-stack'))
  assert.ok(heroHtml.includes('data-reset-iso="2026-12-31T03:00:00Z"'))
  assert.ok(heroHtml.includes('aq-hero-reset-cd'))
  assert.ok(heroHtml.includes('3天 15小时后重置'))
  assert.ok(heroHtml.includes('aq-hero-reset-abs'))
  assert.ok(heroHtml.includes('1小时 41分钟后重置'))

  const fallbackHtml = renderSharedPoolHero(
    'gemini',
    { ...gemWithReset, official_reset_at: '' },
    undefined,
    4,
    'remaining',
    nowMs
  )
  assert.ok(fallbackHtml.includes('实时校准'))
  assert.ok(!fallbackHtml.includes('aq-hero-reset-stack'))
})

test('renderTopBar 渲染版本徽标与防挤压双行顶栏结构', async () => {
  const { renderTopBar } = await import('./panel.ts')
  const snap: WorkerStatusSnapshot = {
    settings: { ...DEFAULT_SETTINGS },
    connection: {
      status: 'connected',
      error: '',
      serverUrl: 'https://scout.example.com',
      carpoolName: '默认拼车车队',
      memberName: 'Alice',
      memberEmail: 'alice@gmail.com',
      memberRole: 'member',
      tokenPrefix: 'agys_dev_1234...',
      strictAccountMatch: true,
      paused: false,
      lastScanAt: '',
      lastSyncAt: '',
      lastDashboardAt: ''
    },
    detectedAccount: { masked: 'al***@gmail.com', source: 'orca_log', matchStatus: 'matched' },
    stats: { filesDiscovered: 1, pendingUsage: 0, syncedUsageTotal: 5, filteredCount: 0 },
    dashboard: null,
    dashboardWindow: '7d',
    dashboardPool: 'all',
    dashboardError: ''
  }

  const html = renderTopBar(snap)
  assert.ok(html.includes(`v${PLUGIN_VERSION}`), '必须渲染插件版本徽标')
  assert.ok(html.includes('aq-ver-badge'), '必须包含 .aq-ver-badge 类')
  assert.ok(html.includes('aq-status-dot'), '必须渲染状态圆点')
  assert.ok(html.includes('aq-topbar-row-brand'), '必须包含首行品牌容器')
  assert.ok(html.includes('aq-topbar-row-actions'), '必须包含次行操作栏容器')
  assert.ok(html.includes('aq-btn-wide'), '官方余量按钮必须使用 aq-btn-wide')
  assert.ok(html.includes('官方余量'), '必须使用紧凑按钮文案官方余量')
  assert.ok(html.includes('默认拼车车队'), 'dot title 必须包含车队名')
  assert.ok(PANEL_CSS.includes('.aq-topbar-row-brand'))
  assert.ok(PANEL_CSS.includes('.aq-topbar-row-actions'))
  assert.ok(PANEL_CSS.includes('.aq-ver-badge'))
  assert.ok(PANEL_CSS.includes('.aq-status-dot'))
  assert.ok(PANEL_CSS.includes('.aq-btn-wide'))
  assert.ok(PANEL_CSS.includes('@container (max-width: 334px)'))

  // Retained member email appears in dot tooltip even for error / connecting / unconfigured
  for (const st of ['error', 'connecting', 'unconfigured'] as const) {
    const stHtml = renderTopBar({
      ...snap,
      connection: { ...snap.connection, status: st, carpoolName: '应隐藏车队名', memberEmail: 'alice@gmail.com' }
    })
    assert.ok(stHtml.includes('alice@gmail.com'), `expected memberEmail in dot title for status=${st}`)
    assert.ok(!stHtml.includes('应隐藏车队名'), `expected carpoolName hidden for status=${st}`)
  }

  // renderPlanStrip includes full planName in tooltip and carpoolName title
  const { renderPlanStrip, renderSharedPoolHero } = await import('./panel.ts')
  const longPlan = 'W'.repeat(64)
  const planHtml = renderPlanStrip({
    ...snap,
    dashboard: { plan_name: longPlan, plan_source: 'configured' } as any
  })
  assert.ok(planHtml.includes(`title="${longPlan} · 车主已配置套餐名称"`))
  assert.ok(planHtml.includes('title="默认拼车车队"'))

  // today window renders pure natural-day billing ledger without official snapshot
  for (const cap_source of ['reference', 'calibrated'] as const) {
    const heroTodayHtml = renderSharedPoolHero(
      'all',
      { pool: 'gemini', window: 'today', cost_usd: 10, cap_usd: 342.86, effective_cap_usd: 46.67, cap_source: 'calibrated', usage_pct_of_cap: 21.4 } as any,
      { pool: 'claude_gpt', window: 'today', cost_usd: 1, cap_usd: 7.14, effective_cap_usd: 7.14, cap_source, usage_pct_of_cap: 14.0 } as any,
      4,
      'remaining'
    )
    assert.ok(heroTodayHtml.includes('账单统计'), `expected 账单统计 for cap_source=${cap_source}`)
    assert.ok(heroTodayHtml.includes('今日累计消费'), `expected 今日累计消费 for cap_source=${cap_source}`)
    assert.ok(heroTodayHtml.includes('自然日账单 · 不随周重置清零'), `expected 自然日账单文案 for cap_source=${cap_source}`)
    assert.ok(heroTodayHtml.includes('今日 累计'), `expected Claude 今日 累计 row for cap_source=${cap_source}`)
    assert.ok(!heroTodayHtml.includes('上传官方余量'), `expected no 上传官方余量 button on today ledger`)
  }

  const unconfHtml = renderTopBar({
    ...snap,
    connection: { ...snap.connection, status: 'unconfigured', carpoolName: '' }
  })
  assert.ok(unconfHtml.includes(`v${PLUGIN_VERSION}`))
  assert.ok(!unconfHtml.includes('aq-btn-wide'), '未配置态不渲染官方余量按钮')
})

test('renderMemberTelegramCard 安全校验 deep_link 与绑定/未绑定状态展示', async () => {
  const { renderMemberTelegramCard } = await import('./panel.ts')
  const boundHtml = renderMemberTelegramCard(
    {
      bot_enabled: true,
      allow_code_bind: true,
      bound: true,
      tg_user_id_mask: '12***89',
      prefs: { notify_alerts: true, notify_digest: false, notify_pool_low: true, muted_until: '' }
    },
    {
      ok: true,
      bind_token: 'TGB_ABCDEF1234567890',
      expires_at: '2026-12-28T04:00:00Z',
      bot_username: 'agy_bot',
      deep_link: 'https://t.me/agy_bot?start=bind_TGB_ABCDEF1234567890',
      manual_command: '/bind TGB_ABCDEF1234567890'
    },
    false
  )
  assert.ok(boundHtml.includes('已绑定 · 12***89'))
  assert.ok(boundHtml.includes('换绑 TG'))
  assert.ok(boundHtml.includes('解绑'))
  assert.ok(boundHtml.includes('href="https://t.me/agy_bot?start=bind_TGB_ABCDEF1234567890"'))

  // Reject unsafe non-t.me deep_link
  const evilHtml = renderMemberTelegramCard(
    {
      bot_enabled: true,
      allow_code_bind: true,
      bound: false,
      tg_user_id_mask: '',
      prefs: { notify_alerts: true, notify_digest: true, notify_pool_low: true, muted_until: '' }
    },
    {
      ok: true,
      bind_token: 'TGB_ABCDEF1234567890',
      expires_at: '2026-12-28T04:00:00Z',
      bot_username: 'agy_bot',
      deep_link: 'javascript:alert(1)',
      manual_command: '/bind TGB_ABCDEF1234567890'
    },
    false
  )
  assert.ok(!evilHtml.includes('javascript:'))
  assert.ok(evilHtml.includes('生成绑定链接'))
})

test('Orca 面板 URL 变更清空 TG 状态且丢弃跨身份延迟返回的 RPC 响应', async () => {
  const {
    applySnapshot,
    handleCreateTgBindToken,
    handleLoadTgStatus,
    getTelegramPanelDebugState
  } = await import('./panel.ts')

  const makeSnap = (serverUrl: string): WorkerStatusSnapshot => ({
    settings: { ...DEFAULT_SETTINGS, serverUrl },
    connection: {
      status: 'connected',
      error: '',
      serverUrl,
      carpoolName: '车队A',
      memberName: 'Alice',
      memberEmail: 'alice@gmail.com',
      memberRole: 'member',
      tokenPrefix: 'agys_dev_1234...',
      strictAccountMatch: true,
      paused: false,
      lastScanAt: '',
      lastSyncAt: '',
      lastDashboardAt: ''
    },
    detectedAccount: { masked: 'al***@gmail.com', source: 'orca_log', matchStatus: 'matched' },
    stats: { filesDiscovered: 0, pendingUsage: 0, syncedUsageTotal: 0, filteredCount: 0 },
    dashboard: null,
    dashboardWindow: '7d',
    dashboardPool: 'all',
    dashboardError: ''
  })

  const prevWindow = (globalThis as Record<string, unknown>).window
  try {
    let resolveDelayed: ((v: unknown) => void) | null = null
    ;(globalThis as Record<string, unknown>).window = {
      orca: {
        plugin: {
          request: (method: string) => {
            if (method === 'quota.getTelegramStatus') {
              return Promise.resolve({
                bot_enabled: true,
                allow_code_bind: true,
                bound: true,
                tg_user_id_mask: '12***89',
                prefs: { notify_alerts: true, notify_digest: true, notify_pool_low: true, muted_until: '' }
              })
            }
            return new Promise((resolve) => { resolveDelayed = resolve })
          }
        }
      }
    }

    // 1. Load settled status on server 1, then change ONLY serverUrl -> cleared
    applySnapshot(makeSnap('https://server-1.example.com'))
    await handleLoadTgStatus()
    assert.equal(getTelegramPanelDebugState().tgStatus?.bound, true)

    applySnapshot(makeSnap('https://server-2.example.com'))
    assert.equal(getTelegramPanelDebugState().tgStatus, null)
    assert.equal(getTelegramPanelDebugState().tgBindToken, null)

    // 2. Start in-flight bind-token RPC on server 2, switch to server 3 before resolve -> discarded & busy reset
    const pendingBind = handleCreateTgBindToken()
    assert.equal(getTelegramPanelDebugState().tgBusy, true)

    applySnapshot(makeSnap('https://server-3.example.com'))
    assert.equal(getTelegramPanelDebugState().tgBusy, false)

    resolveDelayed?.({
      ok: true,
      bind_token: 'TGB_STALE_FROM_SERVER_2',
      expires_at: '2026-12-28T04:00:00Z',
      bot_username: 'agy_bot',
      deep_link: 'https://t.me/agy_bot?start=bind_TGB_STALE_FROM_SERVER_2',
      manual_command: '/bind TGB_STALE_FROM_SERVER_2'
    })
    await pendingBind
    assert.equal(getTelegramPanelDebugState().tgBindToken, null)
    assert.equal(getTelegramPanelDebugState().tgBusy, false)
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window
    } else {
      ;(globalThis as Record<string, unknown>).window = prevWindow
    }
  }
})

test('normalizeCardDensity 与 CARD_DENSITY_OPTIONS 默认精简并仅在显式 detail 时详细', () => {
  assert.equal(normalizeCardDensity(undefined), 'compact')
  assert.equal(normalizeCardDensity(null), 'compact')
  assert.equal(normalizeCardDensity('compact'), 'compact')
  assert.equal(normalizeCardDensity('detail'), 'detail')
  assert.equal(normalizeCardDensity('DETAIL'), 'compact')
  assert.equal(normalizeCardDensity({}), 'compact')
  assert.deepEqual(
    CARD_DENSITY_OPTIONS.map((o) => o.value),
    ['compact', 'detail']
  )
  assert.deepEqual(
    CARD_DENSITY_OPTIONS.map((o) => o.label),
    ['精简', '详细']
  )
})

test('仅预警冒泡：toGuardrailRuleViews 隐藏 ok、保留 warn/critical 并生成短名', () => {
  const views = toGuardrailRuleViews([
    { name: 'Claude/GPT 自然日限', used_pct: 31, limit_pct: 35, status: 'warn', spent_usd: 10, base_usd: 50 },
    { name: 'Claude/GPT 15分钟突增保护', used_pct: 8, limit_pct: 25, status: 'ok', spent_usd: 2, base_usd: 10 },
    { name: 'Claude/GPT 15分钟突增保护', used_pct: 26, limit_pct: 25, status: 'critical', spent_usd: 6, base_usd: 10 },
    { name: '自定义规则', used_pct: 12, limit_pct: 20, status: 'warn', spent_usd: 1, base_usd: 5 }
  ])
  assert.equal(views.length, 3, 'ok 规则必须被隐藏')
  assert.deepEqual(
    views.map((v) => v.shortName),
    ['日限', '15m突增', '自定义规则']
  )
  assert.equal(views[0].status, 'warn')
  assert.equal(views[1].status, 'critical')
  assert.equal(resolveRuleShortName('Claude/GPT 自然日限'), '日限')
  assert.equal(resolveRuleShortName('Claude/GPT 15分钟突增保护'), '15m突增')
  assert.equal(resolveRuleShortName('任意自定义'), '任意自定义')
  assert.equal(resolveRuleShortName('constructor'), 'constructor')
  assert.equal(resolveRuleShortName('toString'), 'toString')
  assert.deepEqual(toGuardrailRuleViews(undefined), [])
  const protoSafe = toGuardrailRuleViews([
    { name: 'constructor', used_pct: 1, limit_pct: 2, status: 'warn', spent_usd: 1, base_usd: 2 }
  ])
  assert.equal(protoSafe[0].shortName, 'constructor', '原型键必须原样返回而不是函数')
})

function makeDualMember(): MemberCard {
  return {
    id: 7,
    name: 'Mamba',
    device_count: 1,
    is_self: false,
    role: 'member',
    enabled: true,
    share_weight: 1,
    share_pct: 25,
    quota_cap_usd: 100,
    cost_usd: 663.77,
    team_share_pct: 43.1,
    quota_usage_pct: 50,
    quota_status: 'ok',
    input_tokens: 1000,
    cache_read_tokens: 2000,
    output_tokens: 500,
    cache_hit_rate: 66.7,
    event_count: 2339,
    heartbeat_status: 'online',
    last_heartbeat_at: '2026-12-24T00:00:00Z',
    agent_version: '0.6.2',
    agent_os: 'darwin/arm64',
    account_match_status: 'matched',
    account_masked: 'al***@gmail.com',
    filtered_count: 0,
    pool_quotas: {
      gemini: {
        pool: 'gemini',
        window_key: '7d',
        quota_pct: 100,
        cap_usd: 897,
        reference_cap_usd: 2400,
        cap_source: 'calibrated',
        spent_usd: 664,
        used_pct: 74,
        remaining_pct: 26,
        remaining_usd: 233,
        status: 'ok'
      },
      claude_gpt: {
        pool: 'claude_gpt',
        window_key: '7d',
        quota_pct: 100,
        cap_usd: 12.5,
        reference_cap_usd: 50,
        cap_source: 'reference',
        spent_usd: 0,
        used_pct: 0,
        remaining_pct: 100,
        remaining_usd: 12.5,
        status: 'ok'
      }
    }
  }
}

test('统一详细双池卡片：已用/剩余双模式、0% 空闲池静默、无展开箭头', async () => {
  const { renderMemberCard } = await import('./panel.ts')
  const member = makeDualMember()

  const usedHtml = renderMemberCard(member, 'used', 'all', '7d')
  assert.ok(usedHtml.includes('aq-mc-detail') && usedHtml.includes('aq-mc-hrow'), '应统一渲染详细外壳与对齐行')
  assert.ok(!usedHtml.includes('aq-mc-compact') && !usedHtml.includes('aq-mc-tiles'), '不应渲染精简外壳')
  assert.ok(usedHtml.includes('G 实测') && usedHtml.includes('C 参考'), '应分别标注 G 实测 / C 参考')
  assert.ok(usedHtml.includes('74.0%') && usedHtml.includes('$664/$897'), '已用模式应显示 G 74.0% 与 spent/cap')
  assert.ok(usedHtml.includes('0.0%') && usedHtml.includes('tone-muted'), '已用模式下 0% 空闲池必须柔和静默为灰色')
  assert.ok(usedHtml.includes('占 43.1%'), '双池头部应显示占全队比例')
  assert.ok(!usedHtml.includes('▸') && !usedHtml.includes('▾') && !usedHtml.includes('data-card-toggle'), '不应显示展开箭头或整卡点击切换')

  const remHtml = renderMemberCard(member, 'remaining', 'all', '7d')
  assert.ok(remHtml.includes('26.0%') && remHtml.includes('剩 $233'), '剩余模式应显示剩 26.0% 与剩 $233')
  assert.ok(remHtml.includes('100.0%'), '剩余模式应显示 Claude 剩 100.0%')
  assert.ok(!remHtml.includes('tone-muted'), '剩余模式不应对空闲池做灰色静默')
})

test('统一详细单池卡片：保持简洁 G/C 前缀避免 Gemini... 截断', async () => {
  const { renderMemberCard } = await import('./panel.ts')
  const member = makeDualMember()
  const gemHtml = renderMemberCard(member, 'remaining', 'gemini', '7d')
  assert.ok(gemHtml.includes('>G 实测<'), '单池左侧应保持简洁 G 实测 标签避免截断')
  assert.ok(gemHtml.includes('title="Gemini 实测'), 'hover title 仍保留完整 Gemini 名称')
  assert.ok(gemHtml.includes('占全队') && gemHtml.includes('aq-benchmark'), '单池右侧应含占全队与均摊基准竖线')
  assert.ok(!gemHtml.includes('占 43.1%'), '单池模式头部不再重复 muted 占比')

  const claHtml = renderMemberCard(member, 'remaining', 'claude_gpt', '7d')
  assert.ok(claHtml.includes('>C 参考<'), 'Claude 单池左侧应保持简洁 C 参考 标签')
  assert.ok(claHtml.includes('title="Claude 参考容量'), 'hover title 保留完整 Claude 名称')
})

test('动态容量三态文案：calibrated / estimated(historical, blended, early) / reference 与 hero footer 换行', async () => {
  const { renderSharedPoolHero, renderMemberCard } = await import('./panel.ts')
  const { normalizeDashboardDTO } = await import('./api-client.ts')
  const { PANEL_CSS } = await import('./panel-styles.ts')

  assert.ok(/\.aq-hero-foot-text\s*\{[^}]*white-space:\s*normal/.test(PANEL_CSS), 'hero footer 必须允许换行避免省略号截断')
  assert.ok(!PANEL_CSS.includes('.aq-density-seg'), '未使用的密度切换 CSS 应已移除')
  assert.ok(!PANEL_CSS.includes('.aq-mc-compact'), '未使用的精简卡 CSS 应已移除')

  const basePool = {
    pool: 'gemini',
    label: 'Gemini 共享池',
    cost_usd: 32,
    cap_usd: 2400,
    reference_cap_usd: 2400,
    effective_cap_usd: 1000,
    usage_pct_of_cap: 3.2,
    event_count: 10,
    cap_5h_usd: 600,
    cap_7d_usd: 2400,
    official_available: true,
    official_remaining_pct: 96.8,
    official_used_pct: 3.2,
    implied_pool_usd: 1000,
    quota_source: 'official_agy_usage',
    cycle_reset_at: '2026-12-28T10:00:00Z',
    cycle_reset_reason: 'manual_reset'
  }

  const earlyHero = renderSharedPoolHero(
    'gemini',
    { ...basePool, cap_source: 'estimated', cap_confidence: 'early', calibrated_sample_pct: 3.2 },
    undefined,
    4,
    'remaining'
  )
  assert.ok(earlyHero.includes('推算满池') && earlyHero.includes('人均推算'), 'early 应显示推算满池与人均推算')
  assert.ok(earlyHero.includes('推算样本 3.2%'), 'early footer 应说明样本百分比')
  assert.ok(!earlyHero.includes('待≥5%') && !earlyHero.includes('已用不足 5%'), '不得再出现旧版死胡同文案')

  const histHero = renderSharedPoolHero(
    'gemini',
    { ...basePool, cap_source: 'estimated', cap_confidence: 'historical', effective_cap_usd: 2000, implied_pool_usd: 2000 },
    undefined,
    4,
    'remaining'
  )
  assert.ok(histHero.includes('沿用上周期') && histHero.includes('沿用基线'), 'historical 应标注沿用上周期基线')

  const refHero = renderSharedPoolHero(
    'gemini',
    { ...basePool, cap_source: 'reference', cap_confidence: 'reference', effective_cap_usd: 2400, implied_pool_usd: 0 },
    undefined,
    4,
    'remaining'
  )
  assert.ok(refHero.includes('待用量推算') && refHero.includes('人均参考'), 'reference 应标注待用量推算')

  const estMember = makeDualMember()
  estMember.pool_quotas!.gemini = {
    ...estMember.pool_quotas!.gemini,
    cap_source: 'estimated',
    cap_confidence: 'blended',
    calibrated_sample_pct: 3.2,
    learned_cap_usd: 2000
  }
  const estCard = renderMemberCard(estMember, 'remaining', 'all', '7d')
  assert.ok(estCard.includes('>G 推算<'), 'estimated 成员行应显示 G 推算')
  assert.ok(estCard.includes('样本 3.2%') && estCard.includes('融合历史基线'), 'title 应包含样本与历史基线说明')

  const norm = normalizeDashboardDTO(
    {
      window: '7d',
      pool_filter: 'gemini',
      pools: [
        {
          pool: 'gemini',
          window_key: '7d',
          reference_cap_usd: 2400,
          effective_cap_usd: 1500,
          cap_source: 'estimated',
          cap_confidence: 'early',
          calibrated_sample_pct: 3.2,
          learned_cap_usd: 0,
          spent_usd: 48,
          used_pct: 3.2,
          remaining_pct: 96.8,
          has_official_snapshot: true,
          official_remaining_pct: 96.8
        }
      ],
      members: [
        {
          member: { id: 1, name: 'A', email: 'a@x.com', enabled: true, share_weight: 1 },
          quotas: [{ pool: 'gemini', window_key: '7d', quota_pct: 100, cap_usd: 1500, spent_usd: 48, used_pct: 3.2, status: 'ok' }]
        }
      ]
    },
    '7d',
    'gemini'
  ) as Record<string, any>
  assert.equal(norm.team.pools.gemini.implied_pool_usd, 1500, 'estimated 也应暴露 implied_pool_usd')
  assert.equal(norm.team.effective_cap_source, 'estimated')
  assert.equal(norm.team.effective_cap_confidence, 'early')
  assert.equal(norm.team.calibrated_sample_pct, 3.2)
  assert.equal(norm.members[0].pool_quotas.gemini.cap_source, 'estimated')
})

test('仅预警冒泡：统一详细态全名胶囊且无规则进度条', async () => {
  const { renderMemberCard } = await import('./panel.ts')
  const member: MemberCard = {
    ...makeDualMember(),
    rule_statuses: [
      { name: 'Claude/GPT 自然日限', used_pct: 31, limit_pct: 35, status: 'warn', spent_usd: 10, base_usd: 50 },
      { name: 'Claude/GPT 15分钟突增保护', used_pct: 0, limit_pct: 25, status: 'ok', spent_usd: 0, base_usd: 10 }
    ]
  }
  const detail = renderMemberCard(member, 'used', 'all', '7d')
  assert.ok(detail.includes('⚠ Claude/GPT 自然日限'), '详细态应渲染全名胶囊')
  assert.ok(detail.includes('aq-mc-pills-foot'), '详细态胶囊应位于底部细条')
  assert.ok(!detail.includes('15分钟突增保护'), 'ok 规则必须完全隐藏')
  assert.ok(!detail.includes('aq-member-rule-row'), '不得渲染规则进度条')
})

test('Orca Worker 偏好持久化省略 cardDensity 且保留兼容 no-op RPC', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-orca-card-density-'))
  try {
    const storageSetCalls: Array<{ key: string; value: unknown }> = []
    const persistedStorage = new Map<string, unknown>()
    const host = mockHost({
      capabilities: ['storage:own', 'settings:own'],
      settings: {
        serverUrl: 'quota.example.com',
        carpoolCode: 'AGYS-ABCD-2345-WXYZ',
        email: 'alice@gmail.com',
        syncIntervalSec: 15,
        paused: false,
        statusBarEnabled: false
      }
    })

    const transport: HttpTransport = async (req: HttpRequestSpec): Promise<HttpResponseData> => {
      const u = new URL(req.url)
      if (u.pathname === '/api/carpool/join') {
        return {
          status: 201,
          body: JSON.stringify({
            carpool: { id: 1, name: '家庭组', strict_account_match: true },
            member: { id: 1, email: 'alice@gmail.com', name: 'Alice', role: 'captain' },
            device_token: 'agys_dev_density_tok',
            reclaimed: false
          })
        }
      }
      if (u.pathname === '/api/agent/config') {
        return {
          status: 200,
          body: JSON.stringify({
            carpool_id: 1,
            carpool_name: '家庭组',
            member_name: 'Alice',
            member_email: 'alice@gmail.com',
            member_role: 'captain',
            bound_accounts: ['alice@gmail.com'],
            bound_accounts_raw: 'alice@gmail.com',
            bound_accounts_configured: true,
            strict_account_match: true,
            updated_at: '2026-12-25T00:00:00Z'
          })
        }
      }
      return { status: 200, body: JSON.stringify({ ok: true, usage_inserted: 0 }) }
    }

    const mountWithSpy = async () => {
      const baseActivate = createWorkerActivation({
        transport,
        sourceRoots: [],
        appStoragePath: path.join(dir, 'missing.json'),
        stateFilePath: path.join(dir, 'state.json'),
        autoStartBackground: false
      })
      return mountWorker(
        {
          default: async (orca) =>
            baseActivate({
              ...orca,
              storage: {
                ...orca.storage,
                get: async (key) => (persistedStorage.has(key) ? (persistedStorage.get(key) as never) : undefined),
                set: async (key, value) => {
                  storageSetCalls.push({ key, value })
                  persistedStorage.set(key, value)
                }
              }
            }),
          deactivate
        },
        { host }
      )
    }

    const prefsWrites = () => storageSetCalls.filter((c) => c.key === STORAGE_PANEL_PREFS_KEY).length

    const w1 = await mountWithSpy()
    try {
      const initSnap = (await w1.request('quota.getState')) as WorkerStatusSnapshot
      assert.equal(initSnap.cardDensity, 'detail', '统一详细态默认值')
      assert.equal(prefsWrites(), 0, '初始化默认值不得产生多余 storage.set')

      // 兼容 no-op RPC quota.setCardDensity 零写盘且返回当前快照
      const compatSnap = (await w1.request('quota.setCardDensity', { cardDensity: 'compact' })) as WorkerStatusSnapshot
      assert.equal(compatSnap.cardDensity, 'detail')
      assert.equal(prefsWrites(), 0)

      // 切换 displayMode -> 恰好 1 次写入，且载荷不含 cardDensity
      const usedSnap = (await w1.request('quota.setDisplayMode', { displayMode: 'used' })) as WorkerStatusSnapshot
      assert.equal(usedSnap.displayMode, 'used')
      assert.equal(prefsWrites(), 1)
      const payload = storageSetCalls.find((c) => c.key === STORAGE_PANEL_PREFS_KEY)?.value as Record<string, unknown>
      assert.equal('cardDensity' in payload, false, '持久化偏好不应再包含 cardDensity')
      assert.equal(payload.window, '7d')
      assert.equal(payload.pool, 'all')
      assert.equal(payload.displayMode, 'used')

      // 重复点击 used -> 零写入
      await w1.request('quota.setDisplayMode', { displayMode: 'used' })
      assert.equal(prefsWrites(), 1)
    } finally {
      await w1.deactivate()
    }

    // 重启恢复 displayMode，且忽略旧 cardDensity 字段
    persistedStorage.set(STORAGE_PANEL_PREFS_KEY, { window: '7d', pool: 'all', displayMode: 'used', cardDensity: 'compact' })
    const w2 = await mountWithSpy()
    try {
      const restored = (await w2.request('quota.getState')) as WorkerStatusSnapshot
      assert.equal(restored.displayMode, 'used', '重启后应恢复已持久化的展示模式')
      assert.equal(restored.cardDensity, 'detail', '旧 cardDensity 字段应被忽略')
      assert.equal(prefsWrites(), 1, '恢复偏好本身不应再次写盘')
    } finally {
      await w2.deactivate()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('统一详细成员卡暴露 data-member-card-id 且预警胶囊容器无进度条后代', async () => {
  const { renderMemberCard } = await import('./panel.ts')
  const member: MemberCard = {
    ...makeDualMember(),
    rule_statuses: [
      {
        name: 'Claude/GPT 15分钟突增保护',
        used_pct: 26,
        limit_pct: 25,
        status: 'critical',
        spent_usd: 6,
        base_usd: 10
      }
    ]
  }
  const detail = renderMemberCard(member, 'used', 'all', '7d')
  assert.ok(detail.includes('data-member-card-id="7"'), '详细卡必须暴露稳定成员 ID')
  assert.ok(!detail.includes('data-card-toggle'), '详细卡不得带展开交互')
  const alerts = detail.match(/<div class="aq-mc-pills-foot">([\s\S]*?)<\/div>/)
  assert.ok(alerts, '应渲染预警胶囊容器')
  assert.ok(
    !/aq-bar-track|aq-bar-fill|aq-mc-tile-track|aq-mc-tile-fill/.test(alerts[1]),
    '胶囊容器内不得混入任何进度条/填充后代'
  )

  const panelSrc = fs.readFileSync(new URL('./panel.ts', import.meta.url), 'utf8')
  assert.ok(panelSrc.includes('export function captureFocusSnapshot'), '必须导出焦点快照捕获助手')
  assert.ok(panelSrc.includes('export function restoreFocusSnapshot'), '必须导出焦点快照恢复助手')
})

test('Orca Worker 并发相同 displayMode RPC 仅落盘一次', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-orca-card-density-concurrent-'))
  try {
    const storageSetCalls: Array<{ key: string; value: unknown }> = []
    const persistedStorage = new Map<string, unknown>()
    const host = mockHost({
      capabilities: ['storage:own', 'settings:own'],
      settings: {
        serverUrl: 'quota.example.com',
        carpoolCode: 'AGYS-ABCD-2345-WXYZ',
        email: 'alice@gmail.com',
        syncIntervalSec: 15,
        paused: false,
        statusBarEnabled: false
      }
    })
    const transport: HttpTransport = async (req: HttpRequestSpec): Promise<HttpResponseData> => {
      const u = new URL(req.url)
      if (u.pathname === '/api/carpool/join') {
        return {
          status: 201,
          body: JSON.stringify({
            carpool: { id: 1, name: '家庭组', strict_account_match: true },
            member: { id: 1, email: 'alice@gmail.com', name: 'Alice', role: 'captain' },
            device_token: 'agys_dev_density_concurrent',
            reclaimed: false
          })
        }
      }
      if (u.pathname === '/api/agent/config') {
        return {
          status: 200,
          body: JSON.stringify({
            carpool_id: 1,
            carpool_name: '家庭组',
            member_name: 'Alice',
            member_email: 'alice@gmail.com',
            member_role: 'captain',
            bound_accounts: ['alice@gmail.com'],
            bound_accounts_raw: 'alice@gmail.com',
            bound_accounts_configured: true,
            strict_account_match: true,
            updated_at: '2026-12-25T00:00:00Z'
          })
        }
      }
      return { status: 200, body: JSON.stringify({ ok: true, usage_inserted: 0 }) }
    }
    const baseActivate = createWorkerActivation({
      transport,
      sourceRoots: [],
      appStoragePath: path.join(dir, 'missing.json'),
      stateFilePath: path.join(dir, 'state.json'),
      autoStartBackground: false
    })
    const w = await mountWorker(
      {
        default: async (orca) =>
          baseActivate({
            ...orca,
            storage: {
              ...orca.storage,
              get: async (key) => (persistedStorage.has(key) ? (persistedStorage.get(key) as never) : undefined),
              set: async (key, value) => {
                storageSetCalls.push({ key, value })
                persistedStorage.set(key, value)
              }
            }
          }),
        deactivate
      },
      { host }
    )
    try {
      const prefsWrites = () => storageSetCalls.filter((c) => c.key === STORAGE_PANEL_PREFS_KEY).length
      await w.request('quota.getState')
      assert.equal(prefsWrites(), 0)
      await Promise.all([
        w.request('quota.setDisplayMode', { displayMode: 'used' }),
        w.request('quota.setDisplayMode', { displayMode: 'used' })
      ])
      assert.equal(prefsWrites(), 1, '并发相同载荷必须合并为一次 storage.set')
    } finally {
      await w.deactivate()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

async function mountDensityWorkerForPrefs(
  dir: string,
  onSet: (key: string, value: unknown) => Promise<void>,
  onGet: (key: string) => unknown
) {
  const host = mockHost({
    capabilities: ['storage:own', 'settings:own'],
    settings: {
      serverUrl: 'quota.example.com',
      carpoolCode: 'AGYS-ABCD-2345-WXYZ',
      email: 'alice@gmail.com',
      syncIntervalSec: 15,
      paused: false,
      statusBarEnabled: false
    }
  })
  const transport: HttpTransport = async (req: HttpRequestSpec): Promise<HttpResponseData> => {
    const u = new URL(req.url)
    if (u.pathname === '/api/carpool/join') {
      return {
        status: 201,
        body: JSON.stringify({
          carpool: { id: 1, name: '家庭组', strict_account_match: true },
          member: { id: 1, email: 'alice@gmail.com', name: 'Alice', role: 'captain' },
          device_token: 'agys_dev_density_prefs',
          reclaimed: false
        })
      }
    }
    if (u.pathname === '/api/agent/config') {
      return {
        status: 200,
        body: JSON.stringify({
          carpool_id: 1,
          carpool_name: '家庭组',
          member_name: 'Alice',
          member_email: 'alice@gmail.com',
          member_role: 'captain',
          bound_accounts: ['alice@gmail.com'],
          bound_accounts_raw: 'alice@gmail.com',
          bound_accounts_configured: true,
          strict_account_match: true,
          updated_at: '2026-12-25T00:00:00Z'
        })
      }
    }
    return { status: 200, body: JSON.stringify({ ok: true, usage_inserted: 0 }) }
  }
  const baseActivate = createWorkerActivation({
    transport,
    sourceRoots: [],
    appStoragePath: path.join(dir, 'missing.json'),
    stateFilePath: path.join(dir, 'state.json'),
    autoStartBackground: false
  })
  return mountWorker(
    {
      default: async (orca) =>
        baseActivate({
          ...orca,
          storage: {
            ...orca.storage,
            get: async (key) => (onGet(key) === undefined ? undefined : (onGet(key) as never)),
            set: onSet
          }
        }),
      deactivate
    },
    { host }
  )
}

test('Orca 焦点快照：配置输入恢复焦点与光标区间', async () => {
  const { captureFocusSnapshot, restoreFocusSnapshot } = await import('./panel.ts')
  const attrs = (values: Record<string, string>): Record<string, string> => values
  const oldInput = {
    attrs: attrs({ 'data-field': 'serverUrl' }),
    disabled: false,
    selectionStart: 3,
    selectionEnd: 7,
    selectionDirection: 'forward' as const,
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null
    }
  }
  const oldRoot = { contains: (el: unknown) => el === oldInput, querySelectorAll: () => [] }
  const snap = captureFocusSnapshot(oldRoot as never, oldInput as never)
  assert.deepEqual(snap, {
    kind: 'field',
    key: 'serverUrl',
    selectionStart: 3,
    selectionEnd: 7,
    selectionDirection: 'forward'
  })
  const newInput = {
    attrs: attrs({ 'data-field': 'serverUrl' }),
    disabled: false,
    focused: false,
    focusOptions: null as unknown,
    selection: null as unknown,
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null
    },
    focus(options?: unknown) {
      this.focused = true
      this.focusOptions = options
    },
    setSelectionRange(start: number, end: number, direction?: string) {
      this.selection = [start, end, direction]
    }
  }
  const newRoot = { querySelectorAll: (sel: string) => (sel === '[data-field]' ? [newInput] : []) }
  restoreFocusSnapshot(newRoot as never, snap)
  assert.equal(newInput.focused, true)
  assert.deepEqual(newInput.focusOptions, { preventScroll: true })
  assert.deepEqual(newInput.selection, [3, 7, 'forward'])
})

test('Orca 焦点快照：配置动作按钮恢复焦点', async () => {
  const { captureFocusSnapshot, restoreFocusSnapshot } = await import('./panel.ts')
  const oldButton = {
    attrs: { 'data-action': 'toggle-config' },
    disabled: false,
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null
    }
  }
  const oldRoot = { contains: (el: unknown) => el === oldButton, querySelectorAll: () => [] }
  const snap = captureFocusSnapshot(oldRoot as never, oldButton as never)
  assert.deepEqual(snap, { kind: 'action', key: 'toggle-config' })
  const newButton = {
    attrs: { 'data-action': 'toggle-config' },
    disabled: false,
    focused: false,
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null
    },
    focus() {
      this.focused = true
    }
  }
  const newRoot = { querySelectorAll: (sel: string) => (sel === '[data-action]' ? [newButton] : []) }
  restoreFocusSnapshot(newRoot as never, snap)
  assert.equal(newButton.focused, true)
})

test('Orca 焦点快照：成员卡仅在 tabindex=0 时恢复焦点', async () => {
  const { captureFocusSnapshot, restoreFocusSnapshot } = await import('./panel.ts')
  const oldCard = {
    attrs: { 'data-member-card-id': '7', tabindex: '0' },
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null
    }
  }
  const oldRoot = { contains: (el: unknown) => el === oldCard, querySelectorAll: () => [] }
  const snap = captureFocusSnapshot(oldRoot as never, oldCard as never)
  assert.deepEqual(snap, { kind: 'member', key: '7' })
  const nonFocusable = {
    attrs: { 'data-member-card-id': '7', tabindex: '-1' },
    focused: false,
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null
    },
    focus() {
      this.focused = true
    }
  }
  restoreFocusSnapshot({ querySelectorAll: () => [nonFocusable] } as never, snap)
  assert.equal(nonFocusable.focused, false)
  const focusable = {
    attrs: { 'data-member-card-id': '7', tabindex: '0' },
    focused: false,
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null
    },
    focus() {
      this.focused = true
    }
  }
  restoreFocusSnapshot({ querySelectorAll: () => [nonFocusable, focusable] } as never, snap)
  assert.equal(focusable.focused, true)
})

test('Orca 焦点快照：配置区 sync-official 使用唯一键，不跳到顶栏同名动作', async () => {
  const { captureFocusSnapshot, restoreFocusSnapshot } = await import('./panel.ts')
  const makeEl = (attrs: Record<string, string>) => ({
    attrs,
    disabled: false,
    focused: false,
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null
    },
    hasAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name)
    },
    focus() {
      this.focused = true
    }
  })
  const oldConfigBtn = makeEl({ 'data-action': 'sync-official', 'data-focus-key': 'config:sync-official' })
  const snap = captureFocusSnapshot(
    { contains: (el: unknown) => el === oldConfigBtn, querySelectorAll: () => [] } as never,
    oldConfigBtn as never
  )
  assert.deepEqual(snap, { kind: 'focus-key', key: 'config:sync-official' })
  const topbarBtn = makeEl({ 'data-action': 'sync-official', 'data-focus-key': 'topbar:sync-official' })
  const newConfigBtn = makeEl({ 'data-action': 'sync-official', 'data-focus-key': 'config:sync-official' })
  restoreFocusSnapshot(
    { querySelectorAll: (sel: string) => (sel === '[data-focus-key]' ? [topbarBtn, newConfigBtn] : []) } as never,
    snap
  )
  assert.equal(newConfigBtn.focused, true, '焦点必须落在配置区按钮')
  assert.equal(topbarBtn.focused, false, '顶栏同 data-action 按钮不得抢焦点')
})

test('Orca 焦点快照：配置表单提交按钮重绘后保持焦点', async () => {
  const { captureFocusSnapshot, restoreFocusSnapshot } = await import('./panel.ts')
  const oldSubmit = {
    attrs: { 'data-focus-key': 'config:submit' },
    disabled: false,
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null
    }
  }
  const snap = captureFocusSnapshot(
    { contains: (el: unknown) => el === oldSubmit, querySelectorAll: () => [] } as never,
    oldSubmit as never
  )
  assert.deepEqual(snap, { kind: 'focus-key', key: 'config:submit' })
  const newSubmit = {
    attrs: { 'data-focus-key': 'config:submit' },
    disabled: false,
    focused: false,
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null
    },
    focus() {
      this.focused = true
    }
  }
  restoreFocusSnapshot(
    { querySelectorAll: (sel: string) => (sel === '[data-focus-key]' ? [newSubmit] : []) } as never,
    snap
  )
  assert.equal(newSubmit.focused, true, '配置提交按钮必须恢复焦点而非落到 BODY')
})

test('Orca 焦点快照：非成员卡控件 tabindex=-1 时同样拒绝恢复', async () => {
  const { captureFocusSnapshot, restoreFocusSnapshot } = await import('./panel.ts')
  const oldBtn = {
    attrs: { 'data-focus-key': 'config:rescan-all', tabindex: '0' },
    disabled: false,
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null
    }
  }
  const snap = captureFocusSnapshot(
    { contains: (el: unknown) => el === oldBtn, querySelectorAll: () => [] } as never,
    oldBtn as never
  )
  assert.deepEqual(snap, { kind: 'focus-key', key: 'config:rescan-all' })
  const negative = {
    attrs: { 'data-focus-key': 'config:rescan-all', tabindex: '-1' },
    disabled: false,
    tabIndex: -1,
    focused: false,
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null
    },
    hasAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name)
    },
    focus() {
      this.focused = true
    }
  }
  restoreFocusSnapshot(
    { querySelectorAll: (sel: string) => (sel === '[data-focus-key]' ? [negative] : []) } as never,
    snap
  )
  assert.equal(negative.focused, false, 'tabindex=-1 的非成员卡控件不得被恢复焦点')
})

test('Orca Worker 旧写盘被拒不得吞掉更新的同值意图（A 拒绝 → C 落 used → D remaining 必须写盘）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-orca-display-mode-gen-'))
  try {
    const persisted = new Map<string, unknown>()
    const attempts: string[] = []
    let releaseFirst: (() => void) | null = null
    let firstHeld = true
    const onSet = async (key: string, value: unknown) => {
      if (key === STORAGE_PANEL_PREFS_KEY) {
        attempts.push(String((value as Record<string, unknown>).displayMode))
        if (firstHeld) {
          firstHeld = false
          await new Promise<void>((resolve) => {
            releaseFirst = resolve
          })
          throw new Error('disk unavailable')
        }
      }
      persisted.set(key, value)
    }
    const w = await mountDensityWorkerForPrefs(dir, onSet, (key) => persisted.get(key))
    try {
      await w.request('quota.getState')
      const pA = w.request('quota.setDisplayMode', { displayMode: 'used' })
      await new Promise((resolve) => setTimeout(resolve, 20))
      const pB = w.request('quota.setDisplayMode', { displayMode: 'remaining' })
      await new Promise((resolve) => setTimeout(resolve, 20))
      const pC = w.request('quota.setDisplayMode', { displayMode: 'used' })
      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.ok(releaseFirst, '首个 used 写入应已被挂起')
      ;(releaseFirst as () => void)()
      await Promise.all([pA, pB, pC])
      const afterC = persisted.get(STORAGE_PANEL_PREFS_KEY) as Record<string, unknown>
      assert.equal(afterC.displayMode, 'used', 'C 应成功落盘 used')
      await w.request('quota.setDisplayMode', { displayMode: 'remaining' })
      const afterD = persisted.get(STORAGE_PANEL_PREFS_KEY) as Record<string, unknown>
      assert.equal(afterD.displayMode, 'remaining', 'D 必须写盘 remaining，不能被 A 的拒绝回退吞掉')
      assert.deepEqual(attempts, ['used', 'used', 'remaining'], '写入序列应为 A 拒绝、C 落盘、D 落盘')
    } finally {
      await w.deactivate()
    }
    const w2 = await mountDensityWorkerForPrefs(dir, async (key, value) => { persisted.set(key, value) }, (key) => persisted.get(key))
    try {
      const restored = (await w2.request('quota.getState')) as WorkerStatusSnapshot
      assert.equal(restored.displayMode, 'remaining', '重启后必须恢复 remaining')
    } finally {
      await w2.deactivate()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Orca Worker remaining→used(挂起)→remaining 最终落盘 remaining 且重启恢复', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-orca-display-mode-queue-'))
  try {
    const persisted = new Map<string, unknown>()
    let releaseUsed: (() => void) | null = null
    let gateArmed = true
    const onSet = async (key: string, value: unknown) => {
      if (key === STORAGE_PANEL_PREFS_KEY && gateArmed) {
        gateArmed = false
        await new Promise<void>((resolve) => {
          releaseUsed = resolve
        })
      }
      persisted.set(key, value)
    }
    const w = await mountDensityWorkerForPrefs(dir, onSet, (key) => persisted.get(key))
    try {
      await w.request('quota.getState')
      const pUsed = w.request('quota.setDisplayMode', { displayMode: 'used' })
      await new Promise((resolve) => setTimeout(resolve, 20))
      const pRem = w.request('quota.setDisplayMode', { displayMode: 'remaining' })
      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.ok(releaseUsed, 'used 写入应已被挂起')
      ;(releaseUsed as () => void)()
      await Promise.all([pUsed, pRem])
      const stored = persisted.get(STORAGE_PANEL_PREFS_KEY) as Record<string, unknown>
      assert.equal(stored.displayMode, 'remaining', '最终磁盘值必须是后到的 remaining')
    } finally {
      await w.deactivate()
    }
    const w2 = await mountDensityWorkerForPrefs(dir, async (key, value) => { persisted.set(key, value) }, (key) => persisted.get(key))
    try {
      const restored = (await w2.request('quota.getState')) as WorkerStatusSnapshot
      assert.equal(restored.displayMode, 'remaining', '重启后必须恢复 remaining')
    } finally {
      await w2.deactivate()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Orca Worker 偏好写入失败后相同值可重试并落盘', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-orca-display-mode-retry-'))
  try {
    const persisted = new Map<string, unknown>()
    const attempts: string[] = []
    let failOnce = true
    const onSet = async (key: string, value: unknown) => {
      if (key === STORAGE_PANEL_PREFS_KEY) {
        attempts.push(String((value as Record<string, unknown>).displayMode))
        if (failOnce) {
          failOnce = false
          throw new Error('disk unavailable')
        }
      }
      persisted.set(key, value)
    }
    const w = await mountDensityWorkerForPrefs(dir, onSet, (key) => persisted.get(key))
    try {
      await w.request('quota.getState')
      await w.request('quota.setDisplayMode', { displayMode: 'used' })
      assert.deepEqual(attempts, ['used'])
      assert.equal(persisted.has(STORAGE_PANEL_PREFS_KEY), false, '失败写入不得留下偏好')
      await w.request('quota.setDisplayMode', { displayMode: 'used' })
      assert.deepEqual(attempts, ['used', 'used'], '相同值必须允许重试')
      const stored = persisted.get(STORAGE_PANEL_PREFS_KEY) as Record<string, unknown>
      assert.equal(stored.displayMode, 'used')
    } finally {
      await w.deactivate()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('官方重置锚点 DTO 转发与 formatPoolFootLine 文案', async () => {
  const { normalizeDashboardDTO } = await import('./api-client.ts')
  const fixture = {
    window: '7d',
    pool_filter: 'gemini',
    pools: [
      {
        pool: 'gemini',
        window_key: '7d',
        spent_usd: 10,
        effective_cap_usd: 100,
        reference_cap_usd: 100,
        cap_source: 'reference',
        used_pct: 10,
        remaining_pct: 90,
        has_official_snapshot: true,
        official_remaining_pct: 90,
        official_observed_at: '2026-12-29T08:15:00Z',
        official_source: 'cli',
        reset_time: '2026-12-31T10:38:00Z',
        effective_cycle_start: '2026-12-29T08:15:00Z',
        cycle_start_is_override: false,
        cycle_reset_at: '2026-12-29T08:15:00Z',
        cycle_reset_reason: 'official_refill'
      }
    ],
    members: []
  }
  const norm = normalizeDashboardDTO(fixture, '7d', 'gemini') as Record<string, any>
  const pool = norm.team.pools.gemini
  assert.equal(pool.cycle_reset_at, '2026-12-29T08:15:00Z')
  assert.equal(pool.cycle_reset_reason, 'official_refill')
  assert.equal(pool.effective_cycle_start, '2026-12-29T08:15:00Z')
  assert.equal(pool.cycle_start_is_override, false)

  const refillLine = formatPoolFootLine(
    {
      pool: 'gemini',
      label: 'Gemini 池',
      cost_usd: 10,
      cap_usd: 100,
      usage_pct_of_cap: 10,
      event_count: 1,
      cap_5h_usd: 600,
      cap_7d_usd: 2400,
      official_available: true,
      official_remaining_pct: 90,
      official_used_pct: 10,
      cycle_reset_at: '2026-12-29T08:15:00Z',
      cycle_reset_reason: 'official_refill'
    },
    true,
    10,
    10,
    100
  )
  assert.ok(refillLine.includes('已于'))
  assert.ok(refillLine.includes('跟随重置'))

  const manualLine = formatPoolFootLine(
    {
      pool: 'gemini',
      label: 'Gemini 池',
      cost_usd: 10,
      cap_usd: 100,
      usage_pct_of_cap: 10,
      event_count: 1,
      cap_5h_usd: 600,
      cap_7d_usd: 2400,
      official_available: true,
      official_remaining_pct: 90,
      official_used_pct: 10,
      cycle_reset_at: '2026-12-29T08:30:00Z',
      cycle_reset_reason: 'manual_reset'
    },
    true,
    10,
    10,
    100
  )
  assert.ok(manualLine.includes('已于'))
  assert.ok(manualLine.includes('手动归零'))
})

test('formatPoolCycleResetTag 与 all 视图 Claude 副条展示周期归零说明', async () => {
  const { renderSharedPoolHero } = await import('./panel.ts')
  const nowMs = Date.parse('2026-12-27T12:00:00Z')
  const gemPool = {
    pool: 'gemini',
    label: 'Gemini 池',
    cost_usd: 100,
    cap_usd: 2400,
    usage_pct_of_cap: 4.17,
    event_count: 10,
    cap_5h_usd: 600,
    cap_7d_usd: 2400,
    official_available: true,
    official_remaining_pct: 70,
    official_used_pct: 30,
    official_reset_at: '2026-12-31T03:00:00Z'
  }
  const claudeBase = {
    pool: 'claude_gpt',
    label: 'Claude & GPT 池',
    cost_usd: 20,
    cap_usd: 50,
    usage_pct_of_cap: 40,
    event_count: 5,
    cap_5h_usd: 25,
    cap_7d_usd: 50,
    official_available: true,
    official_remaining_pct: 60,
    official_used_pct: 40,
    official_reset_at: '2027-01-02T00:00:00Z'
  }

  assert.equal(formatPoolCycleResetTag(undefined), '')
  assert.equal(formatPoolCycleResetTag(claudeBase), '')
  assert.equal(
    formatPoolCycleResetTag({ ...claudeBase, cycle_reset_at: '2026-12-29T08:15:00Z', cycle_reset_reason: 'official_refill' }),
    `已于 ${formatResetShort('2026-12-29T08:15:00Z')} 跟随重置`
  )
  assert.equal(
    formatPoolCycleResetTag({ ...claudeBase, cycle_reset_at: '2026-12-29T08:20:00Z', cycle_reset_reason: 'official_rollover' }),
    `已于 ${formatResetShort('2026-12-29T08:20:00Z')} 自然重置`
  )
  assert.equal(
    formatPoolCycleResetTag({ ...claudeBase, cycle_reset_at: '2026-12-29T08:30:00Z', cycle_reset_reason: 'manual_reset' }),
    `已于 ${formatResetShort('2026-12-29T08:30:00Z')} 手动归零`
  )
  assert.equal(
    formatPoolCycleResetTag({ ...claudeBase, cycle_start_is_override: true, effective_cycle_start: '2026-12-29T09:00:00Z' }),
    `自 ${formatResetShort('2026-12-29T09:00:00Z')} 起算`
  )

  const refillTag = `已于 ${formatResetShort('2026-12-29T08:15:00Z')} 跟随重置`
  const refillHtml = renderSharedPoolHero(
    'all',
    gemPool,
    { ...claudeBase, cycle_reset_at: '2026-12-29T08:15:00Z', cycle_reset_reason: 'official_refill' },
    4,
    'remaining',
    nowMs
  )
  assert.ok(refillHtml.includes('aq-subpool-row'))
  assert.ok(refillHtml.includes(`title="${refillTag}"`))
  assert.ok(refillHtml.includes(`>${refillTag}</span>`))
  assert.ok(!refillHtml.includes('undefined'))

  const manualTag = `已于 ${formatResetShort('2026-12-29T08:30:00Z')} 手动归零`
  const manualHtml = renderSharedPoolHero(
    'all',
    gemPool,
    { ...claudeBase, cycle_reset_at: '2026-12-29T08:30:00Z', cycle_reset_reason: 'manual_reset' },
    4,
    'remaining',
    nowMs
  )
  assert.ok(manualHtml.includes(`title="${manualTag}"`))
  assert.ok(manualHtml.includes(`>${manualTag}</span>`))

  const geminiOnlyHtml = renderSharedPoolHero(
    'gemini',
    gemPool,
    { ...claudeBase, cycle_reset_at: '2026-12-29T08:15:00Z', cycle_reset_reason: 'official_refill' },
    4,
    'remaining',
    nowMs
  )
  assert.ok(!geminiOnlyHtml.includes('aq-subpool-row'))
  assert.ok(!geminiOnlyHtml.includes(refillTag))
})

test('30d 视图切换为纯账单统计模式（不触发告警、无上传按钮、无红黄超限态）', async () => {
  const { renderSharedPoolHero, renderSelfFocusStrip, renderMemberCard } = await import('./panel.ts')
  const g30 = {
    pool: 'gemini',
    window: '30d',
    window_key: '30d',
    cap_usd: 9600,
    reference_cap_usd: 9600,
    effective_cap_usd: 9600,
    cost_usd: 1200,
    spent_usd: 1200,
    official_available: false,
    cap_source: 'reference',
    used_pct: 12.5,
    remaining_pct: 87.5,
  } as any
  const c30 = {
    pool: 'claude_gpt',
    window: '30d',
    window_key: '30d',
    cap_usd: 200,
    reference_cap_usd: 200,
    effective_cap_usd: 200,
    cost_usd: 300,
    spent_usd: 300,
    official_available: false,
    cap_source: 'reference',
    used_pct: 150,
    remaining_pct: 0,
  } as any
  const hero = renderSharedPoolHero('all', g30, c30, 4, 'remaining', Date.now())
  assert.ok(hero.includes('账单统计'))
  assert.ok(hero.includes('30d 累计消费'))
  assert.ok(hero.includes('纯消费台账 · 不触发 Bot 告警'))
  assert.ok(!hero.includes('上传官方余量'))

  assert.equal(formatSelfFocusTitle('30d'), '我的 30d 账单')

  const member30 = {
    id: 1,
    name: 'Alice',
    is_self: true,
    cost_usd: 1500,
    share_pct: 25,
    team_share_pct: 50,
    quota_status: 'critical',
    event_count: 10,
    pool_quotas: {
      gemini: { pool: 'gemini', window_key: '30d', cap_usd: 740, reference_cap_usd: 740, spent_usd: 1200, used_pct: 162, status: 'critical' },
      claude_gpt: { pool: 'claude_gpt', window_key: '30d', cap_usd: 50, reference_cap_usd: 50, spent_usd: 300, used_pct: 600, status: 'critical' },
    },
    rule_statuses: [],
  } as any
  const focus = renderSelfFocusStrip('30d', 'all', [member30], 'alice@example.com', 'remaining')
  assert.ok(focus.includes('我的 30d 账单'))
  assert.ok(focus.includes('G 累计'))
  assert.ok(focus.includes('C 累计'))
  assert.ok(focus.includes('纯账单记录'))

  const card = renderMemberCard(member30, 'used', 'all', '30d')
  assert.ok(card.includes('G 累计'))
  assert.ok(card.includes('C 累计'))
  assert.ok(card.includes('占全队'))
  assert.ok(!card.includes('card-over'))
  assert.ok(!card.includes('card-warn'))
})

test('today 视图切换为纯自然日账单模式（忽略默认配额告警、保留自定义自然日规则告警）', async () => {
  const { renderSharedPoolHero, renderSelfFocusStrip, renderMemberCard } = await import('./panel.ts')
  const gToday = {
    pool: 'gemini',
    window: 'today',
    window_key: 'today',
    cap_usd: 342.86,
    reference_cap_usd: 342.86,
    effective_cap_usd: 342.86,
    cost_usd: 148.08,
    spent_usd: 148.08,
    official_available: false,
    cap_source: 'reference',
    used_pct: 43.2,
    remaining_pct: 56.8,
  } as any
  const cToday = {
    pool: 'claude_gpt',
    window: 'today',
    window_key: 'today',
    cap_usd: 7.14,
    reference_cap_usd: 7.14,
    effective_cap_usd: 7.14,
    cost_usd: 12.0,
    spent_usd: 12.0,
    official_available: false,
    cap_source: 'reference',
    used_pct: 168.1,
    remaining_pct: 0,
  } as any
  const hero = renderSharedPoolHero('all', gToday, cToday, 4, 'remaining', Date.now())
  assert.ok(hero.includes('账单统计'))
  assert.ok(hero.includes('今日累计消费'))
  assert.ok(hero.includes('自然日账单 · 不随周重置清零'))
  assert.ok(hero.includes('参考日均'))
  assert.ok(hero.includes('今日 累计'))
  assert.ok(!hero.includes('上传官方余量'))

  assert.equal(formatSelfFocusTitle('today'), '我的今日账单')

  const memberToday = {
    id: 1,
    name: 'Alice',
    is_self: true,
    cost_usd: 160.08,
    share_pct: 25,
    team_share_pct: 50,
    quota_status: 'critical',
    event_count: 10,
    pool_quotas: {
      gemini: { pool: 'gemini', window_key: 'today', cap_usd: 85.71, reference_cap_usd: 85.71, spent_usd: 148.08, used_pct: 172.8, status: 'critical' },
      claude_gpt: { pool: 'claude_gpt', window_key: 'today', cap_usd: 7.14, reference_cap_usd: 7.14, spent_usd: 12.0, used_pct: 168.1, status: 'critical' },
    },
    rule_statuses: [],
  } as any
  const focus = renderSelfFocusStrip('today', 'all', [memberToday], 'alice@example.com', 'remaining')
  assert.ok(focus.includes('我的今日账单'))
  assert.ok(focus.includes('自然日账单'))
  assert.ok(focus.includes('G 累计'))
  assert.ok(focus.includes('C 累计'))

  const cardNeutral = renderMemberCard(memberToday, 'used', 'all', 'today')
  assert.ok(cardNeutral.includes('G 累计'))
  assert.ok(cardNeutral.includes('C 累计'))
  assert.ok(cardNeutral.includes('今日 累计'))
  assert.ok(cardNeutral.includes('占全队'))
  assert.ok(!cardNeutral.includes('card-over'))
  assert.ok(!cardNeutral.includes('card-warn'))

  const cardCustomRule = renderMemberCard(
    {
      ...memberToday,
      rule_statuses: [
        { name: 'Claude/GPT 自然日限', pool: 'claude_gpt', window_type: 'calendar_day', status: 'critical', used_pct: 120, limit_pct: 35, spent_usd: 12, base_usd: 10 },
      ],
    },
    'used',
    'all',
    'today'
  )
  assert.ok(cardCustomRule.includes('card-over'), 'custom calendar_day rule critical must still highlight member card')
})

test('combineCapSources、quota_source 映射与 mixed 状态展示对齐', async () => {
  const { combineCapSources, normalizeDashboardDTO } = await import('./api-client.ts')
  const { describeCapSource, resolveCapTag } = await import('./panel-state.ts')

  assert.equal(combineCapSources([]), 'reference')
  assert.equal(combineCapSources(['calibrated', 'calibrated']), 'calibrated')
  assert.equal(combineCapSources(['calibrated', 'reference']), 'mixed')
  assert.equal(combineCapSources(['estimated', 'reference']), 'mixed')

  assert.equal(resolveCapTag('mixed'), '混合')
  assert.ok(describeCapSource('mixed').includes('校准状态不同'))

  const memberMixed = resolveMemberEffectiveQuota({
    ...makeDualMember(),
    effective_cap_usd: 380,
    effective_cap_source: 'mixed'
  })
  assert.equal(memberMixed.capTag, '混合')
  assert.equal(memberMixed.isCalibrated, false)
  assert.equal(memberMixed.isEstimated, false)
  assert.equal(memberMixed.hasDynamicCap, true)

  const fixture = {
    window: '7d',
    pool_filter: 'all',
    pools: [
      {
        pool: 'gemini',
        window_key: '7d',
        reference_cap_usd: 200,
        effective_cap_usd: 300,
        cap_source: 'calibrated',
        cap_confidence: 'live',
        spent_usd: 30,
        used_pct: 10,
        remaining_pct: 90,
        has_official_snapshot: true,
        official_source: 'manual'
      },
      {
        pool: 'claude_gpt',
        window_key: '7d',
        reference_cap_usd: 50,
        effective_cap_usd: 80,
        cap_source: 'calibrated',
        cap_confidence: 'live',
        spent_usd: 8,
        used_pct: 10,
        remaining_pct: 90,
        has_official_snapshot: true,
        official_source: 'cli'
      }
    ],
    members: [
      {
        member: { id: 1, name: 'Alice', email: 'a@example.com', enabled: true, share_weight: 1 },
        quotas: [
          { pool: 'gemini', window_key: '7d', quota_pct: 100, cap_usd: 300, spent_usd: 30, used_pct: 10, status: 'ok' },
          { pool: 'claude_gpt', window_key: '7d', quota_pct: 100, cap_usd: 80, spent_usd: 8, used_pct: 10, status: 'ok' }
        ]
      }
    ]
  }

  const normSame = normalizeDashboardDTO(fixture, '7d', 'all') as Record<string, any>
  assert.equal(normSame.team.effective_cap_source, 'calibrated')
  assert.equal(normSame.team.effective_cap_confidence, 'live')
  assert.equal(normSame.pool_quotas.gemini.quota_source, 'manual_official')
  assert.equal(normSame.pool_quotas.gemini.source, 'manual')
  assert.equal(normSame.team.pools.gemini.quota_source, 'manual_official')
  assert.equal(normSame.pool_quotas.claude_gpt.quota_source, 'official_agy_usage')
  assert.equal(normSame.team.pools.claude_gpt.quota_source, 'official_agy_usage')

  const normDiff = normalizeDashboardDTO(
    {
      ...fixture,
      pools: [
        { ...fixture.pools[0], has_official_snapshot: false, official_source: '' },
        { ...fixture.pools[1], cap_source: 'reference', cap_confidence: 'reference' }
      ]
    },
    '7d',
    'all'
  ) as Record<string, any>
  assert.equal(normDiff.team.effective_cap_source, 'mixed')
  assert.equal(normDiff.team.effective_cap_confidence, 'mixed')
  assert.equal(normDiff.pool_quotas.gemini.quota_source, 'static_reference')
  assert.equal(normDiff.team.pools.gemini.quota_source, 'static_reference')
})

test('hasCapMismatch 边界与置信度过滤矩阵严格防误报', async () => {
  const { hasCapMismatch } = await import('./panel-state.ts')

  // live / blended 触发边界：> 2.5 或 < 0.4
  for (const conf of ['live', 'blended']) {
    assert.equal(hasCapMismatch({ cap_confidence: conf, reference_cap_usd: 100, effective_cap_usd: 260 }), true, `${conf} 2.6x`)
    assert.equal(hasCapMismatch({ cap_confidence: conf, reference_cap_usd: 100, effective_cap_usd: 250 }), false, `${conf} 2.5x`)
    assert.equal(hasCapMismatch({ cap_confidence: conf, reference_cap_usd: 100, effective_cap_usd: 150 }), false, `${conf} 1.5x`)
    assert.equal(hasCapMismatch({ cap_confidence: conf, reference_cap_usd: 100, effective_cap_usd: 40 }), false, `${conf} 0.4x`)
    assert.equal(hasCapMismatch({ cap_confidence: conf, reference_cap_usd: 100, effective_cap_usd: 39 }), true, `${conf} 0.39x`)
  }

  // 非 live/blended 置信度一律排除
  for (const conf of ['early', 'historical', 'reference', 'mixed', '']) {
    assert.equal(hasCapMismatch({ cap_confidence: conf, reference_cap_usd: 100, effective_cap_usd: 500 }), false, `${conf} 5x excluded`)
    assert.equal(hasCapMismatch({ cap_confidence: conf, reference_cap_usd: 100, effective_cap_usd: 10 }), false, `${conf} 0.1x excluded`)
  }

  // 0 / 负数 / NaN / undefined 排除
  assert.equal(hasCapMismatch({ cap_confidence: 'live', reference_cap_usd: 0, effective_cap_usd: 500 }), false)
  assert.equal(hasCapMismatch({ cap_confidence: 'live', reference_cap_usd: 100, effective_cap_usd: 0 }), false)
  assert.equal(hasCapMismatch({ cap_confidence: 'live', reference_cap_usd: NaN, effective_cap_usd: 500 }), false)
  assert.equal(hasCapMismatch({ cap_confidence: 'live', reference_cap_usd: 100, effective_cap_usd: NaN }), false)
  assert.equal(hasCapMismatch(undefined), false)
})

test('formatPoolMetaSummary 输出紧凑双行摘要、置信度与来源映射并支持 omitReset 防重复', async () => {
  const { formatCapConfidenceLabel, formatOfficialSourceLabel, formatPoolMetaSummary } = await import('./panel-state.ts')
  assert.equal(formatCapConfidenceLabel('live'), '实时')
  assert.equal(formatCapConfidenceLabel('blended'), '融合')
  assert.equal(formatCapConfidenceLabel('early'), '早期样本')
  assert.equal(formatCapConfidenceLabel('historical'), '沿用基线')
  assert.equal(formatCapConfidenceLabel('reference'), '参考')
  assert.equal(formatOfficialSourceLabel('cli'), 'CLI')
  assert.equal(formatOfficialSourceLabel('manual'), '手填')
  assert.equal(formatOfficialSourceLabel('tg'), 'TG')

  const nowMs = Date.parse('2026-12-27T12:00:00Z')
  const full = formatPoolMetaSummary(
    {
      pool: 'gemini',
      label: 'Gemini 池',
      spent_usd: 120,
      cost_usd: 120,
      cap_usd: 200,
      reference_cap_usd: 200,
      effective_cap_usd: 600,
      cap_source: 'calibrated',
      cap_confidence: 'live',
      usage_pct_of_cap: 20,
      event_count: 10,
      cap_5h_usd: 100,
      cap_7d_usd: 200,
      official_available: true,
      official_reset_at: '2026-12-31T03:00:00Z',
      official_source: 'tg',
      effective_cycle_start: '2026-12-25T02:00:00Z',
      cycle_start_is_override: true
    },
    nowMs
  )
  assert.ok(full.line1.includes('已报 $120.00'))
  assert.ok(full.line1.includes('参 $200'))
  assert.ok(full.line1.includes('实测≈$600(实时)'))
  assert.ok(full.line2.includes('起算'))
  assert.ok(full.line2.includes('重置 '))
  assert.ok(full.line2.includes('TG'))
  assert.equal(full.mismatch, true)
  assert.equal(full.mismatchLabel, '参考偏差')
  assert.ok(full.full.includes('参考 $200.00'))
  assert.ok(full.full.includes('实测 ≈ $600.00（实时）'))

  // omitReset 防止主池顶部与底部重复时间戳
  const noDup = formatPoolMetaSummary(
    {
      pool: 'gemini',
      label: 'Gemini 池',
      spent_usd: 120,
      cost_usd: 120,
      cap_usd: 200,
      reference_cap_usd: 200,
      effective_cap_usd: 250,
      cap_source: 'calibrated',
      cap_confidence: 'blended',
      usage_pct_of_cap: 48,
      event_count: 10,
      cap_5h_usd: 100,
      cap_7d_usd: 200,
      official_available: true,
      official_reset_at: '2026-12-31T03:00:00Z',
      official_source: 'manual'
    },
    nowMs,
    { omitReset: true }
  )
  assert.ok(!noDup.line2.includes('重置'))
  assert.ok(noDup.line2.includes('手填'))
  assert.ok(noDup.full.includes('重置 '))
  assert.equal(noDup.mismatch, false)

  // 缺失可选字段时优雅省略
  const sparse = formatPoolMetaSummary(
    {
      pool: 'claude_gpt',
      label: 'Claude',
      cost_usd: 0,
      cap_usd: 0,
      usage_pct_of_cap: 0,
      event_count: 0,
      cap_5h_usd: 0,
      cap_7d_usd: 0
    },
    nowMs
  )
  assert.equal(sparse.line1, '已报 $0.00')
  assert.equal(sparse.line2, '')
  assert.equal(sparse.mismatch, false)
})

test('renderMemberCard 在 all 模式保留独立 G/C 条并渲染参考行、已停用、校+$X 与 TG 徽章', async () => {
  const { renderMemberCard, renderSharedPoolHero } = await import('./panel.ts')

  const base = makeDualMember()
  base.pool_quotas!.gemini.reference_cap_usd = 600
  base.pool_quotas!.claude_gpt.reference_cap_usd = 12.5
  base.enabled = true
  base.tg_bound = true
  base.manual_adjustment_usd = 20

  const html7d = renderMemberCard(base, 'remaining', 'all', '7d')
  assert.ok(html7d.includes('>G 实测<') && html7d.includes('>C 参考<'), '独立 G/C 条必须保留')
  assert.ok(html7d.includes('aq-mc-cap-line'), '应渲染均摊对照行')
  assert.ok(html7d.includes('G实测≈$897') && html7d.includes('(参$600)') && html7d.includes('C参$12.5'), `expected compact cap line in: ${html7d}`)
  assert.ok(html7d.includes('aq-tag-calib') && html7d.includes('校+$20'), '应渲染紧凑校准徽章')
  assert.ok(html7d.includes('校准 +$20.00'), 'title 应包含完整校准金额')
  assert.ok(html7d.includes('aq-tag-tg') && html7d.includes('>TG<'), '应渲染 TG 徽章')
  assert.ok(html7d.includes('已绑定 Telegram 个人通知'))
  assert.ok(!html7d.includes('is-disabled'))

  // 负校准与单池 cap/ref=0 省略
  const negAndZeroRef: MemberCard = {
    ...base,
    manual_adjustment_usd: -20,
    pool_quotas: {
      gemini: { ...base.pool_quotas!.gemini, reference_cap_usd: 600 },
      claude_gpt: { ...base.pool_quotas!.claude_gpt, cap_usd: 0, reference_cap_usd: 0 }
    }
  }
  const htmlNeg = renderMemberCard(negAndZeroRef, 'remaining', 'all', '7d')
  assert.ok(htmlNeg.includes('校-$20'))
  assert.ok(htmlNeg.includes('G实测≈$897') && htmlNeg.includes('(参$600)') && !htmlNeg.includes('C参') && !htmlNeg.includes('C参$0'))

  // 单池模式：实测显示对照，纯参考自动去重
  const htmlGemini = renderMemberCard(base, 'remaining', 'gemini', '7d')
  assert.ok(htmlGemini.includes('实测均摊≈$897') && htmlGemini.includes('参$600'), `expected single gemini cap line in: ${htmlGemini}`)
  const htmlClaude = renderMemberCard(base, 'remaining', 'claude_gpt', '7d')
  assert.ok(htmlClaude.includes('参考均摊 $12.5') && !htmlClaude.includes('· 参'), `expected deduped single claude cap line in: ${htmlClaude}`)

  // 30d / today 账单窗口不渲染均摊对照行
  const html30d = renderMemberCard(base, 'remaining', 'all', '30d')
  assert.ok(!html30d.includes('aq-mc-cap-line'))
  const htmlToday = renderMemberCard(base, 'remaining', 'all', 'today')
  assert.ok(!htmlToday.includes('aq-mc-cap-line'))

  // 已停用成员渲染已停用徽章与 is-disabled 且不渲染均摊对照行
  const disabledCard = renderMemberCard({ ...base, enabled: false }, 'remaining', 'all', '7d')
  assert.ok(disabledCard.includes('is-disabled'))
  assert.ok(disabledCard.includes('>已停用<'))
  assert.ok(!disabledCard.includes('aq-mc-cap-line'))

  // Hero 在偏差 >2.5x 时显示低噪琥珀色 参考偏差 徽章与双行元信息条
  const heroMismatch = renderSharedPoolHero(
    'gemini',
    {
      pool: 'gemini',
      label: 'Gemini 池',
      cost_usd: 100,
      spent_usd: 100,
      cap_usd: 100,
      reference_cap_usd: 100,
      effective_cap_usd: 300,
      cap_source: 'calibrated',
      cap_confidence: 'live',
      usage_pct_of_cap: 33.3,
      event_count: 10,
      cap_5h_usd: 50,
      cap_7d_usd: 100,
      official_available: true,
      official_remaining_pct: 66.7,
      official_used_pct: 33.3,
      official_reset_at: '2026-12-31T03:00:00Z',
      official_source: 'cli'
    },
    undefined,
    4,
    'remaining',
    Date.parse('2026-12-27T12:00:00Z')
  )
  assert.ok(heroMismatch.includes('aq-hero-meta-strip'))
  assert.ok(heroMismatch.includes('aq-mismatch-pill') && heroMismatch.includes('参考偏差'))
  assert.ok(heroMismatch.includes('偏差超过 2.5 倍'))
})

test('Orca 方案 A1 统一双行池元信息、上次重置与 Claude 副条实时倒计时', async () => {
  const { renderSharedPoolHero } = await import('./panel.ts')
  const nowMs = Date.parse('2027-01-02T11:00:00Z')
  const hero = renderSharedPoolHero(
    'all',
    {
      pool: 'gemini',
      label: 'Gemini 池',
      cost_usd: 251.2,
      spent_usd: 251.2,
      cap_usd: 2400,
      reference_cap_usd: 2400,
      effective_cap_usd: 1957.86,
      implied_pool_usd: 1957.86,
      cap_source: 'calibrated',
      cap_confidence: 'blended',
      usage_pct_of_cap: 12,
      event_count: 42,
      cap_5h_usd: 600,
      cap_7d_usd: 2400,
      official_available: true,
      official_remaining_pct: 88,
      official_used_pct: 12,
      official_reset_at: '2027-01-07T02:38:00Z',
      official_source: 'cli',
      cycle_reset_at: '2027-01-01T23:57:00Z',
      cycle_reset_reason: 'official_refill'
    },
    {
      pool: 'claude_gpt',
      label: 'Claude 池',
      cost_usd: 10,
      cap_usd: 50,
      usage_pct_of_cap: 20,
      event_count: 5,
      cap_5h_usd: 25,
      cap_7d_usd: 50,
      official_available: true,
      official_remaining_pct: 80,
      official_used_pct: 20,
      official_reset_at: '2027-01-03T12:00:00Z'
    },
    4,
    'remaining',
    nowMs
  )
  assert.ok(!hero.includes('aq-hero-foot-text'), '配额模式不应再渲染重复的 aq-hero-foot 行')
  assert.ok(hero.includes('$251.20') && hero.includes('$1,958') && hero.includes('参 $2,400'))
  assert.ok(hero.includes('上次重置') && hero.includes('（跟随重置）'))
  assert.ok(hero.includes('下次 '))
  assert.ok(hero.includes('aq-subpool-cd') && hero.includes('data-reset-iso="2027-01-03T12:00:00Z"'))

  const idle = renderSharedPoolHero(
    'gemini',
    {
      pool: 'gemini',
      label: 'Gemini 池',
      cost_usd: 0,
      cap_usd: 50,
      reference_cap_usd: 50,
      effective_cap_usd: 50,
      cap_source: 'reference',
      usage_pct_of_cap: 0,
      event_count: 0,
      cap_5h_usd: 25,
      cap_7d_usd: 50,
      official_available: false
    },
    undefined,
    4,
    'remaining',
    nowMs
  )
  assert.ok(!idle.includes('aq-pool-meta-line is-sub'), '无重置与来源时不得渲染空白第二行')
  assert.ok(idle.includes('>参考<'))
})

test('Orca 成员卡片进度条使用 subgrid 自适应右列与防遮挡兜底', () => {
  const supportsIdx = PANEL_CSS.indexOf('@supports (grid-template-columns: subgrid)')
  assert.ok(supportsIdx > 0, 'PANEL_CSS 应包含 @supports (grid-template-columns: subgrid)')
  const beforeSupports = PANEL_CSS.slice(0, supportsIdx)
  const fallbackContainerIdx = beforeSupports.lastIndexOf('@container (max-width: 319px)')
  assert.ok(fallbackContainerIdx >= 0 && supportsIdx > fallbackContainerIdx, 'PANEL_CSS @supports subgrid 必须位于窄容器兜底 @container (max-width: 319px) 之后')
  const fallbackContainerBlock = beforeSupports.slice(fallbackContainerIdx)
  assert.match(fallbackContainerBlock, /\.aq-mc-hrow\s*\{[^}]*grid-template-columns:\s*42px\s+minmax\(0,\s*1fr\)\s+56px;[^}]*gap:\s*6px;/s)
  assert.match(fallbackContainerBlock, /\.aq-mc-hrow-cap\s*\{[^}]*display:\s*none;/s)
  const supportsBlock = PANEL_CSS.slice(supportsIdx)
  assert.match(supportsBlock, /\.aq-mc-rows\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*46px\s+minmax\(0,\s*1fr\)\s+max-content;/s)
  assert.match(supportsBlock, /\.aq-mc-hrow\s*\{[^}]*grid-column:\s*1\s*\/\s*-1;[^}]*grid-template-columns:\s*subgrid;[^}]*column-gap:\s*inherit;/s)
  assert.match(supportsBlock, /@container\s*\(max-width:\s*319px\)\s*\{\s*\.aq-mc-rows\s*\{[^}]*grid-template-columns:\s*42px\s+minmax\(0,\s*1fr\)\s+max-content;[^}]*column-gap:\s*6px;/s)
  assert.match(PANEL_CSS, /\.aq-mc-hrow\s*\{[^}]*grid-template-columns:\s*46px\s+minmax\(0,\s*1fr\)\s+126px;/s)
  assert.doesNotMatch(PANEL_CSS, /\.aq-mc-hrow\s*\{[^}]*104px;/s)
  assert.match(PANEL_CSS, /\.aq-mc-hrow-val\s*\{[^}]*position:\s*relative;[^}]*z-index:\s*1;/s)
  assert.match(PANEL_CSS, /\.aq-bar-track\s*\{[^}]*min-width:\s*0;/s)
})

test('Orca 我的设备卡片渲染、上限提示及 URL 变更清空授权码与丢弃过期响应', async () => {
  const {
    renderMemberDevicesCard,
    applySnapshot,
    handleLoadMemberDevices,
    handleCreateMemberEnrollGrant,
    getDevicesPanelDebugState
  } = await import('./panel.ts')

  const disabledHtml = renderMemberDevicesCard(
    {
      ok: true,
      allow_member_self_enroll: false,
      max_member_devices: 2,
      device_count: 2,
      current_token_id: 1,
      devices: [
        { id: 1, member_id: 1, carpool_id: 1, token_prefix: 'agys_1', client_type: 'orca', label: '', device_id: 'd1', account_match: 'matched', last_usage_at: '', agent_os: 'darwin/arm64', agent_version: '0.1.36', created_at: '', last_used_at: '', is_current: true },
        { id: 2, member_id: 1, carpool_id: 1, token_prefix: 'agys_2', client_type: 'magpie', label: '', device_id: 'd2', account_match: 'unknown', last_usage_at: '', agent_os: 'windows/amd64', agent_version: '0.1.36', created_at: '', last_used_at: '', is_current: false }
      ]
    },
    {
      ok: true,
      enroll_token: 'agys_enr_panel_1234',
      expires_at: '2027-01-02T11:00:00Z',
      ttl_seconds: 900,
      device_count: 2,
      max_member_devices: 2,
      at_device_limit: true
    },
    false
  )
  assert.ok(disabledHtml.includes('2 / 2 台'))
  assert.ok(disabledHtml.includes('站长已关闭成员自助签发授权码'))
  assert.ok(disabledHtml.includes('agys_enr_panel_1234'))
  assert.ok(disabledHtml.includes('已达单成员设备上限'))
  assert.ok(disabledHtml.includes('当前设备'))
  assert.ok(disabledHtml.includes('data-action="dev-revoke" data-token-id="2"'))
  assert.ok(!disabledHtml.includes('data-token-id="1"'))

  const makeSnap = (serverUrl: string): WorkerStatusSnapshot => ({
    settings: { ...DEFAULT_SETTINGS, serverUrl },
    connection: {
      status: 'connected',
      error: '',
      serverUrl,
      carpoolName: 'TestPool',
      memberName: 'Alice',
      memberEmail: 'alice@gmail.com',
      memberRole: 'member',
      tokenPrefix: 'agys_1',
      strictAccountMatch: true,
      paused: false,
      lastScanAt: '',
      lastSyncAt: '',
      lastDashboardAt: ''
    },
    detectedAccount: { masked: 'a***@gmail.com', source: 'cli', matchStatus: 'matched' },
    stats: { filesDiscovered: 0, pendingUsage: 0, syncedUsageTotal: 0, filteredCount: 0 },
    dashboard: null,
    dashboardWindow: '7d',
    dashboardPool: 'all',
    displayMode: 'remaining',
    cardDensity: 'detail',
    dashboardError: ''
  })

  let resolveStaleGrant: ((v: unknown) => void) | null = null
  const origWindow = (globalThis as { window?: unknown }).window
  ;(globalThis as { window?: unknown }).window = {
    orca: {
      plugin: {
        request: async (method: string) => {
          if (method === 'quota.listMemberDevices') {
            return { ok: true, allow_member_self_enroll: true, max_member_devices: 0, device_count: 1, current_token_id: 1, devices: [] }
          }
          if (method === 'quota.createMemberEnrollGrant') {
            return new Promise((resolve) => {
              resolveStaleGrant = resolve
            })
          }
          return {}
        }
      }
    }
  }
  try {
    applySnapshot(makeSnap('https://dev-1.example.com'))
    await handleLoadMemberDevices()
    assert.equal(getDevicesPanelDebugState().devStatus?.device_count, 1)

    const pGrant = handleCreateMemberEnrollGrant()
    applySnapshot(makeSnap('https://dev-2.example.com'))
    assert.equal(getDevicesPanelDebugState().devStatus, null)
    assert.equal(getDevicesPanelDebugState().devEnrollGrant, null)

    if (resolveStaleGrant) {
      resolveStaleGrant({ ok: true, enroll_token: 'agys_enr_STALE', expires_at: '', ttl_seconds: 900, device_count: 1, max_member_devices: 0, at_device_limit: false })
    }
    await pGrant
    assert.equal(getDevicesPanelDebugState().devEnrollGrant, null)
    assert.equal(getDevicesPanelDebugState().devBusy, false)
  } finally {
    ;(globalThis as { window?: unknown }).window = origWindow
  }
})
