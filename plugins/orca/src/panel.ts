// AGY Scout 右侧栏 HTML 面板（零外部 CDN，通过 window.orca 与后台 Worker 通信）。
import type {} from 'orca/frame'
import {
  CARD_DENSITY_OPTIONS,
  clampProgressPct,
  createPanelAutoRefreshController,
  DISPLAY_MODE_OPTIONS,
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
  formatUsd,
  formatUsdCompact,
  isPanelDashboardRefreshEligible,
  PANEL_POLL_INTERVAL_MS,
  PANEL_VISIBILITY_THROTTLE_MS,
  POOL_OPTIONS,
  resolveMemberDisplayState,
  resolvePoolDisplayState,
  resolvePoolQuotaDisplay,
  shouldAutoExpandConfig,
  toGuardrailRuleViews,
  validateCoreConfigForm,
  WINDOW_OPTIONS,
  type GuardrailRuleView,
  type PanelAutoRefreshController
} from './panel-state.ts'
import { PANEL_CSS } from './panel-styles.ts'
import {
  DEFAULT_SETTINGS,
  normalizeCardDensity,
  normalizeDisplayMode,
  normalizeEmail,
  PLUGIN_VERSION,
  type DashboardPool,
  type DashboardWindow,
  type DisplayMode,
  type MemberCard,
  type MemberCardDensity,
  type MemberTelegramBindToken,
  type MemberTelegramStatus,
  type PluginSettings,
  type PoolSummary,
  type SyncOfficialQuotaResult,
  type WorkerStatusSnapshot
} from './protocol.ts'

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
    '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>'
}

function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const uiState = {
  loading: true,
  syncing: false,
  syncingOfficial: false,
  saving: false,
  fetchingDashboard: false,
  autoFetchedDashboardKey: '',
  configOpen: false,
  configTouchedByUser: false,
  draftDirty: false,
  draft: { ...DEFAULT_SETTINGS } as PluginSettings,
  notice: null as { text: string; tone: 'ok' | 'err' } | null,
  snapshot: null as WorkerStatusSnapshot | null,
  tgStatus: null as MemberTelegramStatus | null,
  tgBindToken: null as MemberTelegramBindToken | null,
  tgBusy: false,
  tgOpGen: 0,
  /** 精简态下被单独原地展开的成员 id（仅内存态，随全局密度/身份切换清空）。 */
  expandedMemberIds: new Set<string>()
}

const TG_DEEP_LINK_RE = /^https:\/\/t\.me\/[A-Za-z0-9_]{3,64}\?start=bind_[A-Za-z0-9_-]{8,64}$/

export function renderMemberTelegramCard(
  tgStatus: MemberTelegramStatus | null,
  tgBindToken: MemberTelegramBindToken | null,
  tgBusy: boolean
): string {
  const botEnabled = tgStatus ? Boolean(tgStatus.bot_enabled) : true
  const bound = Boolean(tgStatus?.bound)
  const badgeText = !botEnabled
    ? '未启用 Bot'
    : bound
      ? `已绑定 · ${tgStatus?.tg_user_id_mask || 'TG'}`
      : '未绑定'
  const badgeTone = !botEnabled ? 'tone-muted' : bound ? 'tone-ok' : 'tone-warn'
  const prefs = tgStatus?.prefs ?? {
    notify_alerts: true,
    notify_digest: true,
    notify_pool_low: true,
    muted_until: ''
  }
  const safeDeepLink =
    tgBindToken?.deep_link && TG_DEEP_LINK_RE.test(tgBindToken.deep_link)
      ? tgBindToken.deep_link
      : ''
  const bindBtnLabel = bound ? '换绑 TG' : '生成绑定链接'
  return `
    <div class="aq-tg-card">
      <div class="aq-tg-head">
        <span class="aq-tg-title">个人 Telegram 推送</span>
        <span class="aq-mini-pill ${badgeTone}">${esc(badgeText)}</span>
      </div>
      <div class="aq-tg-toggles">
        <label class="aq-check-label">
          <input type="checkbox" data-tg-pref="notify_alerts" ${prefs.notify_alerts ? 'checked' : ''} ${tgBusy ? 'disabled' : ''} />
          <span>个人告警</span>
        </label>
        <label class="aq-check-label">
          <input type="checkbox" data-tg-pref="notify_digest" ${prefs.notify_digest ? 'checked' : ''} ${tgBusy ? 'disabled' : ''} />
          <span>个人日报</span>
        </label>
        <label class="aq-check-label">
          <input type="checkbox" data-tg-pref="notify_pool_low" ${prefs.notify_pool_low ? 'checked' : ''} ${tgBusy ? 'disabled' : ''} />
          <span>共享池低水位</span>
        </label>
      </div>
      <div class="aq-tg-actions">
        <button type="button" class="aq-btn-ghost aq-btn-xs" data-action="tg-create-bind" data-focus-key="tg:create-bind" ${tgBusy ? 'disabled' : ''}>${esc(bindBtnLabel)}</button>
        <button type="button" class="aq-btn-ghost aq-btn-xs" data-action="tg-refresh" data-focus-key="tg:refresh" ${tgBusy ? 'disabled' : ''}>刷新状态</button>
        ${bound ? `<button type="button" class="aq-btn-ghost aq-btn-xs" data-action="tg-unbind" data-focus-key="tg:unbind" ${tgBusy ? 'disabled' : ''}>解绑</button>` : ''}
      </div>
      ${
        tgBindToken
          ? `<div class="aq-tg-token-box">
              <div class="aq-field-hint">一次性绑定指令（10 分钟有效，仅内存展示）：</div>
              <code class="aq-tg-cmd">${esc(tgBindToken.manual_command || `/bind ${tgBindToken.bind_token}`)}</code>
              ${safeDeepLink ? `<a class="aq-tg-link" href="${esc(safeDeepLink)}" target="_blank" rel="noopener noreferrer">${esc(safeDeepLink)}</a>` : ''}
            </div>`
          : ''
      }
    </div>
  `
}

let rootEl: HTMLDivElement | null = null
let noticeTimer: ReturnType<typeof setTimeout> | null = null
let countdownTimer: ReturnType<typeof setInterval> | null = null
let domAbortController: AbortController | null = null
let autoRefreshController: PanelAutoRefreshController | null = null
let pendingFilterRequest: { win: DashboardWindow; pool: DashboardPool } | null = null
let orcaDisposables: Array<{ dispose(): void }> = []

function showNotice(text: string, tone: 'ok' | 'err'): void {
  uiState.notice = { text, tone }
  if (noticeTimer) clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => {
    uiState.notice = null
    render()
  }, 4000)
  render()
}

let lastConnectionIdentityKey = ''

export function computeConnectionIdentityKey(snap: WorkerStatusSnapshot): string {
  return `${snap.settings.serverUrl}|${snap.connection.serverUrl}|${snap.connection.status}|${snap.connection.carpoolName}|${snap.connection.memberEmail}|${snap.connection.tokenPrefix}`
}

export function resetTelegramPanelState(): void {
  uiState.tgOpGen += 1
  uiState.tgBindToken = null
  uiState.tgStatus = null
  uiState.tgBusy = false
}

export function applySnapshot(next: WorkerStatusSnapshot): void {
  const prevSnapshot = uiState.snapshot
  const prevDashboardAt = prevSnapshot?.connection.lastDashboardAt ?? ''
  const hadDashboard = Boolean(prevSnapshot?.dashboard)
  const connKey = computeConnectionIdentityKey(next)
  const identityReset =
    (lastConnectionIdentityKey && connKey !== lastConnectionIdentityKey) ||
    next.connection.status === 'unconfigured'
  if (identityReset) {
    resetTelegramPanelState()
    uiState.expandedMemberIds.clear()
  }
  // 仅当全局密度真正变化时清空单卡展开态，常规轮询刷新不得打断展开
  if (
    prevSnapshot &&
    normalizeCardDensity(prevSnapshot.cardDensity) !== normalizeCardDensity(next.cardDensity)
  ) {
    uiState.expandedMemberIds.clear()
  }
  lastConnectionIdentityKey = connKey
  uiState.snapshot = next
  uiState.loading = false
  if (!uiState.draftDirty) {
    uiState.draft = { ...next.settings }
  }
  if (!uiState.configTouchedByUser) {
    uiState.configOpen = shouldAutoExpandConfig(next.settings, next.connection.status)
  }
  if (
    next.dashboard &&
    !next.dashboardError &&
    (!hadDashboard || next.connection.lastDashboardAt !== prevDashboardAt)
  ) {
    autoRefreshController?.markDashboardSynced()
  }
  // 兜底：若已自动连上车队但首屏尚无看板数据，自动拉取一次，无需手动点击「同步」
  if (
    next.connection.status === 'connected' &&
    !next.dashboard &&
    !next.dashboardError &&
    !uiState.fetchingDashboard
  ) {
    const key = `${next.connection.serverUrl}|${next.connection.memberEmail}|${next.dashboardWindow}|${next.dashboardPool}`
    if (uiState.autoFetchedDashboardKey !== key) {
      uiState.autoFetchedDashboardKey = key
      void handleFilterChange(next.dashboardWindow, next.dashboardPool)
    }
  }
}

async function loadInitialState(): Promise<void> {
  try {
    const snap = (await window.orca.plugin.request('quota.getState')) as unknown as WorkerStatusSnapshot
    applySnapshot(snap)
  } catch (err) {
    uiState.loading = false
    uiState.notice = {
      text: err instanceof Error ? err.message : '读取插件状态失败',
      tone: 'err'
    }
  }
  render()
}

async function handleSyncNow(): Promise<void> {
  if (uiState.syncing) return
  uiState.syncing = true
  render()
  try {
    const snap = (await window.orca.plugin.request('quota.syncNow')) as unknown as WorkerStatusSnapshot
    applySnapshot(snap)
    if (snap.connection.status === 'connected') {
      showNotice('已完成本机日志扫描与全队看板同步', 'ok')
    } else if (snap.connection.error) {
      showNotice(snap.connection.error, 'err')
    }
  } catch (err) {
    showNotice(err instanceof Error ? err.message : '同步失败', 'err')
  } finally {
    uiState.syncing = false
    render()
  }
}

