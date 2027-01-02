// Worker 端到端单元测试：自动 join 换 Token、改邮箱重绑、严格账号过滤、分批幂等上报、断网补传与状态栏联动。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from './test-helpers.ts'
import type { HttpRequestSpec, HttpResponseData, HttpTransport } from './api-client.ts'
import {
  normalizeCarpoolCode,
  normalizeServerUrl,
  STORAGE_AUTH_KEY,
  STORAGE_PANEL_PREFS_KEY,
  type DashboardResponse,
  type WorkerStatusSnapshot
} from './protocol.ts'
import type { SourceRoot } from './scanner.ts'
import {
  buildBroadcastSnapshot,
  buildStatusBarUpdate,
  createWorkerActivation,
  deactivate,
  MAX_BROADCAST_SNAPSHOT_BYTES
} from './worker.ts'

const CST_OFFSET_MIN = 8 * 60

function cstTimeMs(y: number, m: number, d: number, h: number, min: number, s = 0): number {
  return Date.UTC(y, m - 1, d, h, min, s) - CST_OFFSET_MIN * 60_000
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeMockDashboard(email: string, name: string): DashboardResponse {
  return {
    window: '7d',
    pool: 'all',
    window_start: '2026-12-16T00:00:00Z',
    window_end: '2026-12-23T00:00:00Z',
    timezone: 'Asia/Shanghai (UTC+8)',
    role: 'member',
    is_owner: false,
    can_manage_carpool: false,
    carpool: {
      id: 1,
      name: '极客 20x 家庭组',
      code_hint: 'AGYS-****-WXYZ',
      max_seats: 5,
      used_seats: 2,
      remaining_seats: 3,
      locked: false,
      strict_account_match: true
    },
    current_member: {
      id: 10,
      email,
      name,
      role: 'member'
    },
    account_filter: {
      strict_account_match: true,
      updated_at: '2026-12-23T00:00:00Z'
    },
    team: {
      total_cost_usd: 42.5,
      pool_cap_usd: 200,
      cap_label: '7 天 20x 滚动总容量',
      usage_pct_of_cap: 21.25,
      input_tokens: 1_200_000,
      cache_read_tokens: 4_800_000,
      output_tokens: 350_000,
      cache_hit_rate: 80,
      event_count: 68,
      enabled_members: 2,
      pools: {
        gemini: {
          pool: 'gemini',
          label: 'Gemini 池',
          cost_usd: 30,
          cap_usd: 120,
          usage_pct_of_cap: 25,
          event_count: 50,
          cap_5h_usd: 30,
          cap_7d_usd: 120
        },
        claude_gpt: {
          pool: 'claude_gpt',
          label: 'Claude & GPT 池',
          cost_usd: 12.5,
          cap_usd: 80,
          usage_pct_of_cap: 15.63,
          event_count: 18,
          cap_5h_usd: 20,
          cap_7d_usd: 80
        }
      }
    },
    members: [
      {
        id: 10,
        name,
        email,
        email_mask: 'al***@gmail.com',
        device_count: 1,
        is_self: true,
        role: 'member',
        enabled: true,
        share_weight: 1,
        share_pct: 50,
        quota_cap_usd: 100,
        cost_usd: 30,
        team_share_pct: 70.59,
        quota_usage_pct: 30,
        quota_status: 'ok',
        input_tokens: 900_000,
        cache_read_tokens: 3_600_000,
        output_tokens: 220_000,
        cache_hit_rate: 80,
        event_count: 45,
        heartbeat_status: 'online',
        last_heartbeat_at: '2026-12-23T00:00:00Z',
        agent_version: 'orca-plugin/0.1.0',
        agent_os: 'windows/amd64',
        account_match_status: 'matched',
        account_masked: 'al***@gmail.com',
        filtered_count: 2
      }
    ]
  }
}

interface RecordedRequest {
  method: string
  url: string
  authHeader: string
  body: Record<string, unknown> | null
}

function createFakeServer() {
  const requests: RecordedRequest[] = []
  let failIngest = false
  let strictAccountMatch = true
  let tokenSeq = 0
  let dashboardSeq = 0
  let beforeIngestHook: (() => Promise<void>) | null = null
  const uploadedUsageKeys = new Set<string>()
  const activeTokens = new Map<string, { email: string; name: string }>()

  const transport: HttpTransport = async (req: HttpRequestSpec): Promise<HttpResponseData> => {
    const parsedBody = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : null
    const authHeader = req.headers?.Authorization ?? ''
    requests.push({
      method: req.method,
      url: req.url,
      authHeader,
      body: parsedBody
    })

    const urlObj = new URL(req.url)
    if (urlObj.pathname === '/api/carpool/join' && req.method === 'POST') {
      const email = String(parsedBody?.email ?? '').toLowerCase()
      const code = String(parsedBody?.code ?? '')
      if (!code.startsWith('AGYS-')) {
        return { status: 401, body: JSON.stringify({ error: '拼车码无效' }) }
      }
      tokenSeq += 1
      const token = `agys_dev_test_token_${tokenSeq}_${email.split('@')[0]}`
      const name = email.split('@')[0] || 'member'
      activeTokens.set(token, { email, name })
      return {
        status: 201,
        body: JSON.stringify({
          carpool: {
            id: 1,
            name: '极客 20x 家庭组',
            code_hint: 'AGYS-****-WXYZ',
            strict_account_match: strictAccountMatch
          },
          member: {
            id: 10 + tokenSeq,
            email,
            name,
            role: 'member'
          },
          device_token: token,
          reclaimed: false
        })
      }
    }

    const token = authHeader.replace(/^Bearer\s+/i, '').trim()
    const member = activeTokens.get(token)
    if (!member) {
      return { status: 401, body: JSON.stringify({ error: '无效设备 Token' }) }
    }

    if (urlObj.pathname === '/api/agent/config' && req.method === 'GET') {
      return {
        status: 200,
        body: JSON.stringify({
          carpool_id: 1,
          carpool_name: '极客 20x 家庭组',
          member_name: member.name,
          member_email: member.email,
          member_role: 'member',
          bound_accounts: [member.email],
          bound_accounts_raw: member.email,
          bound_accounts_configured: true,
          strict_account_match: strictAccountMatch,
          updated_at: '2026-12-23T00:00:00Z'
        })
      }
    }

    if (urlObj.pathname === '/api/ingest' && req.method === 'POST') {
      if (beforeIngestHook) {
        const hook = beforeIngestHook
        beforeIngestHook = null
        await hook()
      }
      if (failIngest) {
        throw new Error('simulated network offline')
      }
      const usage = Array.isArray(parsedBody?.usage)
        ? (parsedBody?.usage as Array<{ session_hash: string; step_index: number }>)
        : []
      let inserted = 0
      for (const u of usage) {
        const key = `${u.session_hash}:${u.step_index}`
        if (!uploadedUsageKeys.has(key)) {
          uploadedUsageKeys.add(key)
          inserted += 1
        }
      }
      return {
        status: 200,
        body: JSON.stringify({
          ok: true,
          carpool_name: '极客 20x 家庭组',
          member_name: member.name,
          member_email: member.email,
          usage_inserted: inserted
        })
      }
    }

    if (urlObj.pathname === '/api/dashboard' && req.method === 'GET') {
      dashboardSeq += 1
      const dash = makeMockDashboard(member.email, member.name)
      dash.window = urlObj.searchParams.get('window') || '7d'
      dash.pool = urlObj.searchParams.get('pool') || 'all'
      dash.team.total_cost_usd = 42.5 + dashboardSeq
      return { status: 200, body: JSON.stringify(dash) }
    }

    return { status: 404, body: JSON.stringify({ error: 'not found' }) }
  }

  return {
    transport,
    requests,
    uploadedUsageKeys,
    setFailIngest(v: boolean) {
      failIngest = v
    },
    setStrict(v: boolean) {
      strictAccountMatch = v
    },
    setNextIngestHook(hook: (() => Promise<void>) | null) {
      beforeIngestHook = hook
    }
  }
}

test('normalizeServerUrl 与 normalizeCarpoolCode 自动补全与归一化', () => {
  assert.equal(normalizeServerUrl('quota.example.com/'), 'https://quota.example.com')
  assert.equal(normalizeServerUrl('  http://127.0.0.1:8080/// '), 'http://127.0.0.1:8080')
  assert.equal(normalizeCarpoolCode(' agys abcd 2345 wxyz '), 'AGYS-ABCD-2345-WXYZ')
  assert.equal(normalizeCarpoolCode('abcd2345wxyz'), 'AGYS-ABCD-2345-WXYZ')
})

test('自动 join 换取 Token、严格过滤非绑定账号与改邮箱自动重绑', async () => {
  const dir = makeTempDir('agy-scout-worker-')
  try {
    // 准备模拟 Orca 会话目录：09:00 登录 alice@gmail.com，14:00 切换 personal@gmail.com
    const orcaRoot = path.join(dir, 'agy-sessions')
    const sessDir = path.join(orcaRoot, 'sess-1')
    const logDir = path.join(sessDir, 'log')
    const convDir = path.join(sessDir, 'brain', 'conv-shared', '.system_generated', 'logs')
    fs.mkdirSync(logDir, { recursive: true })
    fs.mkdirSync(convDir, { recursive: true })

    fs.writeFileSync(
      path.join(logDir, 'acp-server-20261222_090000-1.log'),
      [
        'I1222 09:00:00.000000 1 server_oauth.go:385] applyAuthResult: email=alice@gmail.com',
        'I1222 14:00:00.000000 1 server_oauth.go:385] applyAuthResult: email=personal@gmail.com'
      ].join('\n') + '\n',
      'utf8'
    )

    const tAlice = new Date(cstTimeMs(2026, 12, 22, 10, 0)).toISOString()
    const tPersonal = new Date(cstTimeMs(2026, 12, 22, 15, 0)).toISOString()
    fs.writeFileSync(
      path.join(convDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: tAlice,
          model: 'gemini-4-neon-high',
          input_tokens: 1000,
          cache_read_tokens: 2000,
          output_tokens: 300,
          content: 'PRIVATE_ALICE_PROMPT'
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          created_at: tPersonal,
          model: 'claude-opus-5-5',
          input_tokens: 5000,
          cache_read_tokens: 0,
          output_tokens: 1000,
          content: 'PRIVATE_PERSONAL_PROMPT'
        })
      ].join('\n') + '\n',
      'utf8'
    )

    const fake = createFakeServer()
    const roots: SourceRoot[] = [{ kind: 'orca_sessions', label: 'Orca', path: orcaRoot }]
    const stateFile = path.join(dir, 'orca-plugin-state.json')

    const host = mockHost({
      capabilities: ['storage:own', 'settings:own'],
      settings: {
        serverUrl: '',
        carpoolCode: '',
        email: '',
        syncIntervalSec: 15,
        paused: false,
        statusBarEnabled: false
      }
    })

    const worker = await mountWorker(
      {
        default: createWorkerActivation({
          transport: fake.transport,
          sourceRoots: roots,
          appStoragePath: path.join(dir, 'missing-app-storage.json'),
          stateFilePath: stateFile,
          tzOffsetMinutes: CST_OFFSET_MIN,
          nowMs: () => cstTimeMs(2026, 12, 22, 15, 30),
          autoStartBackground: false
        }),
        deactivate
      },
      { host }
    )

    try {
      // 1. 面板保存 3 参数（裸域名 + 无连字符拼车码 + 大写邮箱），自动调用 /api/carpool/join
      const snap1 = (await worker.request('quota.saveSettings', {
        serverUrl: 'quota.example.com/',
        carpoolCode: 'abcd2345wxyz',
        email: 'Alice@Gmail.COM'
      })) as WorkerStatusSnapshot

      assert.equal(snap1.connection.status, 'connected')
      assert.equal(snap1.connection.serverUrl, 'https://quota.example.com')
      assert.equal(snap1.connection.carpoolName, '极客 20x 家庭组')
      assert.equal(snap1.connection.memberEmail, 'alice@gmail.com')
      assert.equal(snap1.stats.syncedUsageTotal, 1)
      assert.equal(snap1.stats.filteredCount, 1)
      // 本机最新登录为 personal@gmail.com，不匹配绑定邮箱 alice@gmail.com，且绝不泄露 personal@gmail.com！
      assert.equal(snap1.detectedAccount.matchStatus, 'mismatched')
      assert.equal(snap1.detectedAccount.masked, '')
      assert.equal(JSON.stringify(snap1).includes('personal@gmail.com'), false)

      // 验证 join 请求参数与 storage:own 不落盘拼车码明文
      const joinReqs = fake.requests.filter((r) => r.url.endsWith('/api/carpool/join'))
      assert.equal(joinReqs.length, 1)
      assert.equal(joinReqs[0].body?.client_type, 'orca')
      assert.equal(joinReqs[0].body?.code, 'AGYS-ABCD-2345-WXYZ')
      assert.equal(joinReqs[0].body?.email, 'alice@gmail.com')

      const storedAuth = host.data().storage[STORAGE_AUTH_KEY] as Record<string, unknown>
      assert.ok(typeof storedAuth.deviceToken === 'string' && storedAuth.deviceToken.startsWith('agys_dev_'))
      assert.equal(JSON.stringify(storedAuth).includes('AGYS-ABCD-2345-WXYZ'), false)

      // 验证上报载荷严格只含 alice 的 step_index=1，零隐私正文、零 personal 邮箱
      const ingestReqs = fake.requests.filter((r) => r.url.endsWith('/api/ingest'))
      assert.equal(ingestReqs.length, 1)
      const uploadedUsage = ingestReqs[0].body?.usage as Array<Record<string, unknown>>
      assert.equal(uploadedUsage.length, 1)
      assert.equal(uploadedUsage[0].step_index, 1)
      assert.equal(ingestReqs[0].body?.detected_account_match, false)
      const ingestStr = JSON.stringify(ingestReqs[0].body)
      assert.equal(ingestStr.includes('personal@gmail.com'), false)
      assert.equal(ingestStr.includes('PRIVATE_ALICE_PROMPT'), false)
      assert.equal(ingestStr.includes('accountEmail'), false)

      // 2. 切换看板时间窗与配额池，使用 Bearer Token 鉴权拉取 /api/dashboard
      const snapDash = (await worker.request('quota.fetchDashboard', {
        window: '5h',
        pool: 'gemini'
      })) as WorkerStatusSnapshot
      assert.equal(snapDash.dashboard?.window, '5h')
      assert.equal(snapDash.dashboard?.pool, 'gemini')

      // 3. 更改邮箱为 personal@gmail.com -> 触发自动重新 join 换新 Token 并重扫上报 step_index=2
      const snap2 = (await worker.request('quota.saveSettings', {
        email: 'personal@gmail.com'
      })) as WorkerStatusSnapshot
      assert.equal(snap2.connection.status, 'connected')
      assert.equal(snap2.connection.memberEmail, 'personal@gmail.com')
      assert.equal(snap2.detectedAccount.matchStatus, 'matched')
      assert.equal(snap2.stats.syncedUsageTotal, 1)
      assert.equal(snap2.stats.filteredCount, 1)

      const joinReqsAfter = fake.requests.filter((r) => r.url.endsWith('/api/carpool/join'))
      assert.equal(joinReqsAfter.length, 2)
      assert.equal(joinReqsAfter[1].body?.email, 'personal@gmail.com')
    } finally {
      await worker.deactivate()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('大批量分批幂等上报（>200 条）与断网本地缓存恢复补传', async () => {
  const dir = makeTempDir('agy-scout-batch-')
  try {
    const orcaRoot = path.join(dir, 'agy-sessions')
    const sessDir = path.join(orcaRoot, 'sess-batch')
    const logDir = path.join(sessDir, 'log')
    const convDir = path.join(sessDir, 'brain', 'conv-big', '.system_generated', 'logs')
    fs.mkdirSync(logDir, { recursive: true })
    fs.mkdirSync(convDir, { recursive: true })

    fs.writeFileSync(
      path.join(logDir, 'acp-server-20261222_090000-1.log'),
      'I1222 09:00:00.000000 1 server_oauth.go:385] applyAuthResult: email=batch@gmail.com\n',
      'utf8'
    )

    // 写入 235 条 PLANNER_RESPONSE 记录（应分 2 批：200 + 35）
    const baseTs = cstTimeMs(2026, 12, 22, 10, 0)
    const rows: string[] = []
    for (let i = 1; i <= 235; i++) {
      rows.push(
        JSON.stringify({
          step_index: i,
          type: 'PLANNER_RESPONSE',
          created_at: new Date(baseTs + i * 1000).toISOString(),
          model: 'gemini-4-neon',
          input_tokens: 100,
          cache_read_tokens: 50,
          output_tokens: 20
        })
      )
    }
    fs.writeFileSync(path.join(convDir, 'transcript.jsonl'), `${rows.join('\n')}\n`, 'utf8')

    const fake = createFakeServer()
    fake.setFailIngest(true) // 先模拟断网

    const stateFile = path.join(dir, 'orca-plugin-state.json')
    const roots: SourceRoot[] = [{ kind: 'orca_sessions', label: 'Orca', path: orcaRoot }]

    const host = mockHost({
      capabilities: ['storage:own', 'settings:own'],
      settings: {
        serverUrl: 'quota.example.com',
        carpoolCode: 'AGYS-ABCD-2345-WXYZ',
        email: 'batch@gmail.com',
        syncIntervalSec: 15,
        paused: false,
        statusBarEnabled: false
      }
    })

    const worker = await mountWorker(
      {
        default: createWorkerActivation({
          transport: fake.transport,
          sourceRoots: roots,
          appStoragePath: path.join(dir, 'missing-app-storage.json'),
          stateFilePath: stateFile,
          tzOffsetMinutes: CST_OFFSET_MIN,
          nowMs: () => cstTimeMs(2026, 12, 22, 11, 0),
          autoStartBackground: false
        }),
        deactivate
      },
      { host }
    )

    try {
      // 首次同步断网：记录仍缓存在本地 stateFile 中
      const offlineSnap = (await worker.request('quota.syncNow')) as WorkerStatusSnapshot
      assert.equal(offlineSnap.connection.status, 'error')
      assert.equal(offlineSnap.stats.pendingUsage, 235)
      assert.equal(offlineSnap.stats.syncedUsageTotal, 0)
      assert.equal(fs.existsSync(stateFile), true)

      // 恢复网络后再次同步：自动分 2 批（200 + 35）全部补传
      fake.setFailIngest(false)
      const onlineSnap = (await worker.request('quota.syncNow')) as WorkerStatusSnapshot
      assert.equal(onlineSnap.connection.status, 'connected')
      assert.equal(onlineSnap.stats.pendingUsage, 0)
      assert.equal(onlineSnap.stats.syncedUsageTotal, 235)
      assert.equal(fake.uploadedUsageKeys.size, 235)

      const okIngests = fake.requests.filter(
        (r) => r.url.endsWith('/api/ingest') && Array.isArray(r.body?.usage) && r.body.usage.length > 0
      )
      // 1 次断网尝试（200）+ 2 次成功分批（200 + 35）
      assert.equal(okIngests.length, 3)
      assert.equal((okIngests[1].body?.usage as unknown[]).length, 200)
      assert.equal((okIngests[2].body?.usage as unknown[]).length, 35)

      // 再次触发同步：幂等不重复上传任何记录
      const beforeCount = fake.requests.length
      await worker.request('quota.syncNow')
      const lastIngest = fake.requests.slice(beforeCount).find((r) => r.url.endsWith('/api/ingest'))
      assert.equal((lastIngest?.body?.usage as unknown[]).length, 0)

      // 测试暂停开关：发送 paused=true 心跳
      const pausedSnap = (await worker.request('quota.togglePaused', { paused: true })) as WorkerStatusSnapshot
      assert.equal(pausedSnap.connection.paused, true)
      const pausedIngest = [...fake.requests].reverse().find((r) => r.url.endsWith('/api/ingest'))
      assert.equal(pausedIngest?.body?.paused, true)
    } finally {
      await worker.deactivate()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('buildStatusBarUpdate 与 buildBroadcastSnapshot 字节守卫', () => {
  assert.equal(
    buildStatusBarUpdate({
      enabled: false,
      connectionStatus: 'connected',
      paused: false,
      memberEmail: 'alice@gmail.com',
      dashboard7d: makeMockDashboard('alice@gmail.com', 'alice')
    }).visible,
    false
  )

  const shown = buildStatusBarUpdate({
    enabled: true,
    connectionStatus: 'connected',
    paused: false,
    memberEmail: 'alice@gmail.com',
    dashboard7d: makeMockDashboard('alice@gmail.com', 'alice')
  })
  assert.equal(shown.visible, true)
  assert.equal(shown.text, 'AGY 7d 30%')

  // 验证超大快照会被安全裁剪到 <= 240 KiB
  const hugeDash = makeMockDashboard('alice@gmail.com', 'alice')
  hugeDash.members = Array.from({ length: 80 }, (_, idx) => ({
    ...hugeDash.members[0],
    id: idx + 1,
    name: `member-${idx}`,
    models: Array.from({ length: 40 }, (__, mIdx) => ({
      model: `model-${idx}-${mIdx}-${'x'.repeat(120)}`,
      pool: 'gemini',
      cost_usd: 1,
      input_tokens: 100,
      cache_read_tokens: 0,
      output_tokens: 10,
      event_count: 1,
      unconfigured: false
    }))
  }))
  const compact = buildBroadcastSnapshot({
    settings: {
      serverUrl: 'https://quota.example.com',
      carpoolCode: 'AGYS-ABCD-2345-WXYZ',
      email: 'alice@gmail.com',
      syncIntervalSec: 15,
      paused: false,
      statusBarEnabled: false
    },
    connection: {
      status: 'connected',
      error: '',
      serverUrl: 'https://quota.example.com',
      carpoolName: '测试车队',
      memberName: 'alice',
      memberEmail: 'alice@gmail.com',
      memberRole: 'member',
      tokenPrefix: 'agys_dev_1234...',
      strictAccountMatch: true,
      paused: false,
      lastScanAt: '',
      lastSyncAt: '',
      lastDashboardAt: ''
    },
    detectedAccount: {
      masked: 'al***@gmail.com',
      source: 'orca_log',
      matchStatus: 'matched'
    },
    stats: {
      filesDiscovered: 1,
      pendingUsage: 0,
      syncedUsageTotal: 10,
      filteredCount: 0
    },
    dashboard: hugeDash,
    dashboardWindow: '7d',
    dashboardPool: 'all',
    dashboardError: ''
  })
  assert.ok(Buffer.byteLength(JSON.stringify(compact), 'utf8') <= MAX_BROADCAST_SNAPSHOT_BYTES)
})

test('首次通过 settings.json 自动上车后自动拉取 /api/dashboard 填充看板，无需手动点击同步', async () => {
  const dir = makeTempDir('agy-scout-autoboard-')
  try {
    const fake = createFakeServer()
    const stateFile = path.join(dir, 'orca-plugin-state.json')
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

    const worker = await mountWorker(
      {
        default: createWorkerActivation({
          transport: fake.transport,
          sourceRoots: [],
          appStoragePath: path.join(dir, 'missing-app-storage.json'),
          stateFilePath: stateFile,
          tzOffsetMinutes: CST_OFFSET_MIN,
          nowMs: () => cstTimeMs(2026, 12, 22, 12, 0),
          autoStartBackground: true
        }),
        deactivate
      },
      { host }
    )

    try {
      // 等待首轮后台自动上车 + 同步 + 拉取看板完成
      let snap: WorkerStatusSnapshot | null = null
      for (let i = 0; i < 40; i++) {
        snap = (await worker.request('quota.getState')) as WorkerStatusSnapshot
        if (snap.connection.status === 'connected' && snap.dashboard) break
        await new Promise((r) => setTimeout(r, 25))
      }

      assert.ok(snap)
      assert.equal(snap.connection.status, 'connected')
      assert.ok(snap.dashboard, '首次自动上车后应自动填充全队看板数据')
      assert.equal(snap.dashboard.carpool?.name, '极客 20x 家庭组')
      const dashCalls = fake.requests.filter((r) => r.url.includes('/api/dashboard'))
      assert.ok(dashCalls.length >= 1)
    } finally {
      await worker.deactivate()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('连续轮询值未变化不重复调用 storage.set，值真正变化时正常落盘', async () => {
  const dir = makeTempDir('agy-scout-storage-dedup-')
  try {
    const fake = createFakeServer()
    const stateFile = path.join(dir, 'orca-plugin-state.json')
    let currentNow = cstTimeMs(2026, 12, 24, 10, 0, 0)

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
      transport: fake.transport,
      sourceRoots: [],
      appStoragePath: path.join(dir, 'missing-app-storage.json'),
      stateFilePath: stateFile,
      tzOffsetMinutes: CST_OFFSET_MIN,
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
      const countByKey = (key: string) => storageSetCalls.filter((c) => c.key === key).length

      // 1. 首次同步触发 join 并写入一次 agyQuota.auth.v1，紧随其后的 pullRemoteConfig 未变更不重复写盘
      await worker.request('quota.syncNow')
      assert.equal(countByKey(STORAGE_AUTH_KEY), 1)

      // 2. 模拟连续 3 轮 15 秒轮询（时间推进，但远端配置未变）：0 次额外 storage.set
      for (let i = 1; i <= 3; i++) {
        currentNow += 15_000
        await worker.request('quota.syncNow')
      }
      assert.equal(countByKey(STORAGE_AUTH_KEY), 1)

      // 3. 远端配置真正变化（strict_account_match: true -> false）：正常触发 1 次 storage.set
      fake.setStrict(false)
      currentNow += 15_000
      await worker.request('quota.syncNow')
      assert.equal(countByKey(STORAGE_AUTH_KEY), 2)
      const storedAfterChange = host.data().storage[STORAGE_AUTH_KEY] as Record<string, unknown>
      assert.equal(storedAfterChange.strictAccountMatch, false)

      // 4. 变更后再轮询且无新变化：不再重复写盘
      currentNow += 15_000
      await worker.request('quota.syncNow')
      assert.equal(countByKey(STORAGE_AUTH_KEY), 2)

      // 5. 面板偏好相同值重复请求不重复写盘，切换窗口/池子后正常写盘
      await worker.request('quota.fetchDashboard', { window: '7d', pool: 'all' })
      assert.equal(countByKey(STORAGE_PANEL_PREFS_KEY), 0)
      await worker.request('quota.fetchDashboard', { window: '5h', pool: 'gemini' })
      assert.equal(countByKey(STORAGE_PANEL_PREFS_KEY), 1)
      await worker.request('quota.fetchDashboard', { window: '5h', pool: 'gemini' })
      assert.equal(countByKey(STORAGE_PANEL_PREFS_KEY), 1)
      await worker.request('quota.fetchDashboard', { window: '7d', pool: 'all' })
      assert.equal(countByKey(STORAGE_PANEL_PREFS_KEY), 2)
    } finally {
      await worker.deactivate()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('quota.getState 在缓存超 5s 后自动刷新并广播最新看板，5s 内命中缓存不重复请求', async () => {
  const dir = makeTempDir('agy-scout-getstate-ttl-')
  try {
    const fake = createFakeServer()
    const stateFile = path.join(dir, 'orca-plugin-state.json')
    let currentNow = cstTimeMs(2026, 12, 25, 10, 0, 0)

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

    const postedStates: WorkerStatusSnapshot[] = []
    const storageSetCalls: Array<{ key: string; value: unknown }> = []
    const baseActivate = createWorkerActivation({
      transport: fake.transport,
      sourceRoots: [],
      appStoragePath: path.join(dir, 'missing-app-storage.json'),
      stateFilePath: stateFile,
      tzOffsetMinutes: CST_OFFSET_MIN,
      nowMs: () => currentNow,
      autoStartBackground: false
    })

    const worker = await mountWorker(
      {
        default: async (orca) => {
          const origPost = orca.panels.post.bind(orca.panels)
          const origSet = orca.storage.set.bind(orca.storage)
          return baseActivate({
            ...orca,
            panels: {
              ...orca.panels,
              post: (channel, payload) => {
                if (channel === 'quota.state') {
                  postedStates.push(payload as unknown as WorkerStatusSnapshot)
                }
                return origPost(channel, payload)
              }
            },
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
      const dashCount = () => fake.requests.filter((r) => r.url.includes('/api/dashboard')).length

      // 1. 首次同步拉取第 1 版看板（total_cost_usd = 43.5）
      const initial = (await worker.request('quota.syncNow')) as WorkerStatusSnapshot
      assert.equal(dashCount(), 1)
      assert.equal(initial.dashboard?.team.total_cost_usd, 43.5)
      const storageWritesAfterInit = storageSetCalls.length

      // 2. 4.999 秒内重开侧栏调用 quota.getState -> 命中缓存，不重复请求 /api/dashboard
      currentNow += 4_999
      const cachedSnap = (await worker.request('quota.getState')) as WorkerStatusSnapshot
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(dashCount(), 1)
      assert.equal(cachedSnap.dashboard?.team.total_cost_usd, 43.5)

      // 3. 满 5 秒后重开侧栏调用 quota.getState -> 立即异步拉取最新看板并广播 quota.state
      const postsBefore = postedStates.length
      currentNow += 1
      await worker.request('quota.getState')
      for (let i = 0; i < 30; i++) {
        if (postedStates.length > postsBefore && dashCount() >= 2) break
        await new Promise((r) => setTimeout(r, 15))
      }
      assert.equal(dashCount(), 2)
      assert.ok(postedStates.length > postsBefore, '过期刷新后应广播最新 quota.state')
      assert.equal(postedStates[postedStates.length - 1].dashboard?.team.total_cost_usd, 44.5)

      // 4. 刚刷新完紧接着再调用 quota.getState -> 5s 内命中新缓存，不重复请求且零额外 storage.set
      const freshSnap = (await worker.request('quota.getState')) as WorkerStatusSnapshot
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(dashCount(), 2)
      assert.equal(freshSnap.dashboard?.team.total_cost_usd, 44.5)
      assert.equal(storageSetCalls.length, storageWritesAfterInit)
    } finally {
      await worker.deactivate()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('quota.syncNow 并发命中 syncInFlight 时合并补跑一轮完整同步而不被吞掉', async () => {
  const dir = makeTempDir('agy-scout-syncnow-coalesce-')
  try {
    const orcaRoot = path.join(dir, 'agy-sessions')
    const sessDir = path.join(orcaRoot, 'sess-coalesce')
    const logDir = path.join(sessDir, 'log')
    const convDir = path.join(sessDir, 'brain', 'conv-coalesce', '.system_generated', 'logs')
    fs.mkdirSync(logDir, { recursive: true })
    fs.mkdirSync(convDir, { recursive: true })

    fs.writeFileSync(
      path.join(logDir, 'acp-server-20261225_090000-1.log'),
      'I1225 09:00:00.000000 1 server_oauth.go:385] applyAuthResult: email=alice@gmail.com\n',
      'utf8'
    )

    const transcriptPath = path.join(convDir, 'transcript.jsonl')
    const t1 = new Date(cstTimeMs(2026, 12, 25, 10, 0, 0)).toISOString()
    const t2 = new Date(cstTimeMs(2026, 12, 25, 10, 1, 0)).toISOString()
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: t1,
        model: 'gemini-4-neon',
        input_tokens: 500,
        cache_read_tokens: 0,
        output_tokens: 100
      }) + '\n',
      'utf8'
    )

    const fake = createFakeServer()
    let notifyIngestEntered!: () => void
    const ingestEntered = new Promise<void>((resolve) => {
      notifyIngestEntered = resolve
    })
    let releaseFirstIngest!: () => void
    const firstIngestGate = new Promise<void>((resolve) => {
      releaseFirstIngest = resolve
    })
    fake.setNextIngestHook(async () => {
      notifyIngestEntered()
      await firstIngestGate
    })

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

    const worker = await mountWorker(
      {
        default: createWorkerActivation({
          transport: fake.transport,
          sourceRoots: [{ kind: 'orca_sessions', label: 'Orca', path: orcaRoot }],
          appStoragePath: path.join(dir, 'missing-app-storage.json'),
          stateFilePath: path.join(dir, 'state.json'),
          tzOffsetMinutes: CST_OFFSET_MIN,
          nowMs: () => cstTimeMs(2026, 12, 25, 10, 5, 0),
          autoStartBackground: false
        }),
        deactivate
      },
      { host }
    )

    try {
      // 1. 启动第 1 轮同步，停在 /api/ingest（此时 step_index=1 已被扫描）
      const p1 = worker.request('quota.syncNow') as Promise<WorkerStatusSnapshot>
      await ingestEntered

      // 2. 在首轮 syncInFlight 期间磁盘新增 step_index=2，并并发触发两次手动 quota.syncNow
      fs.appendFileSync(
        transcriptPath,
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          created_at: t2,
          model: 'gemini-4-neon',
          input_tokens: 800,
          cache_read_tokens: 0,
          output_tokens: 200
        }) + '\n',
        'utf8'
      )
      const p2 = worker.request('quota.syncNow') as Promise<WorkerStatusSnapshot>
      const p3 = worker.request('quota.syncNow') as Promise<WorkerStatusSnapshot>

      // 3. 放行第 1 轮同步，等待合并补跑完成
      releaseFirstIngest()
      const [, snap2, snap3] = await Promise.all([p1, p2, p3])

      assert.equal(snap2.stats.syncedUsageTotal, 2)
      assert.equal(snap3.stats.syncedUsageTotal, 2)
      assert.equal(fake.uploadedUsageKeys.size, 2)
      // 两次并发 syncNow 合并为 1 次补跑：总计 2 次 /api/ingest（首轮 + 1 次补跑）
      const ingestReqs = fake.requests.filter((r) => r.url.endsWith('/api/ingest'))
      assert.equal(ingestReqs.length, 2)
      assert.equal((ingestReqs[0].body?.usage as unknown[]).length, 1)
      assert.equal((ingestReqs[1].body?.usage as unknown[]).length, 1)
      // 补跑同样拉取了最新看板
      const dashReqs = fake.requests.filter((r) => r.url.includes('/api/dashboard'))
      assert.equal(dashReqs.length, 2)
    } finally {
      await worker.deactivate()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('后台轮询仅在真正上传新 usage 且距上次拉取超 5s 时顺带刷新并广播看板', async () => {
  const dir = makeTempDir('agy-scout-bg-upload-refresh-')
  try {
    const orcaRoot = path.join(dir, 'agy-sessions')
    const sessDir = path.join(orcaRoot, 'sess-bg')
    const logDir = path.join(sessDir, 'log')
    const convDir = path.join(sessDir, 'brain', 'conv-bg', '.system_generated', 'logs')
    fs.mkdirSync(logDir, { recursive: true })
    fs.mkdirSync(convDir, { recursive: true })

    fs.writeFileSync(
      path.join(logDir, 'acp-server-20261225_090000-1.log'),
      'I1225 09:00:00.000000 1 server_oauth.go:385] applyAuthResult: email=alice@gmail.com\n',
      'utf8'
    )

    const transcriptPath = path.join(convDir, 'transcript.jsonl')
    const appendStep = (stepIndex: number, minOffset: number) => {
      fs.appendFileSync(
        transcriptPath,
        JSON.stringify({
          step_index: stepIndex,
          type: 'PLANNER_RESPONSE',
          created_at: new Date(cstTimeMs(2026, 12, 25, 10, minOffset, 0)).toISOString(),
          model: 'gemini-4-neon',
          input_tokens: 300,
          cache_read_tokens: 0,
          output_tokens: 60
        }) + '\n',
        'utf8'
      )
    }
    appendStep(1, 0)

    const fake = createFakeServer()
    let currentNow = cstTimeMs(2026, 12, 25, 10, 10, 0)
    const postedStates: WorkerStatusSnapshot[] = []
    const storageSetCalls: Array<{ key: string; value: unknown }> = []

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

    const baseActivate = createWorkerActivation({
      transport: fake.transport,
      sourceRoots: [{ kind: 'orca_sessions', label: 'Orca', path: orcaRoot }],
      appStoragePath: path.join(dir, 'missing-app-storage.json'),
      stateFilePath: path.join(dir, 'state.json'),
      tzOffsetMinutes: CST_OFFSET_MIN,
      nowMs: () => currentNow,
      autoStartBackground: true,
      pollIntervalMsOverride: 25
    })

    const worker = await mountWorker(
      {
        default: async (orca) => {
          const origPost = orca.panels.post.bind(orca.panels)
          const origSet = orca.storage.set.bind(orca.storage)
          return baseActivate({
            ...orca,
            panels: {
              ...orca.panels,
              post: (channel, payload) => {
                if (channel === 'quota.state') {
                  postedStates.push(payload as unknown as WorkerStatusSnapshot)
                }
                return origPost(channel, payload)
              }
            },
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
      const dashCount = () => fake.requests.filter((r) => r.url.includes('/api/dashboard')).length
      const ingestCount = () => fake.requests.filter((r) => r.url.endsWith('/api/ingest')).length
      const waitUntil = async (cond: () => boolean, label: string) => {
        for (let i = 0; i < 80; i++) {
          if (cond()) return
          await new Promise((r) => setTimeout(r, 15))
        }
        assert.fail(`等待超时: ${label}`)
      }

      // 1. 首轮自动上车上传 step_index=1 并填充初始看板（第 1 次 /api/dashboard）
      await waitUntil(() => fake.uploadedUsageKeys.size === 1 && dashCount() === 1, '首轮同步与看板填充')

      // 2. 距上次拉取仅 2s（< 5s）时产生新上传：上报成功但受 5s 节流保护不重复拉取看板
      currentNow += 2_000
      appendStep(2, 1)
      await waitUntil(() => fake.uploadedUsageKeys.size === 2, '第 2 条记录后台上报')
      assert.equal(dashCount(), 1)

      // 3. 推进时间超过 5s 但无新上传（uploaded=0）：后台空转轮询不拉取看板
      currentNow += 15_000
      const ingestsBeforeIdle = ingestCount()
      await waitUntil(() => ingestCount() >= ingestsBeforeIdle + 2, '空闲轮询心跳')
      assert.equal(dashCount(), 1)

      // 4. 距上次拉取已超过 5s 且写入新 usage（uploaded > 0）：后台自动顺带刷新看板并广播
      const postsBefore = postedStates.length
      appendStep(3, 2)
      await waitUntil(
        () => fake.uploadedUsageKeys.size === 3 && dashCount() === 2 && postedStates.length > postsBefore,
        '新上传触发后台看板刷新与广播'
      )
      assert.equal(dashCount(), 2)
      assert.equal(postedStates[postedStates.length - 1].dashboard?.team.total_cost_usd, 44.5)
      // 整个后台自动刷新过程绝不产生多余 storage.set 写入（仅首轮 join 写入 1 次 auth）
      assert.equal(storageSetCalls.length, 1)

      // 核验 join 与 ingest 均携带合法的 16 位匿名十六进制 device_id
      const joinReqs = fake.requests.filter((r) => r.url.endsWith('/api/carpool/join'))
      const ingestReqs = fake.requests.filter((r) => r.url.endsWith('/api/ingest'))
      assert.ok(joinReqs.length >= 1)
      assert.ok(ingestReqs.length >= 1)
      assert.match(String(joinReqs[0].body?.device_id ?? ''), /^[a-f0-9]{16}$/)
      assert.match(String(ingestReqs[0].body?.device_id ?? ''), /^[a-f0-9]{16}$/)
      assert.equal(joinReqs[0].body?.device_id, ingestReqs[0].body?.device_id)
    } finally {
      await worker.deactivate()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function assertStrictJsonValue(value: unknown, pathLabel = '$'): void {
  if (value === null) return
  const t = typeof value
  if (t === 'boolean' || t === 'string') return
  if (t === 'number') {
    assert.ok(Number.isFinite(value as number), `non-finite number at ${pathLabel}: ${String(value)}`)
    return
  }
  if (t === 'undefined' || t === 'function' || t === 'symbol' || t === 'bigint') {
    assert.fail(`non-JSON value (${t}) at ${pathLabel}`)
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertStrictJsonValue(value[i], `${pathLabel}[${i}]`)
    }
    return
  }
  if (t === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      assertStrictJsonValue(v, `${pathLabel}.${k}`)
    }
  }
}

test('quota.fetchDashboard 返回值严格通过 JSON-RPC 校验（4 窗口 × 3 池无 undefined/NaN/Infinity）', async () => {
  const dir = makeTempDir('agy-orca-jsonrpc-')
  try {
    const fake = createFakeServer()
    const host = mockHost({
      settings: {
        serverUrl: 'https://quota.example.com',
        carpoolCode: 'AGYS-ABCD-2345-WXYZ',
        email: 'alice@gmail.com'
      }
    })
    const activate = createWorkerActivation({
      transport: fake.transport,
      sourceRoots: [],
      appStoragePath: path.join(dir, 'missing.json'),
      stateFilePath: path.join(dir, 'state.json'),
      autoStartBackground: false
    })
    const worker = await mountWorker({ default: activate, deactivate }, { host })
    try {
      await worker.request('quota.syncNow')
      for (const w of ['5h', '7d', 'today', '30d'] as const) {
        for (const p of ['all', 'gemini', 'claude_gpt'] as const) {
          const snap = await worker.request('quota.fetchDashboard', { window: w, pool: p })
          assertStrictJsonValue(snap, `fetchDashboard(${w},${p})`)
        }
      }
    } finally {
      await worker.deactivate()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('sanitizeForJsonRpc、normalizeDashboardDTO 与 buildBroadcastSnapshot 严格过滤非法 JSON 值与溢出', async () => {
  const { normalizeDashboardDTO, finiteNum } = await import('./api-client.ts')
  const { sanitizeForJsonRpc } = await import('./protocol.ts')

  // finiteNum handles symbol, bigint, NaN, ±Infinity without throwing
  assert.equal(finiteNum(Symbol('x'), 7), 7)
  assert.equal(finiteNum(1n, 7), 7)
  assert.equal(finiteNum(Infinity, 0), 0)
  assert.equal(finiteNum(-Infinity, 0), 0)
  assert.equal(finiteNum(NaN, 0), 0)

  const makeEightValueFixture = () => ({
    keep: 'ok',
    u: undefined,
    n: NaN,
    posInf: Infinity,
    negInf: -Infinity,
    fn: () => {},
    bi: 1n,
    sym: Symbol('x'),
    overflow: 1e308 + 1e308,
    arr: [undefined, NaN, Infinity, -Infinity, () => {}, 1n, Symbol('x'), 1e308 + 1e308, 'tail']
  })
  const expectedCleanedFixture = {
    keep: 'ok',
    n: 0,
    posInf: 0,
    negInf: 0,
    overflow: 0,
    arr: [null, 0, 0, 0, null, null, null, 0, 'tail']
  }

  // 1. Direct sanitizeForJsonRpc
  const cleaned = sanitizeForJsonRpc(makeEightValueFixture()) as Record<string, unknown>
  assertStrictJsonValue(cleaned, 'sanitizeForJsonRpc')
  assert.deepEqual(cleaned, expectedCleanedFixture)
  for (const dropped of ['u', 'fn', 'bi', 'sym']) {
    assert.equal(dropped in cleaned, false, `expected key ${dropped} omitted`)
  }

  // 2. normalizeDashboardDTO non-pools passthrough path
  const passthrough = normalizeDashboardDTO(makeEightValueFixture() as unknown as Record<string, unknown>, '7d', 'all')
  assertStrictJsonValue(passthrough, 'normalizeDashboardDTO(passthrough)')
  assert.deepEqual(passthrough, expectedCleanedFixture)

  // 3. normalizeDashboardDTO pools path with 8-value fixture + two-finite-operand overflow
  const dirtyDash = {
    ...makeEightValueFixture(),
    window: '7d',
    pool_filter: 'all',
    pools: [
      { pool: 'gemini', window_key: '7d', spent_usd: 1e308, effective_cap_usd: 1e308, reference_cap_usd: 1e308, used_pct: NaN, remaining_pct: Infinity, has_official_snapshot: false },
      { pool: 'claude_gpt', window_key: '7d', spent_usd: 1e308, effective_cap_usd: 1e308, reference_cap_usd: 1e308, used_pct: -Infinity, remaining_pct: Symbol('x'), has_official_snapshot: false }
    ],
    members: [
      {
        member: { id: 1, name: 'Alice', email: 'alice@gmail.com', role: 'admin', enabled: true, device_count: 1, share_weight: 1n },
        gemini_spent_usd: 1e308,
        claude_spent_usd: 1e308,
        total_spent_usd: 1e308 + 1e308,
        quotas: [],
        rule_statuses: []
      }
    ]
  }
  const normalized = normalizeDashboardDTO(dirtyDash as unknown as Record<string, unknown>, '7d', 'all')
  assertStrictJsonValue(normalized, 'normalizeDashboardDTO(overflow)')
  assert.equal((normalized.team as Record<string, unknown>).total_cost_usd, 0)
  assert.equal((normalized.team as Record<string, unknown>).pool_cap_usd, 0)
  assert.equal(normalized.overflow, 0)
  assert.deepEqual(normalized.arr, expectedCleanedFixture.arr)
  for (const dropped of ['u', 'fn', 'bi', 'sym']) {
    assert.equal(dropped in normalized, false, `expected key ${dropped} omitted in pools path`)
  }

  // 4. buildBroadcastSnapshot with 8-value fixture + computed overflowing aggregate
  const snap = buildBroadcastSnapshot({
    settings: { serverUrl: '', carpoolCode: '', email: '', syncIntervalSec: 15, paused: false, statusBarEnabled: false, syncOfficialQuota: false },
    connection: { status: 'connected', error: '', serverUrl: '', carpoolName: '', memberName: '', memberEmail: '', memberRole: '', tokenPrefix: '', strictAccountMatch: true, paused: false, lastScanAt: '', lastSyncAt: '', lastDashboardAt: '' },
    detectedAccount: { masked: '', source: '', matchStatus: 'unconfigured' },
    stats: { filesDiscovered: 0, pendingUsage: 0, syncedUsageTotal: 0, filteredCount: 0 },
    dashboard: { ...dirtyDash, team: { total_cost_usd: 1e308 + 1e308 } } as unknown as DashboardResponse,
    dashboardWindow: '7d',
    dashboardPool: 'all',
    displayMode: 'remaining',
    dashboardError: ''
  })
  assertStrictJsonValue(snap, 'buildBroadcastSnapshot(dirty)')
  const bDash = snap.dashboard as unknown as Record<string, unknown>
  assert.equal((bDash.team as Record<string, unknown>).total_cost_usd, 0)
  assert.equal(bDash.overflow, 0)
  assert.deepEqual(bDash.arr, expectedCleanedFixture.arr)
  for (const dropped of ['u', 'fn', 'bi', 'sym']) {
    assert.equal(dropped in bDash, false, `expected key ${dropped} omitted in broadcast snapshot`)
  }
})

test('4 个个人 Telegram RPC 处理器返回严格合法 JSON 并透传服务端接口', async () => {
  const dir = makeTempDir('agy-scout-tg-rpc-')
  try {
    const fakeBase = createFakeServer()
    const transport: HttpTransport = async (req) => {
      if (req.url.endsWith('/api/member/telegram') && req.method === 'GET') {
        return {
          status: 200,
          body: JSON.stringify({
            bot_enabled: true,
            allow_code_bind: true,
            bound: false,
            tg_user_id_mask: '',
            prefs: { notify_alerts: true, notify_digest: true, notify_pool_low: true, muted_until: '' }
          })
        }
      }
      if (req.url.endsWith('/api/member/telegram/bind-token') && req.method === 'POST') {
        return {
          status: 201,
          body: JSON.stringify({
            ok: true,
            bind_token: 'TGB_1234567890ABCDEF1234',
            expires_at: '2026-12-28T04:00:00Z',
            bot_username: 'agy_scout_bot',
            deep_link: 'https://t.me/agy_scout_bot?start=bind_TGB_1234567890ABCDEF1234',
            manual_command: '/bind TGB_1234567890ABCDEF1234'
          })
        }
      }
      if (req.url.endsWith('/api/member/telegram/prefs') && req.method === 'PUT') {
        return {
          status: 200,
          body: JSON.stringify({
            ok: true,
            bot_enabled: true,
            allow_code_bind: true,
            bound: true,
            tg_user_id_mask: '12***89',
            prefs: { notify_alerts: false, notify_digest: true, notify_pool_low: true, muted_until: '' }
          })
        }
      }
      if (req.url.endsWith('/api/member/telegram') && req.method === 'DELETE') {
        return { status: 200, body: JSON.stringify({ ok: true, bound: false }) }
      }
      return fakeBase.transport(req)
    }

    const host = mockHost({
      capabilities: ['storage:own', 'settings:own'],
      settings: {
        serverUrl: 'https://quota.example.com',
        carpoolCode: 'AGYS-ABCD-2345-WXYZ',
        email: 'alice@gmail.com',
        syncIntervalSec: 15,
        paused: false,
        statusBarEnabled: false,
        syncOfficialQuota: false
      }
    })
    const worker = await mountWorker(
      {
        default: createWorkerActivation({
          transport,
          sourceRoots: [],
          appStoragePath: path.join(dir, 'missing.json'),
          stateFilePath: path.join(dir, 'state.json'),
          autoStartBackground: false
        }),
        deactivate
      },
      { host }
    )
    try {
      await worker.request('quota.syncNow')
      const r1 = await worker.request('quota.getTelegramStatus')
      assertStrictJsonValue(r1, 'quota.getTelegramStatus')
      assert.equal((r1 as Record<string, unknown>).bot_enabled, true)

      const r2 = await worker.request('quota.createTelegramBindToken')
      assertStrictJsonValue(r2, 'quota.createTelegramBindToken')
      assert.equal((r2 as Record<string, unknown>).bind_token, 'TGB_1234567890ABCDEF1234')

      const r3 = await worker.request('quota.updateTelegramPrefs', { notify_alerts: false })
      assertStrictJsonValue(r3, 'quota.updateTelegramPrefs')
      assert.equal((r3 as Record<string, unknown>).bound, true)

      const r4 = await worker.request('quota.unbindTelegram')
      assertStrictJsonValue(r4, 'quota.unbindTelegram')
      assert.equal((r4 as Record<string, unknown>).bound, false)
    } finally {
      await worker.deactivate()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('自动官方余量采集支持 60m 空闲兜底与 official_reset_times 到点补查（防循环）', async () => {
  const dir = makeTempDir('agy-scout-reset-poll-')
  try {
    const cliRoot = path.join(dir, 'antigravity-cli')
    const cliBrain = path.join(cliRoot, 'brain')
    const cliLogDir = path.join(cliRoot, 'log')
    fs.mkdirSync(cliBrain, { recursive: true })
    fs.mkdirSync(cliLogDir, { recursive: true })
    fs.writeFileSync(
      path.join(cliLogDir, 'cli-20261230_000000.log'),
      'I1230 00:00:00.000000 100 auth.go:1] applyAuthResult: email=alice@gmail.com\n',
      'utf8'
    )

    let now = Date.UTC(2026, 11, 30, 0, 0, 0)
    let runnerCalls = 0
    let remoteResetTimes: Record<string, string> = {}
    let returnedResetTime = ''
    const fakeBase = createFakeServer()
    const transport: HttpTransport = async (req) => {
      if (req.url.endsWith('/api/agent/config')) {
        const baseResp = await fakeBase.transport(req)
        const parsed = JSON.parse(baseResp.body)
        parsed.official_reset_times = { ...remoteResetTimes }
        return { status: baseResp.status, body: JSON.stringify(parsed) }
      }
      return fakeBase.transport(req)
    }

    const host = mockHost({
      capabilities: ['storage:own', 'settings:own'],
      settings: {
        serverUrl: 'https://quota.example.com',
        carpoolCode: 'AGYS-ABCD-2345-WXYZ',
        email: 'alice@gmail.com',
        syncIntervalSec: 15,
        paused: false,
        statusBarEnabled: false,
        syncOfficialQuota: true
      }
    })
    const worker = await mountWorker(
      {
        default: createWorkerActivation({
          transport,
          sourceRoots: [{ kind: 'agy_cli', label: 'CLI', path: cliBrain }],
          appStoragePath: path.join(dir, 'missing.json'),
          stateFilePath: path.join(dir, 'state.json'),
          tzOffsetMinutes: 0,
          nowMs: () => now,
          officialQuotaIntervalMs: 30 * 60_000,
          officialQuotaRunner: async () => {
            runnerCalls += 1
            return JSON.stringify({
              status: 'SUCCESS',
              command: {
                data: {
                  groups: [
                    {
                      buckets: [
                        {
                          id: 'gemini-5h',
                          remaining_fraction: 1,
                          ...(returnedResetTime ? { reset_time: returnedResetTime } : {})
                        }
                      ]
                    }
                  ]
                }
              }
            })
          },
          autoStartBackground: false
        }),
        deactivate
      },
      { host }
    )

    try {
      // 1. Initial sync triggers call #1.
      await worker.request('quota.syncNow')
      assert.equal(runnerCalls, 1)

      // 2. +35m idle (<60m) skips polling.
      now += 35 * 60_000
      await worker.request('quota.syncNow')
      assert.equal(runnerCalls, 1)

      // 3. +60m idle triggers fallback call #2.
      now += 25 * 60_000
      await worker.request('quota.syncNow')
      assert.equal(runnerCalls, 2)

      // 4. Server sends due reset_time (+10m); at +11m30s auto-checks call #3.
      const dueReset = new Date(now + 10 * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
      remoteResetTimes = { 'gemini-5h': dueReset }
      returnedResetTime = dueReset
      now += 11 * 60_000 + 30_000
      await worker.request('quota.syncNow')
      assert.equal(runnerCalls, 3)

      // 5. Same expired reset_time must not loop.
      now += 6 * 60_000
      await worker.request('quota.syncNow')
      assert.equal(runnerCalls, 3)

      // 6. Teammate refreshes reset_time into future -> stays skipped.
      remoteResetTimes = { 'gemini-5h': new Date(now + 4 * 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z') }
      now += 10 * 60_000
      await worker.request('quota.syncNow')
      assert.equal(runnerCalls, 3)
    } finally {
      await worker.deactivate()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('3 个成员设备与自助授权码 RPC 处理器返回合法 JSON 且校验 tokenId', async () => {
  const dir = makeTempDir('agy-scout-dev-rpc-')
  try {
    const fakeBase = createFakeServer()
    const deleted: string[] = []
    const transport: HttpTransport = async (req) => {
      if (req.url.endsWith('/api/member/devices') && req.method === 'GET') {
        return {
          status: 200,
          body: JSON.stringify({
            ok: true,
            allow_member_self_enroll: true,
            max_member_devices: 3,
            device_count: 2,
            current_token_id: 1,
            devices: [
              { id: 1, member_id: 1, carpool_id: 1, token_prefix: 'agys_1', client_type: 'orca', label: '', device_id: 'd1', account_match: 'matched', last_usage_at: '', agent_os: 'darwin/arm64', agent_version: '0.1.36', created_at: '2027-01-02T00:00:00Z', last_used_at: '2027-01-02T01:00:00Z', is_current: true },
              { id: 2, member_id: 1, carpool_id: 1, token_prefix: 'agys_2', client_type: 'magpie', label: '', device_id: 'd2', account_match: 'unknown', last_usage_at: '', agent_os: 'windows/amd64', agent_version: '0.1.36', created_at: '2027-01-02T00:00:00Z', last_used_at: '2027-01-02T00:30:00Z', is_current: false }
            ]
          })
        }
      }
      if (req.url.endsWith('/api/member/enroll-grant') && req.method === 'POST') {
        return {
          status: 201,
          body: JSON.stringify({
            ok: true,
            enroll_token: 'agys_enr_orca_test_1234',
            expires_at: '2027-01-02T01:15:00Z',
            ttl_seconds: 900,
            device_count: 2,
            max_member_devices: 3,
            at_device_limit: false
          })
        }
      }
      if (req.url.includes('/api/member/devices/') && req.method === 'DELETE') {
        deleted.push(req.url.split('/').pop() || '')
        return { status: 200, body: JSON.stringify({ ok: true, deleted_token_id: 2 }) }
      }
      return fakeBase.transport(req)
    }

    const host = mockHost({
      capabilities: ['storage:own', 'settings:own'],
      settings: {
        serverUrl: 'https://quota.example.com',
        carpoolCode: 'AGYS-ABCD-2345-WXYZ',
        email: 'alice@gmail.com',
        syncIntervalSec: 15,
        paused: false,
        statusBarEnabled: false,
        syncOfficialQuota: false
      }
    })
    const worker = await mountWorker(
      {
        default: createWorkerActivation({
          transport,
          sourceRoots: [],
          appStoragePath: path.join(dir, 'missing.json'),
          stateFilePath: path.join(dir, 'state.json'),
          autoStartBackground: false
        }),
        deactivate
      },
      { host }
    )
    try {
      await worker.request('quota.syncNow')
      const list = await worker.request('quota.listMemberDevices')
      assertStrictJsonValue(list, 'quota.listMemberDevices')
      assert.equal((list as Record<string, unknown>).device_count, 2)

      const grant = await worker.request('quota.createMemberEnrollGrant')
      assertStrictJsonValue(grant, 'quota.createMemberEnrollGrant')
      assert.equal((grant as Record<string, unknown>).enroll_token, 'agys_enr_orca_test_1234')

      await assert.rejects(() => worker.request('quota.revokeMemberDevice', { tokenId: 0 }), /无效的设备 ID/)
      await assert.rejects(() => worker.request('quota.revokeMemberDevice', { tokenId: 'bad' }), /无效的设备 ID/)

      const rev = await worker.request('quota.revokeMemberDevice', { tokenId: 2 })
      assertStrictJsonValue(rev, 'quota.revokeMemberDevice')
      assert.deepEqual(deleted, ['2'])
    } finally {
      await worker.deactivate()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
