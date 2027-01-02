import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';
import plugin from '../index.mjs';
import { Collector } from '../src/collector.mjs';
import {
  loadAndMergeConfig,
  normalizeCarpoolCode,
  normalizeServerUrl,
  saveConfig,
} from '../src/config.mjs';
import {
  buildOpenBrowserCommand,
  isAllowedHostHeader,
  originAllowed,
  validateExternalHttpUrl,
} from '../src/http-server.mjs';
import { hashSessionId } from '../src/scanner.mjs';

/**
 * 从 GET / 返回的 dashboard.html 中提取注入的随机令牌。
 */
async function fetchDashboardToken(baseUrl) {
  const resp = await fetch(`${baseUrl}/`);
  assert.equal(resp.status, 200);
  const html = await resp.text();
  const m = html.match(/<meta\s+name="agy-scout-token"\s+content="([^"]+)"\s*\/?>/i);
  assert.ok(m && m[1] && m[1] !== '__AGY_SCOUT_TOKEN__', 'dashboard.html 必须注入随机令牌 meta');
  return { token: m[1], html, headers: resp.headers };
}

/**
 * 发送自定义 Host 头的原生 HTTP 请求（Node fetch 不允许覆盖 Host 头）。
 */
function rawHttpGet({ port, path: reqPath, hostHeader, extraHeaders = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method: 'GET',
        headers: {
          Host: hostHeader,
          ...extraHeaders,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/**
 * 启动一个轻量级模拟 agy-scout 远端服务端（v0.4.1+ 协议）用于集成测试。
 */
async function startMockRemoteServer() {
  const joins = [];
  const ingests = [];
  const dashboardCalls = [];
  let strictAccountMatch = true;
  let tokenSeq = 0;
  const tokenToMember = new Map();
  let failIngest = false;

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      let body = {};
      try {
        body = bodyText ? JSON.parse(bodyText) : {};
      } catch {
        body = {};
      }

      const send = (status, obj) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(obj));
      };

      if (req.method === 'POST' && u.pathname === '/api/carpool/join') {
        joins.push(body);
        if (body.code !== 'AGYS-TEST-2026') {
          send(401, { error: '拼车码无效，请核对后重试' });
          return;
        }
        tokenSeq += 1;
        const deviceToken = `agys_dev_mock_token_${tokenSeq}_${body.email}`;
        const member = {
          id: tokenSeq,
          email: body.email,
          name: body.email.split('@')[0],
          role: tokenSeq === 1 ? 'captain' : 'member',
        };
        tokenToMember.set(deviceToken, member);
        send(201, {
          carpool: {
            id: 1,
            name: '测试拼车队',
            code_hint: 'AGYS-****-2026',
            max_seats: 5,
            used_seats: tokenToMember.size,
            remaining_seats: 5 - tokenToMember.size,
            strict_account_match: strictAccountMatch,
          },
          member,
          device_token: deviceToken,
          token: deviceToken,
          reclaimed: false,
        });
        return;
      }

      const authHeader = String(req.headers.authorization || '');
      const token = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
      const member = tokenToMember.get(token);
      if (!member) {
        send(401, { error: '无效设备 Token' });
        return;
      }

      if (req.method === 'GET' && u.pathname === '/api/agent/config') {
        send(200, {
          carpool_id: 1,
          carpool_name: '测试拼车队',
          member_name: member.name,
          member_email: member.email,
          member_role: member.role,
          bound_accounts: [member.email],
          bound_accounts_configured: true,
          strict_account_match: strictAccountMatch,
          updated_at: new Date().toISOString(),
        });
        return;
      }

      if (req.method === 'POST' && u.pathname === '/api/ingest') {
        if (failIngest) {
          send(503, { error: '远端临时维护' });
          return;
        }
        ingests.push({ memberEmail: member.email, token, body });
        send(200, {
          ok: true,
          carpool_name: '测试拼车队',
          member_name: member.name,
          member_email: member.email,
          usage_inserted: Array.isArray(body.usage) ? body.usage.length : 0,
          official_quotas_updated: Array.isArray(body.official_quotas) ? body.official_quotas.length : 0,
          agent_config: {
            member_email: member.email,
            bound_accounts: [member.email],
            strict_account_match: strictAccountMatch,
          },
        });
        return;
      }

      if (req.method === 'GET' && u.pathname === '/api/dashboard') {
        dashboardCalls.push({
          token,
          window: u.searchParams.get('window'),
          pool: u.searchParams.get('pool'),
        });
        send(200, {
          window: u.searchParams.get('window') || '7d',
          pool: u.searchParams.get('pool') || 'all',
          timezone: 'Asia/Shanghai (UTC+8)',
          carpool: { id: 1, name: '测试拼车队' },
          team: {
            total_cost_usd: 42.5,
            pool_cap_usd: 200,
            cap_label: '7 天 20x 滚动总容量',
            usage_pct_of_cap: 21.25,
            input_tokens: 1500000,
            cache_read_tokens: 4500000,
            output_tokens: 320000,
            cache_hit_rate: 75.0,
            event_count: 120,
            enabled_members: 2,
            pools: {
              gemini: { cost_usd: 30, cap_usd: 120, usage_pct_of_cap: 25 },
              claude_gpt: { cost_usd: 12.5, cap_usd: 80, usage_pct_of_cap: 15.63 },
            },
          },
          members: [
            {
              id: 1,
              name: member.name,
              email: member.email,
              email_mask: 'al***@gmail.com',
              device_count: 1,
              is_self: true,
              role: 'captain',
              enabled: true,
              share_pct: 50,
              quota_cap_usd: 100,
              cost_usd: 28.5,
              team_share_pct: 67.1,
              quota_usage_pct: 28.5,
              quota_status: 'ok',
              input_tokens: 900000,
              cache_read_tokens: 3100000,
              output_tokens: 210000,
              cache_hit_rate: 77.5,
              event_count: 82,
              heartbeat_status: 'online',
              account_match_status: 'matched',
              models: [{ model: 'gemini-4-neon-high', pool: 'gemini', cost_usd: 28.5 }],
            },
          ],
        });
        return;
      }

      send(404, { error: 'not found' });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    joins,
    ingests,
    dashboardCalls,
    setFailIngest(v) {
      failIngest = v;
    },
    setStrict(v) {
      strictAccountMatch = v;
    },
    close: () => new Promise((r) => server.close(r)),
  };
}

test('normalizeServerUrl 与 normalizeCarpoolCode 正确清洗输入', () => {
  assert.equal(normalizeServerUrl('quota.example.com/'), 'https://quota.example.com');
  assert.equal(normalizeServerUrl('http://127.0.0.1:8080///'), 'http://127.0.0.1:8080');
  assert.equal(normalizeServerUrl(''), '');
  assert.equal(normalizeCarpoolCode('  agys-ab 12 - cd34  '), 'AGYS-AB12-CD34');
});