async function handleRebindWithGrant(): Promise<void> {
  const input = document.querySelector<HTMLInputElement>('[data-field="enrollToken"]')
  const grantToken = input ? input.value.trim() : ''
  if (!grantToken) {
    showNotice('请先输入管理员签发的一次性授权码', 'err')
    return
  }
  if (input) input.value = ''
  try {
    const snap = (await window.orca.plugin.request('quota.rebindWithGrant', {
      enrollToken: grantToken
    })) as unknown as WorkerStatusSnapshot
    applySnapshot(snap)
    showNotice('已使用一次性授权码完成重新绑定', 'ok')
  } catch (err) {
    showNotice(err instanceof Error ? err.message : '授权码重绑失败', 'err')
  }
}

async function handleSyncOfficialQuota(): Promise<void> {
  if (uiState.syncingOfficial) return
  uiState.syncingOfficial = true
  render()
  try {
    const res = (await window.orca.plugin.request(
      'quota.syncOfficialQuota'
    )) as unknown as SyncOfficialQuotaResult
    if (res?.snapshot) {
      applySnapshot(res.snapshot)
    }
    showNotice(res?.message || (res?.ok ? '已上传官方余量' : '上传官方余量失败'), res?.ok ? 'ok' : 'err')
  } catch (err) {
    showNotice(err instanceof Error ? err.message : '上传官方余量失败', 'err')
  } finally {
    uiState.syncingOfficial = false
    render()
  }
}

async function handleSaveConfig(): Promise<void> {
  if (uiState.saving) return
  const check = validateCoreConfigForm(uiState.draft)
  if (!check.valid) {
    showNotice(check.error, 'err')
    return
  }
  uiState.saving = true
  render()
  try {
    const snap = (await window.orca.plugin.request('quota.saveSettings', {
      serverUrl: check.normalized.serverUrl,
      carpoolCode: check.normalized.carpoolCode,
      email: check.normalized.email,
      syncIntervalSec: uiState.draft.syncIntervalSec,
      paused: uiState.draft.paused,
      statusBarEnabled: uiState.draft.statusBarEnabled,
      syncOfficialQuota: uiState.draft.syncOfficialQuota
    })) as unknown as WorkerStatusSnapshot
    uiState.draftDirty = false
    applySnapshot(snap)
    if (snap.connection.status === 'connected') {
      uiState.configOpen = false
      uiState.configTouchedByUser = true
      showNotice('已保存配置并自动上车，后台将持续静默同步', 'ok')
    } else if (snap.connection.error) {
      showNotice(snap.connection.error, 'err')
    }
  } catch (err) {
    showNotice(err instanceof Error ? err.message : '保存配置失败', 'err')
  } finally {
    uiState.saving = false
    render()
  }
}

async function handleRescanAll(): Promise<void> {
  if (uiState.syncing) return
  uiState.syncing = true
  render()
  try {
    const snap = (await window.orca.plugin.request('quota.rescanAll')) as unknown as WorkerStatusSnapshot
    applySnapshot(snap)
    showNotice('已全量重扫本机日志并重新匹配绑定邮箱', 'ok')
  } catch (err) {
    showNotice(err instanceof Error ? err.message : '全量重扫失败', 'err')
  } finally {
    uiState.syncing = false
    render()
  }
}

async function handleTogglePaused(): Promise<void> {
  const currentPaused = uiState.snapshot?.connection.paused ?? false
  try {
    const snap = (await window.orca.plugin.request('quota.togglePaused', {
      paused: !currentPaused
    })) as unknown as WorkerStatusSnapshot
    uiState.draftDirty = false
    applySnapshot(snap)
    showNotice(snap.connection.paused ? '已暂停上报（仅保持心跳）' : '已恢复后台自动上报', 'ok')
  } catch (err) {
    showNotice(err instanceof Error ? err.message : '切换暂停状态失败', 'err')
  }
}

async function requestDashboard(
  win: DashboardWindow,
  pool: DashboardPool,
  options: { silent: boolean }
): Promise<boolean> {
  if (uiState.fetchingDashboard) {
    if (!options.silent) {
      pendingFilterRequest = { win, pool }
    }
    return false
  }
  uiState.fetchingDashboard = true
  if (!options.silent) {
    if (uiState.snapshot) {
      uiState.snapshot = { ...uiState.snapshot, dashboardWindow: win, dashboardPool: pool }
    }
    render()
  }
  let ok = false
  try {
    const snap = (await window.orca.plugin.request('quota.fetchDashboard', {
      window: win,
      pool
    })) as unknown as WorkerStatusSnapshot
    applySnapshot(snap)
    ok = Boolean(snap.dashboard && !snap.dashboardError)
    if (ok) {
      autoRefreshController?.markDashboardSynced()
    }
  } catch (err) {
    if (!options.silent) {
      showNotice(err instanceof Error ? err.message : '刷新看板失败', 'err')
    }
  } finally {
    uiState.fetchingDashboard = false
    // 若静默轮询期间用户打开了配置表单，延后到收起配置后再渲染，避免打断表单输入焦点
    if (!options.silent || !uiState.configOpen) {
      render()
    }
    const nextFilter = pendingFilterRequest
    pendingFilterRequest = null
    if (
      nextFilter &&
      uiState.snapshot &&
      (nextFilter.win !== uiState.snapshot.dashboardWindow ||
        nextFilter.pool !== uiState.snapshot.dashboardPool)
    ) {
      void requestDashboard(nextFilter.win, nextFilter.pool, { silent: false })
    }
  }
  return ok
}

async function handleFilterChange(win: DashboardWindow, pool: DashboardPool): Promise<void> {
  await requestDashboard(win, pool, { silent: false })
}

async function handleDisplayModeChange(mode: DisplayMode): Promise<void> {
  const nextMode = normalizeDisplayMode(mode)
  if (uiState.snapshot?.displayMode === nextMode) return
  if (uiState.snapshot) {
    uiState.snapshot = { ...uiState.snapshot, displayMode: nextMode }
    render()
  }
  try {
    const snap = (await window.orca.plugin.request('quota.setDisplayMode', {
      displayMode: nextMode
    })) as unknown as WorkerStatusSnapshot
    applySnapshot(snap)
    render()
  } catch (err) {
    showNotice(err instanceof Error ? err.message : '切换展示模式失败', 'err')
  }
}

async function handleCardDensityChange(density: MemberCardDensity): Promise<void> {
  const nextDensity = normalizeCardDensity(density)
  if (uiState.snapshot?.cardDensity === nextDensity) return
  uiState.expandedMemberIds.clear()
  if (uiState.snapshot) {
    uiState.snapshot = { ...uiState.snapshot, cardDensity: nextDensity }
    render()
  }
  try {
    const snap = (await window.orca.plugin.request('quota.setCardDensity', {
      cardDensity: nextDensity
    })) as unknown as WorkerStatusSnapshot
    applySnapshot(snap)
    render()
  } catch (err) {
    showNotice(err instanceof Error ? err.message : '切换卡片密度失败', 'err')
  }
}

/** 精简态单卡原地展开/收起（全局详细态或非精简密度下不响应）。 */
export function toggleMemberCardExpand(rawId: string): void {
  const id = String(rawId ?? '')
  if (!id) return
  if (normalizeCardDensity(uiState.snapshot?.cardDensity) !== 'compact') return
  if (uiState.expandedMemberIds.has(id)) {
    uiState.expandedMemberIds.delete(id)
  } else {
    uiState.expandedMemberIds.add(id)
  }
  render()
}

async function refreshDashboardSilently(): Promise<boolean> {
  const snap = uiState.snapshot
  if (!snap) return false
  return requestDashboard(snap.dashboardWindow, snap.dashboardPool, { silent: true })
}

async function handleOpenWebDashboard(): Promise<void> {
  const url = uiState.snapshot?.connection.serverUrl || uiState.draft.serverUrl
  if (!url) return
  if (window.orca.shell?.openExternal) {
    try {
      await window.orca.shell.openExternal(url)
    } catch (err) {
      showNotice(err instanceof Error ? err.message : '打开浏览器失败', 'err')
    }
  }
}

/** 紧凑单/双行自适应顶栏：状态圆点 + 品牌 + 版本徽标 + 紧凑操作按钮。 */
export function renderTopBar(snap: WorkerStatusSnapshot): string {
  const conn = snap.connection
  const badge = formatConnectionBadge(conn.status, conn.paused)
  const dotParts = [
    conn.status === 'connected' && conn.carpoolName ? conn.carpoolName : '',
    badge.label,
    conn.memberEmail ? conn.memberEmail : ''
  ].filter(Boolean)
  const dotTitle = dotParts.join(' · ')

  return `
    <header class="aq-topbar">
      <div class="aq-topbar-row-brand">
        <div class="aq-brand-group">
          <span class="aq-status-dot tone-${badge.tone}" title="${esc(dotTitle)}" aria-label="${esc(dotTitle)}"></span>
          <span class="aq-brand">AGY Scout</span>
          <span class="aq-ver-badge aq-num" title="${esc(`插件版本 v${PLUGIN_VERSION}`)}">v${esc(PLUGIN_VERSION)}</span>
        </div>
      </div>
      <div class="aq-topbar-row-actions">
        ${
          conn.status !== 'unconfigured'
            ? `<button
                type="button"
                class="aq-btn-icon aq-btn-wide"
                data-action="sync-official"
                data-focus-key="topbar:sync-official"
                title="单次只读采集 agy usage --json 并上传官方剩余百分比与重置时间"
                ${uiState.syncingOfficial ? 'disabled' : ''}
              >
                <span class="${uiState.syncingOfficial ? 'aq-spin' : ''}">${SVG.gauge}</span>
                <span>${uiState.syncingOfficial ? '上传中…' : '官方余量'}</span>
              </button>`
            : ''
        }
        <button
          type="button"
          class="aq-btn-icon"
          data-action="sync-now"
          data-focus-key="topbar:sync-now"
          title="立即扫描并同步"
          ${uiState.syncing ? 'disabled' : ''}
        >
          <span class="${uiState.syncing ? 'aq-spin' : ''}">${SVG.refresh}</span>
          <span>同步</span>
        </button>
        <button
          type="button"
          class="aq-btn-icon ${uiState.configOpen ? 'is-active' : ''}"
          data-action="toggle-config"
          data-focus-key="topbar:toggle-config"
          title="展开或收起配置与本机同步详情"
        >
          ${SVG.settings}
          <span>配置</span>
        </button>
      </div>
    </header>
  `
}

