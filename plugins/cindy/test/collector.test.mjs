import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createCollector } = require('../plugin/node/collector.cjs');
const { normalizeDashboardDTO } = require('../plugin/node/api-client.cjs');
const { buildStatusBarTitle } = require('../plugin/node/protocol.cjs');

const WORKER_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../plugin/node/worker.cjs');

function makeDashboardRaw() {
  return {
    window: '7d',
    pool_filter: 'all',
    carpool: { id: 1, name: 'Test Fleet', code_hint: 'AGYS-****-1234', max_seats: 4, used_seats: 1, remaining_seats: 3, locked: false, strict_account_match: true },
    current_member: { id: 10, email: 'alice@gmail.com', name: 'Alice', role: 'member' },
    pools: [
      {
        pool: 'gemini',
        window_key: '7d',
        spent_usd: 120,
        effective_cap_usd: 2000,
        reference_cap_usd: 2400,
        cap_source: 'calibrated',
        cap_confidence: 'live',
        used_pct: 6,
        remaining_pct: 94,
        official_remaining_pct: 94,
        has_official_snapshot: true,
        reset_time: '2026-12-31T08:00:00Z',
        official_source: 'cli',
      },
      {
        pool: 'claude_gpt',
        window_key: '7d',
        spent_usd: 10,
        effective_cap_usd: 50,
        reference_cap_usd: 50,
        cap_source: 'reference',
        used_pct: 20,
        remaining_pct: 80,
        has_official_snapshot: false,
      },
    ],
    members: [
      {
        member: { id: 10, email: 'alice@gmail.com', name: 'Alice', role: 'member', enabled: true, share_weight: 1, device_count: 1 },
        is_self: true,
        online: true,
        total_spent_usd: 130,
        gemini_spent_usd: 120,
        claude_spent_usd: 10,
        team_share_pct: 100,
        quotas: [
          { pool: 'gemini', window_key: '7d', quota_pct: 50, cap_usd: 1000, spent_usd: 120, used_pct: 12, status: 'ok' },
          { pool: 'claude_gpt', window_key: '7d', quota_pct: 50, cap_usd: 25, spent_usd: 10, used_pct: 40, status: 'ok' },
        ],
        rule_statuses: [],
      },
    ],
  };
}