test('config.json 与 Magpie options 双入口互通且互不误覆盖', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cfg-test-'));
  try {
    const cfgPath = path.join(tmpDir, 'config.json');

    // 1. 首次从 options 传入 3 参数
    const c1 = loadAndMergeConfig(cfgPath, {
      serverUrl: 'quota.example.com',
      carpoolCode: 'agys-1111',
      email: 'Alice@Gmail.com',
    });
    assert.equal(c1.serverUrl, 'https://quota.example.com');
    assert.equal(c1.carpoolCode, 'AGYS-1111');
    assert.equal(c1.email, 'alice@gmail.com');

    // 2. 用户在插件页面里修改了 email
    saveConfig(cfgPath, { ...c1, email: 'bob@gmail.com' });

    // 3. Magpie 重启时仍传旧 options（未变化）-> 必须保留页面刚改的 bob@gmail.com
    const c2 = loadAndMergeConfig(cfgPath, {
      serverUrl: 'quota.example.com',
      carpoolCode: 'agys-1111',
      email: 'Alice@Gmail.com',
    });
    assert.equal(c2.email, 'bob@gmail.com');

    // 4. 用户通过 magpie plugin options 改成 carol@gmail.com -> 立即覆盖生效
    const c3 = loadAndMergeConfig(cfgPath, {
      serverUrl: 'quota.example.com',
      carpoolCode: 'agys-1111',
      email: 'carol@gmail.com',
    });
    assert.equal(c3.email, 'carol@gmail.com');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('端到端：自动 join 换 Token、严格过滤、修改邮箱重绑重评、断网补传与同源令牌代理看板', async () => {
  const remote = await startMockRemoteServer();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-e2e-test-'));

  try {
    const orcaRoot = path.join(tmpDir, 'orca-sessions');
    const sessDir = path.join(orcaRoot, 'sess-01');
    const logDir = path.join(sessDir, 'log');
    const transcriptPath = path.join(sessDir, 'brain', 'conv-e2e-1', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(logDir, { recursive: true });
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });

    fs.writeFileSync(
      path.join(logDir, 'acp-server-20261220.log'),
      [
        'I1220 08:00:00.000 100 auth.go:1] applyAuthResult: email=alice@gmail.com',
        'I1220 10:00:00.000 100 auth.go:1] applyAuthResult: email=bob@gmail.com',
      ].join('\n'),
      'utf8',
    );

    const recAlice = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      created_at: '2026-12-20T09:00:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 1000,
      cache_read_tokens: 500,
      output_tokens: 200,
      content: 'SECRET_ALICE_PROMPT',
    });
    const recBob = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      created_at: '2026-12-20T11:00:00Z',
      model: 'claude-opus-5-5',
      input_tokens: 2000,
      cache_read_tokens: 0,
      output_tokens: 400,
      content: 'SECRET_BOB_PROMPT',
    });
    fs.writeFileSync(transcriptPath, `${recAlice}\n${recBob}\n`, 'utf8');

    const roots = [{ kind: 'orca_sessions', label: 'Orca 托管会话', path: orcaRoot }];
    const pluginDataDir = path.join(tmpDir, 'plugin-work');

    const inst = await plugin.server(
      { directory: pluginDataDir },
      {
        port: 0,
        disableBackground: true,
        defaultRoots: roots,
        appStoragePath: path.join(tmpDir, 'nonexistent-app-storage.json'),
        useUTCLogs: true,
      },
    );

    try {
      const { token } = await fetchDashboardToken(inst.url);
      const authHeaders = { 'x-agy-scout-token': token };

      // 1. 初始状态未配置
      const st0 = await fetch(`${inst.url}/api/status`, { headers: authHeaders }).then((r) => r.json());
      assert.equal(st0.configured, false);
      assert.equal(st0.accountStatus.matchStatus, 'unconfigured');

      // 2. 通过本地 HTTP API 提交 3 参数 -> 自动 join 换 Token + 仅上传 alice 的调用
      const saveRes = await fetch(`${inst.url}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          serverUrl: remote.url,
          carpoolCode: 'agys-test-2026',
          email: 'Alice@Gmail.com',
        }),
      }).then((r) => r.json());

      assert.equal(saveRes.ok, true);
      assert.equal(saveRes.joined, true);
      assert.equal(remote.joins.length, 1);
      assert.equal(remote.joins[0].client_type, 'magpie');
      assert.equal(remote.joins[0].code, 'AGYS-TEST-2026');
      assert.equal(remote.joins[0].email, 'alice@gmail.com');

      assert.equal(remote.ingests.length, 1);
      const firstIngest = remote.ingests[0].body;
      assert.equal(firstIngest.usage.length, 1);
      assert.equal(firstIngest.usage[0].session_hash, hashSessionId('conv-e2e-1'));
      assert.equal(firstIngest.usage[0].step_index, 1);
      assert.equal(firstIngest.usage[0].model, 'gemini-4-neon-high');
      assert.equal('account_email' in firstIngest.usage[0], false);
      assert.equal(firstIngest.detected_account_match, false);
      assert.equal(firstIngest.matched_account_mask, undefined);
      assert.equal(JSON.stringify(firstIngest).includes('bob'), false);
      assert.equal(JSON.stringify(firstIngest).includes('SECRET_'), false);

      // 3. 同源代理拉取远端全队看板
      const dashResp = await fetch(`${inst.url}/api/dashboard?window=5h&pool=gemini`, {
        headers: authHeaders,
      }).then((r) => r.json());
      assert.equal(dashResp.configured, true);
      assert.equal(dashResp.dashboard.window, '5h');
      assert.equal(dashResp.dashboard.pool, 'gemini');
      assert.equal(remote.dashboardCalls.length, 1);
      assert.equal(remote.dashboardCalls[0].window, '5h');
      assert.equal(remote.dashboardCalls[0].pool, 'gemini');

      // 4. 修改邮箱为 bob@gmail.com（拼车码留空自动沿用）
      const rebindRes = await fetch(`${inst.url}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          serverUrl: remote.url,
          carpoolCode: '',
          email: 'bob@gmail.com',
        }),
      }).then((r) => r.json());

      assert.equal(rebindRes.ok, true);
      assert.equal(remote.joins.length, 2);
      assert.equal(remote.joins[1].email, 'bob@gmail.com');
      assert.equal(remote.ingests.length, 2);
      const secondIngest = remote.ingests[1].body;
      assert.equal(secondIngest.usage.length, 1);
      assert.equal(secondIngest.usage[0].step_index, 2);
      assert.equal(secondIngest.usage[0].model, 'claude-opus-5-5');
      assert.equal(secondIngest.detected_account_match, true);
      assert.equal(secondIngest.matched_account_mask, 'b***@gmail.com');

      // 5. 断网缓存补传
      remote.setFailIngest(true);
      const recBob2 = JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 3,
        created_at: '2026-12-20T11:10:00Z',
        model: 'claude-sonnet-5-5',
        input_tokens: 600,
        cache_read_tokens: 100,
        output_tokens: 150,
      });
      fs.appendFileSync(transcriptPath, `${recBob2}\n`, 'utf8');

      const offlineSync = await fetch(`${inst.url}/api/sync`, {
        method: 'POST',
        headers: authHeaders,
        body: '{}',
      }).then((r) => r.json());
      assert.equal(offlineSync.ok, false);
      assert.equal(offlineSync.status.syncStats.pending_usage, 1);

      remote.setFailIngest(false);
      const onlineSync = await fetch(`${inst.url}/api/sync`, {
        method: 'POST',
        headers: authHeaders,
        body: '{}',
      }).then((r) => r.json());
      assert.equal(onlineSync.ok, true);
      assert.equal(onlineSync.status.syncStats.pending_usage, 0);
      assert.equal(remote.ingests.length, 3);
      assert.equal(remote.ingests[2].body.usage[0].step_index, 3);

      // 6. 暂停上报仅发空心跳
      const pauseRes = await fetch(`${inst.url}/api/pause`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ paused: true }),
      }).then((r) => r.json());
      assert.equal(pauseRes.paused, true);
      assert.equal(remote.ingests[remote.ingests.length - 1].body.paused, true);
      assert.equal(remote.ingests[remote.ingests.length - 1].body.usage.length, 0);
      assert.match(String(remote.joins[0].device_id || ''), /^[a-f0-9]{16}$/);
      assert.equal(remote.ingests[0].body.device_id, remote.joins[0].device_id);
    } finally {
      await inst.stop();
    }
  } finally {
    await remote.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('EADDRINUSE 端口冲突退避重试与热重启无缝接管', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-port-test-'));
  const blocker = http.createServer((_req, res) => res.end('old'));
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
  const { port } = blocker.address();

  setTimeout(() => {
    blocker.close();
  }, 200);

  try {
    const inst = await plugin.server(
      { directory: tmpDir },
      {
        port,
        disableBackground: true,
        maxBindRetries: 10,
        retryBaseMs: 80,
        defaultRoots: [],
      },
    );
    try {
      assert.equal(inst.port, port);
      const health = await fetch(`${inst.url}/api/health`).then((r) => r.json());
      assert.equal(health.ok, true);
      assert.equal(health.id, 'agy-scout');
    } finally {
      await inst.stop();
    }
  } finally {
    blocker.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('http-server 托管 dashboard.html、安全响应头、随机令牌鉴权与跨 Host 拒绝', async () => {
  // 1. Host 白名单与 Origin 白名单纯函数单元测试
  assert.equal(isAllowedHostHeader('127.0.0.1:3498', 3498), true);
  assert.equal(isAllowedHostHeader('localhost:3498', 3498), true);
  assert.equal(isAllowedHostHeader('[::1]:3498', 3498), true);
  assert.equal(isAllowedHostHeader('127.0.0.1:9999', 3498), false);
  assert.equal(isAllowedHostHeader('127.0.0.1', 3498), false);
  assert.equal(isAllowedHostHeader('evil.com:3498', 3498), false);
  assert.equal(isAllowedHostHeader('127.0.0.1.evil.com:3498', 3498), false);
  assert.equal(isAllowedHostHeader('', 3498), false);

  assert.equal(originAllowed(undefined, 3498), true);
  assert.equal(originAllowed(undefined, 3498, { required: true }), false);
  assert.equal(originAllowed('null', 3498, { required: true }), true);
  assert.equal(originAllowed('http://127.0.0.1:3498', 3498, { required: true }), true);
  assert.equal(originAllowed('http://localhost:3498', 3498, { required: true }), true);
  assert.equal(originAllowed('http://[::1]:3498', 3498, { required: true }), true);
  assert.equal(originAllowed('http://127.0.0.1:9999', 3498, { required: true }), false);
  assert.equal(originAllowed('https://evil.example', 3498, { required: true }), false);
  assert.equal(originAllowed('', 3498, { required: true }), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sec-test-'));
  try {
    const inst = await plugin.server(
      { directory: tmpDir },
      { port: 0, disableBackground: true, defaultRoots: [] },
    );
    try {
      // 2. GET / 与 GET /dashboard 返回 dashboard.html，含注入 token 且无 X-Frame-Options: DENY
      const { token, html, headers } = await fetchDashboardToken(inst.url);
      assert.equal(token, inst.authToken);
      assert.ok(html.includes('id="config-form"'), 'GET / 应直接返回完整看板页 dashboard.html');
      assert.ok(html.includes('id="tab-dashboard"') && html.includes('id="tab-config"'), 'dashboard.html 应包含 2-Tab 切换按钮');
      assert.ok(html.includes('id="panel-dashboard"') && html.includes('id="panel-config"'), 'dashboard.html 应包含对应 Tab 面板');
      assert.ok(html.includes('id="topbar-synced-pill"') && html.includes('id="btn-go-config"'), 'dashboard.html 应包含顶栏已同步徽章与未配置跳转按钮');
      assert.ok(html.includes('./app.js'), 'dashboard.html 应加载 ./app.js');
      assert.equal(headers.get('x-frame-options'), null, '不得设置 X-Frame-Options 以免 Magpie iframe 拦截');
      assert.equal(headers.get('cache-control'), 'no-store');
      assert.equal(headers.get('x-content-type-options'), 'nosniff');
      assert.equal(headers.get('referrer-policy'), 'no-referrer');
      assert.equal(headers.get('cross-origin-resource-policy'), 'cross-origin');

      const dashRouteRes = await fetch(`${inst.url}/dashboard`);
      assert.equal(dashRouteRes.status, 200);
      assert.equal(dashRouteRes.headers.get('x-frame-options'), null);
      const dashRouteHtml = await dashRouteRes.text();
      assert.ok(dashRouteHtml.includes(`content="${token}"`));

      // 3. 轻量桥接页 index.html 与 boot.js 静态存在且不包含任何 fetch()
      const pageDir = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '../page',
      );
      const bootJsDisk = fs.readFileSync(path.join(pageDir, 'boot.js'), 'utf8');
      const appJsDisk = fs.readFileSync(path.join(pageDir, 'app.js'), 'utf8');
      const indexHtmlDisk = fs.readFileSync(path.join(pageDir, 'index.html'), 'utf8');
      assert.ok(!/\bfetch\s*\(/.test(bootJsDisk), 'boot.js 严禁发起 fetch 请求');
      assert.ok(!/\bfetch\s*\(/.test(indexHtmlDisk), 'index.html 严禁发起 fetch 请求');
      assert.ok(!/\bsessionStorage\b/.test(appJsDisk), 'app.js 不应访问 sessionStorage');
      assert.ok(!/\b(localStorage|sessionStorage)\b/.test(bootJsDisk), 'boot.js 严禁访问 localStorage/sessionStorage');
      // 校验 app.js 在严格沙盒 iframe（访问 window.localStorage 直接抛 SecurityError）中可零报错加载与切换展示模式
      {
        const throwingWindow = {};
        Object.defineProperty(throwingWindow, 'localStorage', {
          get() {
            throw new DOMException('Blocked a frame with origin "null" from accessing storage.', 'SecurityError');
          },
        });
        const sandbox = {
          window: throwingWindow,
          URL,
          URLSearchParams,
          console,
          setTimeout,
          clearTimeout,
          setInterval,
          clearInterval,
          Buffer,
          TextDecoder,
          globalThis: {},
        };
        sandbox.globalThis = sandbox;
        vm.runInNewContext(appJsDisk, sandbox);
        const h = sandbox.__agyScoutMagpiePage;
        assert.equal(h.loadDisplayMode(), 'remaining');
        assert.equal(h.saveDisplayMode('used'), 'used');
      }
      assert.ok(indexHtmlDisk.includes('_magpie/bridge.js'));
      assert.ok(indexHtmlDisk.includes('boot.js'));

      const bootHttpRes = await fetch(`${inst.url}/boot.js`);
      assert.equal(bootHttpRes.status, 200);
      assert.match(bootHttpRes.headers.get('content-type') || '', /javascript/);

      // 4. API 令牌鉴权：无 token / 错 token 返回 403 且带结构化 code: 'invalid_token'，正确 token 返回 200
      const noTokenStatus = await fetch(`${inst.url}/api/status`);
      assert.equal(noTokenStatus.status, 403);
      const noTokenBody = await noTokenStatus.json();
      assert.equal(noTokenBody.code, 'invalid_token');

      const badTokenStatus = await fetch(`${inst.url}/api/status`, {
        headers: { 'x-agy-scout-token': 'wrong-token' },
      });
      assert.equal(badTokenStatus.status, 403);
      const badTokenBody = await badTokenStatus.json();
      assert.equal(badTokenBody.code, 'invalid_token');

      const badTokenConfig = await fetch(`${inst.url}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-agy-scout-token': 'wrong-token' },
        body: '{}',
      });
      assert.equal(badTokenConfig.status, 403);
      const badTokenConfigBody = await badTokenConfig.json();
      assert.equal(badTokenConfigBody.code, 'invalid_token');

      const okStatus = await fetch(`${inst.url}/api/status`, {
        headers: { 'x-agy-scout-token': token },
      });
      assert.equal(okStatus.status, 200);
      const okBody = await okStatus.json();
      assert.equal(okBody.plugin_id, 'agy-scout');

      // 4.1 真实 Magpie 沙盒 iframe（Origin: null）预检 + 带令牌放行 + 无/错令牌拦截
      const nullOptRes = await fetch(`${inst.url}/api/status`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'null',
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'x-agy-scout-token',
        },
      });
      assert.equal(nullOptRes.status, 204);
      assert.equal(nullOptRes.headers.get('access-control-allow-origin'), 'null');
      assert.match(nullOptRes.headers.get('access-control-allow-methods') || '', /GET/);
      assert.match(nullOptRes.headers.get('access-control-allow-methods') || '', /POST/);
      assert.match(nullOptRes.headers.get('access-control-allow-methods') || '', /OPTIONS/);
      assert.match(nullOptRes.headers.get('access-control-allow-headers') || '', /x-agy-scout-token/i);
      assert.equal(nullOptRes.headers.get('access-control-allow-private-network'), 'true');
      assert.equal(nullOptRes.headers.get('access-control-max-age'), '600');
      assert.equal(nullOptRes.headers.get('vary'), 'Origin');

      const nullGetOk = await fetch(`${inst.url}/api/status`, {
        headers: { Origin: 'null', 'x-agy-scout-token': token },
      });
      assert.equal(nullGetOk.status, 200);
      assert.equal(nullGetOk.headers.get('access-control-allow-origin'), 'null');
      assert.equal(nullGetOk.headers.get('vary'), 'Origin');

      const nullPostOk = await fetch(`${inst.url}/api/pause`, {
        method: 'POST',
        headers: {
          Origin: 'null',
          'Content-Type': 'application/json',
          'x-agy-scout-token': token,
        },
        body: JSON.stringify({ paused: false }),
      });
      assert.equal(nullPostOk.status, 200);
      assert.equal(nullPostOk.headers.get('access-control-allow-origin'), 'null');
      assert.equal(nullPostOk.headers.get('vary'), 'Origin');

      const nullStaticOk = await fetch(`${inst.url}/app.js`, {
        headers: { Origin: 'null' },
      });
      assert.equal(nullStaticOk.status, 200);
      assert.equal(nullStaticOk.headers.get('access-control-allow-origin'), 'null');
      assert.equal(nullStaticOk.headers.get('vary'), 'Origin');

      const nullGetMissingToken = await fetch(`${inst.url}/api/status`, {
        headers: { Origin: 'null' },
      });
      assert.equal(nullGetMissingToken.status, 403);

      const nullGetWrongToken = await fetch(`${inst.url}/api/status`, {
        headers: { Origin: 'null', 'x-agy-scout-token': 'wrong-token' },
      });
      assert.equal(nullGetWrongToken.status, 403);

      // 4.2 外部跨站 Origin（OPTIONS 与 GET 均严格拒绝且不暴露 ACAO）
      const optRes = await fetch(`${inst.url}/api/status`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://evil.example',
          'Access-Control-Request-Headers': 'x-agy-scout-token',
        },
      });
      assert.equal(optRes.status, 403);
      assert.equal(optRes.headers.get('access-control-allow-origin'), null);

      const evilGetRes = await fetch(`${inst.url}/api/status`, {
        headers: {
          Origin: 'https://evil.example',
          'x-agy-scout-token': token,
        },
      });
      assert.equal(evilGetRes.status, 403);
      assert.equal(evilGetRes.headers.get('access-control-allow-origin'), null);

      // 5. 跨 Host 请求（DNS Rebinding 防护）一律返回 403
      const evilHostRoot = await rawHttpGet({
        port: inst.port,
        path: '/',
        hostHeader: `evil.example.com:${inst.port}`,
      });
      assert.equal(evilHostRoot.status, 403);

      const wrongPortHost = await rawHttpGet({
        port: inst.port,
        path: '/api/status',
        hostHeader: '127.0.0.1:9999',
        extraHeaders: { 'x-agy-scout-token': token },
      });
      assert.equal(wrongPortHost.status, 403);

      const validLocalhost = await rawHttpGet({
        port: inst.port,
        path: '/api/status',
        hostHeader: `localhost:${inst.port}`,
        extraHeaders: { 'x-agy-scout-token': token },
      });
      assert.equal(validLocalhost.status, 200);
    } finally {
      await inst.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('12,000 行大日志异步分片扫描期间 /api/status 仍毫秒级响应不阻塞事件循环', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bigscan-test-'));
  try {
    const desktopRoot = path.join(tmpDir, 'brain');
    const transcriptPath = path.join(desktopRoot, 'conv-huge', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });

    const appStoragePath = path.join(tmpDir, 'app_storage.json');
    fs.writeFileSync(
      appStoragePath,
      JSON.stringify({ 'agy.onboarding.lastLoginUsername': 'alice@gmail.com' }),
      'utf8',
    );

    const baseMs = Date.parse('2026-12-20T00:00:00Z');
    const lines = [];
    for (let i = 1; i <= 12000; i++) {
      lines.push(
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: i,
          created_at: new Date(baseMs + i * 1000).toISOString(),
          model: i % 2 === 0 ? 'gemini-4-neon-high' : 'claude-sonnet-5-5',
          input_tokens: 100 + (i % 50),
          cache_read_tokens: 200,
          output_tokens: 40,
        }),
      );
    }
    fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');

    const inst = await plugin.server(
      { directory: path.join(tmpDir, 'data') },
      {
        port: 0,
        disableBackground: true,
        defaultRoots: [{ kind: 'agy_desktop', label: 'Antigravity 桌面端', path: desktopRoot }],
        appStoragePath,
      },
    );

    try {
      const { token } = await fetchDashboardToken(inst.url);
      const scanPromise = inst.collector.rescanAll();
      const latencies = [];
      for (let i = 0; i < 6; i++) {
        const t0 = performance.now();
        const r = await fetch(`${inst.url}/api/status`, {
          headers: { 'x-agy-scout-token': token },
        });
        assert.equal(r.status, 200);
        const body = await r.json();
        assert.equal(body.plugin_id, 'agy-scout');
        latencies.push(performance.now() - t0);
      }

      const scanRes = await scanPromise;
      assert.equal(scanRes.scanSummary.usage_added, 12000);
      const maxLatency = Math.max(...latencies);
      assert.ok(maxLatency < 800, `期望大扫描期间 /api/status 快速响应，实测最大延迟 ${maxLatency.toFixed(1)}ms`);
    } finally {
      await inst.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('page/boot.js 与 page/app.js 经典脚本执行、桥接跳转决策与主题 Tokens 透传', async () => {
  const pageDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../page',
  );

  // 加载 boot.js
  const bootSandbox = {
    URL,
    URLSearchParams,
    TextEncoder,
    btoa,
    Buffer,
    setTimeout,
    clearTimeout,
    console,
    globalThis: null,
  };
  bootSandbox.globalThis = bootSandbox;
  vm.runInNewContext(fs.readFileSync(path.join(pageDir, 'boot.js'), 'utf8'), bootSandbox, {
    filename: 'boot.js',
  });
  const bootHelpers = bootSandbox.__agyScoutMagpieBoot;
  assert.ok(bootHelpers && typeof bootHelpers.resolveBootTarget === 'function');

  // 1. Magpie 桌面端（无 service，options.port=3499，深色 + tokens）-> 跳转 http://127.0.0.1:3499/?theme=dark&lang=zh&tokens=...
  const desktopTarget = await bootHelpers.resolveBootTarget({
    locationObj: {
      protocol: 'http:',
      origin: 'null',
      hostname: 'wails.localhost',
      pathname: '/_magpie/plugin/agy-scout/index.html',
      search: '',
    },
    magpieObj: {
      ready: Promise.resolve({
        dark: true,
        lang: 'zh-CN',
        tokens: { bg: '#10141f', surface: '#182030', primary: '#3b82f6' },
      }),
      service: '',
      options: { get: async () => ({ port: 3499 }) },
    },
  });
  assert.equal(desktopTarget.mode, 'redirect');
  const desktopUrl = new URL(desktopTarget.targetUrl);
  assert.equal(desktopUrl.origin, 'http://127.0.0.1:3499');
  assert.equal(desktopUrl.searchParams.get('theme'), 'dark');
  assert.equal(desktopUrl.searchParams.get('lang'), 'zh-CN');
  assert.ok(desktopUrl.searchParams.get('tokens'));

  // 2. Magpie Web（注入了 window.magpie.service）-> 跳 service 并自动补齐末尾 `/`
  const webTarget = await bootHelpers.resolveBootTarget({
    locationObj: {
      protocol: 'https:',
      origin: 'https://magpie.example.com',
      hostname: 'magpie.example.com',
      href: 'https://magpie.example.com/_magpie/plugin/agy-scout/index.html',
      search: '',
    },
    magpieObj: {
      ready: Promise.resolve({ dark: false, lang: 'en' }),
      service: '/_magpie/service/agy-scout',
      options: { get: async () => ({ port: 3498 }) },
    },
  });
  assert.equal(webTarget.mode, 'redirect');
  assert.equal(webTarget.targetUrl, 'https://magpie.example.com/_magpie/service/agy-scout/?theme=light&lang=en');

  // 3. 远程主机访问且未注入 service -> 不盲跳 127.0.0.1，返回 SSH 端口转发提示
  const remoteTarget = await bootHelpers.resolveBootTarget({
    locationObj: {
      protocol: 'https:',
      origin: 'https://remote-dev.example.com',
      hostname: 'remote-dev.example.com',
      search: '',
    },
    magpieObj: {
      ready: Promise.resolve({ dark: true }),
      service: '',
      options: { get: async () => ({ port: 3498 }) },
    },
  });
  assert.equal(remoteTarget.mode, 'ssh_hint');
  assert.equal(remoteTarget.hostname, 'remote-dev.example.com');
  assert.equal(remoteTarget.port, 3498);

  // 加载 app.js 并验证它能正确解码 boot.js 生成的 theme/tokens 并过滤恶意 CSS 值
  const appSandbox = {
    URL,
    URLSearchParams,
    TextDecoder,
    atob,
    Buffer,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
    fetch: globalThis.fetch,
    globalThis: null,
  };
  appSandbox.globalThis = appSandbox;
  vm.runInNewContext(fs.readFileSync(path.join(pageDir, 'app.js'), 'utf8'), appSandbox, {
    filename: 'app.js',
  });
  const appHelpers = appSandbox.__agyScoutMagpiePage;
  assert.ok(appHelpers && typeof appHelpers.applyHostTheme === 'function');

  const appliedProps = new Map();
  const fakeDoc = {
    documentElement: {
      dataset: {},
      lang: '',
      style: {
        colorScheme: '',
        setProperty(k, v) {
          appliedProps.set(k, v);
        },
      },
    },
    querySelector(sel) {
      if (sel.includes('agy-scout-token')) {
        return { getAttribute: () => 'abc123token' };
      }
      return null;
    },
  };

  appHelpers.applyHostTheme(desktopUrl.search, fakeDoc);
  assert.equal(fakeDoc.documentElement.dataset.theme, 'dark');
  assert.equal(fakeDoc.documentElement.lang, 'zh-CN');
  assert.equal(appliedProps.get('--bg'), '#10141f');
  assert.equal(appliedProps.get('--surface'), '#182030');
  assert.equal(appliedProps.get('--primary'), '#3b82f6');
  // 对比度不达标时回退至默认 Quiet Graphite 单色按钮 pair，不强行覆盖 --btn-primary-bg
  const safePrimary = Buffer.from(JSON.stringify({ surface: '#121417', primary: '#1d4ed8' })).toString('base64url');
  const safeProps = new Map();
  appHelpers.applyHostTheme(`?theme=dark&tokens=${safePrimary}`, {
    documentElement: { dataset: {}, lang: '', style: { colorScheme: '', setProperty(k, v) { safeProps.set(k, v); } } },
  });
  assert.equal(safeProps.get('--btn-primary-bg'), '#1d4ed8');
  assert.equal(safeProps.get('--btn-primary-fg'), '#FFFFFF');
  assert.ok(safeProps.get('--btn-primary-hover'));

  const lowContrastPrimary = Buffer.from(JSON.stringify({ surface: '#121417', primary: '#1a1d22' })).toString('base64url');
  const badProps = new Map();
  appHelpers.applyHostTheme(`?theme=dark&tokens=${lowContrastPrimary}`, {
    documentElement: { dataset: {}, lang: '', style: { colorScheme: '', setProperty(k, v) { badProps.set(k, v); } } },
  });
  assert.equal(badProps.has('--btn-primary-bg'), false);
  assert.equal(appHelpers.readAuthToken(fakeDoc), 'abc123token');
  assert.equal(appHelpers.buildSameOriginApiUrl('/api/status?window=7d'), './api/status?window=7d');
  assert.equal(appHelpers.resolveInitialTab(true), 'dashboard');
  assert.equal(appHelpers.resolveInitialTab(false), 'config');
  assert.equal(appHelpers.normalizeTab('config'), 'config');
  assert.equal(appHelpers.normalizeTab('dashboard'), 'dashboard');
  assert.equal(appHelpers.normalizeTab('unknown'), 'dashboard');

  // 恶意 CSS 注入 token 被拦截
  const badTokens = Buffer.from(JSON.stringify({ bg: 'red; background: url(https://evil.com)' })).toString('base64url');
  const parsedBad = appHelpers.parseHostThemeParams(`?theme=light&tokens=${badTokens}`);
  assert.equal(Object.keys(parsedBad.tokens).length, 0);

  // 本地令牌 403 失效自动静默刷新判定与 10 秒防死循环保护
  assert.equal(appHelpers.isInvalidTokenError({ status: 403, code: 'invalid_token', message: 'denied' }), true);
  assert.equal(appHelpers.isInvalidTokenError({ status: 403, message: '无效或缺失本地访问令牌' }), true);
  assert.equal(appHelpers.isInvalidTokenError({ status: 403, message: '禁止跨站访问' }), false);
  assert.equal(appHelpers.isInvalidTokenError({ status: 500, code: 'invalid_token', message: '令牌异常' }), false);

  const reload1 = appHelpers.buildTokenReloadUrl('http://127.0.0.1:3498/?theme=dark&lang=zh-CN', 1700000000000, 10000);
  assert.ok(reload1, '首次令牌失效必须构造带 _r 时间戳的刷新地址');
  const reload1Url = new URL(reload1);
  assert.equal(reload1Url.searchParams.get('theme'), 'dark');
  assert.equal(reload1Url.searchParams.get('lang'), 'zh-CN');
  assert.equal(reload1Url.searchParams.get('_r'), '1700000000000');

  // 10 秒冷却窗口内返回 null，阻止死循环刷新
  const reloadBlocked = appHelpers.buildTokenReloadUrl(reload1, 1700000005000, 10000);
  assert.equal(reloadBlocked, null);

  // 超过 10 秒后允许再次刷新
  const reloadAfterCooldown = appHelpers.buildTokenReloadUrl(reload1, 1700000010000, 10000);
  assert.ok(reloadAfterCooldown);
  assert.equal(new URL(reloadAfterCooldown).searchParams.get('_r'), '1700000010000');

  // Telegram deep-link 严格校验
  assert.equal(
    appHelpers.isValidTelegramDeepLink('https://t.me/agy_scout_bot?start=bind_TGB_1234567890ABCDEF'),
    true,
  );
  assert.equal(appHelpers.isValidTelegramDeepLink('https://evil.example/start=bind_TGB_12345678'), false);
  assert.equal(appHelpers.isValidTelegramDeepLink('javascript:alert(1)'), false);

  // 非 HTTP(S) URL 不触发刷新
  assert.equal(appHelpers.buildTokenReloadUrl('about:blank', 1700000000000, 10000), null);

  // maybeAutoReloadOnInvalidToken 端到端行为（首次 replace、冷却内停止并标记 exhausted）
  const replacedUrls = [];
  const err403 = Object.assign(new Error('无效或缺失本地访问令牌'), { status: 403, code: 'invalid_token' });
  const didReload = appHelpers.maybeAutoReloadOnInvalidToken(
    err403,
    {
      href: 'http://127.0.0.1:3498/?theme=dark',
      replace(u) {
        replacedUrls.push(u);
      },
    },
    1700000020000,
  );
  assert.equal(didReload, true);
  assert.equal(err403.tokenReloadTriggered, true);
  assert.equal(replacedUrls.length, 1);
  assert.equal(new URL(replacedUrls[0]).searchParams.get('_r'), '1700000020000');

  // 在全新沙盒中模拟 10 秒冷却期内再次遇到 403 -> 不再触发 replace，标记 exhausted
  const appSandbox2 = { ...appSandbox, globalThis: null };
  appSandbox2.globalThis = appSandbox2;
  vm.runInNewContext(fs.readFileSync(path.join(pageDir, 'app.js'), 'utf8'), appSandbox2, {
    filename: 'app.js',
  });
  const appHelpers2 = appSandbox2.__agyScoutMagpiePage;
  const replacedUrls2 = [];
  const err403Second = Object.assign(new Error('无效或缺失本地访问令牌'), { status: 403, code: 'invalid_token' });
  const didReload2 = appHelpers2.maybeAutoReloadOnInvalidToken(
    err403Second,
    {
      href: replacedUrls[0],
      replace(u) {
        replacedUrls2.push(u);
      },
    },
    1700000023000,
  );
  assert.equal(didReload2, false);
  assert.equal(err403Second.tokenReloadExhausted, true);
  assert.equal(replacedUrls2.length, 0);
});

test('POST /api/open-dashboard 校验令牌、仅打开已配置合法 HTTP(S) 地址并拒绝非法协议', async () => {
  // 1. 纯函数校验与各平台命令构造（严禁 shell / cmd /c）
  assert.deepEqual(validateExternalHttpUrl('https://quota.example.com'), {
    ok: true,
    url: 'https://quota.example.com/',
  });
  assert.deepEqual(validateExternalHttpUrl('http://127.0.0.1:8096/team'), {
    ok: true,
    url: 'http://127.0.0.1:8096/team',
  });
  assert.equal(validateExternalHttpUrl('').ok, false);
  assert.equal(validateExternalHttpUrl('javascript:alert(1)').ok, false);
  assert.equal(validateExternalHttpUrl('file:///etc/passwd').ok, false);
  assert.equal(validateExternalHttpUrl('https://quota.example.com\ncalc.exe').ok, false);
  assert.equal(validateExternalHttpUrl('https://quota.example.com --evil').ok, false);

  assert.deepEqual(buildOpenBrowserCommand('https://quota.example.com', 'win32'), {
    command: 'rundll32.exe',
    args: ['url.dll,FileProtocolHandler', 'https://quota.example.com/'],
  });
  assert.deepEqual(buildOpenBrowserCommand('https://quota.example.com', 'darwin'), {
    command: 'open',
    args: ['https://quota.example.com/'],
  });
  assert.deepEqual(buildOpenBrowserCommand('https://quota.example.com', 'linux'), {
    command: 'xdg-open',
    args: ['https://quota.example.com/'],
  });

  // 2. HTTP 端到端接口测试（注入模拟 opener，不弹窗）
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-open-dash-test-'));
  const openedUrls = [];
  try {
    const inst = await plugin.server(
      { directory: tmpDir },
      {
        port: 0,
        disableBackground: true,
        defaultRoots: [],
        openExternalUrl: async (url) => {
          openedUrls.push(url);
        },
      },
    );
    try {
      const { token } = await fetchDashboardToken(inst.url);

      // 2.1 无令牌 / 错令牌拒 403 且带 code: 'invalid_token'
      const noTok = await fetch(`${inst.url}/api/open-dashboard`, { method: 'POST', body: '{}' });
      assert.equal(noTok.status, 403);
      assert.equal((await noTok.json()).code, 'invalid_token');

      const badTok = await fetch(`${inst.url}/api/open-dashboard`, {
        method: 'POST',
        headers: { 'x-agy-scout-token': 'bad-token' },
        body: '{}',
      });
      assert.equal(badTok.status, 403);
      assert.equal((await badTok.json()).code, 'invalid_token');
      assert.equal(openedUrls.length, 0);

      // 2.2 未配置 serverUrl 返回 400 友好提示
      const uncfg = await fetch(`${inst.url}/api/open-dashboard`, {
        method: 'POST',
        headers: { 'x-agy-scout-token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://evil.example.com' }),
      });
      assert.equal(uncfg.status, 400);
      const uncfgBody = await uncfg.json();
      assert.match(uncfgBody.error || '', /尚未配置/);
      assert.equal(openedUrls.length, 0);

      // 2.3 配置合法 https:// 地址后调用成功，且严格忽略请求体中任何外部 URL
      inst.collector.config.serverUrl = 'https://quota.example.com';
      const okResp = await fetch(`${inst.url}/api/open-dashboard`, {
        method: 'POST',
        headers: {
          Origin: 'null',
          'x-agy-scout-token': token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ url: 'https://attacker.example.com', serverUrl: 'javascript:alert(1)' }),
      });
      assert.equal(okResp.status, 200);
      assert.equal(okResp.headers.get('access-control-allow-origin'), 'null');
      const okBody = await okResp.json();
      assert.equal(okBody.ok, true);
      assert.equal(okBody.url, 'https://quota.example.com/');
      assert.deepEqual(openedUrls, ['https://quota.example.com/']);

      // 2.4 非法协议或含换行控制字符的 serverUrl 被拒 400 且绝不触发 opener
      for (const badUrl of [
        'javascript:alert(1)',
        'file:///C:/Windows/System32/calc.exe',
        'ftp://quota.example.com',
        'https://quota.example.com\r\ncalc.exe',
        'https://quota.example.com foo',
      ]) {
        inst.collector.config.serverUrl = badUrl;
        const badResp = await fetch(`${inst.url}/api/open-dashboard`, {
          method: 'POST',
          headers: { 'x-agy-scout-token': token },
          body: '{}',
        });
        assert.equal(badResp.status, 400, `期望非法地址被拒: ${JSON.stringify(badUrl)}`);
      }
      assert.deepEqual(openedUrls, ['https://quota.example.com/']);
    } finally {
      await inst.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/sync-official 与 syncOfficialQuota 开关保存（防串号、单次查询上报与令牌鉴权）', async () => {
  const remote = await startMockRemoteServer();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sync-official-test-'));
  const sampleUsage = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', remaining_fraction: 0.69, reset_time: '2026-12-30T10:00:00Z' },
              { id: 'gemini-5h', remaining_fraction: 0.85, reset_time: '2026-12-24T15:00:00Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', remaining_fraction: 0.48 },
            ],
          },
        ],
      },
    },
  });

  try {
    const cliRoot = path.join(tmpDir, 'antigravity-cli');
    const cliBrain = path.join(cliRoot, 'brain');
    const cliLogDir = path.join(cliRoot, 'log');
    fs.mkdirSync(cliBrain, { recursive: true });
    fs.mkdirSync(cliLogDir, { recursive: true });
    const cliLogPath = path.join(cliLogDir, 'cli-20261224_080000.log');
    fs.writeFileSync(
      cliLogPath,
      'I1224 08:00:00.000000 100 auth.go:1] applyAuthResult: email=alice@gmail.com\n',
      'utf8',
    );

    let runnerCalls = 0;
    const inst = await plugin.server(
      { directory: path.join(tmpDir, 'data') },
      {
        port: 0,
        disableBackground: true,
        defaultRoots: [{ kind: 'agy_cli', label: 'AGY CLI', path: cliBrain }],
        appStoragePath: path.join(tmpDir, 'missing-app-storage.json'),
        useUTCLogs: true,
        officialQuotaRunner: async () => {
          runnerCalls += 1;
          return sampleUsage;
        },
      },
    );

    try {
      const { token, html } = await fetchDashboardToken(inst.url);
      assert.ok(html.includes('id="input-sync-official-quota"'), 'dashboard.html 应包含官方余量开关');
      assert.ok(html.includes('自动低频上传官方余量'), 'dashboard.html 应使用「自动低频上传官方余量」开关文案');
      assert.ok(html.includes('id="btn-sync-official-config"'), 'dashboard.html 应包含配置区手动上传按钮');
      assert.ok(html.includes('立即上传官方余量'), 'dashboard.html 配置区应使用「立即上传官方余量」文案');
      assert.ok(html.includes('id="btn-sync-official-board"'), 'dashboard.html 应包含看板区手动上传按钮');
      assert.ok(html.includes('>上传官方余量</button>'), 'dashboard.html 看板区应使用「上传官方余量」文案');

      // 1. 无 token 拒 403
      const noTok = await fetch(`${inst.url}/api/sync-official`, { method: 'POST', body: '{}' });
      assert.equal(noTok.status, 403);
      assert.equal((await noTok.json()).code, 'invalid_token');

      // 2. 未配置拒 400
      const uncfg = await fetch(`${inst.url}/api/sync-official`, {
        method: 'POST',
        headers: { 'x-agy-scout-token': token },
        body: '{}',
      });
      assert.equal(uncfg.status, 400);
      assert.equal(runnerCalls, 0);

      // 3. 保存配置并默认关闭 syncOfficialQuota，确认 GET /api/status 回传 false 且不自动调 CLI
      const saveOff = await fetch(`${inst.url}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-agy-scout-token': token },
        body: JSON.stringify({
          serverUrl: remote.url,
          carpoolCode: 'AGYS-TEST-2026',
          email: 'alice@gmail.com',
          syncOfficialQuota: false,
        }),
      }).then((r) => r.json());
      assert.equal(saveOff.ok, true);
      assert.equal(saveOff.status.config.syncOfficialQuota, false);
      assert.equal(runnerCalls, 0);

      // 4. 手动点击 POST /api/sync-official -> 即使开关关闭也允许用户显式单次查询上报并返回中文摘要
      const manualRes = await fetch(`${inst.url}/api/sync-official`, {
        method: 'POST',
        headers: { Origin: 'null', 'x-agy-scout-token': token },
        body: '{}',
      });
      assert.equal(manualRes.status, 200);
      const manualBody = await manualRes.json();
      assert.equal(manualBody.ok, true);
      assert.equal(runnerCalls, 1);
      assert.match(manualBody.message, /已上传官方余量：Gemini 剩 69%/);
      assert.match(manualBody.message, /Claude\/GPT 剩 48%/);
      assert.equal(manualBody.officialQuotas.length, 3);
      const latestIngest = remote.ingests[remote.ingests.length - 1].body;
      assert.equal(Array.isArray(latestIngest.official_quotas), true);
      assert.equal(latestIngest.official_quotas.length, 3);

      // 5. 保存开启 syncOfficialQuota: true，持久化生效
      const saveOn = await fetch(`${inst.url}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-agy-scout-token': token },
        body: JSON.stringify({
          serverUrl: remote.url,
          carpoolCode: '',
          email: 'alice@gmail.com',
          syncOfficialQuota: true,
        }),
      }).then((r) => r.json());
      assert.equal(saveOn.ok, true);
      assert.equal(saveOn.status.config.syncOfficialQuota, true);

      // 6. 本机 CLI 切换为他人邮箱 -> 防串号拒绝 400 且绝不拉起 runner
      const prevCalls = runnerCalls;
      fs.writeFileSync(
        cliLogPath,
        'I1224 09:00:00.000000 100 auth.go:1] applyAuthResult: email=other@gmail.com\n',
        'utf8',
      );
      const mismatchRes = await fetch(`${inst.url}/api/sync-official`, {
        method: 'POST',
        headers: { 'x-agy-scout-token': token },
        body: '{}',
      });
      assert.equal(mismatchRes.status, 400);
      assert.match((await mismatchRes.json()).error || '', /防串号/);
      assert.equal(runnerCalls, prevCalls);
    } finally {
      await inst.stop();
    }
  } finally {
    await remote.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Magpie 成员卡片双比例口径：已校准优先显示实测均摊与参考对照，未校准回退参考均摊并按 75/95 分级', () => {
  const appSource = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../page/app.js'),
    'utf8',
  );
  const sandbox = {
    URL,
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Buffer,
    TextDecoder,
    globalThis: {},
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(appSource, sandbox);
  const helpers = sandbox.__agyScoutMagpiePage;
  assert.ok(helpers && typeof helpers.resolveMemberQuota === 'function');
  assert.ok(typeof helpers.renderMemberCard === 'function');

  // 1. 已校准：实测均摊 $381.63，参考 $612.50，已用 44.32% (<75% -> ok)
  const calMember = {
    id: 1,
    name: 'Alice',
    email: 'alice@gmail.com',
    is_self: true,
    role: 'member',
    device_count: 1,
    share_pct: 25,
    cost_usd: 169.13,
    quota_cap_usd: 612.5,
    quota_usage_pct: 27.61,
    effective_cap_usd: 381.63,
    effective_cap_source: 'calibrated',
    effective_used_pct: 44.32,
    reference_cap_usd: 612.5,
    team_share_pct: 34.8,
    quota_status: 'ok',
    input_tokens: 100000,
    cache_read_tokens: 300000,
    output_tokens: 50000,
    cache_hit_rate: 75,
    event_count: 42,
    heartbeat_status: 'online',
    account_match_status: 'matched',
    models: [],
  };
  const qCal = helpers.resolveMemberQuota(calMember);
  assert.equal(qCal.isCalibrated, true);
  assert.equal(qCal.effectiveCapUsd, 381.63);
  assert.equal(qCal.referenceCapUsd, 612.5);
  assert.equal(qCal.effectiveUsedPct, 44.32);
  assert.equal(qCal.status, 'ok');

  // 统一详细态：个人实测对齐行 + 实测均摊主显 + 参考对照 + 占全队基准竖线
  const htmlCal = helpers.renderMemberCard(calMember, 'used');
  assert.ok(htmlCal.includes('mc-detail') && htmlCal.includes('mc-hrow'), '应统一渲染详细对齐三列行');
  assert.ok(!htmlCal.includes('mc-compact'), '不应再渲染精简卡片');
  assert.ok(htmlCal.includes('个人实测'), '已用模式应标明个人实测行');
  assert.ok(htmlCal.includes('44.3%'), '已用模式应显示 effective_used_pct');
  assert.ok(htmlCal.includes('34.8%'), '应显示占全队比例');
  assert.ok(htmlCal.includes('mc-tone-gemini'), '<75% 已校准应使用 Gemini 正常色调');
  assert.ok(htmlCal.includes('benchmark-line'), '占全队行应带均摊基准竖线');
  assert.ok(!htmlCal.includes('data-card-toggle'), '不应带单卡展开交互');
  assert.ok(htmlCal.includes('member-cost-row'), '应使用紧凑两行右侧金额布局');
  assert.ok(!htmlCal.includes('member-cap-ref'), '不应再渲染第 3 行参考金额');
  assert.ok(htmlCal.includes('实测均摊 ≈ $381.63'), '应主显实测均摊金额');
  assert.ok(htmlCal.includes('参考 $612.50'), '应附注静态参考金额');

  // 1.5 默认「剩余」模式：个人额度满条往下掉（55.7%），占全队比例（34.8%）不受切换影响
  const htmlCalRem = helpers.renderMemberCard(calMember);
  assert.ok(htmlCalRem.includes('个人实测'), '默认剩余模式应标明个人实测');
  assert.ok(htmlCalRem.includes('55.7%'), '剩余模式应显示 100 - 44.32 = 55.7%');
  assert.ok(htmlCalRem.includes('34.8%'), '占全队消耗比例不受剩余/已用切换影响');

  // 2. 警戒区间 (75~95% -> warn)、超额区间 (>=95% -> over) 及 >=100% 超额标注
  const htmlWarn = helpers.renderMemberCard({ ...calMember, effective_used_pct: 82.0, quota_status: 'warn' }, 'used');
  assert.ok(htmlWarn.includes('mc-tone-warn'), '75~95% 应使用橙色告警色调');
  const htmlOver = helpers.renderMemberCard({ ...calMember, effective_used_pct: 96.5, quota_status: 'over' }, 'used');
  assert.ok(htmlOver.includes('mc-tone-over'), '>=95% 应使用红色危险色调');
  const htmlExceededRem = helpers.renderMemberCard({ ...calMember, cost_usd: 450, effective_used_pct: 117.9, quota_status: 'over' }, 'remaining');
  assert.ok(htmlExceededRem.includes('超 $'), '超额时剩余模式应明确标注超额金额');
  assert.ok(htmlExceededRem.includes('width:0%') || htmlExceededRem.includes('width: 0%'), '超额时剩余模式进度条宽度应归零');

  // 3. 未校准：回退静态参考 $612.50
  const htmlRef = helpers.renderMemberCard({
    ...calMember,
    effective_cap_usd: 612.5,
    effective_cap_source: 'reference',
    effective_used_pct: 27.61,
  }, 'used');
  assert.ok(htmlRef.includes('参考均摊 $612.50'));
  assert.ok(htmlRef.includes('个人参考'));

  // 3.5 共享池展示模式（剩余/已用）计算与持久化（含受限沙盒 SecurityError 回退）
  const memMap = new Map();
  const fakeStorage = {
    getItem: (k) => (memMap.has(k) ? memMap.get(k) : null),
    setItem: (k, v) => { memMap.set(k, String(v)); },
  };
  assert.equal(helpers.loadDisplayMode(fakeStorage), 'remaining');
  assert.equal(helpers.saveDisplayMode('used', fakeStorage), 'used');
  assert.equal(helpers.loadDisplayMode(fakeStorage), 'used');
  const throwingStorage = {
    getItem: () => { throw new Error('SecurityError'); },
    setItem: () => { throw new Error('SecurityError'); },
  };
  assert.equal(helpers.loadDisplayMode(throwingStorage), 'remaining');
  assert.equal(helpers.saveDisplayMode('used', throwingStorage), 'used');

  const poolSample = {
    cost_usd: 442.37,
    cap_usd: 2400,
    usage_pct_of_cap: 18.43,
    official_available: true,
    official_remaining_pct: 79.6,
    official_used_pct: 20.4,
  };
  const pmRem = helpers.resolvePoolDisplayMetrics(poolSample, 'remaining', 'fill-gemini');
  assert.equal(pmRem.barWidthPct, 79.6);
  assert.equal(pmRem.fillCls, 'fill-gemini');
  assert.ok(pmRem.valueText.startsWith('剩余 79.6%'));

  const pmUsed = helpers.resolvePoolDisplayMetrics(poolSample, 'used', 'fill-gemini');
  assert.equal(pmUsed.barWidthPct, 20.4);
  assert.equal(pmUsed.fillCls, 'fill-gemini');
  assert.ok(pmUsed.valueText.startsWith('已用 20.4%'));

  const pmLowRem = helpers.resolvePoolDisplayMetrics({ ...poolSample, official_remaining_pct: 12.0, official_used_pct: 88.0 }, 'remaining', 'fill-gemini');
  assert.equal(pmLowRem.fillCls, 'fill-warn');
  const pmCritRem = helpers.resolvePoolDisplayMetrics({ ...poolSample, official_remaining_pct: 3.5, official_used_pct: 96.5 }, 'remaining', 'fill-gemini');
  assert.equal(pmCritRem.fillCls, 'fill-danger');

  // 验证 Magpie CSS 允许 .pool-meta-sub 柔和换行且不再使用截断省略号
  const stylePath = new URL('../page/style.css', import.meta.url);
  const styleCss = fs.readFileSync(stylePath, 'utf8');
  const poolMetaRule = styleCss.match(/\.pool-meta-sub\s*\{[^}]+\}/);
  assert.ok(poolMetaRule, 'style.css 必须包含 .pool-meta-sub 规则');
  assert.ok(!poolMetaRule[0].includes('text-overflow: ellipsis'), '.pool-meta-sub 不得使用省略号截断重置时间');
  assert.ok(poolMetaRule[0].includes('white-space: normal'), '.pool-meta-sub 应允许柔和换行完整显示重置时间');

  // 4. 池子元信息格式化：手动起算时间 + <5% 低样本防抖
  assert.ok(typeof helpers.formatPoolMetaSummary === 'function');
  const lowSampleMeta = helpers.formatPoolMetaSummary({
    cost_usd: 18.5,
    cap_usd: 2400,
    official_available: true,
    official_remaining_pct: 98.4,
    official_used_pct: 1.6,
    official_reset_at: '2026-12-30T10:51:49Z',
    quota_source: 'official_agy_usage',
    cycle_start_override: '2026-12-25T00:00:00Z',
    effective_cycle_start: '2026-12-25T00:00:00Z',
    cycle_start_is_override: true,
    implied_pool_low_sample: true,
  });
  assert.ok(lowSampleMeta.includes('待用量推算'));
  assert.ok(lowSampleMeta.includes('起算'));
  assert.ok(!lowSampleMeta.includes('已用不足 5%'));
  assert.ok(!lowSampleMeta.includes('待≥5%'));

  const earlyEstMeta = helpers.formatPoolMetaSummary({
    cost_usd: 32,
    cap_usd: 2400,
    cap_source: 'estimated',
    cap_confidence: 'early',
    calibrated_sample_pct: 3.2,
    effective_cap_usd: 1000,
    implied_pool_usd: 1000,
    official_available: true,
    official_remaining_pct: 96.8,
    official_used_pct: 3.2,
    quota_source: 'official_agy_usage',
  });
  assert.ok(earlyEstMeta.includes('推算 ≈ $1000.00（样本 3.2%）'), `got: ${earlyEstMeta}`);

  const histEstMeta = helpers.formatPoolMetaSummary({
    cost_usd: 5,
    cap_usd: 2400,
    cap_source: 'estimated',
    cap_confidence: 'historical',
    effective_cap_usd: 2000,
    implied_pool_usd: 2000,
    official_available: true,
    official_remaining_pct: 99.7,
    official_used_pct: 0.3,
    quota_source: 'official_agy_usage',
  });
  assert.ok(histEstMeta.includes('沿用上周期 ≈ $2000.00'), `got: ${histEstMeta}`);

  const calPoolMeta = helpers.formatPoolMetaSummary({
    cost_usd: 20,
    cap_usd: 50,
    cap_source: 'calibrated',
    official_available: true,
    official_remaining_pct: 66.7,
    official_used_pct: 33.3,
    implied_pool_usd: 60.06,
    quota_source: 'official_agy_usage',
    cycle_start_is_override: false,
    implied_pool_low_sample: false,
  });
  assert.ok(calPoolMeta.includes('实测 ≈ $60.06'));
  assert.ok(!calPoolMeta.includes('起算'));
});

test('normalizeDashboardDTO 正确处理真实服务端 DTO（4 窗口 × 3 池过滤、today 独立语义、team_share_pct 与 rule_statuses）', async () => {
  const { normalizeDashboardDTO } = await import('../src/collector.mjs');
  const appSource = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../page/app.js'),
    'utf8',
  );
  const sandbox = {
    URL,
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Buffer,
    TextDecoder,
    globalThis: {},
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(appSource, sandbox);
  const helpers = sandbox.__agyScoutMagpiePage;
  assert.ok(helpers && typeof helpers.formatPoolMetaSummary === 'function');
  const fixture = {
    window: '7d',
    pool_filter: 'gemini',
    evaluated_at: '2026-12-26T00:00:00Z',
    carpool: { id: 1, name: 'Test' },
    pools: [
      { pool: 'gemini', window_key: '7d', reference_cap_usd: 2400, effective_cap_usd: 2000, cap_source: 'calibrated', spent_usd: 100, used_pct: 5, remaining_pct: 95, has_official_snapshot: true, official_remaining_pct: 95, reset_time: '2026-12-30T12:00:00Z' },
      { pool: 'claude_gpt', window_key: '7d', reference_cap_usd: 50, effective_cap_usd: 100, cap_source: 'calibrated', spent_usd: 20, used_pct: 20, remaining_pct: 80, has_official_snapshot: true, official_remaining_pct: 80, reset_time: '2026-12-30T12:00:00Z' },
    ],
    members: [
      {
        member: { id: 1, name: 'Alice', email: 'alice@gmail.com', role: 'admin', enabled: true, device_count: 2 },
        online: true,
        is_self: true,
        gemini_spent_usd: 60,
        claude_spent_usd: 15,
        total_spent_usd: 75,
        quotas: [
          { pool: 'gemini', window_key: '5h', cap_usd: 150, spent_usd: 10, used_pct: 6.7, status: 'ok' },
          { pool: 'gemini', window_key: '7d', cap_usd: 500, spent_usd: 60, used_pct: 12, status: 'warn' },
          { pool: 'gemini', window_key: '30d', cap_usd: 2000, spent_usd: 60, used_pct: 3, status: 'ok' },
        ],
        rule_statuses: [
          { rule_id: 1, name: '自然日限', pool: 'gemini', window_type: 'calendar_day', base_usd: 500, spent_usd: 25, used_pct: 5, limit_pct: 35, status: 'ok' },
        ],
      },
      {
        member: { id: 2, name: 'Bob', email: 'bob@gmail.com', role: 'member', enabled: true, device_count: 1 },
        online: false,
        is_self: false,
        gemini_spent_usd: 40,
        claude_spent_usd: 5,
        total_spent_usd: 45,
        quotas: [
          { pool: 'gemini', window_key: '7d', cap_usd: 500, spent_usd: 40, used_pct: 8, status: 'ok' },
        ],
        rule_statuses: [],
      },
    ],
  };

  // Single-pool filter uses gemini spent (60, not total 75) & share (60%)
  const normGem = normalizeDashboardDTO(fixture, '7d', 'gemini');
  assert.equal(normGem.members[0].cost_usd, 60);
  assert.equal(Math.round(normGem.members[0].team_share_pct), 60);
  assert.equal(normGem.members[0].quota_cap_usd, 500);
  assert.equal(normGem.members[0].quota_status, 'warn');
  assert.equal(normGem.members[0].is_self, true);
  assert.equal(normGem.members[0].rule_statuses.length, 1);
  assert.equal(normGem.team.enabled_members, 2);
  assert.equal(normGem.team.pools.gemini.spent_usd, 100);

  // 12-case matrix: 4 windows x 3 pool filters + renderer field assertions
  for (const w of ['5h', '7d', '30d', 'today']) {
    for (const p of ['all', 'gemini', 'claude_gpt']) {
      const n = normalizeDashboardDTO({ ...fixture, window: w, pool_filter: p }, w, p);
      assert.equal(n.window, w);
      assert.equal(n.pool_filter, p);
      assert.ok(Array.isArray(n.members) && n.members.length === 2);
      assert.ok(Number.isFinite(n.members[0].quota_cap_usd));
      assert.ok(Number.isFinite(n.members[0].quota_usage_pct));
      const gem = n.team?.pools?.gemini;
      const cla = n.team?.pools?.claude_gpt;
      assert.equal(gem.cap_usd, 2400, `expected gemini reference cap_usd=2400 for ${w}/${p}`);
      assert.equal(gem.effective_cap_usd, 2000);
      assert.equal(gem.reference_cap_usd, 2400);
      assert.equal(gem.official_reset_at, '2026-12-30T12:00:00Z');
      assert.equal(cla.cap_usd, 50, `expected claude_gpt reference cap_usd=50 for ${w}/${p}`);
      assert.equal(cla.effective_cap_usd, 100);
      assert.equal(cla.reference_cap_usd, 50);
      assert.equal(cla.official_reset_at, '2026-12-30T12:00:00Z');
      const gemMeta = helpers.formatPoolMetaSummary(gem);
      assert.ok(gemMeta.includes('参考 $2400.00'), `expected gem ref cap in: ${gemMeta}`);
      assert.ok(gemMeta.includes('实测 ≈ $2000.00'), `expected gem eff cap in: ${gemMeta}`);
      assert.ok(gemMeta.includes('重置 '), `expected gem reset text in: ${gemMeta}`);
      const claMeta = helpers.formatPoolMetaSummary(cla);
      assert.ok(claMeta.includes('参考 $50.00'), `expected cla ref cap in: ${claMeta}`);
      assert.ok(claMeta.includes('实测 ≈ $100.00'), `expected cla eff cap in: ${claMeta}`);
      assert.ok(claMeta.includes('重置 '), `expected cla reset text in: ${claMeta}`);
      assert.ok(n.members[0].rule_statuses[0].name === '自然日限');
    }
  }

  // Today window synthesizes 1/7 daily quotas from 7d when server omits today quotas, and keeps exact-pool calendar_day rule override
  const normTodayAll = normalizeDashboardDTO({ ...fixture, window: 'today', pool_filter: 'all' }, 'today', 'all');
  assert.ok(Math.abs(normTodayAll.members[0].pool_quotas.gemini.cap_usd - 500 / 7) < 0.01);
  assert.ok(Math.abs(normTodayAll.members[0].quota_cap_usd - 500 / 7) < 0.01);
  const normTodayClaude = normalizeDashboardDTO({ ...fixture, window: 'today', pool_filter: 'claude_gpt' }, 'today', 'claude_gpt');
  assert.equal(normTodayClaude.members[0].quota_cap_usd, 0);
  const normTodayGem = normalizeDashboardDTO({ ...fixture, window: 'today', pool_filter: 'gemini' }, 'today', 'gemini');
  assert.equal(normTodayGem.members[0].quota_cap_usd, 175); // 500 * 35% exact-pool match only!

  // formatPoolMetaSummary renders today without official snapshot as a pure natural-day billing ledger
  const todayCalSummary = helpers.formatPoolMetaSummary({
    window: 'today',
    official_available: false,
    cap_source: 'calibrated',
    cost_usd: 12.5,
    reference_cap_usd: 342.86,
    effective_cap_usd: 46.67,
  });
  assert.ok(todayCalSummary.includes('今日累计'), `expected 今日累计 in: ${todayCalSummary}`);
  assert.ok(todayCalSummary.includes('自然日账单（不随周重置清零）'), `expected 自然日账单（不随周重置清零） in: ${todayCalSummary}`);
  const todayRefSummary = helpers.formatPoolMetaSummary({
    window: 'today',
    official_available: false,
    cap_source: 'reference',
    cost_usd: 1.2,
    reference_cap_usd: 7.14,
    effective_cap_usd: 7.14,
  });
  assert.ok(todayRefSummary.includes('今日累计'), `expected 今日累计 in: ${todayRefSummary}`);
  assert.ok(todayRefSummary.includes('自然日账单（不随周重置清零）'), `expected 自然日账单（不随周重置清零） in: ${todayRefSummary}`);

  // CSS truncation rules exist inside the specific .badge-plan rule block
  const magpieCss = fs.readFileSync(new URL('../page/style.css', import.meta.url), 'utf8');
  const badgePlanMatch = magpieCss.match(/\.badge-plan\s*\{([^}]*)\}/);
  assert.ok(badgePlanMatch, 'expected .badge-plan rule block in style.css');
  const badgePlanBlock = badgePlanMatch[1];
  for (const prop of ['max-width', 'min-width', 'overflow: hidden', 'text-overflow: ellipsis', 'white-space: nowrap']) {
    assert.ok(badgePlanBlock.includes(prop), `expected ${prop} inside .badge-plan block: ${badgePlanBlock}`);
  }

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
      critical_rules: 0,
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
          filtered_count: 3,
        },
        online: true,
        heartbeat_status: 'online',
        share_benchmark_pct: 25,
        team_share_pct: 60,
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
          claude_gpt: { input_tokens: 600, cache_read_tokens: 1400, output_tokens: 300, cache_hit_rate: 70, event_count: 8 },
        },
        top_models: [
          { model: 'gemini-4-neon-high', pool: 'gemini', spent_usd: 60, share_pct: 60, event_count: 6 },
          { model: 'claude-opus-5-5', pool: 'claude_gpt', spent_usd: 40, share_pct: 40, event_count: 8 },
        ],
        quotas: [],
        rule_statuses: [],
      },
    ],
  };
  const normTele = normalizeDashboardDTO(teleFixture, '7d', 'all');
  assert.equal(normTele.members[0].heartbeat_status, 'online');
  assert.equal(normTele.members[0].event_count, 14);
  assert.equal(normTele.members[0].input_tokens, 1000);
  assert.equal(normTele.members[0].cache_read_tokens, 3000);
  assert.equal(normTele.members[0].output_tokens, 500);
  assert.equal(normTele.members[0].cache_hit_rate, 75);
  assert.equal(normTele.members[0].share_pct, 25);
  assert.equal(normTele.members[0].team_share_pct, 60);
  assert.equal(normTele.members[0].account_match_status, 'matched');
  assert.equal(normTele.members[0].agent_os, 'darwin/arm64');
  assert.equal(normTele.members[0].filtered_count, 3);
  assert.equal(normTele.members[0].models.length, 2);
  assert.equal(normTele.members[0].models[0].cost_usd, 60);
  assert.equal(normTele.members[0].models[0].pool, 'gemini');
  assert.equal(normTele.team.event_count, 14);
  assert.equal(normTele.team.online_members, 1);
  assert.equal(normTele.team.total_devices, 5);
});

test('双池独立展示与校准状态透传（7d + all + remaining 实测场景：70.0% vs 100.0%，杜绝 74.0% / $377 混算）', async () => {
  const { normalizeDashboardDTO } = await import('../src/collector.mjs');
  const appSource = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../page/app.js'),
    'utf8',
  );
  const sandbox = {
    URL,
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Buffer,
    TextDecoder,
    globalThis: {},
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(appSource, sandbox);
  const helpers = sandbox.__agyScoutMagpiePage;
  assert.ok(helpers && typeof helpers.renderMemberCard === 'function');

  const liveFixture = {
    window: '7d',
    pool_filter: 'all',
    window_start: '2026-12-19T00:00:00Z',
    window_end: '2026-12-26T00:00:00Z',
    timezone: 'Asia/Shanghai (UTC+8)',
    carpool: { id: 1, name: '家庭组' },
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
        reset_time: '2026-12-30T12:00:00Z',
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
        reset_time: '',
      },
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
          { pool: 'claude_gpt', window_key: '7d', quota_pct: 100, cap_usd: 50, spent_usd: 0.0, used_pct: 0.0, status: 'ok' },
        ],
        rule_statuses: [],
      },
    ],
  };

  // 1. pool_filter='all'
  const normAll = normalizeDashboardDTO(liveFixture, '7d', 'all');
  assert.equal(normAll.team.effective_cap_source, 'mixed');
  assert.equal(normAll.team.effective_cap_confidence, 'mixed');
  const mAll = normAll.members[0];
  assert.equal(mAll.effective_cap_source, 'mixed');
  assert.equal(mAll.effective_cap_confidence, 'mixed');
  assert.equal(mAll.pool_quotas.gemini.cap_source, 'calibrated');
  assert.ok(Math.abs(mAll.pool_quotas.gemini.remaining_pct - 70.0) < 0.05);
  assert.equal(mAll.pool_quotas.gemini.reference_cap_usd, 2400);
  assert.equal(mAll.pool_quotas.claude_gpt.cap_source, 'reference');
  assert.equal(mAll.pool_quotas.claude_gpt.remaining_pct, 100.0);
  assert.equal(mAll.pool_quotas.claude_gpt.cap_usd, 50);

  // 2. pool_filter='gemini'
  const normGem = normalizeDashboardDTO({ ...liveFixture, pool_filter: 'gemini' }, '7d', 'gemini');
  assert.equal(normGem.team.effective_cap_source, 'calibrated');
  const mGem = normGem.members[0];
  assert.equal(mGem.effective_cap_source, 'calibrated');
  assert.equal(mGem.effective_cap_usd, 326.67);
  assert.equal(mGem.reference_cap_usd, 2400);
  assert.ok(Math.abs(mGem.effective_used_pct - 30.0) < 0.05);

  // 3. renderMemberCard 统一详细态（pool='all', window='7d', displayMode='remaining'）
  const cardHtml = helpers.renderMemberCard(mAll, 'remaining');
  assert.ok(cardHtml.includes('mc-detail') && cardHtml.includes('mc-hrow'), '应统一渲染详细对齐行');
  assert.ok(!cardHtml.includes('mc-compact') && !cardHtml.includes('mc-tile'), '不应渲染精简卡片');
  assert.ok(cardHtml.includes('G 实测') && cardHtml.includes('C 参考'), 'expected symmetric G 实测 / C 参考 rows');
  assert.ok(cardHtml.includes('70.0%') && cardHtml.includes('100.0%'), 'expected remaining pcts');
  assert.ok(cardHtml.includes(`id="member-card-1"`), 'distribution chip jump 依赖的卡片 id 必须保留');
  assert.ok(!cardHtml.includes('3P'), 'must NOT contain 3P in card HTML');
  assert.ok(!cardHtml.includes('74.0%'), 'must NOT contain mixed 74.0%');
  assert.ok(!cardHtml.includes('$377'), 'must NOT contain mixed $377');

  // 3.5 used 模式对称 spent/cap
  const detailCard = helpers.renderMemberCard(mAll, 'used', 'all', '7d');
  assert.ok(detailCard.includes('$98.00 / $326.67') && detailCard.includes('$0.00 / $50.00'), '详细态应展示对称 G/C spent/cap');
  assert.ok(detailCard.includes('占全队') && detailCard.includes('均 100%'), '详细态应展示占全队与均摊附注');
  assert.ok(detailCard.includes(`id="member-card-1"`), 'detail 态亦保留卡片 id');
  assert.ok(!detailCard.includes('74.0%') && !detailCard.includes('$377'), '详细态亦不得混算');

  // 4. cap_usd: 0 边界兜底：无 NaN/Infinity，且回退 q.used_pct
  const zeroCapFixture = {
    ...liveFixture,
    members: [
      {
        ...liveFixture.members[0],
        quotas: [
          { pool: 'gemini', window_key: '7d', quota_pct: 100, cap_usd: 0, spent_usd: 10, used_pct: 42.5, status: 'ok' },
          { pool: 'claude_gpt', window_key: '7d', quota_pct: 100, cap_usd: 0, spent_usd: 0, used_pct: 0, status: 'ok' },
        ],
      },
    ],
  };
  const normZero = normalizeDashboardDTO(zeroCapFixture, '7d', 'all');
  const gZero = normZero.members[0].pool_quotas.gemini;
  const cZero = normZero.members[0].pool_quotas.claude_gpt;
  assert.equal(Number.isFinite(gZero.used_pct), true);
  assert.equal(Number.isFinite(gZero.remaining_pct), true);
  assert.equal(Number.isFinite(gZero.remaining_usd), true);
  assert.equal(gZero.used_pct, 42.5);
  assert.equal(gZero.remaining_pct, 57.5);
  assert.equal(gZero.remaining_usd, 0);
  assert.equal(Number.isFinite(cZero.used_pct), true);
  assert.equal(cZero.used_pct, 0);
  assert.equal(cZero.remaining_pct, 100);
});

test('fmtResetCountdown 覆盖 9 种边界且 formatPoolMetaSummary 同时展示倒计时与绝对时间', async () => {
  const appSource = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../page/app.js'),
    'utf8',
  );
  const sandbox = {
    URL,
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Buffer,
    TextDecoder,
    globalThis: {},
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(appSource, sandbox);
  const helpers = sandbox.__agyScoutMagpiePage;
  assert.ok(helpers && typeof helpers.fmtResetCountdown === 'function');

  const nowMs = Date.parse('2026-12-27T12:00:00Z');
  assert.equal(helpers.fmtResetCountdown('', nowMs), '');
  assert.equal(helpers.fmtResetCountdown('not-a-date', nowMs), '');
  assert.equal(helpers.fmtResetCountdown('2026-12-27T11:59:59Z', nowMs), '即将重置');
  assert.equal(helpers.fmtResetCountdown('2026-12-27T12:00:00Z', nowMs), '即将重置');
  assert.equal(helpers.fmtResetCountdown('2026-12-27T12:00:30Z', nowMs), '不足1分钟后重置');
  assert.equal(helpers.fmtResetCountdown('2026-12-27T12:41:00Z', nowMs), '41分钟后重置');
  assert.equal(helpers.fmtResetCountdown('2026-12-27T14:00:00Z', nowMs), '2小时后重置');
  assert.equal(helpers.fmtResetCountdown('2026-12-27T13:41:00Z', nowMs), '1小时 41分钟后重置');
  assert.equal(helpers.fmtResetCountdown('2026-12-30T12:00:00Z', nowMs), '3天后重置');
  assert.equal(helpers.fmtResetCountdown('2026-12-31T03:00:00Z', nowMs), '3天 15小时后重置');

  const meta = helpers.formatPoolMetaSummary(
    {
      official_available: true,
      official_remaining_pct: 70,
      official_reset_at: '2026-12-31T03:00:00Z',
      cost_usd: 100,
      reference_cap_usd: 2400,
      effective_cap_usd: 2000,
      quota_source: 'official_agy_usage',
    },
    nowMs,
  );
  assert.ok(meta.includes('3天 15小时后重置 ('), `expected countdown + abs paren in: ${meta}`);
  assert.ok(meta.includes('重置 '), `expected 重置 keyword in: ${meta}`);
  assert.match(meta, /\(\d{2}\/\d{2} \d{2}:\d{2}\)/);
});

test('dashboard.html 包含插件版本徽章且 renderStatus 按 version 显隐并正确格式化', () => {
  const pageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../page');
  const html = fs.readFileSync(path.join(pageDir, 'dashboard.html'), 'utf8');
  assert.ok(
    html.includes('id="plugin-version-badge"'),
    'dashboard.html 必须包含 #plugin-version-badge',
  );

  const elements = new Map();
  const makeEl = (id) => {
    const classes = new Set();
    const el = {
      id,
      textContent: '',
      innerHTML: '',
      title: '',
      value: '',
      placeholder: '',
      checked: false,
      dataset: {},
      className: '',
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, force) => {
          if (force === undefined) {
            if (classes.has(c)) classes.delete(c);
            else classes.add(c);
          } else if (force) {
            classes.add(c);
          } else {
            classes.delete(c);
          }
        },
        contains: (c) => classes.has(c),
      },
      setAttribute: () => {},
      removeAttribute: () => {},
      querySelectorAll: () => [],
      addEventListener: () => {},
    };
    return el;
  };
  const doc = {
    readyState: 'loading',
    addEventListener: () => {},
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, makeEl(id));
      return elements.get(id);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    documentElement: { dataset: {}, style: { setProperty: () => {} } },
  };
  const appSource = fs.readFileSync(path.join(pageDir, 'app.js'), 'utf8');
  const sandbox = {
    document: doc,
    window: { location: { origin: 'http://127.0.0.1:3498', href: 'http://127.0.0.1:3498/' } },
    URL,
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Buffer,
    TextDecoder,
    globalThis: {},
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(appSource, sandbox);
  const helpers = sandbox.__agyScoutMagpiePage;
  assert.ok(helpers && typeof helpers.renderStatus === 'function');

  helpers.renderStatus({ version: '0.1.8', configured: false, config: {}, auth: {}, runtime: {}, accountStatus: {}, syncStats: {}, sources: [] });
  const badge = doc.getElementById('plugin-version-badge');
  assert.equal(badge.textContent, 'v0.1.8');
  assert.equal(badge.classList.contains('hidden'), false);

  helpers.renderStatus({ version: 'v0.1.9', configured: false, config: {}, auth: {}, runtime: {}, accountStatus: {}, syncStats: {}, sources: [] });
  assert.equal(badge.textContent, 'v0.1.9');
  assert.equal(badge.classList.contains('hidden'), false);

  helpers.renderStatus({ version: '', configured: false, config: {}, auth: {}, runtime: {}, accountStatus: {}, syncStats: {}, sources: [] });
  assert.equal(badge.textContent, '');
  assert.equal(badge.classList.contains('hidden'), true);
});

test('Magpie 本地 Telegram 代理路由与 /api/open-telegram-link 严格校验', async () => {
  const { createRequestHandler } = await import('../src/http-server.mjs');
  const openedUrls = [];
  const fakeCollector = {
    config: { serverUrl: 'https://scout.example.com' },
    getTelegramStatus: async () => ({
      bot_enabled: true,
      allow_code_bind: true,
      bound: false,
      tg_user_id_mask: '',
      prefs: { notify_alerts: true, notify_digest: true, notify_pool_low: true, muted_until: '' },
    }),
    createTelegramBindToken: async () => ({
      ok: true,
      bind_token: 'TGB_1234567890ABCDEF',
      deep_link: 'https://t.me/agy_scout_bot?start=bind_TGB_1234567890ABCDEF',
      manual_command: '/bind TGB_1234567890ABCDEF',
    }),
    updateTelegramPrefs: async (patch) => ({
      ok: true,
      bound: true,
      tg_user_id_mask: '12***89',
      prefs: { notify_alerts: Boolean(patch.notify_alerts), notify_digest: true, notify_pool_low: true, muted_until: '' },
    }),
    unbindTelegram: async () => ({ ok: true, bound: false }),
  };
  const authToken = 'test-tg-local-token';
  const server = http.createServer(
    createRequestHandler(fakeCollector, {
      authToken,
      getPort: () => server.address().port,
      openExternalUrl: async (url) => { openedUrls.push(url); },
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const hdr = { 'x-agy-scout-token': authToken, 'Content-Type': 'application/json' };
    const r1 = await fetch(`${baseUrl}/api/telegram/status`, { headers: hdr });
    assert.equal(r1.status, 200);
    assert.equal((await r1.json()).bot_enabled, true);

    const r2 = await fetch(`${baseUrl}/api/telegram/bind-token`, { method: 'POST', headers: hdr, body: '{}' });
    assert.equal(r2.status, 200);
    assert.equal((await r2.json()).bind_token, 'TGB_1234567890ABCDEF');

    const r3 = await fetch(`${baseUrl}/api/telegram/prefs`, { method: 'PUT', headers: hdr, body: JSON.stringify({ notify_alerts: false }) });
    assert.equal(r3.status, 200);
    assert.equal((await r3.json()).prefs.notify_alerts, false);

    const r4 = await fetch(`${baseUrl}/api/telegram/bind`, { method: 'DELETE', headers: hdr });
    assert.equal(r4.status, 200);
    assert.equal((await r4.json()).bound, false);

    const rBad = await fetch(`${baseUrl}/api/open-telegram-link`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ url: 'https://evil.example/?start=bind_TGB_1234567890ABCDEF' }),
    });
    assert.equal(rBad.status, 400);

    const rGood = await fetch(`${baseUrl}/api/open-telegram-link`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ url: 'https://t.me/agy_scout_bot?start=bind_TGB_1234567890ABCDEF' }),
    });
    assert.equal(rGood.status, 200);
    assert.deepEqual(openedUrls, ['https://t.me/agy_scout_bot?start=bind_TGB_1234567890ABCDEF']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Magpie 断连竞态：信号合成、延迟返回的 bind-token/status/prefs 被取消且重连后按钮可恢复', async () => {
  const pageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../page');
  const appSource = fs.readFileSync(path.join(pageDir, 'app.js'), 'utf8');

  const makeEl = (id) => {
    const cls = new Set();
    const listeners = new Map();
    return {
      id,
      disabled: false,
      checked: true,
      textContent: '',
      className: '',
      classList: {
        add: (c) => cls.add(c),
        remove: (c) => cls.delete(c),
        contains: (c) => cls.has(c),
        toggle: (c, f) => (f === undefined ? (cls.has(c) ? cls.delete(c) : cls.add(c)) : f ? cls.add(c) : cls.delete(c)),
      },
      addEventListener: (ev, fn) => listeners.set(ev, fn),
      trigger: async (ev) => {
        const fn = listeners.get(ev);
        if (fn) await fn({});
      },
      getAttribute: () => (id === 'meta' ? 'tok' : ''),
    };
  };

  const els = new Map([
    ['btn-tg-bind', makeEl('btn-tg-bind')],
    ['btn-tg-refresh', makeEl('btn-tg-refresh')],
    ['btn-tg-unbind', makeEl('btn-tg-unbind')],
    ['btn-tg-copy-cmd', makeEl('btn-tg-copy-cmd')],
    ['btn-tg-open-link', makeEl('btn-tg-open-link')],
    ['tg-pref-alerts', makeEl('tg-pref-alerts')],
    ['tg-pref-digest', makeEl('tg-pref-digest')],
    ['tg-pref-pool-low', makeEl('tg-pref-pool-low')],
    ['tg-bind-result', makeEl('tg-bind-result')],
    ['tg-manual-cmd', makeEl('tg-manual-cmd')],
    ['tg-deep-link-row', makeEl('tg-deep-link-row')],
    ['tg-deep-link-text', makeEl('tg-deep-link-text')],
    ['tg-status-pill', makeEl('tg-status-pill')],
  ]);
  els.get('tg-bind-result').classList.add('hidden');
  els.get('tg-deep-link-row').classList.add('hidden');

  const doc = {
    readyState: 'loading',
    addEventListener: () => {},
    getElementById: (id) => els.get(id) || null,
    querySelector: (sel) => (sel.includes('agy-scout-token') ? { getAttribute: () => 'tok' } : null),
    querySelectorAll: () => [],
    documentElement: { dataset: {}, style: { setProperty: () => {} } },
  };

  const capturedSignals = [];
  const resolvers = [];
  const fakeFetch = (url, init) => {
    capturedSignals.push({ url, signal: init.signal });
    return new Promise((resolve, reject) => {
      resolvers.push({ url, resolve, reject });
      if (init.signal) {
        if (init.signal.aborted) {
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        } else {
          init.signal.addEventListener('abort', () => {
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          }, { once: true });
        }
      }
    });
  };

  const sandbox = {
    document: doc,
    window: { location: { origin: 'http://127.0.0.1:3498', href: 'http://127.0.0.1:3498/' } },
    URL,
    URLSearchParams,
    AbortController,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Buffer,
    TextDecoder,
    fetch: fakeFetch,
    globalThis: {},
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(appSource, sandbox);
  const helpers = sandbox.__agyScoutMagpiePage;

  // 1. Verify fetchJsonWithTimeout composes external signal and preserves AbortError
  const extCtrl = new AbortController();
  const heldP = helpers.fetchJsonWithTimeout('http://127.0.0.1:3498/api/telegram/status', { signal: extCtrl.signal }, 5000, fakeFetch);
  extCtrl.abort();
  await assert.rejects(() => heldP, (err) => err && err.name === 'AbortError');
  assert.equal(capturedSignals[capturedSignals.length - 1].signal.aborted, true);

  // 2. Wire Telegram UI events, start bind-token, cancel via disconnect, verify abort + empty box + button re-enabled
  helpers.bindTelegramEvents();
  const bindBtn = els.get('btn-tg-bind');
  const bindPromise = bindBtn.trigger('click');
  assert.equal(bindBtn.disabled, true);
  const bindSig = capturedSignals[capturedSignals.length - 1].signal;
  assert.equal(bindSig.aborted, false);

  helpers.cancelPendingTelegramOps();
  helpers.clearTelegramBindBox();
  assert.equal(bindSig.aborted, true, '断连后进行中的 bind-token 请求 signal 必须已 aborted');
  assert.equal(bindBtn.disabled, false, '断连取消后 #btn-tg-bind 必须立即可用');

  // Resolve delayed bind-token AFTER disconnect -> must NOT repopulate bind box
  resolvers[resolvers.length - 1].resolve({
    ok: true,
    json: async () => ({
      bind_token: 'TGB_STALE_TOKEN',
      manual_command: '/bind TGB_STALE_TOKEN',
      deep_link: 'https://t.me/agy_bot?start=bind_TGB_STALE_TOKEN',
    }),
  });
  await bindPromise;
  assert.equal(els.get('tg-bind-result').classList.contains('hidden'), true);
  assert.equal(els.get('tg-manual-cmd').textContent, '');
  assert.equal(bindBtn.disabled, false);

  // 3. Cancel in-flight status & prefs requests via disconnect; verify immediate abort and no DOM mutation
  const statusPromise = helpers.refreshTelegramStatus();
  const statusSig = capturedSignals[capturedSignals.length - 1].signal;
  assert.equal(statusSig.aborted, false);
  helpers.cancelPendingTelegramOps();
  assert.equal(statusSig.aborted, true, '断连后进行中的 status 请求 signal 必须已 aborted');
  resolvers[resolvers.length - 1].resolve({
    ok: true,
    json: async () => ({
      bot_enabled: true,
      bound: true,
      tg_user_id_mask: '99***00',
      prefs: { notify_alerts: false, notify_digest: false, notify_pool_low: false },
    }),
  });
  await statusPromise;
  assert.notEqual(els.get('tg-status-pill').textContent, '已绑定 · 99***00');

  const alertsEl = els.get('tg-pref-alerts');
  alertsEl.checked = false;
  const prefsPromise = alertsEl.trigger('change');
  const prefsSig = capturedSignals[capturedSignals.length - 1].signal;
  assert.equal(prefsSig.aborted, false);
  helpers.cancelPendingTelegramOps();
  assert.equal(prefsSig.aborted, true, '断连后进行中的 prefs 请求 signal 必须已 aborted');
  resolvers[resolvers.length - 1].resolve({
    ok: true,
    json: async () => ({
      bot_enabled: true,
      bound: true,
      tg_user_id_mask: '88***77',
      prefs: { notify_alerts: true, notify_digest: true, notify_pool_low: true },
    }),
  });
  await prefsPromise;
  assert.notEqual(els.get('tg-status-pill').textContent, '已绑定 · 88***77');

  // 4. Body-read abort during resp.json() rejects with AbortError (never silently resolves {})
  const bodyAbortCtrl = new AbortController();
  const bodyAbortFetch = (_url, init) => Promise.resolve({
    ok: true,
    json: () => new Promise((_res, rej) => {
      init.signal.addEventListener('abort', () => {
        const e = new Error('body aborted');
        e.name = 'AbortError';
        rej(e);
      }, { once: true });
    }),
  });
  const bodyAbortP = helpers.fetchJsonWithTimeout('http://127.0.0.1:3498/api/telegram/status', { signal: bodyAbortCtrl.signal }, 5000, bodyAbortFetch);
  await new Promise((r) => setTimeout(r, 5));
  bodyAbortCtrl.abort();
  await assert.rejects(() => bodyAbortP, (err) => err && err.name === 'AbortError');

  // 5. Body-read timeout during resp.json() rejects with timeout error (isNetworkError === true)
  const bodyTimeoutFetch = (_url, init) => Promise.resolve({
    ok: true,
    json: () => new Promise((_res, rej) => {
      init.signal.addEventListener('abort', () => {
        const e = new Error('body timeout');
        e.name = 'AbortError';
        rej(e);
      }, { once: true });
    }),
  });
  await assert.rejects(
    () => helpers.fetchJsonWithTimeout('http://127.0.0.1:3498/api/telegram/status', {}, 20, bodyTimeoutFetch),
    (err) => err && err.isNetworkError === true && String(err.message).includes('超时'),
  );

  // 6. Reconnect after canceled bind: issuing bind-token again succeeds cleanly
  const bindPromise2 = bindBtn.trigger('click');
  assert.equal(bindBtn.disabled, true);
  resolvers[resolvers.length - 1].resolve({
    ok: true,
    json: async () => ({
      bind_token: 'TGB_FRESH_TOKEN',
      manual_command: '/bind TGB_FRESH_TOKEN',
      deep_link: 'https://t.me/agy_bot?start=bind_TGB_FRESH_TOKEN',
    }),
  });
  await bindPromise2;
  assert.equal(els.get('tg-bind-result').classList.contains('hidden'), false);
  assert.equal(els.get('tg-manual-cmd').textContent, '/bind TGB_FRESH_TOKEN');
  assert.equal(bindBtn.disabled, false);

  // 7. Mutation-hardening sub-case: mock fetch that IGNORES AbortSignal (does NOT reject on abort),
  //    then resolves all 3 held promises LATE with HTTP 200 JSON after disconnect.
  const lateResolvers = [];
  const lateSignals = [];
  sandbox.fetch = (url, init) => {
    lateSignals.push({ url, signal: init.signal });
    return new Promise((resolve) => {
      lateResolvers.push({ url, resolve });
    });
  };
  helpers.clearTelegramBindBox();
  helpers.renderTelegramStatus({
    bot_enabled: false,
    bound: false,
    tg_user_id_mask: '',
    prefs: { notify_alerts: true, notify_digest: true, notify_pool_low: true, muted_until: '' },
  });

  // 7a. bind-token late HTTP 200 resolution after disconnect
  const lateBindP = bindBtn.trigger('click');
  const lateBindSig = lateSignals[lateSignals.length - 1].signal;
  helpers.cancelPendingTelegramOps();
  helpers.clearTelegramBindBox();
  assert.equal(lateBindSig.aborted, true);
  lateResolvers[lateResolvers.length - 1].resolve({
    ok: true,
    json: async () => ({
      ok: true,
      bind_token: 'TGB_STALE_123456',
      manual_command: '/bind TGB_STALE_123456',
      deep_link: 'https://t.me/StaleBot?start=bind_TGB_STALE_123456',
    }),
  });
  await lateBindP;
  assert.equal(els.get('tg-bind-result').classList.contains('hidden'), true, 'late bind-token must not unhide bind box');
  assert.equal(els.get('tg-manual-cmd').textContent, '', 'late bind-token must not populate manual cmd');
  assert.equal(els.get('tg-deep-link-text').textContent, '', 'late bind-token must not populate deep link');

  // 7b. status late HTTP 200 resolution after disconnect
  const lateStatusP = helpers.refreshTelegramStatus();
  const lateStatusSig = lateSignals[lateSignals.length - 1].signal;
  helpers.cancelPendingTelegramOps();
  assert.equal(lateStatusSig.aborted, true);
  lateResolvers[lateResolvers.length - 1].resolve({
    ok: true,
    json: async () => ({
      bot_enabled: true,
      bound: true,
      tg_user_id_mask: '99***00',
      prefs: { notify_alerts: true, notify_digest: true, notify_pool_low: true, muted_until: '' },
    }),
  });
  await lateStatusP;
  assert.equal(els.get('tg-status-pill').textContent, '未启用 Bot', 'late status must not overwrite disconnected status');
  assert.equal(els.get('tg-status-pill').textContent.includes('99***00'), false);

  // 7c. prefs late HTTP 200 resolution after disconnect
  els.get('tg-pref-alerts').checked = true;
  els.get('tg-pref-digest').checked = true;
  els.get('tg-pref-pool-low').checked = true;
  const latePrefsP = alertsEl.trigger('change');
  const latePrefsSig = lateSignals[lateSignals.length - 1].signal;
  helpers.cancelPendingTelegramOps();
  assert.equal(latePrefsSig.aborted, true);
  lateResolvers[lateResolvers.length - 1].resolve({
    ok: true,
    json: async () => ({
      ok: true,
      prefs: { notify_alerts: false, notify_digest: false, notify_pool_low: false, muted_until: '' },
    }),
  });
  await latePrefsP;
  assert.equal(els.get('tg-pref-alerts').checked, true, 'late prefs must not flip notify_alerts to false');
  assert.equal(els.get('tg-pref-digest').checked, true, 'late prefs must not flip notify_digest to false');
  assert.equal(els.get('tg-pref-pool-low').checked, true, 'late prefs must not flip notify_pool_low to false');
});

test('Magpie 卡片密度：normalize/load/save 与受限沙盒 SecurityError 回退', () => {
  const appSource = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../page/app.js'),
    'utf8',
  );
  const sandbox = {
    URL, URLSearchParams, console, setTimeout, clearTimeout, setInterval, clearInterval, Buffer, TextDecoder, globalThis: {},
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(appSource, sandbox);
  const helpers = sandbox.__agyScoutMagpiePage;
  assert.equal(helpers.CARD_DENSITY_STORAGE_KEY, undefined, '已移除卡片密度持久化键');
  assert.equal(helpers.resolveCapTag('calibrated'), '实测');
  assert.equal(helpers.resolveCapTag('estimated'), '推算');
  assert.equal(helpers.resolveCapTag('reference'), '参考');
  assert.ok(helpers.describeCapSource('estimated', 'historical', 0).includes('沿用上周期'));
  assert.ok(helpers.describeCapSource('estimated', 'early', 3.2).includes('样本 3.2%'));
  assert.ok(helpers.describeCapSource('estimated', 'blended', 3.2).includes('融合历史基线'));
});

test('Magpie 仅预警冒泡过滤、短名映射与详细/精简规则胶囊渲染', () => {
  const appSource = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../page/app.js'),
    'utf8',
  );
  const sandbox = {
    URL, URLSearchParams, console, setTimeout, clearTimeout, setInterval, clearInterval, Buffer, TextDecoder, globalThis: {},
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(appSource, sandbox);
  const helpers = sandbox.__agyScoutMagpiePage;

  const filtered = helpers.filterAlertRules([
    { name: 'Claude/GPT 自然日限', status: 'ok', used_pct: 0, limit_pct: 35 },
    { name: 'Claude/GPT 自然日限', status: 'warn', used_pct: 31, limit_pct: 35, spent_usd: 10, base_usd: 50 },
    { name: 'Claude/GPT 15分钟突增保护', status: 'critical', used_pct: 28, limit_pct: 25, spent_usd: 6, base_usd: 10 },
  ]);
  assert.equal(filtered.length, 2, 'ok 规则必须被隐藏');
  assert.equal(helpers.shortRuleName('Claude/GPT 自然日限'), '日限');
  assert.equal(helpers.shortRuleName('Claude/GPT 15分钟突增保护'), '15m突增');
  assert.equal(helpers.shortRuleName('自定义规则'), '自定义规则');

  const member = {
    id: 42,
    name: 'Alice',
    is_self: true,
    role: 'member',
    device_count: 1,
    share_pct: 25,
    cost_usd: 100,
    team_share_pct: 30,
    effective_cap_usd: 500,
    effective_cap_source: 'calibrated',
    effective_used_pct: 20,
    reference_cap_usd: 600,
    quota_status: 'ok',
    heartbeat_status: 'online',
    account_match_status: 'matched',
    input_tokens: 1, cache_read_tokens: 2, output_tokens: 3, cache_hit_rate: 50, event_count: 5,
    models: [],
    rule_statuses: [
      { name: 'Claude/GPT 自然日限', status: 'ok', used_pct: 0, limit_pct: 35, spent_usd: 0, base_usd: 50 },
      { name: 'Claude/GPT 自然日限', status: 'warn', used_pct: 31, limit_pct: 35, spent_usd: 10, base_usd: 50 },
    ],
  };

  const detail = helpers.renderMemberCard(member, 'used', 'all', '7d');
  assert.ok(detail.includes('⚠ Claude/GPT 自然日限'), '详细态应渲染全名胶囊');
  assert.ok(detail.includes('mc-pills-foot'), '详细态胶囊应位于底部细条');
  assert.ok(!detail.includes('0.0% / 35.0%'), 'ok 规则不得出现');
  assert.ok(!detail.includes('member-rules') && !detail.includes('member-rule-row'), '不得渲染规则进度条');
  assert.ok(detail.includes('member-card-42'), '卡片 id 必须保留供分布芯片跳转');
});

test('Magpie 统一详细卡片：无密度切换、无展开箭头且单池保持简洁 G/C 前缀', () => {
  const appSource = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../page/app.js'),
    'utf8',
  );
  const dashHtml = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../page/dashboard.html'),
    'utf8',
  );
  const styleCss = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../page/style.css'),
    'utf8',
  );
  assert.ok(!dashHtml.includes('card-density-toggle'), 'dashboard.html 不应包含密度切换');
  assert.ok(!styleCss.includes('.mc-compact') && !styleCss.includes('.mc-density-toggle'), 'style.css 应清理精简卡 CSS');

  const sandbox = {
    URL, URLSearchParams, console, setTimeout, clearTimeout, setInterval, clearInterval, Buffer, TextDecoder, globalThis: {},
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(appSource, sandbox);
  const helpers = sandbox.__agyScoutMagpiePage;

  const member = {
    id: 9, name: 'Lin', is_self: false, role: 'member', device_count: 1, share_pct: 25,
    cost_usd: 50, team_share_pct: 20, effective_cap_usd: 500, effective_cap_source: 'estimated',
    effective_used_pct: 10, reference_cap_usd: 600, quota_status: 'ok', heartbeat_status: 'online',
    account_match_status: 'matched', input_tokens: 1, cache_read_tokens: 2, output_tokens: 3,
    cache_hit_rate: 50, event_count: 5, models: [], rule_statuses: [],
    pool_quotas: {
      gemini: {
        pool: 'gemini', window_key: '7d', quota_pct: 25, cap_usd: 500, reference_cap_usd: 600,
        cap_source: 'estimated', cap_confidence: 'early', calibrated_sample_pct: 3.2,
        spent_usd: 50, used_pct: 10, remaining_pct: 90, remaining_usd: 450, status: 'ok',
      },
    },
  };
  const html = helpers.renderMemberCard(member, 'used', 'gemini', '7d');
  assert.ok(html.includes('mc-detail') && html.includes('data-member-card-id="9"'));
  assert.ok(html.includes('>G 推算<'), '单池行标签应保持简洁 G 推算 避免截断');
  assert.ok(html.includes('样本 3.2%'), 'hover title 应保留样本百分比说明');
  assert.ok(!html.includes('data-card-toggle') && !html.includes('▸') && !html.includes('▾'));
});

test('Magpie 成员卡对恶意计数/自定义文本严格转义，构造函数名不会被当函数输出', () => {
  const appSource = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../page/app.js'),
    'utf8',
  );
  const sandbox = {
    URL, URLSearchParams, console, setTimeout, clearTimeout, setInterval, clearInterval, Buffer, TextDecoder, globalThis: {},
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(appSource, sandbox);
  const helpers = sandbox.__agyScoutMagpiePage;
  const evil = '<img src=x onerror=1>';
  const member = {
    id: evil,
    name: evil,
    email: evil,
    device_count: evil,
    event_count: evil,
    share_pct: 25,
    cost_usd: 10,
    team_share_pct: 10,
    effective_cap_usd: 100,
    effective_used_pct: 10,
    quota_status: 'ok',
    heartbeat_status: 'online',
    account_match_status: 'matched',
    input_tokens: 1,
    cache_read_tokens: 2,
    output_tokens: 3,
    cache_hit_rate: evil,
    models: [{ model: evil, cost_usd: 1, pool: 'gemini' }],
    rule_statuses: [
      { name: evil, status: 'warn', used_pct: 1, limit_pct: 2, spent_usd: 1, base_usd: 2 },
    ],
  };

  const detail = helpers.renderMemberCard(member, 'used', 'all', '7d');
  assert.ok(!detail.includes('<img'), '不得生成真实 img 元素');
  assert.ok(detail.includes('data-member-card-id="'), '需保留成员卡 ID 属性');
  assert.ok(detail.includes('&lt;img'), '恶意文本必须被转义');
  assert.ok(detail.includes('0 次'), '非法 event_count 必须归一为 0');
  assert.ok(!detail.includes('台设备'), '非法 device_count 归一为 0 后不得渲染设备徽标');
  assert.equal(helpers.shortRuleName('constructor'), 'constructor');
  assert.equal(helpers.shortRuleName('toString'), 'toString');
});

test('官方重置锚点 DTO 转发与 formatPoolMetaSummary 文案', async () => {
  const { normalizeDashboardDTO } = await import('../src/collector.mjs');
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
        cycle_reset_reason: 'official_refill',
      },
    ],
    members: [],
  };
  const norm = normalizeDashboardDTO(fixture, '7d', 'gemini');
  const pool = norm.team.pools.gemini;
  assert.equal(pool.cycle_reset_at, '2026-12-29T08:15:00Z');
  assert.equal(pool.cycle_reset_reason, 'official_refill');
  assert.equal(pool.effective_cycle_start, '2026-12-29T08:15:00Z');
  assert.equal(pool.cycle_start_is_override, false);

  const appSource = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../page/app.js'),
    'utf8',
  );
  const sandbox = {
    URL, URLSearchParams, console, setTimeout, clearTimeout, setInterval, clearInterval, Buffer, TextDecoder, globalThis: {},
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(appSource, sandbox);
  const helpers = sandbox.__agyScoutMagpiePage;

  const refillMeta = helpers.formatPoolMetaSummary({
    cost_usd: 10,
    reference_cap_usd: 100,
    effective_cap_usd: 100,
    official_available: true,
    official_remaining_pct: 90,
    official_reset_at: '2026-12-31T10:38:00Z',
    cycle_reset_at: '2026-12-29T08:15:00Z',
    cycle_reset_reason: 'official_refill',
  });
  assert.ok(refillMeta.includes('已于'));
  assert.ok(refillMeta.includes('跟随重置'));

  const manualMeta = helpers.formatPoolMetaSummary({
    cost_usd: 10,
    reference_cap_usd: 100,
    effective_cap_usd: 100,
    official_available: true,
    official_remaining_pct: 90,
    official_reset_at: '2026-12-31T10:38:00Z',
    cycle_reset_at: '2026-12-29T08:30:00Z',
    cycle_reset_reason: 'manual_reset',
  });
  assert.ok(manualMeta.includes('已于'));
  assert.ok(manualMeta.includes('手动归零'));

  const ledgerMeta = helpers.formatPoolMetaSummary({
    window_key: '30d',
    cost_usd: 1617.15,
    reference_cap_usd: 9600,
    effective_cap_usd: 9600,
    official_available: false,
  });
  assert.ok(ledgerMeta.includes('30d 累计'));
  assert.ok(ledgerMeta.includes('纯账单记录'));

  const card30 = helpers.renderMemberCard({
    id: 1,
    name: 'Alice',
    cost_usd: 1500,
    share_pct: 25,
    team_share_pct: 50,
    quota_status: 'critical',
    event_count: 10,
    pool_quotas: {
      gemini: { pool: 'gemini', window_key: '30d', cap_usd: 740, spent_usd: 1200, used_pct: 162, status: 'critical' },
      claude_gpt: { pool: 'claude_gpt', window_key: '30d', cap_usd: 50, spent_usd: 300, used_pct: 600, status: 'critical' },
    },
    rule_statuses: [],
  }, 'used', 'all', '30d');
  assert.ok(card30.includes('G 累计'));
  assert.ok(card30.includes('C 累计'));
  assert.ok(card30.includes('30d 账单'));
  assert.ok(!card30.includes('is-danger'));
  assert.ok(!card30.includes('is-warn'));

  const todayMember = {
    id: 1,
    name: 'Alice',
    cost_usd: 160.08,
    share_pct: 25,
    team_share_pct: 50,
    quota_status: 'critical',
    event_count: 10,
    pool_quotas: {
      gemini: { pool: 'gemini', window_key: 'today', cap_usd: 85.71, spent_usd: 148.08, used_pct: 172.8, status: 'critical' },
      claude_gpt: { pool: 'claude_gpt', window_key: 'today', cap_usd: 7.14, spent_usd: 12.0, used_pct: 168.1, status: 'critical' },
    },
    rule_statuses: [],
  };
  const cardToday = helpers.renderMemberCard(todayMember, 'used', 'all', 'today');
  assert.ok(cardToday.includes('G 累计'));
  assert.ok(cardToday.includes('C 累计'));
  assert.ok(cardToday.includes('今日 账单'));
  assert.ok(!cardToday.includes('is-danger'));
  assert.ok(!cardToday.includes('is-warn'));

  const cardTodayRule = helpers.renderMemberCard({
    ...todayMember,
    rule_statuses: [
      { name: 'Claude/GPT 自然日限', pool: 'claude_gpt', window_type: 'calendar_day', status: 'critical', used_pct: 120, limit_pct: 35, spent_usd: 12, base_usd: 10 },
    ],
  }, 'used', 'all', 'today');
  assert.ok(cardTodayRule.includes('is-danger'), 'custom calendar_day rule critical must still highlight card');
});

test('combineCapSources、quota_source 映射与 mixed 展示文案对齐', async () => {
  const { combineCapSources, normalizeDashboardDTO } = await import('../src/collector.mjs');
  const appSource = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../page/app.js'),
    'utf8',
  );
  const sandbox = {
    URL, URLSearchParams, console, setTimeout, clearTimeout, setInterval, clearInterval, Buffer, TextDecoder, globalThis: {},
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(appSource, sandbox);
  const helpers = sandbox.__agyScoutMagpiePage;

  assert.equal(combineCapSources([]), 'reference');
  assert.equal(combineCapSources(['calibrated', 'calibrated']), 'calibrated');
  assert.equal(combineCapSources(['calibrated', 'reference']), 'mixed');
  assert.equal(combineCapSources(['calibrated', 'estimated']), 'mixed');

  assert.equal(helpers.resolveCapTag('mixed'), '混合');
  assert.ok(helpers.describeCapSource('mixed').includes('校准状态不同'));

  const mixedFixture = {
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
        official_source: 'manual',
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
        official_source: 'cli',
      },
    ],
    members: [
      {
        member: { id: 1, name: 'Alice', email: 'a@example.com', enabled: true, share_weight: 1 },
        quotas: [
          { pool: 'gemini', window_key: '7d', quota_pct: 100, cap_usd: 300, spent_usd: 30, used_pct: 10, status: 'ok' },
          { pool: 'claude_gpt', window_key: '7d', quota_pct: 100, cap_usd: 80, spent_usd: 8, used_pct: 10, status: 'ok' },
        ],
      },
    ],
  };

  const normSame = normalizeDashboardDTO(mixedFixture, '7d', 'all');
  assert.equal(normSame.team.effective_cap_source, 'calibrated');
  assert.equal(normSame.team.effective_cap_confidence, 'live');
  assert.equal(normSame.pool_quotas.gemini.quota_source, 'manual_official');
  assert.equal(normSame.pool_quotas.gemini.source, 'manual');
  assert.equal(normSame.team.pools.gemini.quota_source, 'manual_official');
  assert.equal(normSame.pool_quotas.claude_gpt.quota_source, 'official_agy_usage');
  assert.equal(normSame.team.pools.claude_gpt.quota_source, 'official_agy_usage');

  const noSnapFixture = {
    ...mixedFixture,
    pools: [
      { ...mixedFixture.pools[0], cap_confidence: 'blended', has_official_snapshot: false, official_source: '' },
      { ...mixedFixture.pools[1], cap_source: 'reference', cap_confidence: 'reference' },
    ],
  };
  const normDiff = normalizeDashboardDTO(noSnapFixture, '7d', 'all');
  assert.equal(normDiff.team.effective_cap_source, 'mixed');
  assert.equal(normDiff.team.effective_cap_confidence, 'mixed');
  assert.equal(normDiff.pool_quotas.gemini.quota_source, 'static_reference');
  assert.equal(normDiff.team.pools.gemini.quota_source, 'static_reference');
});

test('Phase 3 DTO 透传 enabled / tg_bound / manual_adjustment_usd / per-pool reference_cap_usd 及卡片徽章与偏差提示', async () => {
  const { normalizeDashboardDTO } = await import('../src/collector.mjs');
  const fixture = {
    window: '7d',
    pool_filter: 'all',
    pools: [
      {
        pool: 'gemini',
        window_key: '7d',
        reference_cap_usd: 2400,
        effective_cap_usd: 1200,
        cap_source: 'calibrated',
        cap_confidence: 'live',
        spent_usd: 300,
        used_pct: 25,
        remaining_pct: 75,
        has_official_snapshot: true,
        official_source: 'tg',
      },
      {
        pool: 'claude_gpt',
        window_key: '7d',
        reference_cap_usd: 50,
        effective_cap_usd: 50,
        cap_source: 'reference',
        cap_confidence: 'reference',
        spent_usd: 10,
        used_pct: 20,
        remaining_pct: 80,
        has_official_snapshot: false,
      },
    ],
    members: [
      {
        member: { id: 1, name: 'Alice', email: 'a@example.com', enabled: true, share_weight: 1, tg_user_id: '123456' },
        manual_adjustment_usd: 20.5,
        quotas: [
          { pool: 'gemini', window_key: '7d', quota_pct: 25, cap_usd: 300, spent_usd: 75, used_pct: 25, status: 'ok' },
          { pool: 'claude_gpt', window_key: '7d', quota_pct: 25, cap_usd: 12.5, spent_usd: 2.5, used_pct: 20, status: 'ok' },
        ],
      },
      {
        member: { id: 2, name: 'Bob', email: 'b@example.com', enabled: false, share_weight: 1 },
        tg_bound: true,
        manual_adjustment_usd: -15,
        quotas: [
          { pool: 'gemini', window_key: '7d', quota_pct: 0, cap_usd: 0, spent_usd: 5, used_pct: 0, status: 'ok' },
          { pool: 'claude_gpt', window_key: '7d', quota_pct: 0, cap_usd: 0, spent_usd: 0, used_pct: 0, status: 'ok' },
        ],
      },
      {
        member: { id: 3, name: 'Legacy', email: 'c@example.com', share_weight: 1 },
        manual_adjustment_usd: Number.NaN,
        quotas: [
          { pool: 'gemini', window_key: '7d', quota_pct: 25, cap_usd: 300, spent_usd: 0, used_pct: 0, status: 'ok' },
        ],
      },
    ],
  };

  const norm = normalizeDashboardDTO(fixture, '7d', 'all');
  const alice = norm.members[0];
  const bob = norm.members[1];
  const legacy = norm.members[2];

  assert.equal(alice.enabled, true);
  assert.equal(alice.tg_bound, true);
  assert.equal(alice.manual_adjustment_usd, 20.5);
  assert.equal(alice.pool_quotas.gemini.reference_cap_usd, 600);
  assert.equal(alice.pool_quotas.claude_gpt.reference_cap_usd, 12.5);

  assert.equal(bob.enabled, false);
  assert.equal(bob.tg_bound, true);
  assert.equal(bob.manual_adjustment_usd, -15);
  assert.equal(bob.pool_quotas.gemini.reference_cap_usd, 0);

  assert.equal(legacy.enabled, true, 'strictly undefined enabled defaults to true for legacy mocks');
  assert.equal(legacy.tg_bound, false);
  assert.equal(legacy.manual_adjustment_usd, 0);

  // 加载 Magpie 页面脚本验证徽章、参考行与 hasCapMismatch
  const appSource = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../page/app.js'),
    'utf8',
  );
  const sandbox = {
    URL,
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Buffer,
    TextDecoder,
    globalThis: {},
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(appSource, sandbox);
  const helpers = sandbox.__agyScoutMagpiePage;

  assert.equal(helpers.hasCapMismatch({ cap_confidence: 'live', reference_cap_usd: 100, effective_cap_usd: 260 }), true);
  assert.equal(helpers.hasCapMismatch({ cap_confidence: 'early', reference_cap_usd: 100, effective_cap_usd: 500 }), false);
  assert.equal(helpers.formatOfficialSourceLabel('tg'), 'TG');

  const aliceCard = helpers.renderMemberCard(alice, 'remaining', 'all', '7d');
  assert.ok(aliceCard.includes('G 实测≈$300'), `got: ${aliceCard}`);
  assert.ok(aliceCard.includes('(参$600)'), `got: ${aliceCard}`);
  assert.ok(aliceCard.includes('C 参$12.50'), `got: ${aliceCard}`);
  assert.ok(aliceCard.includes('member-row-top') && aliceCard.includes('member-row-meta'), `got: ${aliceCard}`);
  assert.ok(!aliceCard.includes('mc-ref-line'), `should not render standalone mc-ref-line: ${aliceCard}`);
  assert.ok(aliceCard.includes('校准 +$20.50'));
  assert.ok(aliceCard.includes('badge-tg') && aliceCard.includes('>TG<'));

  const aliceGemini = helpers.renderMemberCard(alice, 'remaining', 'gemini', '7d');
  assert.ok(aliceGemini.includes('实测均摊 ≈ $300') && aliceGemini.includes('参考 $600'), `got: ${aliceGemini}`);

  const aliceClaude = helpers.renderMemberCard(alice, 'remaining', 'claude_gpt', '7d');
  assert.ok(aliceClaude.includes('参考均摊 $12.50') && !aliceClaude.includes('· 参考'), `got: ${aliceClaude}`);

  const bobCard = helpers.renderMemberCard(bob, 'remaining', 'all', '7d');
  assert.ok(bobCard.includes('is-disabled'));
  assert.ok(bobCard.includes('>已停用<'));
  assert.ok(bobCard.includes('校准 -$15.00'));
  assert.ok(!bobCard.includes('member-cap'));
  assert.ok(!bobCard.includes('mc-ref-line'));
});

test('Magpie 自动官方余量采集支持 60m 空闲兜底与 official_reset_times 到点补查（防循环）', async () => {
  let remoteResetTimes = {};
  const mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/carpool/join') {
        res.statusCode = 201;
        res.end(JSON.stringify({
          carpool: { name: '测试车队', strict_account_match: true },
          member: { email: 'alice@gmail.com', name: 'Alice', role: 'member' },
          device_token: 'agys_dev_magpie_reset_tok',
        }));
        return;
      }
      if (req.url === '/api/agent/config') {
        res.end(JSON.stringify({
          carpool_name: '测试车队',
          member_name: 'Alice',
          member_email: 'alice@gmail.com',
          bound_accounts: ['alice@gmail.com'],
          strict_account_match: true,
          official_reset_times: remoteResetTimes,
        }));
        return;
      }
      if (req.url === '/api/ingest') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        res.end(JSON.stringify({
          ok: true,
          member_name: 'Alice',
          official_quotas_updated: Array.isArray(body.official_quotas) ? body.official_quotas.length : 0,
        }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const addr = mockServer.address();
  const remoteUrl = `http://127.0.0.1:${addr.port}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-magpie-reset-poll-'));
  try {
    const cliRoot = path.join(tmpDir, 'antigravity-cli');
    const cliBrain = path.join(cliRoot, 'brain');
    const cliLogDir = path.join(cliRoot, 'log');
    fs.mkdirSync(cliBrain, { recursive: true });
    fs.mkdirSync(cliLogDir, { recursive: true });
    fs.writeFileSync(
      path.join(cliLogDir, 'cli-20261230_000000.log'),
      'I1230 00:00:00.000000 100 auth.go:1] applyAuthResult: email=alice@gmail.com\n',
      'utf8',
    );

    let now = Date.UTC(2026, 11, 30, 0, 0, 0);
    let runnerCalls = 0;
    let returnedResetTime = '';
    const inst = await plugin.server(
      { directory: path.join(tmpDir, 'data') },
      {
        port: 0,
        disableBackground: true,
        serverUrl: remoteUrl,
        carpoolCode: 'AGYS-ABCD-2345-WXYZ',
        email: 'alice@gmail.com',
        syncOfficialQuota: true,
        defaultRoots: [{ kind: 'agy_cli', label: 'AGY CLI', path: cliBrain }],
        appStoragePath: path.join(tmpDir, 'missing-app.json'),
        useUTCLogs: true,
        nowFn: () => now,
        officialQuotaIntervalMs: 30 * 60_000,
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
      },
    );

    try {
      await inst.collector.syncOnce();
      assert.equal(runnerCalls, 1);

      now += 35 * 60_000;
      await inst.collector.syncOnce();
      assert.equal(runnerCalls, 1);

      now += 25 * 60_000;
      await inst.collector.syncOnce();
      assert.equal(runnerCalls, 2);

      const dueReset = new Date(now + 10 * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      remoteResetTimes = { 'gemini-5h': dueReset };
      returnedResetTime = dueReset;
      now += 11 * 60_000 + 30_000;
      await inst.collector.syncOnce();
      assert.equal(runnerCalls, 3);

      now += 6 * 60_000;
      await inst.collector.syncOnce();
      assert.equal(runnerCalls, 3);

      remoteResetTimes = { 'gemini-5h': new Date(now + 4 * 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z') };
      now += 10 * 60_000;
      await inst.collector.syncOnce();
      assert.equal(runnerCalls, 3);
    } finally {
      await inst.stop();
    }
  } finally {
    await new Promise((resolve) => mockServer.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Magpie 与 Web 成员卡片进度条使用 subgrid 自适应右列与防遮挡兜底', () => {
  const magpieCss = fs.readFileSync(new URL('../page/style.css', import.meta.url), 'utf8');
  const webCss = fs.readFileSync(new URL('../../../web/static/css/style.css', import.meta.url), 'utf8');

  // Magpie
  const mpSupportsIdx = magpieCss.indexOf('@supports (grid-template-columns: subgrid)');
  assert.ok(mpSupportsIdx > 0, 'Magpie 应包含 @supports (grid-template-columns: subgrid)');
  const mpBeforeSupports = magpieCss.slice(0, mpSupportsIdx);
  const mpMediaIdx = mpBeforeSupports.lastIndexOf('@media (max-width: 519px)');
  const mpContainerIdx = mpBeforeSupports.lastIndexOf('@container (max-width: 319px)');
  assert.ok(mpMediaIdx >= 0 && mpContainerIdx >= 0 && mpSupportsIdx > mpMediaIdx && mpSupportsIdx > mpContainerIdx,
    'Magpie @supports subgrid 必须位于 @media (max-width: 519px) 与 @container (max-width: 319px) 之后');
  const mpMediaBlock = mpBeforeSupports.slice(mpMediaIdx, mpContainerIdx > mpMediaIdx ? mpContainerIdx : undefined);
  const mpContainerBlock = mpBeforeSupports.slice(mpContainerIdx, mpMediaIdx > mpContainerIdx ? mpMediaIdx : undefined);
  assert.match(mpMediaBlock, /\.mc-hrow\s*\{[^}]*grid-template-columns:\s*42px\s+minmax\(0,\s*1fr\)\s+56px;[^}]*gap:\s*6px;/s);
  assert.match(mpMediaBlock, /\.mc-hrow-cap\s*\{[^}]*display:\s*none;/s);
  assert.match(mpContainerBlock, /\.mc-hrow\s*\{[^}]*grid-template-columns:\s*42px\s+minmax\(0,\s*1fr\)\s+56px;[^}]*gap:\s*6px;/s);
  assert.match(mpContainerBlock, /\.mc-hrow-cap\s*\{[^}]*display:\s*none;/s);
  const mpSupportsBlock = magpieCss.slice(mpSupportsIdx);
  assert.match(mpSupportsBlock, /\.mc-rows\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*48px\s+minmax\(0,\s*1fr\)\s+max-content;/s);
  assert.match(mpSupportsBlock, /\.mc-hrow\s*\{[^}]*grid-column:\s*1\s*\/\s*-1;[^}]*grid-template-columns:\s*subgrid;[^}]*column-gap:\s*inherit;/s);
  assert.match(mpSupportsBlock, /@media\s*\(max-width:\s*519px\)\s*\{\s*\.mc-rows\s*\{[^}]*grid-template-columns:\s*42px\s+minmax\(0,\s*1fr\)\s+max-content;[^}]*column-gap:\s*6px;/s);
  assert.match(mpSupportsBlock, /@container\s*\(max-width:\s*319px\)\s*\{\s*\.mc-rows\s*\{[^}]*grid-template-columns:\s*42px\s+minmax\(0,\s*1fr\)\s+max-content;[^}]*column-gap:\s*6px;/s);
  assert.match(magpieCss, /\.mc-hrow\s*\{[^}]*grid-template-columns:\s*48px\s+minmax\(0,\s*1fr\)\s+168px;/s);
  assert.doesNotMatch(magpieCss, /\.mc-hrow\s*\{[^}]*128px;/s);
  assert.match(magpieCss, /\.mc-hrow-val\s*\{[^}]*position:\s*relative;[^}]*z-index:\s*1;/s);
  assert.match(magpieCss, /\.progress-track\s*\{[^}]*min-width:\s*0;/s);

  // Web
  const webSupportsIdx = webCss.indexOf('@supports (grid-template-columns: subgrid)');
  assert.ok(webSupportsIdx > 0, 'Web 应包含 @supports (grid-template-columns: subgrid)');
  const webBeforeSupports = webCss.slice(0, webSupportsIdx);
  const webMediaIdx = webBeforeSupports.lastIndexOf('@media (max-width: 440px)');
  const webContainerIdx = webBeforeSupports.lastIndexOf('@container (max-width: 240px)');
  assert.ok(webMediaIdx >= 0 && webContainerIdx >= 0 && webSupportsIdx > webMediaIdx && webSupportsIdx > webContainerIdx,
    'Web @supports subgrid 必须位于 @media (max-width: 440px) 与 @container (max-width: 240px) 之后');
  const webSupportsBlock = webCss.slice(webSupportsIdx);
  assert.match(webSupportsBlock, /\.mcard-bars\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*74px\s+minmax\(0,\s*1fr\)\s+max-content;/s);
  assert.match(webSupportsBlock, /\.mbar-row\s*\{[^}]*grid-column:\s*1\s*\/\s*-1;[^}]*grid-template-columns:\s*subgrid;[^}]*column-gap:\s*inherit;/s);
  assert.match(webSupportsBlock, /@media\s*\(max-width:\s*440px\)\s*\{\s*\.mcard-bars\s*\{[^}]*grid-template-columns:\s*64px\s+minmax\(0,\s*1fr\)\s+max-content;[^}]*column-gap:\s*6px;/s);
  assert.match(webSupportsBlock, /@container\s*\(max-width:\s*240px\)\s*\{\s*\.mcard-bars\s*\{[^}]*grid-template-columns:\s*52px\s+minmax\(0,\s*1fr\)\s+max-content;[^}]*column-gap:\s*6px;/s);
  assert.match(webCss, /\.mbar-row\s*\{[^}]*grid-template-columns:\s*74px\s+minmax\(0,\s*1fr\)\s+132px;/s);
  assert.match(webCss, /\.mbar-row\s*\{[^}]*grid-template-columns:\s*64px\s+minmax\(0,\s*1fr\)\s+128px;/s);
  const webContainerBlock = webBeforeSupports.slice(webContainerIdx);
  assert.match(webContainerBlock, /\.mbar-row\s*\{[^}]*grid-template-columns:\s*52px\s+minmax\(0,\s*1fr\)\s+56px;[^}]*gap:\s*6px;/s);
  assert.match(webContainerBlock, /\.mbar-cap\s*\{[^}]*display:\s*none;/s);
  assert.doesNotMatch(webCss, /\.mbar-row\s*\{[^}]*(?:72px|62px|116px|104px);/s);
  assert.match(webCss, /\.mbar-val\s*\{[^}]*position:\s*relative;[^}]*z-index:\s*1;/s);
  assert.match(webCss, /\.mbar-track\s*\{[^}]*min-width:\s*0;/s);
});

test('Magpie 本地成员设备与自助授权码代理路由、鉴权与页面元素', async () => {
  const { createRequestHandler } = await import('../src/http-server.mjs');
  const revokedIds = [];
  const fakeCollector = {
    listMemberDevices: async () => ({
      ok: true,
      allow_member_self_enroll: true,
      max_member_devices: 3,
      device_count: 2,
      current_token_id: 11,
      devices: [
        { id: 11, client_type: 'magpie', token_prefix: 'agys_11', agent_os: 'darwin/arm64', is_current: true },
        { id: 22, client_type: 'orca', token_prefix: 'agys_22', agent_os: 'windows/amd64', is_current: false },
      ],
    }),
    createMemberEnrollGrant: async () => ({
      ok: true,
      enroll_token: 'agys_enr_mock_token_1234',
      expires_at: '2027-01-02T11:00:00Z',
      ttl_seconds: 900,
      device_count: 2,
      max_member_devices: 3,
      at_device_limit: false,
    }),
    revokeMemberDevice: async (id) => {
      revokedIds.push(id);
      return { ok: true, deleted_token_id: id };
    },
  };
  const authToken = 'test-dev-local-token';
  const server = http.createServer(
    createRequestHandler(fakeCollector, {
      authToken,
      getPort: () => server.address().port,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const rUnauth = await fetch(`${baseUrl}/api/devices`);
    assert.equal(rUnauth.status, 403);
    assert.equal((await rUnauth.json()).code, 'invalid_token');

    const hdr = { 'x-agy-scout-token': authToken, 'Content-Type': 'application/json' };
    const rList = await fetch(`${baseUrl}/api/devices`, { headers: hdr });
    assert.equal(rList.status, 200);
    const listData = await rList.json();
    assert.equal(listData.device_count, 2);
    assert.equal(listData.max_member_devices, 3);

    const rGrant = await fetch(`${baseUrl}/api/devices/enroll-grant`, { method: 'POST', headers: hdr, body: '{}' });
    assert.equal(rGrant.status, 200);
    assert.equal((await rGrant.json()).enroll_token, 'agys_enr_mock_token_1234');

    const rBad = await fetch(`${baseUrl}/api/devices/0`, { method: 'DELETE', headers: hdr });
    assert.equal(rBad.status, 400);

    const rBadAlpha = await fetch(`${baseUrl}/api/devices/abc`, { method: 'DELETE', headers: hdr });
    assert.equal(rBadAlpha.status, 400);

    const rDel = await fetch(`${baseUrl}/api/devices/22`, { method: 'DELETE', headers: hdr });
    assert.equal(rDel.status, 200);
    assert.deepEqual(revokedIds, [22]);

    const dashboardHtml = fs.readFileSync(new URL('../page/dashboard.html', import.meta.url), 'utf8');
    assert.ok(dashboardHtml.includes('id="member-devices-card"'));
    assert.ok(dashboardHtml.includes('id="btn-dev-grant"'));
    assert.ok(dashboardHtml.includes('id="member-devices-list"'));

    const pageJs = fs.readFileSync(new URL('../page/app.js', import.meta.url), 'utf8');
    assert.ok(pageJs.includes('state.lastStatus = status;'), 'renderStatus 必须赋值 state.lastStatus');
    assert.match(pageJs, /if\s*\(nextIdentityKey\s*!==\s*state\.lastMemberIdentityKey\)\s*\{[^}]*cancelPendingDeviceOps\(\);[^}]*clearMemberDevicesUI\(\);[^}]*cancelPendingTelegramOps\(\);[^}]*clearTelegramBindBox\(\);/s);
    const saveStart = pageJs.indexOf('async function handleSaveConfig()');
    assert.ok(saveStart >= 0, 'missing handleSaveConfig');
    const saveBody = pageJs.slice(saveStart, saveStart + 2400);
    assert.ok(saveBody.includes('beginConnectionTransition();'), 'handleSaveConfig 必须进入连接切换保护态并作废设备 RPC');
    assert.ok(saveBody.includes('endConnectionTransition();'), 'handleSaveConfig 必须在 finally 中结束连接切换保护态');
    assert.match(pageJs, /if\s*\(err\?\.status\s*===\s*403\)\s*\{[^}]*lastSelfEnrollAllowed\s*=\s*false;[^}]*void\s+refreshMemberDevices\(\);/s);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Magpie 设备授权码竞态：连接切换期间禁发请求、延迟响应丢弃、身份切换清空且 403 锁定并重拉策略', async () => {
  const pageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../page');
  const appSource = fs.readFileSync(path.join(pageDir, 'app.js'), 'utf8');

  const makeEl = (id) => {
    const cls = new Set();
    const listeners = new Map();
    return {
      id,
      disabled: false,
      checked: true,
      textContent: '',
      innerHTML: '',
      value: '',
      className: '',
      dataset: {},
      classList: {
        add: (c) => cls.add(c),
        remove: (c) => cls.delete(c),
        contains: (c) => cls.has(c),
        toggle: (c, f) => (f === undefined ? (cls.has(c) ? cls.delete(c) : cls.add(c)) : f ? cls.add(c) : cls.delete(c)),
      },
      addEventListener: (ev, fn) => listeners.set(ev, fn),
      removeAttribute: () => {},
      querySelectorAll: () => [],
      trigger: async (ev) => {
        const fn = listeners.get(ev);
        if (fn) await fn({});
      },
      getAttribute: () => (id === 'meta' ? 'tok' : ''),
    };
  };

  const els = new Map([
    ['btn-dev-grant', makeEl('btn-dev-grant')],
    ['btn-dev-refresh', makeEl('btn-dev-refresh')],
    ['btn-dev-copy', makeEl('btn-dev-copy')],
    ['member-devices-list', makeEl('member-devices-list')],
    ['dev-enroll-result', makeEl('dev-enroll-result')],
    ['dev-enroll-code', makeEl('dev-enroll-code')],
    ['dev-enroll-meta', makeEl('dev-enroll-meta')],
    ['dev-count-pill', makeEl('dev-count-pill')],
    ['dev-self-enroll-hint', makeEl('dev-self-enroll-hint')],
    ['plugin-version-badge', makeEl('plugin-version-badge')],
    ['carpool-pill', makeEl('carpool-pill')],
    ['account-status-badge', makeEl('account-status-badge')],
    ['topbar-synced-count', makeEl('topbar-synced-count')],
    ['topbar-synced-pill', makeEl('topbar-synced-pill')],
    ['tab-config-dot', makeEl('tab-config-dot')],
    ['pause-dot', makeEl('pause-dot')],
    ['pause-label', makeEl('pause-label')],
    ['link-full-dashboard', makeEl('link-full-dashboard')],
    ['alert-banner', makeEl('alert-banner')],
    ['detected-email', makeEl('detected-email')],
    ['detected-source', makeEl('detected-source')],
    ['input-server-url', makeEl('input-server-url')],
    ['input-email', makeEl('input-email')],
    ['input-carpool-code', makeEl('input-carpool-code')],
    ['input-sync-official-quota', makeEl('input-sync-official-quota')],
    ['code-saved-hint', makeEl('code-saved-hint')],
    ['btn-disconnect', makeEl('btn-disconnect')],
    ['stat-included', makeEl('stat-included')],
    ['stat-synced', makeEl('stat-synced')],
    ['stat-pending', makeEl('stat-pending')],
    ['stat-filtered', makeEl('stat-filtered')],
    ['sync-meta-text', makeEl('sync-meta-text')],
    ['topbar-sync-meta', makeEl('topbar-sync-meta')],
    ['sources-list', makeEl('sources-list')],
    ['empty-local-strip', makeEl('empty-local-strip')],
    ['toast', makeEl('toast')],
  ]);
  els.get('dev-enroll-result').classList.add('hidden');
  els.get('dev-self-enroll-hint').classList.add('hidden');

  const doc = {
    readyState: 'loading',
    addEventListener: () => {},
    getElementById: (id) => els.get(id) || null,
    querySelector: (sel) => (sel.includes('agy-scout-token') ? { getAttribute: () => 'tok' } : null),
    querySelectorAll: () => [],
    documentElement: { dataset: {}, style: { setProperty: () => {} } },
  };

  const calls = [];
  const fakeFetch = (url, init = {}) => {
    const entry = { url, method: init.method || 'GET', signal: init.signal };
    calls.push(entry);
    return new Promise((resolve, reject) => {
      entry.resolve = resolve;
      entry.reject = reject;
      if (init.signal) {
        if (init.signal.aborted) {
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        } else {
          init.signal.addEventListener('abort', () => {
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          }, { once: true });
        }
      }
    });
  };

  const sandbox = {
    document: doc,
    window: { location: { origin: 'http://127.0.0.1:3498', href: 'http://127.0.0.1:3498/' } },
    URL,
    URLSearchParams,
    AbortController,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Buffer,
    TextDecoder,
    fetch: fakeFetch,
    globalThis: {},
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(appSource, sandbox);
  const helpers = sandbox.__agyScoutMagpiePage;

  helpers.renderStatus({
    configured: true,
    config: { serverUrl: 'https://a.example.com', email: 'alice@a.com', hasCarpoolCode: true },
    auth: { hasToken: true, tokenPrefix: 'agys_a' },
  });
  helpers.bindMemberDevicesEvents();

  // 0. Before /api/devices confirms policy, btn-dev-grant starts fail-closed (disabled) and sends zero fetches.
  const grantBtn = els.get('btn-dev-grant');
  const refreshBtn = els.get('btn-dev-refresh');
  assert.equal(grantBtn.disabled, true, '策略未确认前生成按钮必须保持禁用');
  await grantBtn.trigger('click');
  assert.equal(calls.length, 0, '策略未确认前点击生成按钮不得发出请求');

  const pInit = helpers.refreshMemberDevices();
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.endsWith('/api/devices'));
  calls[0].resolve({
    ok: true,
    json: async () => ({ ok: true, allow_member_self_enroll: true, max_member_devices: 2, device_count: 1, devices: [] }),
  });
  await pInit;
  assert.equal(grantBtn.disabled, false);

  // 1. In-flight grant aborted by beginConnectionTransition(); controls disabled; no new fetch allowed during transition.
  const p1 = grantBtn.trigger('click');
  assert.equal(calls.length, 2);
  const req1 = calls[1];
  helpers.beginConnectionTransition();
  assert.equal(req1.signal.aborted, true);
  assert.equal(grantBtn.disabled, true);
  assert.equal(refreshBtn.disabled, true);

  await grantBtn.trigger('click');
  assert.equal(calls.length, 2, '切换连接期间点击生成授权码不得发出新请求');

  req1.resolve({
    ok: true,
    json: async () => ({ enroll_token: 'agys_enr_OLD_CONN', device_count: 1, max_member_devices: 2, at_device_limit: false }),
  });
  await p1;
  assert.equal(els.get('dev-enroll-code').textContent, '');
  assert.equal(els.get('dev-enroll-result').classList.contains('hidden'), true);

  // 2. endConnectionTransition() keeps grant disabled until policy reloads; denied policy stays locked across failed transition.
  helpers.endConnectionTransition();
  assert.equal(grantBtn.disabled, true, '切换结束后策略尚未重拉确认前不得提前启用生成按钮');
  assert.equal(calls.length, 3);
  assert.ok(calls[2].url.endsWith('/api/devices'));
  calls[2].resolve({
    ok: true,
    json: async () => ({ ok: true, allow_member_self_enroll: false, max_member_devices: 2, device_count: 1, devices: [] }),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(grantBtn.disabled, true);
  assert.equal(els.get('dev-self-enroll-hint').classList.contains('hidden'), false);

  // Failed transition on the same identity with previously denied policy: stays disabled & reloads policy.
  helpers.beginConnectionTransition();
  helpers.endConnectionTransition();
  assert.equal(grantBtn.disabled, true, '同身份失败切换结束后生成按钮必须继续禁用直至策略重拉完成');
  await grantBtn.trigger('click');
  assert.equal(calls.length, 4);
  assert.ok(calls[3].url.endsWith('/api/devices'));
  calls[3].resolve({
    ok: true,
    json: async () => ({ ok: true, allow_member_self_enroll: false, max_member_devices: 2, device_count: 1, devices: [] }),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(grantBtn.disabled, true);
  assert.equal(els.get('dev-self-enroll-hint').classList.contains('hidden'), false);

  // Re-confirm enabled policy so we can test identity-switch abort & discard.
  const pEnable = helpers.refreshMemberDevices();
  assert.equal(calls.length, 5);
  calls[4].resolve({
    ok: true,
    json: async () => ({ ok: true, allow_member_self_enroll: true, max_member_devices: 2, device_count: 1, devices: [] }),
  });
  await pEnable;
  assert.equal(grantBtn.disabled, false);

  // 3. Start grant & device list, switch identity via renderStatus -> both aborted & discarded, button reset disabled.
  const p2 = grantBtn.trigger('click');
  const req2 = calls[5];
  const pList = helpers.refreshMemberDevices();
  const reqList = calls[6];
  helpers.renderStatus({
    configured: true,
    config: { serverUrl: 'https://b.example.com', email: 'bob@b.com', hasCarpoolCode: true },
    auth: { hasToken: true, tokenPrefix: 'agys_b' },
  });
  assert.equal(req2.signal.aborted, true);
  assert.equal(reqList.signal.aborted, true);
  assert.equal(grantBtn.disabled, true);
  req2.resolve({
    ok: true,
    json: async () => ({ enroll_token: 'agys_enr_STALE_A', device_count: 1, max_member_devices: 2, at_device_limit: false }),
  });
  reqList.resolve({
    ok: true,
    json: async () => ({ ok: true, allow_member_self_enroll: true, max_member_devices: 2, device_count: 1, devices: [{ id: 1, client_type: 'magpie', token_prefix: 'agys_a', is_current: true }] }),
  });
  await Promise.all([p2, pList]);
  assert.equal(els.get('dev-enroll-code').textContent, '');
  assert.equal(els.get('member-devices-list').innerHTML, '');

  // Confirm policy for identity B before testing 403 refusal.
  const pInitB = helpers.refreshMemberDevices();
  assert.equal(calls.length, 8);
  calls[7].resolve({
    ok: true,
    json: async () => ({ ok: true, allow_member_self_enroll: true, max_member_devices: 2, device_count: 1, devices: [] }),
  });
  await pInitB;
  assert.equal(grantBtn.disabled, false);

  // 4. 403 refusal locks btn-dev-grant disabled, shows hint, and triggers GET /api/devices resync.
  const p403 = grantBtn.trigger('click');
  const req403 = calls[8];
  req403.resolve({
    ok: false,
    status: 403,
    json: async () => ({ error: '当前车队已关闭成员自助签发授权码' }),
  });
  await p403;
  assert.equal(grantBtn.disabled, true);
  assert.equal(els.get('dev-self-enroll-hint').classList.contains('hidden'), false);
  assert.equal(calls.length, 10);
  assert.ok(calls[9].url.endsWith('/api/devices'));
  // Empty 200 {} (missing allow_member_self_enroll) must NOT re-enable Generate.
  calls[9].resolve({
    ok: true,
    json: async () => ({}),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(grantBtn.disabled, true, '200 {} 缺少策略布尔字段时必须保持禁用');
  await grantBtn.trigger('click');
  assert.equal(calls.length, 10, '缺少策略布尔字段时点击生成不得发出请求');

  // 200 { ok: true, devices: [] } (still missing allow_member_self_enroll) stays disabled; explicit true enables.
  const pMissingPolicy = helpers.refreshMemberDevices();
  assert.equal(calls.length, 11);
  calls[10].resolve({
    ok: true,
    json: async () => ({ ok: true, devices: [] }),
  });
  await pMissingPolicy;
  assert.equal(grantBtn.disabled, true, '缺少 allow_member_self_enroll 时不得启用生成按钮');
  await grantBtn.trigger('click');
  assert.equal(calls.length, 11);

  const pAffirmative = helpers.refreshMemberDevices();
  assert.equal(calls.length, 12);
  calls[11].resolve({
    ok: true,
    json: async () => ({ ok: true, allow_member_self_enroll: true, max_member_devices: 2, device_count: 1, devices: [] }),
  });
  await pAffirmative;
  assert.equal(grantBtn.disabled, false);
});

test('Magpie Collector 真实 _requestMemberJson 走 fetchImpl 覆盖 Telegram 与设备管理接口', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-member-api-'));
  try {
    const recorded = [];
    let nextHandler = () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true }),
    });
    const fetchImpl = async (url, init = {}) => {
      recorded.push({
        url,
        method: init.method,
        headers: init.headers || {},
        body: init.body,
      });
      return nextHandler(url, init);
    };

    const collector = new Collector({
      configPath: path.join(tmp, 'config.json'),
      statePath: path.join(tmp, 'state.json'),
      options: {
        serverUrl: 'https://scout.example.com',
        carpoolCode: 'AGYS-2345-6789-ABCD',
        email: 'alice@gmail.com',
      },
      defaultRoots: [],
      appStoragePath: path.join(tmp, 'missing-app-storage.json'),
      fetchImpl,
    });

    // 未连接车队（无 deviceToken）时应直接返回 400，不发出网络请求
    await assert.rejects(
      () => collector.getTelegramStatus(),
      (err) => err?.status === 400 && /请先连接车队/.test(err.message),
    );
    await assert.rejects(
      () => collector.listMemberDevices(),
      (err) => err?.status === 400 && /请先连接车队/.test(err.message),
    );
    assert.equal(recorded.length, 0);

    // 注入有效设备凭据，覆盖全部 7 个成员接口
    collector.state.auth.deviceToken = 'agys_dev_test_token';

    nextHandler = () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, bot_enabled: true, bound: false }),
    });
    const tgStatus = await collector.getTelegramStatus();
    assert.equal(tgStatus.bot_enabled, true);

    nextHandler = () => ({
      ok: true,
      status: 201,
      text: async () => JSON.stringify({ ok: true, bind_token: 'TGB_TEST1234', manual_command: '/bind TGB_TEST1234' }),
    });
    const tgTok = await collector.createTelegramBindToken();
    assert.equal(tgTok.bind_token, 'TGB_TEST1234');

    nextHandler = () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, prefs: { notify_alerts: false, muted_until: '2027-01-02T12:00:00Z' } }),
    });
    const tgPrefs = await collector.updateTelegramPrefs({ notify_alerts: false, mute_duration: '2h' });
    assert.equal(tgPrefs.prefs.notify_alerts, false);

    nextHandler = () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, bound: false }),
    });
    const tgUnbind = await collector.unbindTelegram();
    assert.equal(tgUnbind.bound, false);

    nextHandler = () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, allow_member_self_enroll: true, devices: [{ id: 42 }] }),
    });
    const devList = await collector.listMemberDevices();
    assert.equal(devList.devices.length, 1);

    nextHandler = () => ({
      ok: true,
      status: 201,
      text: async () => JSON.stringify({ ok: true, enroll_token: 'agys_enr_TEST1234' }),
    });
    const grant = await collector.createMemberEnrollGrant();
    assert.equal(grant.enroll_token, 'agys_enr_TEST1234');

    nextHandler = () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, deleted_token_id: 42 }),
    });
    const revoked = await collector.revokeMemberDevice(42);
    assert.equal(revoked.deleted_token_id, 42);

    assert.equal(recorded.length, 7);
    const expectAuth = 'Bearer agys_dev_test_token';
    assert.deepEqual(
      recorded.map((r) => ({
        url: r.url,
        method: r.method,
        auth: r.headers.Authorization,
        contentType: r.headers['Content-Type'],
        body: r.body,
      })),
      [
        {
          url: 'https://scout.example.com/api/member/telegram',
          method: 'GET',
          auth: expectAuth,
          contentType: undefined,
          body: undefined,
        },
        {
          url: 'https://scout.example.com/api/member/telegram/bind-token',
          method: 'POST',
          auth: expectAuth,
          contentType: 'application/json',
          body: '{}',
        },
        {
          url: 'https://scout.example.com/api/member/telegram/prefs',
          method: 'PUT',
          auth: expectAuth,
          contentType: 'application/json',
          body: JSON.stringify({ notify_alerts: false, mute_duration: '2h' }),
        },
        {
          url: 'https://scout.example.com/api/member/telegram',
          method: 'DELETE',
          auth: expectAuth,
          contentType: undefined,
          body: undefined,
        },
        {
          url: 'https://scout.example.com/api/member/devices',
          method: 'GET',
          auth: expectAuth,
          contentType: undefined,
          body: undefined,
        },
        {
          url: 'https://scout.example.com/api/member/enroll-grant',
          method: 'POST',
          auth: expectAuth,
          contentType: 'application/json',
          body: '{}',
        },
        {
          url: 'https://scout.example.com/api/member/devices/42',
          method: 'DELETE',
          auth: expectAuth,
          contentType: undefined,
          body: undefined,
        },
      ],
    );

    // 非法设备 ID 应在本地被拒绝，不发出请求
    await assert.rejects(
      () => collector.revokeMemberDevice(0),
      (err) => err?.status === 400,
    );
    assert.equal(recorded.length, 7);

    // 远端 403 拒绝应透传状态码与错误文案
    nextHandler = () => ({
      ok: false,
      status: 403,
      text: async () => JSON.stringify({ error: '当前车队已关闭成员自助签发授权码' }),
    });
    await assert.rejects(
      () => collector.createMemberEnrollGrant(),
      (err) => err?.status === 403 && err.message === '当前车队已关闭成员自助签发授权码',
    );

    // 网络异常应包装为 502
    nextHandler = async () => {
      throw new Error('ECONNRESET');
    };
    await assert.rejects(
      () => collector.getTelegramStatus(),
      (err) => err?.status === 502 && /ECONNRESET/.test(err.message),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Magpie 方案 A1 双池结构化元信息、左侧摘要瓷贴与响应式样式契约', () => {
  const pageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../page');
  const html = fs.readFileSync(path.join(pageDir, 'dashboard.html'), 'utf8');
  const css = fs.readFileSync(path.join(pageDir, 'style.css'), 'utf8');
  const appSource = fs.readFileSync(path.join(pageDir, 'app.js'), 'utf8');

  for (const id of ['team-stat-1-val', 'team-stat-2-val', 'pool-gemini-tags', 'pool-claude-tags']) {
    assert.ok(html.includes(`id="${id}"`), `dashboard.html 必须包含 #${id}`);
  }
  assert.ok(css.includes('minmax(0, 0.98fr) minmax(0, 1.48fr) minmax(0, 0.86fr)'));
  assert.ok(css.includes('@media (max-width: 960px)'));
  assert.ok(css.includes('@media (max-width: 780px)'));
  assert.ok(!css.includes('@media (max-width: 920px)'), 'Magpie 3列→2列断点应为 780px，避免常规窗口提前折行');
  assert.match(css, /\.kpi-summary-val-row\s*\{[^}]*flex-direction:\s*column;/s);
  assert.ok(css.includes('@container (max-width: 310px)'));
  assert.match(css, /\.kpi-card-pools\s*\{[^}]*container-type:\s*inline-size;/s);
  const poolMetaRule = css.match(/\.pool-meta-sub\s*\{[^}]+\}/);
  assert.ok(poolMetaRule && poolMetaRule[0].includes('white-space: normal') && !poolMetaRule[0].includes('text-overflow: ellipsis'));
  const kpiCardRule = css.match(/\.kpi-card\s*\{[^}]+\}/);
  assert.ok(kpiCardRule && kpiCardRule[0].includes('justify-content: flex-start') && !kpiCardRule[0].includes('justify-content: space-between'));
  assert.match(css, /\.kpi-summary-grid\s*\{[^}]*margin-top:\s*auto;/s);
  assert.match(css, /\.pool-rows\s*\{[^}]*flex:\s*1;[^}]*justify-content:\s*space-between;/s);
  const magpie780Idx = css.indexOf('@media (max-width: 780px)');
  const magpieDesktopCss = css.slice(0, magpie780Idx);
  const magpie780Block = css.slice(magpie780Idx, css.indexOf('@media (max-width: 600px)'));
  assert.match(magpieDesktopCss, /\.kpi-card-metrics\s+\.kpi-mini-grid\s*\{[^}]*flex:\s*1;[^}]*grid-auto-rows:\s*1fr;/s);
  assert.match(magpieDesktopCss, /\.kpi-card-metrics\s+\.kpi-mini-item\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*justify-content:\s*center;/s);
  assert.match(magpie780Block, /\.kpi-card-metrics\s+\.kpi-mini-grid\s*\{[^}]*flex:\s*0\s+0\s+auto;[^}]*grid-auto-rows:\s*auto;/s);

  const webCss = fs.readFileSync(path.resolve(pageDir, '../../../web/static/css/style.css'), 'utf8');
  const web840Idx = webCss.indexOf('@media (max-width: 840px)');
  const web680Idx = webCss.indexOf('@media (max-width: 680px)');
  const web960Block = webCss.slice(webCss.indexOf('@media (max-width: 960px)'), web840Idx);
  assert.ok(web840Idx > 0 && web680Idx > web840Idx, 'Web CSS 应在 840px 折成 2 列且 680px 位于其后');
  assert.ok(!web960Block.includes('grid-template-columns: repeat(2, minmax(0, 1fr));\n  }'), 'Web CSS 不应在 960px 提前将 hero-grid 折成 2 列');
  assert.doesNotMatch(web960Block, /\.hero-grid:not\(\.is-single-pool\)/, 'Web CSS hero-grid 折叠应位于 840px 断点');
  const web680Block = webCss.slice(web680Idx, webCss.indexOf('@media (max-width: 860px)'));
  assert.match(web680Block, /\.hero-grid:not\(\.is-single-pool\)[^{]*\{[^}]*grid-template-columns:\s*1fr;/s, 'Web CSS <=680px 需匹配 :not(.is-single-pool) 优先级以覆盖 840px 两列规则');
  assert.match(webCss, /\.overview-stat-val-row\s*\{[^}]*flex-direction:\s*column;/s);

  const sandbox = {
    URL,
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Buffer,
    TextDecoder,
    globalThis: {},
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(appSource, sandbox);
  const helpers = sandbox.__agyScoutMagpiePage;
  const nowMs = Date.parse('2027-01-02T11:00:00Z');

  const gem = helpers.buildPoolMetaModel(
    {
      cost_usd: 251.2,
      reference_cap_usd: 2400,
      effective_cap_usd: 1957.86,
      implied_pool_usd: 1957.86,
      cap_source: 'calibrated',
      cap_confidence: 'blended',
      calibrated_sample_pct: 12,
      official_available: true,
      official_remaining_pct: 88,
      official_used_pct: 12,
      official_source: 'cli',
      official_reset_at: '2027-01-07T02:38:00Z',
      cycle_reset_at: '2027-01-01T23:57:00Z',
      cycle_reset_reason: 'official_refill',
    },
    nowMs,
  );
  assert.deepEqual(
    Array.from(gem.tags, (t) => t.label),
    ['CLI', '实测'],
  );
  assert.equal(gem.line1.spentText, '$251.20');
  assert.equal(gem.line1.capText, '$1,958');
  assert.equal(gem.line1.refPillText, '参 $2,400');
  assert.equal(gem.line1.hasClockIcon, true);
  assert.equal(gem.line1.resetIso, '2027-01-07T02:38:00Z');
  assert.match(gem.line1.rightText, /4天 15小时后重置/);
  assert.ok(gem.line2 && gem.line2.hasResetIcon);
  assert.match(gem.line2.leftText, /^上次重置 \d{2}\/\d{2} \d{2}:\d{2}（跟随重置）$/);
  assert.match(gem.line2.rightText, /^下次 \d{2}\/\d{2} \d{2}:\d{2}$/);

  const idleClaude = helpers.buildPoolMetaModel(
    {
      cost_usd: 0,
      reference_cap_usd: 50,
      effective_cap_usd: 50,
      cap_source: 'reference',
      official_available: true,
      official_remaining_pct: 100,
      official_used_pct: 0,
      official_source: 'cli',
    },
    nowMs,
  );
  assert.equal(idleClaude.line1.capText, '$50.00');
  assert.equal(idleClaude.line1.refPillText, '参考');
  assert.equal(idleClaude.line1.rightText, '待用量推算');
  assert.equal(idleClaude.line2, null, '闲置池无重置时间时不得渲染空白第二行');

  const overrideOnly = helpers.buildPoolMetaModel(
    {
      cost_usd: 10,
      reference_cap_usd: 200,
      effective_cap_usd: 700,
      cap_source: 'calibrated',
      cap_confidence: 'live',
      official_available: true,
      official_remaining_pct: 90,
      cycle_start_is_override: true,
      effective_cycle_start: '2027-01-01T00:00:00Z',
    },
    nowMs,
  );
  assert.ok(overrideOnly.tags.some((t) => t.label === '参考偏差'));
  assert.match(overrideOnly.line2.leftText, /^自 \d{2}\/\d{2} \d{2}:\d{2} 起算$/);
  assert.equal(overrideOnly.line2.rightText, '');

  const todayLedger = helpers.buildPoolMetaModel(
    {
      window: 'today',
      cost_usd: 12.5,
      effective_cap_usd: 46.67,
      official_available: false,
    },
    nowMs,
  );
  assert.equal(todayLedger.line1.ledgerLabel, '自然日账单');
  assert.equal(todayLedger.line1.spentText, '');
  assert.equal(todayLedger.line1.rightText, '不随周重置清零');
  assert.equal(todayLedger.line2, null);

  const monthLedger = helpers.buildPoolMetaModel(
    {
      window: '30d',
      cost_usd: 1234.5,
      effective_cap_usd: 9600,
      official_available: false,
    },
    nowMs,
  );
  assert.equal(monthLedger.line1.ledgerLabel, '纯账单记录');
  assert.equal(monthLedger.line1.spentText, '');
  assert.equal(monthLedger.line1.refPillText, '参月均 $9,600');
  assert.equal(monthLedger.line1.rightText, '不触发 Bot 告警');

  // refreshSinglePoolCountdown: 无倒计时池不得写入 innerHTML / title / tags
  let writes = 0;
  const makeTrackedEl = () => {
    let html = 'original';
    let title = 'original-title';
    return {
      get innerHTML() { return html; },
      set innerHTML(v) { writes += 1; html = v; },
      get title() { return title; },
      set title(v) { writes += 1; title = v; },
      querySelector: () => null,
    };
  };
  const idleMetaEl = makeTrackedEl();
  const idleTagsEl = makeTrackedEl();
  assert.equal(
    helpers.refreshSinglePoolCountdown(idleMetaEl, { official_available: false, cost_usd: 0, reference_cap_usd: 50 }, idleTagsEl, nowMs),
    false,
  );
  assert.equal(writes, 0, '无倒计时池调用 refreshSinglePoolCountdown 时不得发生任何 DOM 写入');

  // 有倒计时且存在 [data-reset-iso] 时只更新文本与 title，不得重写 innerHTML
  let cdWrites = 0;
  let innerWrites = 0;
  let titleWrites = 0;
  const fakeCdEl = {
    textContent: 'old',
    dataset: { resetIso: '2027-01-07T02:38:00Z' },
  };
  const activeMetaEl = {
    get innerHTML() { return 'kept'; },
    set innerHTML(_) { innerWrites += 1; },
    get title() { return 'old-title'; },
    set title(_) { titleWrites += 1; },
    querySelector: (sel) => (sel === '[data-reset-iso]' ? fakeCdEl : null),
  };
  assert.equal(
    helpers.refreshSinglePoolCountdown(
      activeMetaEl,
      {
        official_available: true,
        official_remaining_pct: 88,
        official_reset_at: '2027-01-07T02:38:00Z',
        cost_usd: 251.2,
        reference_cap_usd: 2400,
      },
      null,
      nowMs,
    ),
    true,
  );
  cdWrites = fakeCdEl.textContent !== 'old' ? 1 : 0;
  assert.equal(innerWrites, 0, '存在倒计时节点时不得重建 innerHTML');
  assert.equal(cdWrites, 1);
  assert.equal(titleWrites, 1);
  assert.match(fakeCdEl.textContent, /4天 15小时后重置/);

  // resolveTeamSummaryTiles: 静态参考额优先读 reference_cap_usd（而非有效估算 pool_cap_usd）
  const dynamicTiles = helpers.resolveTeamSummaryTiles(
    {
      total_cost_usd: 274.52,
      effective_cap_source: 'mixed',
      effective_pool_cap_usd: 1873.21,
      pool_cap_usd: 1873.21,
      reference_cap_usd: 2450,
      enabled_members: 4,
    },
    4,
    false,
    false,
  );
  assert.equal(dynamicTiles.stat1Label, '剩余估算');
  assert.equal(dynamicTiles.stat1Val, '$1,598.69');
  assert.equal(dynamicTiles.stat1Sub, '参 $2,450');
  assert.ok(
    dynamicTiles.capSubTitle.includes('Gemini 与 Claude/GPT 池校准状态不同') &&
      dynamicTiles.capSubTitle.includes('静态参考满池 $2450.00'),
    `mixed capSubTitle 应同时包含混合说明与静态参考满池，实际: ${dynamicTiles.capSubTitle}`,
  );
  assert.equal(dynamicTiles.stat2Label, '人均已用');
  assert.equal(dynamicTiles.stat2Val, '$68.63');
  assert.equal(dynamicTiles.stat2Sub, '4 人均摊');

  const calTiles = helpers.resolveTeamSummaryTiles(
    {
      total_cost_usd: 200,
      effective_cap_source: 'calibrated',
      effective_pool_cap_usd: 2000,
      pool_cap_usd: 2000,
      reference_cap_usd: 2450,
      enabled_members: 4,
    },
    4,
    false,
    false,
  );
  assert.equal(calTiles.capSubTitle, '静态参考满池 $2450.00');
  assert.ok(appSource.includes('capSubEl.title = tiles.capSubTitle;'), 'renderDashboard 应复用 tiles.capSubTitle');

  const fallbackTiles = helpers.resolveTeamSummaryTiles(
    {
      total_cost_usd: 100,
      effective_cap_source: 'reference',
      pool_cap_usd: 2450,
      enabled_members: 2,
    },
    2,
    false,
    false,
  );
  assert.equal(fallbackTiles.stat1Label, '剩余参考');
  assert.equal(fallbackTiles.stat1Sub, '满池 $2,450');
  assert.equal(fallbackTiles.capSubTitle, '');

  const ledgerTiles = helpers.resolveTeamSummaryTiles(
    {
      total_cost_usd: 120,
      pool_cap_usd: 350,
      enabled_members: 4,
    },
    4,
    true,
    true,
  );
  assert.equal(ledgerTiles.stat1Label, '人均消耗');
  assert.equal(ledgerTiles.stat2Label, '参考日均');
  assert.equal(ledgerTiles.stat2Val, '$350');
  assert.equal(ledgerTiles.stat2Sub, '仅供参考');
});