/** 顶栏下方紧凑套餐条：仅当存在 plan_name 时渲染。 */
export function renderPlanStrip(snap: WorkerStatusSnapshot): string {
  const planName = typeof snap.dashboard?.plan_name === 'string' ? snap.dashboard.plan_name.trim() : ''
  if (!planName) return ''
  const isConfigured = snap.dashboard?.plan_source === 'configured'
  const sourceNote = isConfigured ? '车主已配置套餐名称' : '按当前 Gemini 实测 7d 容量自动推算'
  const planTitle = `${planName} · ${sourceNote}`
  const carpoolName = snap.connection.status === 'connected' ? (snap.connection.carpoolName || '') : ''
  return `
    <div class="aq-plan-strip" title="${esc(planTitle)}">
      <span class="aq-plan-name" title="${esc(planTitle)}">✦ ${esc(planName)}</span>
      ${carpoolName ? `<span class="aq-plan-carpool" title="${esc(carpoolName)}">${esc(carpoolName)}</span>` : ''}
    </div>
  `
}

/** 仅当存在同步错误、暂停上报或本机账号不匹配时浮出一条紧凑提示条；正常态零噪音。 */
function renderAlertStrip(snap: WorkerStatusSnapshot): string {
  const conn = snap.connection
  if (conn.error) {
    return `<div class="aq-alert-strip tone-err" title="${esc(conn.error)}"><span class="aq-alert-strip-text">${esc(conn.error)}</span></div>`
  }
  if (conn.status !== 'unconfigured' && conn.paused) {
    return `
      <div class="aq-alert-strip tone-warn">
        <span class="aq-alert-strip-text">已暂停上报（个人号模式 · 仅保持心跳）</span>
        <button type="button" class="aq-btn-ghost aq-btn-xs" data-action="toggle-paused" data-focus-key="alert:toggle-paused">恢复</button>
      </div>
    `
  }
  if (conn.status === 'connected' && snap.detectedAccount.matchStatus === 'mismatched') {
    return `
      <div class="aq-alert-strip tone-warn" title="当前本机 AGY 登录账号与绑定邮箱不一致，非绑定账号调用已自动跳过">
        <span class="aq-alert-strip-text">本机登录非绑定账号 · 非拼车调用已自动跳过</span>
      </div>
    `
  }
  return ''
}

function renderConfigCard(snap: WorkerStatusSnapshot): string {
  if (!uiState.configOpen) return ''
  const d = uiState.draft
  const conn = snap.connection
  const matchBanner = formatAccountMatchBanner(
    snap.detectedAccount.matchStatus,
    snap.detectedAccount.masked,
    snap.detectedAccount.source
  )
  const carpoolDisplay = conn.carpoolName || (conn.status === 'connected' ? '已接入车队' : '尚未接入车队')
  const memberDisplay = conn.memberEmail
    ? conn.memberName && conn.memberName !== conn.memberEmail
      ? `${conn.memberName} · ${conn.memberEmail}`
      : conn.memberEmail
    : '未绑定个人 Google 邮箱'

  return `
    <section class="aq-card">
      ${
        conn.status !== 'unconfigured'
          ? `
        <div class="aq-ops-box">
          <div class="aq-identity-row">
            <div class="aq-identity-main">
              <div class="aq-carpool-line">
                <span class="aq-carpool-name" title="${esc(carpoolDisplay)}">${esc(carpoolDisplay)}</span>
                ${conn.memberRole === 'captain' ? '<span class="aq-tag aq-tag-captain">车主</span>' : ''}
              </div>
              <div class="aq-member-line" title="${esc(memberDisplay)}">${esc(memberDisplay)}</div>
            </div>
            <button
              type="button"
              class="aq-btn-icon"
              data-action="toggle-paused"
              data-focus-key="config:toggle-paused"
              title="${conn.paused ? '恢复后台自动上报' : '暂停后台上报'}"
            >
              ${conn.paused ? SVG.play : SVG.pause}
              <span>${conn.paused ? '恢复' : '暂停'}</span>
            </button>
          </div>
          <div class="aq-match-strip tone-${matchBanner.tone}" title="${esc(matchBanner.label)}">
            <span class="aq-match-text">${esc(matchBanner.label)}</span>
          </div>
          <div class="aq-sync-meta">
            <span>已同步 ${snap.stats.syncedUsageTotal} · 待传 ${snap.stats.pendingUsage} · 已跳过 ${snap.stats.filteredCount}</span>
            <span>${esc(formatRelativeTime(conn.lastSyncAt || conn.lastScanAt))}</span>
          </div>
        </div>
      `
          : ''
      }

      <form class="aq-form" data-form="config">
        <div class="aq-form-title">
          <span>3 参数极简上车配置</span>
          ${
            conn.tokenPrefix
              ? `<span class="aq-field-hint">凭据 ${esc(conn.tokenPrefix)}</span>`
              : ''
          }
        </div>

        <div class="aq-field">
          <label for="aq-server-url">拼车服务端域名 / 地址</label>
          <input
            id="aq-server-url"
            class="aq-input"
            type="text"
            data-field="serverUrl"
            value="${esc(d.serverUrl)}"
            placeholder="gg.example.com"
            autocomplete="off"
          />
          <span class="aq-field-hint">仅填域名自动补 https:// 并去末尾 /</span>
        </div>

        <div class="aq-field">
          <label for="aq-carpool-code">拼车码</label>
          <input
            id="aq-carpool-code"
            class="aq-input aq-input-mono"
            type="text"
            data-field="carpoolCode"
            value="${esc(d.carpoolCode)}"
            placeholder="AGYS-XXXX-XXXX-XXXX"
            autocomplete="off"
          />
        </div>

        <div class="aq-field">
          <label for="aq-email">我的 Google 邮箱</label>
          <input
            id="aq-email"
            class="aq-input"
            type="email"
            data-field="email"
            value="${esc(d.email)}"
            placeholder="member@gmail.com"
            autocomplete="off"
          />
          <span class="aq-field-hint">用于车队身份合并，且作为本机 AGY 日志过滤白名单</span>
        </div>

        <div class="aq-form-row">
          <label class="aq-check-label">
            <input
              type="checkbox"
              data-field="statusBarEnabled"
              ${d.statusBarEnabled ? 'checked' : ''}
            />
            <span>底部状态栏显示 7d 占比</span>
          </label>
          <div class="aq-interval-wrap">
            <span>间隔</span>
            <input
              class="aq-input aq-input-sm"
              type="number"
              min="10"
              max="300"
              data-field="syncIntervalSec"
              value="${esc(d.syncIntervalSec)}"
            />
            <span>秒</span>
          </div>
        </div>

        <div class="aq-toggle-card">
          <div class="aq-toggle-card-head">
            <label class="aq-check-label aq-check-strong">
              <input
                type="checkbox"
                data-field="syncOfficialQuota"
                ${d.syncOfficialQuota ? 'checked' : ''}
              />
              <span>自动低频上传官方余量 (agy usage)</span>
            </label>
            <button
              type="button"
              class="aq-btn-ghost aq-btn-xs"
              data-action="sync-official"
              data-focus-key="config:sync-official"
              title="手动执行一次只读 agy usage --json 并上传官方余量"
              ${uiState.syncingOfficial ? 'disabled' : ''}
            >${uiState.syncingOfficial ? '上传中…' : '上传官方余量'}</button>
          </div>
          <div class="aq-field-hint">全车 4 人只需 1 人开启，默认关闭，≥30 分钟且有新用量时低频只读采集并上传官方剩余百分比与重置时间</div>
        </div>

        <div class="aq-form-actions">
          <button type="submit" class="aq-btn-primary" data-focus-key="config:submit" ${uiState.saving ? 'disabled' : ''}>
            ${uiState.saving ? '正在自动上车...' : '保存并自动上车'}
          </button>
          ${
            conn.status !== 'unconfigured'
              ? `<button
                  type="button"
                  class="aq-btn-ghost"
                  data-action="rescan-all"
                  data-focus-key="config:rescan-all"
                  title="重置偏移并按当前邮箱重扫本地日志"
                  ${uiState.syncing ? 'disabled' : ''}
                >全量重扫</button>`
              : ''
          }
        </div>

        <div class="aq-field" style="margin-top:8px;">
          <label class="aq-field-label">一次性授权码重绑（仅 401 后使用，不落盘）</label>
          <div style="display:flex;gap:6px;align-items:center;">
            <input
              type="password"
              class="aq-input"
              data-field="enrollToken"
              autocomplete="off"
              placeholder="agys_enr_..."
              style="flex:1;min-width:0;"
            />
            <button type="button" class="aq-btn-ghost aq-btn-xs" data-action="rebind-grant" data-focus-key="config:rebind-grant">使用授权码重绑</button>
          </div>
        </div>

        <div class="aq-privacy-note">
          纯只读扫描本地日志：仅上传脱敏 Token 计数，绝不读取或上传对话正文、思维链、代码路径或非绑定账号信息。
        </div>
        ${conn.status !== 'unconfigured' ? renderMemberTelegramCard(uiState.tgStatus, uiState.tgBindToken, uiState.tgBusy) : ''}
      </form>
    </section>
  `
}