test('collector handles join (client_type=cindy), scan/ingest, rebind, 401 guard, and official quota anti-mixup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cindy-col-'));
  try {
    const cliDir = path.join(dir, 'antigravity-cli');
    const convDir = path.join(cliDir, 'brain', 'conv-1', '.system_generated', 'logs');
    fs.mkdirSync(convDir, { recursive: true });
    fs.writeFileSync(
      path.join(cliDir, 'cli.log'),
      'I1230 09:00:00.000 100 auth.go:1] applyAuthResult: email=alice@gmail.com\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(convDir, 'transcript.jsonl'),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        conversation_id: 'conv-1',
        step_index: 1,
        created_at: '2026-12-30T10:00:00Z',
        model: 'gemini-2.5-pro',
        input_tokens: 500,
        cache_read_tokens: 100,
        output_tokens: 200,
      }) + '\n',
      'utf8'
    );

    const calls = [];
    let force401 = false;
    const transport = async (req) => {
      calls.push(req);
      if (req.url.endsWith('/api/carpool/join')) {
        const body = JSON.parse(req.body);
        assert.equal(body.client_type, 'cindy');
        assert.equal(body.client, 'cindy');
        return {
          status: 200,
          body: JSON.stringify({
            carpool: { id: 1, name: 'Test Fleet', strict_account_match: true },
            member: { id: 10, email: 'alice@gmail.com', name: 'Alice', role: 'member' },
            device_token: body.enroll_token ? 'agys_dev_rebound_12345' : 'agys_dev_init_12345',
            reclaimed: false,
          }),
        };
      }
      if (force401) {
        return { status: 401, body: JSON.stringify({ error: 'revoked' }) };
      }
      if (req.url.endsWith('/api/agent/config')) {
        return {
          status: 200,
          body: JSON.stringify({
            carpool_id: 1,
            carpool_name: 'Test Fleet',
            member_name: 'Alice',
            member_email: 'alice@gmail.com',
            member_role: 'member',
            bound_accounts: ['alice@gmail.com'],
            strict_account_match: true,
          }),
        };
      }
      if (req.url.endsWith('/api/ingest')) {
        const body = JSON.parse(req.body);
        return {
          status: 200,
          body: JSON.stringify({
            ok: true,
            usage_inserted: body.usage.length,
            official_quotas_updated: (body.official_quotas || []).length,
            carpool_name: 'Test Fleet',
            member_name: 'Alice',
          }),
        };
      }
      if (req.url.includes('/api/dashboard')) {
        return { status: 200, body: JSON.stringify(makeDashboardRaw()) };
      }
      if (req.url.endsWith('/api/member/telegram')) {
        return { status: 200, body: JSON.stringify({ bot_enabled: true, bound: false, tg_user_id_mask: '', prefs: { notify_alerts: true, notify_digest: true, notify_pool_low: true } }) };
      }
      return { status: 404, body: '{}' };
    };

    const authPath = path.join(dir, 'cindy-plugin-auth.json');
    const col = createCollector({
      transport,
      sourceRoots: [{ kind: 'agy_cli', label: 'CLI', path: path.join(cliDir, 'brain') }],
      appStoragePath: path.join(dir, 'missing.json'),
      stateFilePath: path.join(dir, 'cindy-plugin-state.json'),
      authFilePath: authPath,
      tzOffsetMinutes: 0,
      nowMs: () => Date.UTC(2026, 11, 30, 11, 0, 0),
      autoStartBackground: false,
      officialQuotaRunner: async () =>
        JSON.stringify({
          status: 'SUCCESS',
          command: { data: { groups: [{ buckets: [{ id: 'gemini-weekly', remaining_fraction: 0.88 }] }] } },
        }),
    });

    const snap = await col.joinWithCode(
      { serverUrl: 'https://scout.example.com', email: 'alice@gmail.com', syncIntervalSec: 30 },
      'agysaaaa11112222'
    );
    assert.equal(snap.connection.status, 'connected');
    assert.equal(snap.stats.syncedUsageTotal, 1);
    assert.equal(buildStatusBarTitle(snap, 'zh-CN'), 'AGY 7d 剩 87%');
    assert.equal(buildStatusBarTitle(snap, 'en'), 'AGY 7d 87% left');

    // Persisted auth file MUST NOT contain plaintext carpool code
    const authDisk = fs.readFileSync(authPath, 'utf8');
    assert.ok(!authDisk.includes('AGYS-AAAA-1111-2222'));
    assert.ok(!authDisk.includes('agysaaaa11112222'));
    assert.ok(authDisk.includes('carpoolCodeHash'));

    // Official quota manual sync succeeds when CLI email matches
    const offRes = await col.syncOfficialQuota({ locale: 'zh-CN' });
    assert.equal(offRes.ok, true);
    assert.equal(offRes.officialQuotas.length, 1);

    // Telegram status check
    const tg = await col.getTelegramStatus();
    assert.equal(tg.bot_enabled, true);

    // 401 MUST NOT silently rejoin
    const joinCountBefore = calls.filter((c) => c.url.endsWith('/api/carpool/join')).length;
    force401 = true;
    const errSnap = await col.syncNow();
    assert.equal(errSnap.connection.status, 'error');
    assert.match(errSnap.connection.error, /401/);
    const joinCountAfter = calls.filter((c) => c.url.endsWith('/api/carpool/join')).length;
    assert.equal(joinCountAfter, joinCountBefore);

    // Explicit rebind with enroll_token succeeds
    force401 = false;
    const rebound = await col.rebindWithGrant(
      { serverUrl: 'https://scout.example.com', email: 'alice@gmail.com', syncIntervalSec: 30 },
      'AGYS-AAAA-1111-2222',
      'agys_enr_testgrant'
    );
    assert.equal(rebound.connection.status, 'connected');
    assert.ok(rebound.connection.tokenPrefix.startsWith('agys_dev_reb'));

    // Anti-mixup check: CLI account mismatch blocks official quota upload
    fs.writeFileSync(
      path.join(cliDir, 'cli.log'),
      'I1230 09:00:00.000 100 auth.go:1] applyAuthResult: email=other@gmail.com\n',
      'utf8'
    );
    const blocked = await col.syncOfficialQuota({ locale: 'en' });
    assert.equal(blocked.ok, false);
    assert.match(blocked.message, /does not match/i);

    col.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizeDashboardDTO computes self quotas and team pool metadata', () => {
  const dto = normalizeDashboardDTO(makeDashboardRaw(), '7d', 'all');
  assert.equal(dto.members.length, 1);
  assert.equal(dto.members[0].is_self, true);
  assert.ok(dto.team.pools.gemini.has_official_snapshot);
  assert.equal(dto.team.pools.gemini.official_remaining_pct, 94);
});

