import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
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