/** 渲染共享池真实水位主卡（Gemini 主池高亮，Claude 池以独立紧凑副条收于底部，支持剩余/已用双模式联动）。 */
export function renderSharedPoolHero(
  pool: DashboardPool,
  geminiPool: PoolSummary | undefined,
  claudePool: PoolSummary | undefined,
  enabledMembers: number,
  displayMode: DisplayMode,
  nowMs: number = Date.now()
): string {
  const memberDivisor = Math.max(1, enabledMembers)
  const isClaudeOnly = pool === 'claude_gpt'
  const primaryPool = isClaudeOnly ? claudePool : geminiPool
  const primaryLabel = isClaudeOnly ? 'Claude & GPT 共享池' : 'Gemini 共享池'
  const primaryDotTone = isClaudeOnly ? 'tone-claude' : 'tone-gemini'

  const costUsd = primaryPool?.cost_usd ?? 0
  const refCapUsd = primaryPool?.reference_cap_usd ?? primaryPool?.cap_usd ?? 0
  const disp = resolvePoolDisplayState(primaryPool, displayMode)
  const hasOfficial = disp.hasOfficial
  const isLowSample = Boolean(primaryPool?.implied_pool_low_sample)
  const impliedUsd =
    !isLowSample &&
    typeof primaryPool?.implied_pool_usd === 'number' &&
    primaryPool.implied_pool_usd > 0
      ? primaryPool.implied_pool_usd
      : 0
  const effectivePoolUsd = impliedUsd > 0 ? impliedUsd : (primaryPool?.effective_cap_usd ?? refCapUsd)
  const perMemberUsd = effectivePoolUsd > 0 ? effectivePoolUsd / memberDivisor : 0
  const resetIso = hasOfficial ? (primaryPool?.official_reset_at || '') : ''
  const resetShort = formatResetShort(resetIso)
  const resetCountdown = formatResetCountdown(resetIso, nowMs)
  const isTodayCalibrated =
    !hasOfficial &&
    (primaryPool?.window === 'today' || (primaryPool as unknown as Record<string, unknown> | undefined)?.window_key === 'today') &&
    primaryPool?.cap_source === 'calibrated'
  const sourceLabel = hasOfficial
    ? primaryPool?.quota_source === 'manual_official'
      ? '手填校准'
      : 'CLI 校准'
    : isTodayCalibrated
      ? '实测日均'
      : '静态参考'
  const heroFootText = formatPoolFootLine(
    primaryPool,
    hasOfficial,
    costUsd,
    disp.usedPct,
    refCapUsd,
    displayMode
  )
  const heroFillCls =
    disp.tone === 'ok' ? (isClaudeOnly ? 'tone-claude' : 'tone-accent') : `tone-${disp.tone}`

  const renderClaudeSubBar = (): string => {
    if (pool !== 'all' || !claudePool) return ''
    const cDisp = resolvePoolDisplayState(claudePool, displayMode)
    const cFillCls = cDisp.tone === 'ok' ? 'tone-claude' : `tone-${cDisp.tone}`
    const cLowSample = Boolean(claudePool.implied_pool_low_sample)
    const cImplied =
      !cLowSample &&
      typeof claudePool.implied_pool_usd === 'number' &&
      claudePool.implied_pool_usd > 0
        ? claudePool.implied_pool_usd
        : 0
    const claudeResetTag = formatPoolCycleResetTag(claudePool)
    const cCapPart = cImplied > 0 ? `算 ${formatUsdCompact(cImplied)}` : `参 ${formatUsdCompact(claudePool.cap_usd)}`
    const rightText = `${cDisp.subBadgePrefix} · ${formatUsd(claudePool.cost_usd)} / ${cCapPart}`
    const cResetCd =
      claudePool.official_available && claudePool.official_reset_at
        ? formatResetCountdown(claudePool.official_reset_at, nowMs)
        : ''
    const cResetAbs =
      claudePool.official_available && claudePool.official_reset_at
        ? formatResetShort(claudePool.official_reset_at)
        : ''
    const cResetPart = cResetCd && cResetAbs ? `${cResetCd} (${cResetAbs})` : cResetCd || cResetAbs
    const isClaudeToday =
      !claudePool.official_available &&
      (claudePool.window === 'today' || (claudePool as unknown as Record<string, unknown>).window_key === 'today')
    const subTitleParts = [
      'Claude & GPT 独立配额池',
      isClaudeToday ? (claudePool.cap_source === 'calibrated' ? '周池实测 ÷ 7 推算' : '周池参考 ÷ 7') : '',
      claudeResetTag,
      cLowSample ? '已用不足 5%，暂按参考池均摊' : '',
      cResetPart
    ].filter(Boolean)

    return `
      <div class="aq-subpool-row">
        <span class="aq-subpool-name">
          <span class="aq-pool-dot tone-claude"></span>
          Claude 池
        </span>
        <div class="aq-subpool-bar-wrap">
          <div class="aq-bar-track aq-bar-thin">
            <div class="aq-bar-fill ${cFillCls}" style="width: ${cDisp.barWidthPct}%"></div>
          </div>
        </div>
        <span class="aq-subpool-val aq-num" title="${esc(subTitleParts.join(' · '))}">${esc(rightText)}</span>
        ${claudeResetTag ? `<span class="aq-subpool-val aq-num aq-subpool-reset" style="flex: 1 1 100%; min-width: 0; white-space: normal; overflow-wrap: anywhere; text-overflow: clip;" title="${esc(claudeResetTag)}">${esc(claudeResetTag)}</span>` : ''}
      </div>
    `
  }

  return `
    <section class="aq-card aq-hero-card">
      <div class="aq-hero-head">
        <div class="aq-hero-title-wrap">
          <span class="aq-pool-dot ${primaryDotTone}"></span>
          <span class="aq-hero-title">${esc(primaryLabel)}</span>
          <span class="aq-mini-pill ${hasOfficial || isTodayCalibrated ? 'tone-ok' : 'tone-muted'}">
            ${esc(sourceLabel)}
          </span>
        </div>
        ${
          hasOfficial
            ? resetCountdown
              ? `<div class="aq-hero-reset-stack" data-reset-iso="${esc(resetIso)}" title="${esc(resetShort ? `重置时间：${resetShort}` : resetCountdown)}">
                  <span class="aq-hero-reset-cd">${esc(resetCountdown)}</span>
                  ${resetShort ? `<span class="aq-hero-reset-abs aq-num">${esc(resetShort)}</span>` : ''}
                </div>`
              : `<span class="aq-hero-reset aq-num">实时校准</span>`
            : `<button
                type="button"
                class="aq-btn-ghost aq-btn-xs"
                data-action="sync-official"
                data-focus-key="hero:sync-official"
                ${uiState.syncingOfficial ? 'disabled' : ''}
              >${uiState.syncingOfficial ? '上传中…' : '上传官方余量'}</button>`
        }
      </div>

      <div class="aq-hero-body">
        <div class="aq-hero-primary">
          <span class="aq-hero-big tone-${disp.tone} aq-num">${esc(disp.heroPctText)}</span>
          <span class="aq-hero-big-label">${esc(disp.heroLabelText)}</span>
        </div>
        <div class="aq-hero-caps">
          ${
            hasOfficial
              ? `
            <div class="aq-hero-cap-item" title="${esc(isLowSample ? '官方已用不足 5%，暂按参考池均摊' : '实时计算满池 = 全车已报 ÷ 官方已用%')}">
              <span class="aq-hero-cap-label">实测满池</span>
              <span class="aq-hero-cap-val aq-num">${esc(impliedUsd > 0 ? `≈ ${formatUsdCompact(impliedUsd)}` : isLowSample ? '暂按参考' : '待≥5%')}</span>
            </div>
            <div class="aq-hero-cap-item" title="按当前 ${memberDivisor} 位在车成员均摊">
              <span class="aq-hero-cap-label">${impliedUsd > 0 ? '人均可用' : '人均参考'}</span>
              <span class="aq-hero-cap-val aq-num">${esc(impliedUsd > 0 ? `≈ ${formatUsdCompact(perMemberUsd)}` : formatUsdCompact(perMemberUsd))}</span>
            </div>
          `
              : isTodayCalibrated
                ? `
            <div class="aq-hero-cap-item" title="按周池实测满池 ÷ 7 推算今日日均上限">
              <span class="aq-hero-cap-label">实测日均</span>
              <span class="aq-hero-cap-val aq-num">${esc(`≈ ${formatUsdCompact(effectivePoolUsd)}`)}</span>
            </div>
            <div class="aq-hero-cap-item" title="按当前 ${memberDivisor} 位在车成员均摊日均上限">
              <span class="aq-hero-cap-label">人均日均</span>
              <span class="aq-hero-cap-val aq-num">${esc(`≈ ${formatUsdCompact(perMemberUsd)}`)}</span>
            </div>
          `
                : `
            <div class="aq-hero-cap-item">
              <span class="aq-hero-cap-label">全车已报</span>
              <span class="aq-hero-cap-val aq-num">${esc(formatUsd(costUsd))}</span>
            </div>
            <div class="aq-hero-cap-item">
              <span class="aq-hero-cap-label">人均参考</span>
              <span class="aq-hero-cap-val aq-num">${esc(formatUsdCompact(perMemberUsd))}</span>
            </div>
          `
          }
        </div>
      </div>

      <div class="aq-bar-track">
        <div class="aq-bar-fill ${heroFillCls}" style="width: ${disp.barWidthPct}%"></div>
      </div>

      <div class="aq-hero-foot aq-num">
        <span class="aq-hero-foot-text" title="${esc(heroFootText)}">${esc(heroFootText)}</span>
      </div>

      ${renderClaudeSubBar()}
    </section>
  `
}

