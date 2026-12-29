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

test('Orca 成员卡使用已定义的 tone-*、aq-bar-thin 与 C+A 密度样式类', () => {
  const panelSrc = fs.readFileSync(new URL('./panel.ts', import.meta.url), 'utf8')
  assert.ok(!panelSrc.includes("'is-danger'"))
  assert.ok(!panelSrc.includes("'is-ok'"))
  assert.ok(panelSrc.includes('aq-bar-track aq-bar-thin'))
  assert.ok(panelSrc.includes('aq-mc-tile-fill'))
  assert.ok(panelSrc.includes('aq-mc-tile-tick'))
  assert.ok(panelSrc.includes('aq-mc-hrow-pct'))
  assert.ok(panelSrc.includes('aq-mc-alert-pill'))
  assert.ok(panelSrc.includes('data-card-density'))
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
  assert.ok(lowSampleLine.includes('已用不足 5%，暂按参考池均摊'))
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
  assert.equal(normAll.team.effective_cap_source, 'calibrated')
  const mAll = normAll.members[0]
  assert.equal(mAll.effective_cap_source, 'calibrated')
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
  assert.ok(html.includes('aq-mc-compact'), '默认应为精简卡片')
  assert.ok(html.includes('data-card-density="compact"') && html.includes('data-card-density="detail"'), '应渲染精简/详细分段切换')
  assert.ok(html.includes('G 实测') && html.includes('C 参考'), 'expected symmetric G 实测 / C 参考 tile labels')
  assert.ok(html.includes('剩 70.0%'), 'expected 70.0% in compact tile')
  assert.ok(html.includes('剩 100.0%'), 'expected 100.0% in compact tile')
  assert.ok(html.includes('aq-mc-tile-fill tone-gemini') && html.includes('aq-mc-tile-fill tone-claude'), '双池应分别使用对称 Gemini/Claude 指标块')
  assert.ok(html.includes('占 100.0%'), 'expected dual 占 全队 muted share in compact header')
  assert.ok(!html.includes('3P'), 'must NOT contain 3P in rendered HTML')
  assert.ok(!html.includes('74.0%'), 'must NOT contain mixed 74.0%')
  assert.ok(!html.includes('$377'), 'must NOT contain mixed $377')

  const usedHtml = renderDashboardArea({ ...snap, displayMode: 'used' })
  assert.ok(usedHtml.includes('用 30.0%'), 'expected used-mode G pct in compact tile')
  assert.ok(usedHtml.includes('aq-mc-tile-val aq-num tone-muted'), '0% 空闲 Claude 池应柔和静默为灰色')
  assert.ok(!usedHtml.includes('3P'), 'must NOT contain 3P in rendered used-mode HTML')

  // 详细态：对齐三列行 + $spent/$cap 右侧附注，仍无横溢/混算
  const detailHtml = renderDashboardArea({ ...snap, cardDensity: 'detail', displayMode: 'used' })
  assert.ok(detailHtml.includes('aq-mc-detail') && detailHtml.includes('aq-mc-hrow'), '详细态应渲染对齐三列行')
  assert.ok(detailHtml.includes('$98/$327') && detailHtml.includes('$0/$50'), '详细态应展示对称 G/C 已用/额度')
  assert.ok(detailHtml.includes('占全队') && detailHtml.includes('均 100%'), '详细态应展示占全队与均摊基准')
  assert.ok(!detailHtml.includes('aq-mc-tiles'), '详细态不应渲染精简指标块')
  assert.ok(!detailHtml.includes('74.0%') && !detailHtml.includes('$377'), '详细态亦不得混算')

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

  // Claude sub-row daily provenance tooltip on today window (both reference and calibrated)
  for (const tc of [
    { cap_source: 'reference', want: '周池参考 ÷ 7' },
    { cap_source: 'calibrated', want: '周池实测 ÷ 7 推算' }
  ] as const) {
    const heroTodayHtml = renderSharedPoolHero(
      'all',
      { pool: 'gemini', window: 'today', cost_usd: 10, cap_usd: 342.86, effective_cap_usd: 46.67, cap_source: 'calibrated', usage_pct_of_cap: 21.4 } as any,
      { pool: 'claude_gpt', window: 'today', cost_usd: 1, cap_usd: 7.14, effective_cap_usd: 7.14, cap_source: tc.cap_source, usage_pct_of_cap: 14.0 } as any,
      4,
      'remaining'
    )
    assert.ok(heroTodayHtml.includes(tc.want), `expected Claude today tooltip ${tc.want} for cap_source=${tc.cap_source}`)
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

test('C 精简双池指标块：已用/剩余双模式、0% 空闲池静默与 2.5px 进度边线', async () => {
  const { renderMemberCard } = await import('./panel.ts')
  const member = makeDualMember()

  const usedHtml = renderMemberCard(member, 'used', 'all', '7d', 'compact')
  assert.ok(usedHtml.includes('aq-mc-compact'), '默认精简外壳')
  assert.ok(usedHtml.includes('G 实测') && usedHtml.includes('C 参考'), '应分别标注 G 实测 / C 参考')
  assert.ok(usedHtml.includes('用 74.0%'), '已用模式应显示用 74.0%')
  assert.ok(usedHtml.includes('用 0.0%'), '已用模式仍显示 Claude 0.0%')
  assert.ok(usedHtml.includes('tone-muted'), '已用模式下 0% 空闲池必须柔和静默为灰色')
  assert.ok(usedHtml.includes('aq-mc-tile-track'), '指标块应带 2.5px 进度底边')
  assert.ok(usedHtml.includes('占 43.1%'), '双池头部应显示占全队比例')
  assert.ok(usedHtml.includes('▸') && usedHtml.includes('data-card-toggle="7"'), '精简态应显示展开箭头与整卡交互')

  const remHtml = renderMemberCard(member, 'remaining', 'all', '7d', 'compact')
  assert.ok(remHtml.includes('剩 26.0%'), '剩余模式应显示剩 26.0%')
  assert.ok(remHtml.includes('剩 100.0%'), '剩余模式应显示 Claude 剩 100.0%')
  assert.ok(!remHtml.includes('tone-muted'), '剩余模式不应对空闲池做灰色静默')
})

test('C 精简单池指标块：活动池 + 占全队基准竖线', async () => {
  const { renderMemberCard } = await import('./panel.ts')
  const member = makeDualMember()
  const html = renderMemberCard(member, 'remaining', 'gemini', '7d', 'compact')
  assert.ok(html.includes('Gemini 实测'), '单池左侧应为活动池全名')
  assert.ok(html.includes('占全队'), '单池右侧应为占全队指标块')
  assert.ok(html.includes('aq-mc-tile-tick'), '占全队指标块应带均摊基准竖线')
  assert.ok(html.includes('占 43.1%') === false, '单池模式头部不再重复 muted 占比')
  assert.ok(html.includes('剩 26.0%'), '应显示活动池剩余')
})

test('A 详细态：水平对齐三列行、右侧 pct + capText 与占全队均摊附注', async () => {
  const { renderMemberCard } = await import('./panel.ts')
  const member = makeDualMember()
  const html = renderMemberCard(member, 'used', 'all', '7d', 'detail')
  assert.ok(html.includes('aq-mc-detail') && html.includes('aq-mc-hrow'), '应渲染对齐行')
  assert.ok(!html.includes('aq-mc-tiles'), '详细态不渲染精简指标块')
  assert.ok(html.includes('G 实测') && html.includes('C 参考'), '行标签应保留来源')
  assert.ok(html.includes('74.0%') && html.includes('$664/$897'), 'G 行应有 pct + spent/cap')
  assert.ok(html.includes('均 25%'), '占全队行应显示均摊基准')
  assert.ok(!html.includes('data-card-toggle'), '全局详细态不应显示单卡展开交互')
})

test('仅预警冒泡：精简短名胶囊、详细全名胶囊且无规则进度条', async () => {
  const { renderMemberCard } = await import('./panel.ts')
  const member: MemberCard = {
    ...makeDualMember(),
    rule_statuses: [
      { name: 'Claude/GPT 自然日限', used_pct: 31, limit_pct: 35, status: 'warn', spent_usd: 10, base_usd: 50 },
      { name: 'Claude/GPT 15分钟突增保护', used_pct: 0, limit_pct: 25, status: 'ok', spent_usd: 0, base_usd: 10 }
    ]
  }
  const compact = renderMemberCard(member, 'used', 'all', '7d', 'compact')
  assert.ok(compact.includes('⚠ 日限 31%/35%'), '精简态应渲染短名胶囊')
  assert.ok(!compact.includes('15分钟突增保护'), 'ok 规则必须完全隐藏')
  assert.ok(!compact.includes('aq-member-rule-row'), '不得渲染规则进度条行')

  const detail = renderMemberCard(member, 'used', 'all', '7d', 'detail')
  assert.ok(detail.includes('⚠ Claude/GPT 自然日限'), '详细态应渲染全名胶囊')
  assert.ok(detail.includes('aq-mc-pills-foot'), '详细态胶囊应位于底部细条')
  assert.ok(!detail.includes('15分钟突增保护'), 'ok 规则在详细态同样隐藏')
  assert.ok(!detail.includes('aq-member-rule-row'), '详细态同样不得渲染规则进度条')
})

test('精简态单卡原地展开/收起，并在全局密度切换、断连重置时清空', async () => {
  const { applySnapshot, toggleMemberCardExpand, getPanelCardDensityDebugState } = await import('./panel.ts')

  const makeSnap = (serverUrl: string, cardDensity: 'compact' | 'detail' = 'compact', status: 'connected' | 'unconfigured' = 'connected'): WorkerStatusSnapshot => ({
    settings: { ...DEFAULT_SETTINGS, serverUrl },
    connection: {
      status,
      error: '',
      serverUrl,
      carpoolName: status === 'connected' ? '车队A' : '',
      memberName: 'Alice',
      memberEmail: 'alice@gmail.com',
      memberRole: 'member',
      tokenPrefix: status === 'connected' ? 'agys_dev_1234...' : '',
      strictAccountMatch: true,
      paused: false,
      lastScanAt: '',
      lastSyncAt: '',
      lastDashboardAt: ''
    },
    detectedAccount: { masked: '', source: 'orca_log', matchStatus: 'matched' },
    stats: { filesDiscovered: 0, pendingUsage: 0, syncedUsageTotal: 0, filteredCount: 0 },
    dashboard: null,
    dashboardWindow: '7d',
    dashboardPool: 'all',
    displayMode: 'remaining',
    cardDensity,
    dashboardError: ''
  })

  applySnapshot(makeSnap('https://a.example.com'))
  assert.deepEqual(getPanelCardDensityDebugState().expandedMemberIds, [])
  toggleMemberCardExpand('7')
  assert.deepEqual(getPanelCardDensityDebugState().expandedMemberIds, ['7'], '首次点击应展开单卡')
  toggleMemberCardExpand('7')
  assert.deepEqual(getPanelCardDensityDebugState().expandedMemberIds, [], '再次点击应收起单卡')

  // 常规刷新（同身份/同密度）不得清空已展开状态
  toggleMemberCardExpand('7')
  applySnapshot(makeSnap('https://a.example.com'))
  assert.deepEqual(getPanelCardDensityDebugState().expandedMemberIds, ['7'], '常规刷新应保留展开态')

  // 全局密度切换 -> 清空
  applySnapshot(makeSnap('https://a.example.com', 'detail'))
  assert.deepEqual(getPanelCardDensityDebugState().expandedMemberIds, [], '全局切换详细态应清空单卡展开')
  // 详细态下点击单卡不展开
  toggleMemberCardExpand('7')
  assert.deepEqual(getPanelCardDensityDebugState().expandedMemberIds, [], '全局详细态下不应单卡展开')

  // 断连/身份重置 -> 清空
  applySnapshot(makeSnap('https://a.example.com', 'compact'))
  toggleMemberCardExpand('7')
  assert.deepEqual(getPanelCardDensityDebugState().expandedMemberIds, ['7'])
  applySnapshot(makeSnap('https://a.example.com', 'compact', 'unconfigured'))
  assert.deepEqual(getPanelCardDensityDebugState().expandedMemberIds, [], '断连/未配置应清空展开态')

  // 恢复一个干净的已配置快照，避免影响后续用例
  applySnapshot(makeSnap('https://a.example.com'))
})

test('Orca Worker cardDensity 切换按需持久化、重复点击零多余 storage.set 且重启自动恢复', async () => {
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
      assert.equal(initSnap.cardDensity, 'compact', '默认应为精简态')
      assert.equal(prefsWrites(), 0, '初始化默认值不得产生多余 storage.set')

      // 点击已激活的 compact -> 零写入
      await w1.request('quota.setCardDensity', { cardDensity: 'compact' })
      assert.equal(prefsWrites(), 0)

      // 切换为 detail -> 恰好 1 次写入，且载荷包含 cardDensity 与既有偏好
      const detailSnap = (await w1.request('quota.setCardDensity', { cardDensity: 'detail' })) as WorkerStatusSnapshot
      assert.equal(detailSnap.cardDensity, 'detail')
      assert.equal(prefsWrites(), 1)
      const payload = storageSetCalls.find((c) => c.key === STORAGE_PANEL_PREFS_KEY)?.value as Record<string, unknown>
      assert.equal(payload.cardDensity, 'detail')
      assert.equal(payload.window, '7d')
      assert.equal(payload.pool, 'all')
      assert.equal(payload.displayMode, 'remaining')

      // 重复点击 detail -> 零写入
      await w1.request('quota.setCardDensity', { cardDensity: 'detail' })
      assert.equal(prefsWrites(), 1)
    } finally {
      await w1.deactivate()
    }

    // 重启恢复 detail
    const w2 = await mountWithSpy()
    try {
      const restored = (await w2.request('quota.getState')) as WorkerStatusSnapshot
      assert.equal(restored.cardDensity, 'detail', '重启后应恢复已持久化的详细态')
      assert.equal(prefsWrites(), 1, '恢复偏好本身不应再次写盘')
    } finally {
      await w2.deactivate()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('C/A 成员卡暴露 data-member-card-id 且预警胶囊容器无进度条后代', async () => {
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
  const compact = renderMemberCard(member, 'used', 'all', '7d', 'compact')
  assert.ok(compact.includes('data-member-card-id="7"'), '精简卡必须暴露稳定成员 ID')
  assert.ok(
    /data-member-card-id="7"[^>]*role="button"[^>]*tabindex="0"/.test(compact),
    '精简卡应为可聚焦展开按钮'
  )
  const detail = renderMemberCard(member, 'used', 'all', '7d', 'detail')
  assert.ok(detail.includes('data-member-card-id="7"'), '详细卡也必须暴露稳定成员 ID')
  assert.ok(!detail.includes('data-card-toggle'), '详细态不得带展开交互')

  for (const density of ['compact', 'detail'] as const) {
    const html = renderMemberCard(member, 'used', 'all', '7d', density)
    const alerts = html.match(/<div class="aq-(?:mc-alerts|mc-pills-foot)">([\s\S]*?)<\/div>/)
    assert.ok(alerts, `${density} 应渲染预警胶囊容器`)
    assert.ok(
      !/aq-bar-track|aq-bar-fill|aq-mc-tile-track|aq-mc-tile-fill/.test(alerts[1]),
      `${density} 胶囊容器内不得混入任何进度条/填充后代`
    )
  }

  const panelSrc = fs.readFileSync(new URL('./panel.ts', import.meta.url), 'utf8')
  assert.ok(panelSrc.includes('export function captureFocusSnapshot'), '必须导出焦点快照捕获助手')
  assert.ok(panelSrc.includes('export function restoreFocusSnapshot'), '必须导出焦点快照恢复助手')
})

test('Orca Worker 并发相同 cardDensity RPC 仅落盘一次', async () => {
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
        w.request('quota.setCardDensity', { cardDensity: 'detail' }),
        w.request('quota.setCardDensity', { cardDensity: 'detail' })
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

test('Orca Worker 旧写盘被拒不得吞掉更新的同值意图（A 拒绝 → C 落 detail → D compact 必须写盘）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-orca-card-density-gen-'))
  try {
    const persisted = new Map<string, unknown>()
    const attempts: string[] = []
    let releaseFirst: (() => void) | null = null
    let firstHeld = true
    const onSet = async (key: string, value: unknown) => {
      if (key === STORAGE_PANEL_PREFS_KEY) {
        attempts.push(String((value as Record<string, unknown>).cardDensity))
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
      const pA = w.request('quota.setCardDensity', { cardDensity: 'detail' })
      await new Promise((resolve) => setTimeout(resolve, 20))
      const pB = w.request('quota.setCardDensity', { cardDensity: 'compact' })
      await new Promise((resolve) => setTimeout(resolve, 20))
      const pC = w.request('quota.setCardDensity', { cardDensity: 'detail' })
      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.ok(releaseFirst, '首个 detail 写入应已被挂起')
      ;(releaseFirst as () => void)()
      await Promise.all([pA, pB, pC])
      const afterC = persisted.get(STORAGE_PANEL_PREFS_KEY) as Record<string, unknown>
      assert.equal(afterC.cardDensity, 'detail', 'C 应成功落盘 detail')
      await w.request('quota.setCardDensity', { cardDensity: 'compact' })
      const afterD = persisted.get(STORAGE_PANEL_PREFS_KEY) as Record<string, unknown>
      assert.equal(afterD.cardDensity, 'compact', 'D 必须写盘 compact，不能被 A 的拒绝回退吞掉')
      assert.deepEqual(attempts, ['detail', 'detail', 'compact'], '写入序列应为 A 拒绝、C 落盘、D 落盘')
    } finally {
      await w.deactivate()
    }
    const w2 = await mountDensityWorkerForPrefs(dir, async (key, value) => { persisted.set(key, value) }, (key) => persisted.get(key))
    try {
      const restored = (await w2.request('quota.getState')) as WorkerStatusSnapshot
      assert.equal(restored.cardDensity, 'compact', '重启后必须恢复 compact')
    } finally {
      await w2.deactivate()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Orca Worker compact→detail(挂起)→compact 最终落盘 compact 且重启恢复', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-orca-card-density-queue-'))
  try {
    const persisted = new Map<string, unknown>()
    let releaseDetail: (() => void) | null = null
    let gateArmed = true
    const onSet = async (key: string, value: unknown) => {
      if (key === STORAGE_PANEL_PREFS_KEY && gateArmed) {
        gateArmed = false
        await new Promise<void>((resolve) => {
          releaseDetail = resolve
        })
      }
      persisted.set(key, value)
    }
    const w = await mountDensityWorkerForPrefs(dir, onSet, (key) => persisted.get(key))
    try {
      await w.request('quota.getState')
      const pDetail = w.request('quota.setCardDensity', { cardDensity: 'detail' })
      await new Promise((resolve) => setTimeout(resolve, 20))
      const pCompact = w.request('quota.setCardDensity', { cardDensity: 'compact' })
      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.ok(releaseDetail, 'Detail 写入应已被挂起')
      ;(releaseDetail as () => void)()
      await Promise.all([pDetail, pCompact])
      const stored = persisted.get(STORAGE_PANEL_PREFS_KEY) as Record<string, unknown>
      assert.equal(stored.cardDensity, 'compact', '最终磁盘值必须是后到的 compact')
    } finally {
      await w.deactivate()
    }
    const w2 = await mountDensityWorkerForPrefs(dir, async (key, value) => { persisted.set(key, value) }, (key) => persisted.get(key))
    try {
      const restored = (await w2.request('quota.getState')) as WorkerStatusSnapshot
      assert.equal(restored.cardDensity, 'compact', '重启后必须恢复 compact')
    } finally {
      await w2.deactivate()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Orca Worker 偏好写入失败后相同值可重试并落盘', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-orca-card-density-retry-'))
  try {
    const persisted = new Map<string, unknown>()
    const attempts: string[] = []
    let failOnce = true
    const onSet = async (key: string, value: unknown) => {
      if (key === STORAGE_PANEL_PREFS_KEY) {
        attempts.push(String((value as Record<string, unknown>).cardDensity))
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
      await w.request('quota.setCardDensity', { cardDensity: 'detail' })
      assert.deepEqual(attempts, ['detail'])
      assert.equal(persisted.has(STORAGE_PANEL_PREFS_KEY), false, '失败写入不得留下偏好')
      await w.request('quota.setCardDensity', { cardDensity: 'detail' })
      assert.deepEqual(attempts, ['detail', 'detail'], '相同值必须允许重试')
      const stored = persisted.get(STORAGE_PANEL_PREFS_KEY) as Record<string, unknown>
      assert.equal(stored.cardDensity, 'detail')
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