test('node/worker.cjs speaks newline-delimited JSON-RPC 2.0 and checks cindy.secrets', async () => {
  const child = spawn(process.execPath, [WORKER_PATH], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const fn = pending.get(msg.id);
      pending.delete(msg.id);
      fn(msg);
    }
  });
  const rpc = (id, method, params, cindy) =>
    new Promise((resolve) => {
      pending.set(id, resolve);
      const req = { jsonrpc: '2.0', id, method, params };
      if (cindy) req.cindy = cindy;
      child.stdin.write(`${JSON.stringify(req)}\n`);
    });

  try {
    const r1 = await rpc(1, 'state/get', {});
    assert.ok(r1.result && r1.result.connection);

    const r2 = await rpc(2, 'auth/join', { serverUrl: 'https://scout.example.com', email: 'alice@gmail.com' });
    assert.ok(r2.error && /Carpool code is not saved/i.test(r2.error.message));

    const r3 = await rpc(3, 'unknown/method', {});
    assert.equal(r3.error.code, -32601);
  } finally {
    child.stdin.end();
    rl.close();
    await new Promise((resolve) => child.once('exit', resolve));
  }
});

test('collector auto-polls official quota on 60m idle fallback and due official_reset_times without looping', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cindy-reset-poll-'));
  try {
    const cliDir = path.join(dir, 'antigravity-cli');
    fs.mkdirSync(path.join(cliDir, 'brain'), { recursive: true });
    fs.writeFileSync(
      path.join(cliDir, 'cli.log'),
      'I1230 00:00:00.000 100 auth.go:1] applyAuthResult: email=alice@gmail.com\n',
      'utf8'
    );

    let now = Date.UTC(2026, 11, 30, 0, 0, 0);
    let runnerCalls = 0;
    let remoteResetTimes = {};
    let returnedResetTime = '';
    const transport = async (req) => {
      if (req.url.endsWith('/api/carpool/join')) {
        return {
          status: 200,
          body: JSON.stringify({
            carpool: { id: 1, name: 'Test Fleet', strict_account_match: true },
            member: { id: 10, email: 'alice@gmail.com', name: 'Alice', role: 'member' },
            device_token: 'agys_dev_cindy_reset_tok',
          }),
        };
      }
      if (req.url.endsWith('/api/agent/config')) {
        return {
          status: 200,
          body: JSON.stringify({
            carpool_id: 1,
            carpool_name: 'Test Fleet',
            member_name: 'Alice',
            member_email: 'alice@gmail.com',
            member_role: 'member',
            bound_accounts: ['alice@gmail.com'],
            strict_account_match: true,
            official_reset_times: { ...remoteResetTimes },
          }),
        };
      }
      if (req.url.endsWith('/api/ingest')) {
        const body = JSON.parse(req.body);
        return {
          status: 200,
          body: JSON.stringify({
            ok: true,
            usage_inserted: (body.usage || []).length,
            official_quotas_updated: (body.official_quotas || []).length,
            carpool_name: 'Test Fleet',
            member_name: 'Alice',
          }),
        };
      }
      if (req.url.includes('/api/dashboard')) {
        return { status: 200, body: JSON.stringify(makeDashboardRaw()) };
      }
      return { status: 404, body: '{}' };
    };

    const col = createCollector({
      transport,
      sourceRoots: [{ kind: 'agy_cli', label: 'CLI', path: path.join(cliDir, 'brain') }],
      appStoragePath: path.join(dir, 'missing.json'),
      stateFilePath: path.join(dir, 'cindy-state.json'),
      authFilePath: path.join(dir, 'cindy-auth.json'),
      tzOffsetMinutes: 0,
      nowMs: () => now,
      officialQuotaIntervalMs: 30 * 60_000,
      autoStartBackground: false,
      officialQuotaRunner: async () => {
        runnerCalls += 1;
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
                      ...(returnedResetTime ? { reset_time: returnedResetTime } : {}),
                    },
                  ],
                },
              ],
            },
          },
        });
      },
    });

    await col.joinWithCode(
      { serverUrl: 'https://scout.example.com', email: 'alice@gmail.com', syncIntervalSec: 30, syncOfficialQuota: true },
      'AGYS-AAAA-1111-2222'
    );
    assert.equal(runnerCalls, 1);

    now += 35 * 60_000;
    await col.syncNow();
    assert.equal(runnerCalls, 1);

    now += 25 * 60_000;
    await col.syncNow();
    assert.equal(runnerCalls, 2);

    const dueReset = new Date(now + 10 * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    remoteResetTimes = { 'gemini-5h': dueReset };
    returnedResetTime = dueReset;
    now += 11 * 60_000 + 30_000;
    await col.syncNow();
    assert.equal(runnerCalls, 3);

    now += 6 * 60_000;
    await col.syncNow();
    assert.equal(runnerCalls, 3);

    remoteResetTimes = { 'gemini-5h': new Date(now + 4 * 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z') };
    now += 10 * 60_000;
    await col.syncNow();
    assert.equal(runnerCalls, 3);

    col.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('collector exposes listMemberDevices, createMemberEnrollGrant, and revokeMemberDevice', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-dev-rpc-'));
  const revokedUrls = [];
  try {
    const transport = async (req) => {
      if (req.url.endsWith('/api/carpool/join') && req.method === 'POST') {
        return {
          status: 200,
          body: JSON.stringify({
            ok: true,
            carpool: { name: 'CindyPool', strict_account_match: true },
            member: { email: 'alice@gmail.com', name: 'Alice', role: 'member' },
            device_token: 'agys_dev_cindy_tok',
            token_id: 1,
          }),
        };
      }
      if (req.url.includes('/api/dashboard')) {
        return { status: 200, body: JSON.stringify(makeDashboardRaw()) };
      }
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
              { id: 1, client_type: 'cindy', token_prefix: 'agys_1', is_current: true },
              { id: 7, client_type: 'orca', token_prefix: 'agys_7', is_current: false },
            ],
          }),
        };
      }
      if (req.url.endsWith('/api/member/enroll-grant') && req.method === 'POST') {
        return {
          status: 201,
          body: JSON.stringify({
            ok: true,
            enroll_token: 'agys_enr_cindy_1234',
            expires_at: '2027-01-02T11:00:00Z',
            ttl_seconds: 900,
            device_count: 2,
            max_member_devices: 3,
            at_device_limit: false,
          }),
        };
      }
      if (req.url.includes('/api/member/devices/') && req.method === 'DELETE') {
        revokedUrls.push(req.url);
        return { status: 200, body: JSON.stringify({ ok: true, deleted_token_id: 7 }) };
      }
      return { status: 404, body: '{}' };
    };

    const col = createCollector({
      transport,
      sourceRoots: [],
      appStoragePath: path.join(dir, 'missing.json'),
      stateFilePath: path.join(dir, 'cindy-plugin-state.json'),
      authFilePath: path.join(dir, 'cindy-plugin-auth.json'),
      autoStartBackground: false,
    });
    await col.joinWithCode(
      { serverUrl: 'https://scout.example.com', email: 'alice@gmail.com', syncIntervalSec: 30 },
      'agysaaaa11112222'
    );
    const list = await col.listMemberDevices();
    assert.equal(list.device_count, 2);
    assert.equal(list.max_member_devices, 3);
    const grant = await col.createMemberEnrollGrant();
    assert.equal(grant.enroll_token, 'agys_enr_cindy_1234');
    await assert.rejects(() => col.revokeMemberDevice(0), /Invalid device ID/);
    const rev = await col.revokeMemberDevice(7);
    assert.equal(rev.deleted_token_id, 7);
    assert.equal(revokedUrls.length, 1);
    assert.ok(revokedUrls[0].endsWith('/api/member/devices/7'));
    col.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('main-view.js 在身份切换与断开/重绑/保存配置时作废设备与 TG 状态，且不持久化新生成的授权码', () => {
  const mv = fs.readFileSync(new URL('../plugin/main-view.js', import.meta.url), 'utf8');
  assert.match(mv, /function\s+resetMemberDeviceState\s*\(\)/);
  assert.match(mv, /function\s+resetTelegramState\s*\(\)/);
  assert.match(mv, /const\s+identityChanged\s*=\s*Boolean\(state\.lastConnKey\s*&&\s*connKey\s*!==\s*state\.lastConnKey\);/);
  assert.match(mv, /if\s*\(identityChanged\)\s*\{\s*resetTelegramState\(\);\s*resetMemberDeviceState\(\);/s);

  for (const fnName of ['runSaveConfig', 'runRebind', 'runDisconnect']) {
    const start = mv.indexOf(`async function ${fnName}(`);
    assert.ok(start >= 0, `missing ${fnName}`);
    const body = mv.slice(start, start + 1400);
    assert.ok(body.includes('resetMemberDeviceState();'), `${fnName} must reset member device state`);
    assert.ok(body.includes('resetTelegramState();'), `${fnName} must reset telegram state`);
  }

  const rebindStart = mv.indexOf('async function runRebind(');
  const rebindBody = mv.slice(rebindStart, rebindStart + 1000);
  assert.ok(rebindBody.includes('tokenInput.value = \'\';'), 'runRebind must clear mv-enrollToken input immediately');

  // Newly generated self-service grants (devEnrollGrant) are strictly in-memory only.
  const grantAssignLines = mv
    .split('\n')
    .filter((line) => line.includes('devEnrollGrant'));
  assert.ok(grantAssignLines.length > 0);
  for (const line of grantAssignLines) {
    assert.ok(!line.includes('/secrets') && !line.includes('/kv') && !line.includes('localStorage'), `devEnrollGrant must never be persisted: ${line}`);
  }
});

test('main-view.js 行为竞态：断开切换期间禁发授权码请求且丢弃旧连接与切号延迟响应', async () => {
  const mvSrc = fs.readFileSync(new URL('../plugin/main-view.js', import.meta.url), 'utf8');
  const rootEl = {
    innerHTML: '',
    contains: () => false,
    querySelectorAll: () => [],
  };
  const posted = [];
  let bcInstance = null;

  class FakeBroadcastChannel {
    constructor() {
      this.onmessage = null;
      bcInstance = this;
    }
    postMessage(msg) {
      posted.push(msg);
      if (msg.method === 'state/get' && this.onmessage) {
        const reply = {
          type: 'rpc-reply',
          reqId: msg.reqId,
          ok: true,
          result: {
            locale: 'zh-CN',
            snapshot: {
              connection: { status: 'connected', serverUrl: 'https://a.example.com', memberEmail: 'alice@a.com', tokenPrefix: 'agys_a' },
              stats: {},
              detectedAccount: {},
            },
          },
        };
        queueMicrotask(() => this.onmessage({ data: reply }));
      }
    }
  }

  const activeTimers = new Set();
  const sandbox = {
    BroadcastChannel: FakeBroadcastChannel,
    document: {
      hidden: false,
      activeElement: null,
      getElementById: (id) => (id === 'app' ? rootEl : null),
    },
    fetch: async (url) => {
      if (url === '/app-context') {
        return { ok: true, json: async () => ({ context: { uiLocale: 'zh-CN' } }) };
      }
      return { ok: true, json: async () => ({}) };
    },
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout: (fn, ms) => {
      const id = setTimeout(() => {
        activeTimers.delete(id);
        fn();
      }, ms);
      activeTimers.add(id);
      return id;
    },
    clearTimeout: (id) => {
      activeTimers.delete(id);
      clearTimeout(id);
    },
    setInterval: () => 0,
    clearInterval: () => {},
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Map,
    Set,
    Promise,
    Error,
    RegExp,
    JSON,
    globalThis: {},
  };
  sandbox.globalThis = sandbox;
  try {
    vm.runInNewContext(mvSrc, sandbox);
    const mv = sandbox.__agyScoutCindyMainView;

    const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 5));
    await flushMicrotasks();
    mv.state.configOpen = true;
    mv.render();

    const reply = (reqId, ok, resultOrErr) => {
      bcInstance.onmessage({
        data: ok
          ? { type: 'rpc-reply', reqId, ok: true, result: resultOrErr }
          : { type: 'rpc-reply', reqId, ok: false, error: resultOrErr },
      });
    };
    const grantCalls = () => posted.filter((m) => m.method === 'devices/enrollGrant');

    // 0. Unconfirmed policy (devStatus === null) keeps dev-grant disabled and sends zero RPCs.
    mv.state.devStatus = null;
    mv.render();
    assert.match(rootEl.innerHTML, /data-action="dev-grant"[^>]*disabled/, '策略未确认前 dev-grant 必须保持禁用');
    await mv.runDevEnrollGrant();
    await flushMicrotasks();
    assert.equal(grantCalls().length, 0, '策略未确认前不得发出 devices/enrollGrant 请求');

    // 1. Confirm policy, start grant under identity A, then start runDisconnect -> button disabled, second grant blocked, delayed grant ignored.
    mv.state.devStatus = { ok: true, allow_member_self_enroll: true, device_count: 1, max_member_devices: 2, devices: [] };
    mv.render();
    const pGrant1 = mv.runDevEnrollGrant();
    await flushMicrotasks();
    assert.equal(grantCalls().length, 1);
    const reqGrant1 = grantCalls()[0];

    const pDisc = mv.runDisconnect();
    await flushMicrotasks();
    const discReq = posted.find((m) => m.method === 'auth/disconnect');
    assert.ok(discReq, 'runDisconnect 应发起 auth/disconnect RPC');
    assert.match(rootEl.innerHTML, /data-action="dev-grant"[^>]*disabled/, '断开切换期间 dev-grant 按钮必须禁用');

    await mv.runDevEnrollGrant();
    await flushMicrotasks();
    assert.equal(grantCalls().length, 1, '断开切换期间不得发出新的 devices/enrollGrant 请求');

    reply(reqGrant1.reqId, true, { enroll_token: 'agys_enr_OLD_A', device_count: 1, max_member_devices: 2, at_device_limit: false });
    await pGrant1;
    assert.equal(mv.state.devEnrollGrant, null);
    assert.ok(!rootEl.innerHTML.includes('agys_enr_OLD_A'));

    reply(discReq.reqId, true, { connection: { status: 'unconfigured' }, stats: {}, detectedAccount: {} });
    await pDisc;

    // 2. Reconnect as A, confirm policy, start grant, switch directly to B via snapshot-updated -> delayed A grant discarded.
    mv.applyIncoming({
      snapshot: {
        connection: { status: 'connected', serverUrl: 'https://a.example.com', memberEmail: 'alice@a.com', tokenPrefix: 'agys_a' },
        stats: {},
        detectedAccount: {},
      },
    });
    mv.state.devStatus = { ok: true, allow_member_self_enroll: true, device_count: 1, max_member_devices: 2, devices: [] };
    const pGrant2 = mv.runDevEnrollGrant();
    await flushMicrotasks();
    assert.equal(grantCalls().length, 2);
    const reqGrant2 = grantCalls()[1];

    bcInstance.onmessage({
      data: {
        type: 'snapshot-updated',
        snapshot: {
          connection: { status: 'connected', serverUrl: 'https://b.example.com', memberEmail: 'bob@b.com', tokenPrefix: 'agys_b' },
          stats: {},
          detectedAccount: {},
        },
      },
    });
    reply(reqGrant2.reqId, true, { enroll_token: 'agys_enr_STALE_A2', device_count: 1, max_member_devices: 2, at_device_limit: false });
    await pGrant2;
    assert.equal(mv.state.devEnrollGrant, null);
    assert.ok(!rootEl.innerHTML.includes('agys_enr_STALE_A2'));

    // 3. Shared pool hero unified 2-line meta (zh-CN & en), idle empty-row omission, and Claude live countdown.
    const gemFull = {
      pool: 'gemini',
      cost_usd: 251.2,
      spent_usd: 251.2,
      cap_usd: 2400,
      reference_cap_usd: 2400,
      effective_cap_usd: 1957.86,
      implied_pool_usd: 1957.86,
      cap_source: 'calibrated',
      cap_confidence: 'blended',
      official_available: true,
      official_remaining_pct: 88,
      official_used_pct: 12,
      official_reset_at: '2027-01-07T02:38:00Z',
      official_source: 'cli',
      cycle_reset_at: '2027-01-01T23:57:00Z',
      cycle_reset_reason: 'official_refill',
    };
    const claFull = {
      pool: 'claude_gpt',
      cost_usd: 10,
      cap_usd: 50,
      official_available: true,
      official_remaining_pct: 80,
      official_used_pct: 20,
      official_reset_at: '2027-01-03T12:00:00Z',
    };
    mv.state.locale = 'zh-CN';
    const zhHero = mv.renderSharedPoolHero('all', gemFull, claFull, 4, 'remaining');
    assert.ok(!zhHero.includes('aq-hero-foot-text'), '配额模式不应再渲染重复 aq-hero-foot 行');
    assert.ok(zhHero.includes('$251.20') && zhHero.includes('$1,958') && zhHero.includes('参 $2,400'));
    assert.ok(zhHero.includes('上次重置') && zhHero.includes('（跟随重置）'));
    assert.ok(zhHero.includes('下次 '));
    assert.ok(zhHero.includes('aq-subpool-cd') && zhHero.includes('data-reset-iso="2027-01-03T12:00:00Z"'));

    mv.state.locale = 'en';
    const enHero = mv.renderSharedPoolHero('all', gemFull, claFull, 4, 'remaining');
    assert.ok(enHero.includes('Ref $2,400'));
    assert.ok(enHero.includes('Last reset') && enHero.includes('(Refill)'));
    assert.ok(enHero.includes('Next '));

    mv.state.locale = 'zh-CN';
    const idleHero = mv.renderSharedPoolHero(
      'gemini',
      { pool: 'gemini', cost_usd: 0, cap_usd: 50, reference_cap_usd: 50, effective_cap_usd: 50, cap_source: 'reference', official_available: false },
      null,
      4,
      'remaining'
    );
    assert.ok(!idleHero.includes('aq-pool-meta-line is-sub'), '闲置池无重置与来源时不得渲染空白第二行');
    assert.ok(idleHero.includes('>参考<'));
  } finally {
    for (const id of activeTimers) clearTimeout(id);
    activeTimers.clear();
  }
});