/** 紧贴共享池主卡下方的「我的本周配额」聚焦高亮条（全部池且非今日时双池独立展示）。 */
export function renderSelfFocusStrip(
  win: DashboardWindow,
  pool: DashboardPool,
  members: MemberCard[],
  memberEmail: string,
  displayMode: DisplayMode
): string {
  const normEmail = normalizeEmail(memberEmail)
  const selfCard =
    members.find((m) => m.is_self) ??
    (normEmail ? members.find((m) => normalizeEmail(m.email ?? '') === normEmail) : undefined)
  if (!selfCard) return ''

  const q = resolveMemberDisplayState(selfCard, displayMode)
  const dualG = selfCard.pool_quotas?.gemini
  const dualC = selfCard.pool_quotas?.claude_gpt
  if (pool === 'all' && dualG && dualC) {
    const gDisp = resolvePoolQuotaDisplay(dualG, displayMode, 'gemini')
    const cDisp = resolvePoolQuotaDisplay(dualC, displayMode, 'claude_gpt')
    const capText = `G ${gDisp.isCalibrated ? '实测≈' : '参'}${formatUsdCompact(dualG.cap_usd)} · C ${cDisp.isCalibrated ? '实测≈' : '参'}${formatUsdCompact(dualC.cap_usd)}`
    const capTitle = `Gemini ${gDisp.isCalibrated ? '实测' : '参考'}均摊 ${formatUsd(dualG.cap_usd)}（参考 ${formatUsd(dualG.reference_cap_usd)}） · Claude ${cDisp.isCalibrated ? '实测' : '参考'}均摊 ${formatUsd(dualC.cap_usd)}（参考 ${formatUsd(dualC.reference_cap_usd)}）`
    const gTitle = gDisp.isRemaining
      ? gDisp.isOver
        ? `Gemini 已超出均摊额度 ${formatPercent(gDisp.overPct)}`
        : `Gemini 剩余约 ${formatUsd(gDisp.remainingUsd)}（已用 ${formatPercent(gDisp.usedPct)}）`
      : `Gemini 已用 ${formatUsd(dualG.spent_usd)} / ${formatUsd(dualG.cap_usd)}`
    const cTitle = cDisp.isRemaining
      ? cDisp.isOver
        ? `Claude 已超出均摊额度 ${formatPercent(cDisp.overPct)}`
        : `Claude 剩余约 ${formatUsd(cDisp.remainingUsd)}（已用 ${formatPercent(cDisp.usedPct)}）`
      : `Claude 已用 ${formatUsd(dualC.spent_usd)} / ${formatUsd(dualC.cap_usd)}`

    return `
    <section class="aq-self-focus" aria-label="我的配额聚焦">
      <div class="aq-self-left">
        <div class="aq-self-kicker-row">
          <span class="aq-self-kicker">${esc(formatSelfFocusTitle(win))}</span>
          <span class="aq-self-name" title="${esc(selfCard.name)}">· ${esc(selfCard.name)}</span>
        </div>
        <div class="aq-self-money">
          <span class="aq-self-cost aq-num">${esc(formatUsd(selfCard.cost_usd))}</span>
          <span class="aq-self-cap aq-num" title="${esc(capTitle)}">${esc(capText)}</span>
        </div>
      </div>

      <div class="aq-self-ratios is-dual">
        <div class="aq-self-metric" title="${esc(gTitle)}">
          <span class="aq-self-pct tone-${gDisp.tone} aq-num">${esc(gDisp.focusValueText)}</span>
          <span class="aq-self-pct-label">${esc(gDisp.shortMetricLabel)}</span>
        </div>
        <div class="aq-self-metric" title="${esc(cTitle)}">
          <span class="aq-self-pct tone-${cDisp.tone} aq-num">${esc(cDisp.focusValueText)}</span>
          <span class="aq-self-pct-label">${esc(cDisp.shortMetricLabel)}</span>
        </div>
        <span class="aq-self-sep" aria-hidden="true"></span>
        <div class="aq-self-metric" title="占全队比例：本人已用 ÷ 全车已报总和（均摊基准 ${esc(formatPercent(selfCard.share_pct))}）">
          <span class="aq-self-pct tone-accent aq-num">${esc(formatPercent(q.teamSharePct))}</span>
          <span class="aq-self-pct-label">占全队</span>
        </div>
      </div>
    </section>
  `
  }

  const capText = q.isCalibrated
    ? `/ 个人可用 ≈ ${formatUsdCompact(q.effectiveCapUsd)}`
    : `/ 个人参考 ${formatUsdCompact(q.effectiveCapUsd)}`
  const capTitle = q.isCalibrated
    ? `实测满池均摊 ${formatUsd(q.effectiveCapUsd)}（静态参考均摊 ${formatUsd(q.referenceCapUsd)}）`
    : `静态参考均摊 ${formatUsd(q.effectiveCapUsd)}`
  const personalTitle = q.isRemaining
    ? q.isOver
      ? `个人已超出均摊额度 ${formatPercent(q.overPct)}`
      : `个人剩余约 ${formatUsd(q.remainingUsd)}（已用 ${formatPercent(q.effectiveUsedPct)}）`
    : `${q.personalLabel}：本人已用 ÷ 个人可用额度`

  return `
    <section class="aq-self-focus" aria-label="我的配额聚焦">
      <div class="aq-self-left">
        <div class="aq-self-kicker-row">
          <span class="aq-self-kicker">${esc(formatSelfFocusTitle(win))}</span>
          <span class="aq-self-name" title="${esc(selfCard.name)}">· ${esc(selfCard.name)}</span>
        </div>
        <div class="aq-self-money">
          <span class="aq-self-cost aq-num">${esc(formatUsd(selfCard.cost_usd))}</span>
          <span class="aq-self-cap aq-num" title="${esc(capTitle)}">${esc(capText)}</span>
        </div>
      </div>

      <div class="aq-self-ratios">
        <div class="aq-self-metric" title="${esc(personalTitle)}">
          <span class="aq-self-pct tone-${q.tone} aq-num">${esc(q.selfFocusValueText)}</span>
          <span class="aq-self-pct-label">${esc(q.selfFocusLabelText)}</span>
        </div>
        <span class="aq-self-sep" aria-hidden="true"></span>
        <div class="aq-self-metric" title="占全队比例：本人已用 ÷ 全车已报总和（均摊基准 ${esc(formatPercent(selfCard.share_pct))}）">
          <span class="aq-self-pct tone-accent aq-num">${esc(formatPercent(q.teamSharePct))}</span>
          <span class="aq-self-pct-label">占全队</span>
        </div>
      </div>
    </section>
  `
}

/** 仅预警冒泡：渲染已触发护栏规则胶囊（精简态短名，详细态全名），绝不渲染进度条。 */
function renderGuardrailPills(rules: GuardrailRuleView[], detailed: boolean): string {
  if (rules.length === 0) return ''
  const pills = rules
    .map((r) => {
      const cls = r.status === 'critical' ? 'is-critical' : 'is-warn'
      const label = detailed ? r.name : r.shortName
      const val = detailed
        ? `${formatPercent(r.usedPct)} / ${formatPercent(r.limitPct)}`
        : `${Math.round(r.usedPct)}%/${Math.round(r.limitPct)}%`
      const title = `${r.name}：${formatPercent(r.usedPct)} / ${formatPercent(r.limitPct)} · ${formatUsd(
        r.spentUsd
      )} / ${formatUsd(r.baseUsd)}`
      return `<span class="aq-mc-alert-pill ${cls} aq-num" title="${esc(title)}">⚠ ${esc(label)} ${esc(val)}</span>`
    })
    .join('')
  return detailed ? `<div class="aq-mc-pills-foot">${pills}</div>` : `<div class="aq-mc-alerts">${pills}</div>`
}

interface MemberTileView {
  label: string
  valueText: string
  tone: string
  widthPct: number
  title: string
}

/** 单个独立配额池的精简指标块（G/C 实测或参考 + 底部 2.5px 进度边线，已用模式下静默 0% 空闲池）。 */
function buildPoolTileView(
  pq: MemberPoolQuota,
  key: string,
  displayMode: DisplayMode,
  useLetter: boolean
): MemberTileView {
  const disp = resolvePoolQuotaDisplay(pq, displayMode, key)
  const poolName = key === 'claude_gpt' ? 'Claude' : 'Gemini'
  const letter = key === 'claude_gpt' ? 'C' : 'G'
  const src = disp.isCalibrated ? '实测' : '参考'
  const idleMuted = !disp.isRemaining && disp.usedPct <= 0.001
  const tone = idleMuted ? 'muted' : disp.tone
  const title = `${poolName} ${src} · 已用 ${formatUsd(pq.spent_usd)} / ${formatUsd(pq.cap_usd)} (${formatPercent(
    disp.usedPct
  )})`
  return {
    label: useLetter ? `${letter} ${src}` : `${poolName} ${src}`,
    valueText: disp.valueText,
    tone,
    widthPct: disp.barWidthPct,
    title
  }
}

/** 无独立池配额时的个人额度指标块（兼容旧版服务端）。 */
function buildPersonalTileView(
  q: ReturnType<typeof resolveMemberDisplayState>,
  member: MemberCard
): MemberTileView {
  const isRemaining = q.isRemaining
  const valueText = isRemaining
    ? q.isOver
      ? `超 +${formatPercent(q.overPct)}`
      : `剩 ${formatPercent(q.remainingPct)}`
    : `用 ${formatPercent(q.effectiveUsedPct)}`
  const title = `${q.personalLabel} · 已用 ${formatUsd(member.cost_usd)} / ${formatUsd(
    q.effectiveCapUsd
  )} (${formatPercent(q.effectiveUsedPct)})`
  return {
    label: q.isCalibrated ? '个人实测' : '个人参考',
    valueText,
    tone: q.tone,
    widthPct: q.barWidthPct,
    title
  }
}

function renderCompactTile(tile: MemberTileView): string {
  return `<div class="aq-mc-tile" title="${esc(tile.title)}">
    <span class="aq-mc-tile-label">${esc(tile.label)}</span>
    <span class="aq-mc-tile-val aq-num tone-${esc(tile.tone)}">${esc(tile.valueText)}</span>
    <span class="aq-mc-tile-track"><span class="aq-mc-tile-fill tone-${esc(
      tile.tone
    )}" style="display:block;width:${tile.widthPct}%"></span></span>
  </div>`
}

function renderShareTile(q: ReturnType<typeof resolveMemberDisplayState>): string {
  const width = clampProgressPct(q.teamSharePct)
  const title = `占全队 ${formatPercent(q.teamSharePct)} · 均摊基准 ${formatPercent(q.benchmarkPct)}`
  return `<div class="aq-mc-tile" title="${esc(title)}">
    <span class="aq-mc-tile-label">占全队</span>
    <span class="aq-mc-tile-val aq-num tone-accent">${esc(formatPercent(q.teamSharePct))}</span>
    <span class="aq-mc-tile-track">
      <span class="aq-mc-tile-fill tone-accent" style="display:block;width:${width}%"></span>
      ${q.benchmarkPct > 0 ? `<span class="aq-mc-tile-tick" style="left:${q.benchmarkPct}%"></span>` : ''}
    </span>
  </div>`
}

/** 详细态：水平对齐三列进度行（标签 | 进度条 | 右侧定宽数值 + 附注）。 */
function renderDetailPoolRow(
  pq: MemberPoolQuota,
  key: string,
  displayMode: DisplayMode,
  useLetter: boolean
): string {
  const disp = resolvePoolQuotaDisplay(pq, displayMode, key)
  const poolName = key === 'claude_gpt' ? 'Claude' : 'Gemini'
  const letter = key === 'claude_gpt' ? 'C' : 'G'
  const src = disp.isCalibrated ? '实测' : '参考'
  const idleMuted = !disp.isRemaining && disp.usedPct <= 0.001
  const tone = idleMuted ? 'muted' : disp.tone
  const pctText = formatPercent(disp.isRemaining ? disp.remainingPct : disp.usedPct)
  const capText = disp.isRemaining
    ? disp.isOver
      ? `超 ${formatUsd(Math.max(0, Number(pq.spent_usd) - Number(pq.cap_usd)))}`
      : `剩 ${formatUsdCompact(disp.remainingUsd)}`
    : `${formatUsdCompact(pq.spent_usd)}/${formatUsdCompact(pq.cap_usd)}`
  const title = `${poolName} ${src} · 已用 ${formatUsd(pq.spent_usd)} / ${formatUsd(pq.cap_usd)} (${formatPercent(
    disp.usedPct
  )})`
  return `<div class="aq-mc-hrow" title="${esc(title)}">
    <span class="aq-mc-hrow-label">${esc(useLetter ? `${letter} ${src}` : `${poolName} ${src}`)}</span>
    <div class="aq-bar-track aq-bar-thin"><div class="aq-bar-fill tone-${esc(
      tone
    )}" style="width:${disp.barWidthPct}%"></div></div>
    <span class="aq-mc-hrow-val aq-num"><span class="aq-mc-hrow-pct tone-${esc(
      tone
    )}">${esc(pctText)}</span><span class="aq-mc-hrow-cap">${esc(capText)}</span></span>
  </div>`
}

