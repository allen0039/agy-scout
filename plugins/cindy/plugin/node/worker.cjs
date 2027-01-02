'use strict';

// JSON-RPC 2.0 stdio entry point for the Cindy AGY Scout resident Node Worker.
// stdout MUST carry only single-line JSON-RPC 2.0 messages (< 240 KiB); logs go to stderr only.
const readline = require('node:readline');
const { createCollector } = require('./collector.cjs');
const { buildCompactSnapshot, sanitizeForJsonRpc } = require('./protocol.cjs');

const MAX_STDOUT_LINE_BYTES = 240 * 1024;

function writeMessage(msg) {
  let payload = sanitizeForJsonRpc(msg);
  let line = JSON.stringify(payload);
  if (Buffer.byteLength(line, 'utf8') > MAX_STDOUT_LINE_BYTES && payload && payload.params && payload.params.snapshot) {
    payload = { ...payload, params: { ...payload.params, snapshot: buildCompactSnapshot(payload.params.snapshot) } };
    line = JSON.stringify(payload);
  }
  if (Buffer.byteLength(line, 'utf8') > MAX_STDOUT_LINE_BYTES && payload && payload.result && payload.result.snapshot) {
    payload = { ...payload, result: { ...payload.result, snapshot: buildCompactSnapshot(payload.result.snapshot) } };
    line = JSON.stringify(payload);
  }
  process.stdout.write(`${line}\n`);
}

function logErr(message) {
  process.stderr.write(`[agy-scout] ${String(message || 'error')}\n`);
}

function readHostSecret(request, key) {
  const secrets = request && request.cindy && request.cindy.secrets;
  if (!secrets || typeof secrets !== 'object') return '';
  const val = secrets[key];
  return typeof val === 'string' ? val.trim() : '';
}

const collector = createCollector({
  onStateChange(snapshot) {
    writeMessage({
      jsonrpc: '2.0',
      method: 'state/changed',
      params: { snapshot },
    });
  },
});

async function handleRequest(request) {
  const method = request && typeof request.method === 'string' ? request.method : '';
  const params = request && request.params && typeof request.params === 'object' ? request.params : {};

  switch (method) {
    case 'config/updatePrefs':
      return collector.updatePrefs(params);

    case 'auth/join': {
      // Security: carpool_code is injected strictly by the host into request.cindy.secrets
      const carpoolCode = readHostSecret(request, 'carpool_code');
      if (!carpoolCode) {
        throw new Error('Carpool code is not saved yet. Save it in Plugin Settings first.');
      }
      return collector.joinWithCode(params, carpoolCode);
    }

    case 'auth/rebind': {
      const carpoolCode = readHostSecret(request, 'carpool_code');
      const enrollToken = readHostSecret(request, 'enroll_token');
      if (!carpoolCode) {
        throw new Error('Carpool code is not saved yet. Save it in Plugin Settings first.');
      }
      if (!enrollToken) {
        throw new Error('One-time enroll token is missing. Enter it before rebinding.');
      }
      return collector.rebindWithGrant(params, carpoolCode, enrollToken);
    }

    case 'auth/disconnect':
      return collector.disconnect();

    case 'state/get':
      return collector.getState();

    case 'sync/run':
      return collector.syncNow(params);

    case 'sync/official':
      return collector.syncOfficialQuota(params);

    case 'dashboard/fetch':
      return collector.fetchDashboard(params);

    case 'prefs/setDisplayMode':
      return collector.setDisplayMode(params.displayMode);

    case 'prefs/togglePaused':
      return collector.togglePaused(params.paused);

    case 'telegram/status':
      return collector.getTelegramStatus();

    case 'telegram/bindToken':
      return collector.createTelegramBindToken();

    case 'telegram/updatePrefs':
      return collector.updateTelegramPrefs(params);

    case 'telegram/unbind':
      return collector.unbindTelegram();

    case 'devices/list':
      return collector.listMemberDevices();

    case 'devices/enrollGrant':
      return collector.createMemberEnrollGrant();

    case 'devices/revoke':
      return collector.revokeMemberDevice(params && (params.tokenId ?? params.token_id));

    default: {
      const err = new Error(`Method not found: ${method}`);
      err.rpcCode = -32601;
      throw err;
    }
  }
}

collector.start();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (rawLine) => {
  const line = rawLine.trim();
  if (!line) return;

  let req;
  try {
    req = JSON.parse(line);
  } catch (err) {
    logErr(`Invalid JSON-RPC line: ${err.message}`);
    return;
  }

  const id = req && Object.prototype.hasOwnProperty.call(req, 'id') ? req.id : null;
  if (id === null || id === undefined) {
    return;
  }

  handleRequest(req)
    .then((result) => {
      writeMessage({ jsonrpc: '2.0', id, result });
    })
    .catch((err) => {
      const code = err && typeof err.rpcCode === 'number' ? err.rpcCode : -32000;
      const msg = err instanceof Error ? err.message : String(err);
      writeMessage({ jsonrpc: '2.0', id, error: { code, message: msg } });
    });
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    collector.dispose();
  } catch {
    // Ignore dispose errors on shutdown
  }
  try {
    rl.close();
  } catch {
    // Ignore readline close error
  }
  process.exit(0);
}

rl.on('close', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