function renderDetailShareRow(q: ReturnType<typeof resolveMemberDisplayState>): string {
  const width = clampProgressPct(q.teamSharePct)
  const title = `占全队 ${formatPercent(q.teamSharePct)} · 均摊基准 ${formatPercent(q.benchmarkPct)}`
  return `<div class="aq-mc-hrow" title="${esc(title)}">
    <span class="aq-mc-hrow-label">占全队</span>
    <div class="aq-bar-track aq-bar-thin has-benchmark">
      <div class="aq-bar-fill tone-accent" style="width:${width}%"></div>
      ${q.benchmarkPct > 0 ? `<span class="aq-benchmark" style="left:${q.benchmarkPct}%"></span>` : ''}
    </div>
    <span class="aq-mc-hrow-val aq-num"><span class="aq-mc-hrow-pct tone-accent">${esc(
      formatPercent(q.teamSharePct)
    )}</span><span class="aq-mc-hrow-cap">${esc(`均 ${Math.round(q.benchmarkPct)}%`)}</span></span>
  </div>`
}

/**
 * 成员卡片：全局「精简 / 详细」双密度 + 精简态单卡原地展开。
 * - 仅预警冒泡：两种密度均只展示 warn / critical 护栏规则胶囊，绝不渲染 0% 进度条墙；
 * - 占全队比例与均摊基准竖线在剩余 / 已用双模式下永不反转。
 */
export function renderMemberCard(
  member: MemberCard,
  displayMode: DisplayMode,
  pool: DashboardPool = 'all',
  win: DashboardWindow = '7d',
  cardDensity: MemberCardDensity = 'compact',
  expanded = false
): string {
  const density = normalizeCardDensity(cardDensity)
  const isDetail = density === 'detail' || expanded
  const isCompactGlobal = density === 'compact'
  const q = resolveMemberDisplayState(member, displayMode)
  const hb = formatHeartbeatLabel(member.heartbeat_status)
  const dualG = member.pool_quotas?.gemini
  const dualC = member.pool_quotas?.claude_gpt
  const isDual = pool === 'all' && Boolean(dualG && dualC)
  const rules = toGuardrailRuleViews((member as unknown as Record<string, unknown>).rule_statuses)
  const memberKey = String(member.id ?? '')

  const gDisp = dualG ? resolvePoolQuotaDisplay(dualG, displayMode, 'gemini') : null
  const cDisp = dualC ? resolvePoolQuotaDisplay(dualC, displayMode, 'claude_gpt') : null

  // 单池场景：按当前过滤池优先，其次回落到唯一存在的池
  const singlePoolKey = pool === 'claude_gpt' ? 'claude_gpt' : 'gemini'
  const singlePq =
    (singlePoolKey === 'claude_gpt' ? dualC : dualG) ?? (dualG ?? dualC) ?? null
  const singleKey = singlePq
    ? singlePq === dualC && dualC
      ? 'claude_gpt'
      : 'gemini'
    : singlePoolKey

  let toneClass = 'card-ok'
  const hasCritical =
    member.quota_status === 'critical' ||
    member.quota_status === 'over' ||
    rules.some((r) => r.status === 'critical') ||
    (isDual && Boolean((gDisp && gDisp.tone === 'over') || (cDisp && cDisp.tone === 'over'))) ||
    (!isDual && q.tone === 'over')
  const hasWarn =
    member.quota_status === 'warn' ||
    rules.some((r) => r.status === 'warn') ||
    (isDual && Boolean((gDisp && gDisp.tone === 'warn') || (cDisp && cDisp.tone === 'warn'))) ||
    (!isDual && q.tone === 'warn')
  if (hasCritical) toneClass = 'card-over'
  else if (hasWarn) toneClass = 'card-warn'

  const interactiveAttrs = isCompactGlobal
    ? ` data-card-toggle="${esc(memberKey)}" role="button" tabindex="0" aria-expanded="${
        isDetail ? 'true' : 'false'
      }" title="${isDetail ? '点击收起为精简视图' : '点击单独展开详细视图'}"`
    : ''
  const chev = isCompactGlobal ? `<span class="aq-mc-chev" aria-hidden="true">${isDetail ? '▾' : '▸'}</span>` : ''
  const costHtml = `<span class="aq-member-cost aq-num">${esc(formatUsd(member.cost_usd))}</span>`
  const selfTag = member.is_self ? '<span class="aq-tag aq-tag-self">我</span>' : ''

  const headLeft = `<div class="aq-mc-left">
      <span class="aq-hb-dot tone-${hb.tone}" title="${esc(hb.label)}"></span>
      <span class="aq-member-name" title="${esc(member.name)}">${esc(member.name)}</span>
      ${selfTag}
      ${isDual ? `<span class="aq-mc-share aq-num">占 ${esc(formatPercent(q.teamSharePct))}</span>` : ''}
    </div>`

  if (!isDetail) {
    const tiles: string[] = []
    if (isDual && dualG && dualC) {
      tiles.push(renderCompactTile(buildPoolTileView(dualG, 'gemini', displayMode, true)))
      tiles.push(renderCompactTile(buildPoolTileView(dualC, 'claude_gpt', displayMode, true)))
    } else {
      tiles.push(
        renderCompactTile(
          singlePq ? buildPoolTileView(singlePq, singleKey, displayMode, false) : buildPersonalTileView(q, member)
        )
      )
      tiles.push(renderShareTile(q))
    }
    return `
    <article data-member-card-id="${esc(memberKey)}" class="aq-member-card aq-mc-compact ${toneClass} ${member.is_self ? 'is-self' : ''}${interactiveAttrs ? ' is-clickable' : ''}"${interactiveAttrs}>
      <div class="aq-mc-top">
        ${headLeft}
        <div class="aq-mc-right">${costHtml}${chev}</div>
      </div>
      <div class="aq-mc-tiles">${tiles.join('')}</div>
      ${renderGuardrailPills(rules, false)}
    </article>
  `
  }

  const rows: string[] = []
  if (isDual && dualG && dualC) {
    rows.push(renderDetailPoolRow(dualG, 'gemini', displayMode, true))
    rows.push(renderDetailPoolRow(dualC, 'claude_gpt', displayMode, true))
  } else if (singlePq) {
    rows.push(renderDetailPoolRow(singlePq, singleKey, displayMode, false))
  } else {
    const pctText = formatPercent(q.isRemaining ? (q.isOver ? 0 : q.remainingPct) : q.effectiveUsedPct)
    const capText = q.isRemaining
      ? q.isOver
        ? `超 ${formatUsd(Math.max(0, Number(member.cost_usd) - Number(q.effectiveCapUsd)))}`
        : `剩 ${formatUsdCompact(q.remainingUsd)}`
      : `${formatUsdCompact(member.cost_usd)}/${formatUsdCompact(q.effectiveCapUsd)}`
    rows.push(`<div class="aq-mc-hrow" title="${esc(q.personalLabel)}">
      <span class="aq-mc-hrow-label">${esc(q.isCalibrated ? '个人实测' : '个人参考')}</span>
      <div class="aq-bar-track aq-bar-thin"><div class="aq-bar-fill tone-${esc(
        q.tone
      )}" style="width:${q.barWidthPct}%"></div></div>
      <span class="aq-mc-hrow-val aq-num"><span class="aq-mc-hrow-pct tone-${esc(
        q.tone
      )}">${esc(pctText)}</span><span class="aq-mc-hrow-cap">${esc(capText)}</span></span>
    </div>`)
  }
  rows.push(renderDetailShareRow(q))

  return `
    <article data-member-card-id="${esc(memberKey)}" class="aq-member-card aq-mc-detail ${toneClass} ${member.is_self ? 'is-self' : ''}${interactiveAttrs ? ' is-clickable' : ''}"${interactiveAttrs}>
      <div class="aq-mc-top">
        ${headLeft}
        <div class="aq-mc-right">${costHtml}<span class="aq-mc-events aq-num">${esc(
          `${member.event_count ?? 0} 次`
        )}</span>${chev}</div>
      </div>
      <div class="aq-mc-rows">${rows.join('')}</div>
      ${renderGuardrailPills(rules, true)}
    </article>
  `
}

export function renderDashboardArea(snap: WorkerStatusSnapshot): string {
  if (snap.connection.status === 'unconfigured') {
    return ''
  }

  const win = snap.dashboardWindow
  const pool = snap.dashboardPool
  const displayMode = normalizeDisplayMode(snap.displayMode)
  const cardDensity = normalizeCardDensity(snap.cardDensity)

  const filtersHtml = `
    <div class="aq-filters">
      <div class="aq-seg aq-seg-4" role="tablist" aria-label="统计时间窗">
        ${WINDOW_OPTIONS.map(
          (opt) => `
          <button
            type="button"
            class="aq-seg-btn ${win === opt.value ? 'is-active' : ''}"
            data-window="${opt.value}"
          >${esc(opt.label)}</button>
        `
        ).join('')}
      </div>
      <div class="aq-filters-right">
        <div class="aq-seg aq-seg-3" role="tablist" aria-label="配额池筛选">
          ${POOL_OPTIONS.map(
            (opt) => `
            <button
              type="button"
              class="aq-seg-btn ${pool === opt.value ? 'is-active' : ''}"
              data-pool="${opt.value}"
            >${esc(opt.label)}</button>
          `
          ).join('')}
        </div>
        <div class="aq-seg aq-seg-2" role="tablist" aria-label="配额显示方式">
          ${DISPLAY_MODE_OPTIONS.map(
            (opt) => `
            <button
              type="button"
              class="aq-seg-btn ${displayMode === opt.value ? 'is-active' : ''}"
              role="tab"
              aria-selected="${displayMode === opt.value ? 'true' : 'false'}"
              data-display-mode="${opt.value}"
            >${esc(opt.label)}</button>
          `
          ).join('')}
        </div>
      </div>
    </div>
  `

  if (!snap.dashboard) {
    return `
      ${filtersHtml}
      <section class="aq-card aq-empty">
        ${
          snap.dashboardError
            ? `<div class="aq-alert-err">${esc(snap.dashboardError)}</div>`
            : uiState.fetchingDashboard || snap.connection.status === 'connecting'
              ? '正在加载全队 20x 配额看板...'
              : '暂无看板数据，点击上方「同步」拉取最新全队统计。'
        }
      </section>
    `
  }

  const team = snap.dashboard.team
  const members = snap.dashboard.members ?? []
  const geminiPool = team.pools?.gemini
  const claudePool = team.pools?.claude_gpt
  const enabledMembers = team.enabled_members || members.length || 1

  return `
    ${filtersHtml}
    ${snap.dashboardError ? `<div class="aq-alert-err">${esc(snap.dashboardError)}</div>` : ''}

    ${renderSharedPoolHero(pool, geminiPool, claudePool, enabledMembers, displayMode)}
    ${renderSelfFocusStrip(win, pool, members, snap.connection.memberEmail, displayMode)}

    <div class="aq-section-head">
      <span class="aq-section-title">全队成员（${members.length}）</span>
      <div class="aq-section-actions">
        <span class="aq-field-hint aq-num">${team.event_count} 次 · 缓存 ${esc(formatPercent(team.cache_hit_rate))}</span>
        <div class="aq-seg aq-seg-2 aq-density-seg" role="tablist" aria-label="成员卡片密度">
          ${CARD_DENSITY_OPTIONS.map(
            (opt) => `
            <button
              type="button"
              class="aq-seg-btn ${cardDensity === opt.value ? 'is-active' : ''}"
              role="tab"
              aria-selected="${cardDensity === opt.value ? 'true' : 'false'}"
              data-card-density="${opt.value}"
            >${esc(opt.label)}</button>
          `
          ).join('')}
        </div>
      </div>
    </div>
    ${
      members.length > 1
        ? (() => {
            const palette = ['var(--aq-mem-1)', 'var(--aq-mem-2)', 'var(--aq-mem-3)', 'var(--aq-mem-4)', 'var(--aq-mem-5)', 'var(--aq-mem-6)']
            const sumSpend = members.reduce((acc, m) => acc + Number(m.cost_usd ?? 0), 0)
            if (sumSpend <= 0) return ''
            return `<div class="aq-mini-dist" aria-label="成员消耗分布">${members
              .map((m, i) => {
                const share = (Number(m.cost_usd ?? 0) / sumSpend) * 100
                if (share <= 0) return ''
                return `<span class="aq-mini-dist-seg" style="width: ${share.toFixed(2)}%; background: ${palette[i % palette.length]}" title="${esc(m.name)}: ${esc(formatUsd(m.cost_usd))} (${esc(formatPercent(share))})"></span>`
              })
              .join('')}</div>`
          })()
        : ''
    }

    <div class="aq-member-list">
      ${
        members.length > 0
          ? members
              .map((m) =>
                renderMemberCard(
                  m,
                  displayMode,
                  pool,
                  win,
                  cardDensity,
                  uiState.expandedMemberIds.has(String(m.id ?? ''))
                )
              )
              .join('')
          : '<div class="aq-card aq-empty">当前时间窗口暂无成员用量记录</div>'
      }
    </div>

    ${
      snap.connection.serverUrl
        ? `
      <button type="button" class="aq-footer-link" data-action="open-web" data-focus-key="footer:open-web">
        <span>在浏览器打开完整网页看板</span>
        ${SVG.external}
      </button>
    `
        : ''
    }
  `
}

export type FocusKind =
  | 'focus-key'
  | 'member'
  | 'field'
  | 'tg-pref'
  | 'action'
  | 'window'
  | 'pool'
  | 'display-mode'
  | 'card-density'

export interface FocusSnapshot {
  kind: FocusKind
  key: string
  selectionStart?: number
  selectionEnd?: number
  selectionDirection?: 'forward' | 'backward' | 'none'
}

const FOCUS_KINDS: ReadonlyArray<{ kind: FocusKind; attr: string }> = [
  { kind: 'focus-key', attr: 'data-focus-key' },
  { kind: 'member', attr: 'data-member-card-id' },
  { kind: 'field', attr: 'data-field' },
  { kind: 'tg-pref', attr: 'data-tg-pref' },
  { kind: 'action', attr: 'data-action' },
  { kind: 'window', attr: 'data-window' },
  { kind: 'pool', attr: 'data-pool' },
  { kind: 'display-mode', attr: 'data-display-mode' },
  { kind: 'card-density', attr: 'data-card-density' }
]

/** 重绘目标是否仍可安全聚焦：通用排除禁用、inert 与显式负 tabindex，成员卡还需保持 tabindex=0。 */
function isRestorableFocusTarget(el: Element, kind: FocusKind): boolean {
  const target = el as unknown as { disabled?: unknown; tabIndex?: unknown }
  if (target.disabled === true) return false
  if (typeof el.hasAttribute === 'function') {
    if (el.hasAttribute('disabled') || el.hasAttribute('inert')) return false
    if (typeof el.closest === 'function' && el.closest('[inert]')) return false
  }
  const tabAttr = typeof el.getAttribute === 'function' ? el.getAttribute('tabindex') : null
  if (tabAttr !== null && Number(tabAttr) < 0) return false
  if (typeof target.tabIndex === 'number' && target.tabIndex < 0) return false
  if (kind === 'member' && tabAttr !== '0') return false
  return true
}

/** 捕获 root 内当前焦点控件的最小稳定描述（优先区域唯一 data-focus-key，再回退到成员卡/字段/动作/分段按钮），供整树重绘后恢复。 */
export function captureFocusSnapshot(
  root: ParentNode,
  activeElement?: Element | null
): FocusSnapshot | null {
  const doc: Document | null = typeof document !== 'undefined' ? document : null
  const active = activeElement !== undefined ? activeElement : doc ? doc.activeElement : null
  if (!active) return null
  const rootNode = root as unknown as Node
  if (typeof rootNode.contains === 'function' && active !== (root as unknown as Node) && !rootNode.contains(active)) {
    return null
  }
  for (const { kind, attr } of FOCUS_KINDS) {
    const el = active as Element
    if (typeof el.getAttribute !== 'function') continue
    const value = el.getAttribute(attr)
    if (value === null) continue
    const snap: FocusSnapshot = { kind, key: value }
    if (kind === 'field') {
      const input = active as HTMLInputElement
      try {
        if (typeof input.selectionStart === 'number') {
          snap.selectionStart = input.selectionStart
          snap.selectionEnd =
            typeof input.selectionEnd === 'number' ? input.selectionEnd : input.selectionStart
          snap.selectionDirection = input.selectionDirection ?? 'none'
        }
      } catch {
        // number 等输入类型不支持 selectionStart，仅恢复焦点
      }
    }
    return snap
  }
  return null
}

/** 重绘后按稳定键恢复焦点（成员卡必须仍可聚焦），文本输入同时恢复光标区间。 */
export function restoreFocusSnapshot(root: ParentNode, snap: FocusSnapshot | null): void {
  if (!snap) return
  const entry = FOCUS_KINDS.find((item) => item.kind === snap.kind)
  if (!entry) return
  if (typeof (root as unknown as ParentNode).querySelectorAll !== 'function') return
  const nodes = Array.from((root as unknown as ParentNode).querySelectorAll(`[${entry.attr}]`))
  let match: HTMLElement | null = null
  for (const node of nodes) {
    const el = node as Element
    if (el.getAttribute(entry.attr) !== snap.key) continue
    if (!isRestorableFocusTarget(el, snap.kind)) continue
    match = node as HTMLElement
    break
  }
  if (!match || (match as HTMLButtonElement).disabled) return
  if (typeof match.focus !== 'function') return
  try {
    match.focus({ preventScroll: true })
  } catch {
    try {
      match.focus()
    } catch {
      return
    }
  }
  if (
    snap.kind === 'field' &&
    snap.selectionStart !== undefined &&
    typeof (match as HTMLInputElement).setSelectionRange === 'function'
  ) {
    try {
      ;(match as HTMLInputElement).setSelectionRange(
        snap.selectionStart,
        snap.selectionEnd ?? snap.selectionStart,
        snap.selectionDirection
      )
    } catch {
      // 某些 input 类型不支持 setSelectionRange，焦点已恢复即可
    }
  }
}

function render(): void {
  if (!rootEl) return
  if (uiState.loading || !uiState.snapshot) {
    rootEl.innerHTML = `
      <div class="aq-app">
        <section class="aq-card aq-empty">正在初始化 AGY Scout...</section>
      </div>
    `
    return
  }

  const snap = uiState.snapshot
  const focusSnapshot = captureFocusSnapshot(rootEl)
  rootEl.innerHTML = `
    <div class="aq-app">
      ${renderTopBar(snap)}
      ${renderPlanStrip(snap)}
      ${renderAlertStrip(snap)}
      ${
        uiState.notice
          ? `<div class="aq-notice tone-${uiState.notice.tone}">${esc(uiState.notice.text)}</div>`
          : ''
      }
      ${renderConfigCard(snap)}
      ${renderDashboardArea(snap)}
    </div>
  `
  restoreFocusSnapshot(rootEl, focusSnapshot)
}

function bindEvents(signal: AbortSignal): void {
  document.addEventListener(
    'click',
    (event) => {
      const target = (event.target as HTMLElement | null)?.closest<HTMLElement>(
        '[data-action], [data-window], [data-pool], [data-display-mode], [data-card-density]'
      )
      if (!target) return

      const action = target.dataset.action
      if (action === 'sync-now') {
        void handleSyncNow()
        return
      }
      if (action === 'sync-official') {
        void handleSyncOfficialQuota()
        return
      }
      if (action === 'toggle-config') {
        uiState.configOpen = !uiState.configOpen
        uiState.configTouchedByUser = true
        if (uiState.configOpen && uiState.snapshot?.connection.status === 'connected') {
          void handleLoadTgStatus()
        }
        render()
        return
      }
      if (action === 'tg-refresh') {
        void handleLoadTgStatus()
        return
      }
      if (action === 'tg-create-bind') {
        void handleCreateTgBindToken()
        return
      }
      if (action === 'tg-unbind') {
        void handleUnbindTg()
        return
      }
      if (action === 'toggle-paused') {
        void handleTogglePaused()
        return
      }
      if (action === 'rescan-all') {
        void handleRescanAll()
        return
      }
      if (action === 'rebind-grant') {
        void handleRebindWithGrant()
        return
      }
      if (action === 'open-web') {
        void handleOpenWebDashboard()
        return
      }

      const win = target.dataset.window as DashboardWindow | undefined
      if (win && uiState.snapshot) {
        void handleFilterChange(win, uiState.snapshot.dashboardPool)
        return
      }

      const pool = target.dataset.pool as DashboardPool | undefined
      if (pool && uiState.snapshot) {
        void handleFilterChange(uiState.snapshot.dashboardWindow, pool)
        return
      }

      const mode = target.dataset.displayMode as DisplayMode | undefined
      if (mode && uiState.snapshot) {
        void handleDisplayModeChange(mode)
        return
      }

      const density = target.dataset.cardDensity as MemberCardDensity | undefined
      if (density) {
        void handleCardDensityChange(density)
      }
    },
    { signal }
  )

  // 精简态单卡原地展开：整卡可点击，但卡片内嵌套的按钮/链接/输入等交互元素不得触发
  document.addEventListener(
    'click',
    (event) => {
      const target = event.target as HTMLElement | null
      if (!target) return
      if (target.closest('button, a, input, select, textarea, label')) return
      const card = target.closest<HTMLElement>('[data-card-toggle]')
      if (!card) return
      toggleMemberCardExpand(card.dataset.cardToggle ?? '')
    },
    { signal }
  )

  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Spacebar') return
      const target = event.target as HTMLElement | null
      if (!target) return
      const card = target.closest<HTMLElement>('[data-card-toggle]')
      if (!card || !target.closest('[data-card-toggle]')) return
      if (target.closest('button, a, input, select, textarea, label')) return
      event.preventDefault()
      toggleMemberCardExpand(card.dataset.cardToggle ?? '')
    },
    { signal }
  )

  document.addEventListener(
    'input',
    (event) => {
      const el = event.target as HTMLInputElement | null
      if (!el?.dataset.field) return
      const field = el.dataset.field
      uiState.draftDirty = true
      if (field === 'serverUrl') uiState.draft.serverUrl = el.value
      else if (field === 'carpoolCode') uiState.draft.carpoolCode = el.value
      else if (field === 'email') uiState.draft.email = el.value
      else if (field === 'syncIntervalSec') {
        const n = Number(el.value)
        if (Number.isFinite(n)) uiState.draft.syncIntervalSec = n
      }
    },
    { signal }
  )

  document.addEventListener(
    'change',
    (event) => {
      const el = event.target as HTMLInputElement | null
      if (el?.dataset.tgPref) {
        const key = el.dataset.tgPref as 'notify_alerts' | 'notify_digest' | 'notify_pool_low'
        void handleUpdateTgPref(key, el.checked)
        return
      }
      if (!el?.dataset.field) return
      if (el.dataset.field === 'statusBarEnabled') {
        uiState.draftDirty = true
        uiState.draft.statusBarEnabled = el.checked
      } else if (el.dataset.field === 'syncOfficialQuota') {
        uiState.draftDirty = true
        uiState.draft.syncOfficialQuota = el.checked
      }
    },
    { signal }
  )

  document.addEventListener(
    'submit',
    (event) => {
      const form = event.target as HTMLFormElement | null
      if (form?.dataset.form === 'config') {
        event.preventDefault()
        void handleSaveConfig()
      }
    },
    { signal }
  )
}

export async function handleLoadTgStatus(): Promise<void> {
  if (uiState.tgBusy) return
  const gen = uiState.tgOpGen
  uiState.tgBusy = true
  render()
  try {
    const res = (await window.orca.plugin.request('quota.getTelegramStatus')) as unknown as MemberTelegramStatus
    if (gen !== uiState.tgOpGen) return
    uiState.tgStatus = res
  } catch (err) {
    if (gen !== uiState.tgOpGen) return
    showNotice(err instanceof Error ? err.message : '读取 Telegram 状态失败', 'err')
  } finally {
    if (gen !== uiState.tgOpGen) return
    uiState.tgBusy = false
    render()
  }
}

export async function handleCreateTgBindToken(): Promise<void> {
  if (uiState.tgBusy) return
  const gen = uiState.tgOpGen
  uiState.tgBusy = true
  render()
  try {
    const res = (await window.orca.plugin.request('quota.createTelegramBindToken')) as unknown as MemberTelegramBindToken
    if (gen !== uiState.tgOpGen) return
    uiState.tgBindToken = res
    showNotice('已生成一次性 Telegram 绑定码（10 分钟有效）', 'ok')
  } catch (err) {
    if (gen !== uiState.tgOpGen) return
    showNotice(err instanceof Error ? err.message : '生成绑定码失败', 'err')
  } finally {
    if (gen !== uiState.tgOpGen) return
    uiState.tgBusy = false
    render()
  }
}

export async function handleUpdateTgPref(
  key: 'notify_alerts' | 'notify_digest' | 'notify_pool_low',
  checked: boolean
): Promise<void> {
  if (uiState.tgBusy) return
  const gen = uiState.tgOpGen
  uiState.tgBusy = true
  render()
  try {
    const res = (await window.orca.plugin.request('quota.updateTelegramPrefs', {
      [key]: checked
    })) as unknown as MemberTelegramStatus
    if (gen !== uiState.tgOpGen) return
    uiState.tgStatus = res
    showNotice('已更新个人 Telegram 推送偏好', 'ok')
  } catch (err) {
    if (gen !== uiState.tgOpGen) return
    showNotice(err instanceof Error ? err.message : '更新偏好失败', 'err')
  } finally {
    if (gen !== uiState.tgOpGen) return
    uiState.tgBusy = false
    render()
  }
}

export async function handleUnbindTg(): Promise<void> {
  if (uiState.tgBusy) return
  const gen = uiState.tgOpGen
  uiState.tgBusy = true
  render()
  try {
    await window.orca.plugin.request('quota.unbindTelegram')
    if (gen !== uiState.tgOpGen) return
    uiState.tgBindToken = null
    if (uiState.tgStatus) {
      uiState.tgStatus = { ...uiState.tgStatus, bound: false, tg_user_id_mask: '' }
    }
    showNotice('已解除个人 Telegram 绑定', 'ok')
  } catch (err) {
    if (gen !== uiState.tgOpGen) return
    showNotice(err instanceof Error ? err.message : '解绑失败', 'err')
  } finally {
    if (gen !== uiState.tgOpGen) return
    uiState.tgBusy = false
    render()
  }
}

/** 暴露卡片密度与单卡展开态供面板与测试观测（纯内存态，不落盘）。 */
export function getPanelCardDensityDebugState(): { cardDensity: string; expandedMemberIds: string[] } {
  return {
    cardDensity: normalizeCardDensity(uiState.snapshot?.cardDensity),
    expandedMemberIds: Array.from(uiState.expandedMemberIds)
  }
}

export function getTelegramPanelDebugState() {
  return {
    tgStatus: uiState.tgStatus,
    tgBindToken: uiState.tgBindToken,
    tgBusy: uiState.tgBusy,
    tgOpGen: uiState.tgOpGen
  }
}

function refreshCountdownNodes(): void {
  if (!rootEl || document.hidden) return
  rootEl.querySelectorAll<HTMLElement>('[data-reset-iso]').forEach((el) => {
    const iso = el.dataset.resetIso
    if (!iso) return
    const cdEl = el.querySelector<HTMLElement>('.aq-hero-reset-cd')
    if (cdEl) {
      cdEl.textContent = formatResetCountdown(iso)
    }
  })
}

function cleanup(): void {
  autoRefreshController?.dispose()
  autoRefreshController = null
  pendingFilterRequest = null
  if (countdownTimer) {
    clearInterval(countdownTimer)
    countdownTimer = null
  }
  if (noticeTimer) {
    clearTimeout(noticeTimer)
    noticeTimer = null
  }
  domAbortController?.abort()
  domAbortController = null
  for (const d of orcaDisposables) {
    try {
      d.dispose()
    } catch {
      // 忽略清理异常
    }
  }
  orcaDisposables = []
}

function bootstrap(): void {
  const styleEl = document.createElement('style')
  styleEl.textContent = PANEL_CSS
  document.head.appendChild(styleEl)

  rootEl = document.createElement('div')
  document.body.innerHTML = ''
  document.body.appendChild(rootEl)

  domAbortController = new AbortController()
  const { signal } = domAbortController
  bindEvents(signal)

  autoRefreshController = createPanelAutoRefreshController({
    intervalMs: PANEL_POLL_INTERVAL_MS,
    visibilityThrottleMs: PANEL_VISIBILITY_THROTTLE_MS,
    isHidden: () => document.hidden,
    canRefresh: () =>
      isPanelDashboardRefreshEligible({
        snapshot: uiState.snapshot,
        configOpen: uiState.configOpen,
        saving: uiState.saving,
        syncing: uiState.syncing,
        fetchingDashboard: uiState.fetchingDashboard
      }),
    onRefresh: refreshDashboardSilently
  })

  document.addEventListener(
    'visibilitychange',
    () => {
      autoRefreshController?.handleVisibilityChange()
      if (!document.hidden) {
        refreshCountdownNodes()
      }
    },
    { signal }
  )
  countdownTimer = setInterval(refreshCountdownNodes, 60_000)
  window.addEventListener(
    'focus',
    () => {
      autoRefreshController?.handleFocus()
    },
    { signal }
  )
  window.addEventListener('pagehide', cleanup, { signal })
  window.addEventListener('beforeunload', cleanup, { signal })

  orcaDisposables = [
    window.orca.plugin.on('quota.state', (next) => {
      applySnapshot(next as unknown as WorkerStatusSnapshot)
      render()
    }),
    window.orca.on('theme', () => {
      render()
    })
  ]

  render()
  autoRefreshController.start()
  void loadInitialState()
}

if (typeof document !== 'undefined' && typeof window !== 'undefined' && typeof window.orca !== 'undefined') {
  bootstrap()
}
