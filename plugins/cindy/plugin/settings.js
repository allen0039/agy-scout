(function () {
  'use strict';

  const CHANNEL_NAME = 'agy-scout';
  const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;
  const $ = (id) => document.getElementById(id);

  let locale = 'zh-CN';
  let secretSaved = false;
  let secretTail = '';
  let reqCounter = 0;
  const pendingReplies = new Map();

  const COPY = {
    zh: {
      server: '拼车服务端地址',
      email: '我的 Google 邮箱',
      code: '拼车码',
      interval: '后台同步间隔（秒）',
      intervalHint: '10–300 秒，默认 15 秒。',
      codeHint: '仅保存至系统安全保险库，不写入普通配置。',
      codeKeepPlaceholder: '已保存（留空保留原拼车码）',
      saved: (tail) => (tail ? `已保存 · ****${tail}` : '已保存'),
      unsaved: '未保存',
      statusbar: '状态栏显示 7d 额度摘要',
      official: '自动低频上传官方余量（≥30 分钟 / 到点补查 / 空闲 60 分钟兜底）',
      paused: '暂停上报（仅心跳）',
      save: '保存并连接',
      saving: '正在保存…',
      disconnect: '清除凭据并断开',
      rebindLabel: '设备重绑（仅 401 失效或换设备时使用）',
      rebindBtn: '使用授权码重绑',
      rebindHint: '授权码提交后仅临时注入并立即清除，不会持久保存。',
      errMissingServer: '请填写有效的服务端地址（如 gg.example.com）。',
      errMissingEmail: '请填写有效的 Google 邮箱。',
      errMissingCode: '首次连接请填写拼车码。',
      errMissingEnroll: '请先输入管理员签发的一次性授权码（agys_enr_...）。',
      savedOk: '配置已保存。',
      connectedOk: '已保存并成功连接车队。',
      reboundOk: '设备重绑成功。',
      disconnectedOk: '已清除拼车码并断开连接。',
      timeoutHint: '已保存，但后台节点暂未响应，请稍后打开主看板刷新。',
    },
    en: {
      server: 'Carpool Server URL',
      email: 'Google Email',
      code: 'Carpool Code',
      interval: 'Background Sync Interval (s)',
      intervalHint: '10–300 seconds, default 15.',
      codeHint: 'Stored strictly in the OS safe vault, never in /kv.',
      codeKeepPlaceholder: 'Saved (leave blank to keep existing)',
      saved: (tail) => (tail ? `Saved · ****${tail}` : 'Saved'),
      unsaved: 'Not saved',
      statusbar: 'Show 7d summary in status bar',
      official: 'Auto-sync official quota (≥30m / reset / 60m idle)',
      paused: 'Pause uploads (heartbeat only)',
      save: 'Save & Connect',
      saving: 'Saving…',
      disconnect: 'Clear Secret & Disconnect',
      rebindLabel: 'Rebind Device (for 401 revoked or new device)',
      rebindBtn: 'Rebind with Token',
      rebindHint: 'Token is injected once for rebinding and cleared immediately.',
      errMissingServer: 'Please enter a valid server URL (e.g. gg.example.com).',
      errMissingEmail: 'Please enter a valid Google email.',
      errMissingCode: 'Please enter your carpool code for initial setup.',
      errMissingEnroll: 'Please enter the admin-issued one-time enroll token.',
      savedOk: 'Settings saved.',
      connectedOk: 'Saved and connected to carpool.',
      reboundOk: 'Device rebound successfully.',
      disconnectedOk: 'Secret cleared and disconnected.',
      timeoutHint: 'Saved, but background worker did not respond yet. Open the dashboard to refresh.',
    },
  };

  function t() {
    return String(locale || '').toLowerCase().startsWith('zh') ? COPY.zh : COPY.en;
  }

  function applyLocale() {
    const c = t();
    $('lbl-server').textContent = c.server;
    $('lbl-email').textContent = c.email;
    $('lbl-code').textContent = c.code;
    $('lbl-interval').textContent = c.interval;
    $('interval-hint').textContent = c.intervalHint;
    $('code-hint').textContent = c.codeHint;
    $('lbl-statusbar').textContent = c.statusbar;
    $('lbl-official').textContent = c.official;
    $('lbl-paused').textContent = c.paused;
    $('btn-save').textContent = c.save;
    $('btn-disconnect').textContent = c.disconnect;
    $('lbl-rebind').textContent = c.rebindLabel;
    $('btn-rebind').textContent = c.rebindBtn;
    $('rebind-hint').textContent = c.rebindHint;
    updateCodeBadge();
  }

  function updateCodeBadge() {
    const c = t();
    const badge = $('code-status');
    const input = $('carpoolCode');
    if (secretSaved) {
      badge.textContent = c.saved(secretTail);
      badge.classList.add('ok');
      input.placeholder = c.codeKeepPlaceholder;
    } else {
      badge.textContent = c.unsaved;
      badge.classList.remove('ok');
      input.placeholder = 'AGYS-XXXX-XXXX-XXXX';
    }
  }

  function showNotice(text, tone) {
    const el = $('notice');
    el.textContent = text;
    el.className = `notice ${tone}`;
  }

  function normalizeServerUrl(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    return (/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`).replace(/\/+$/, '');
  }

  function normalizeEmail(raw) {
    return String(raw || '').trim().toLowerCase();
  }

  function isValidEmail(raw) {
    const e = normalizeEmail(raw);
    return e.length >= 5 && e.includes('@') && e.includes('.') && !/\s/.test(e);
  }

  async function notifyBrain(payload, timeoutMs = 25000) {
    await fetch('/wake').catch(() => {});
    if (!bc) return null;
    const reqId = `set-${Date.now()}-${++reqCounter}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingReplies.delete(reqId);
        reject(new Error('__TIMEOUT__'));
      }, timeoutMs);
      pendingReplies.set(reqId, { resolve, reject, timer });
      try {
        bc.postMessage({ ...payload, reqId });
      } catch (err) {
        clearTimeout(timer);
        pendingReplies.delete(reqId);
        reject(err);
      }
    });
  }

  if (bc) {
    bc.onmessage = (event) => {
      const msg = event && event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'locale-changed' && msg.locale) {
        locale = msg.locale;
        applyLocale();
        return;
      }
      if (msg.type === 'rpc-reply' && msg.reqId && pendingReplies.has(msg.reqId)) {
        const entry = pendingReplies.get(msg.reqId);
        pendingReplies.delete(msg.reqId);
        clearTimeout(entry.timer);
        if (msg.ok) entry.resolve(msg.result);
        else entry.reject(new Error(msg.error || 'Operation failed'));
      }
    };
  }

  async function loadSecrets() {
    try {
      const resp = await fetch('/secrets');
      if (!resp.ok) return;
      const list = await resp.json();
      secretSaved = false;
      secretTail = '';
      if (Array.isArray(list)) {
        const found = list.find((item) => item && item.key === 'carpool_code');
        if (found) {
          secretSaved = Boolean(found.saved);
          secretTail = found.tail || '';
        }
      }
      updateCodeBadge();
    } catch {
      // Ignore
    }
  }

  async function loadAll() {
    try {
      const ctxResp = await fetch('/app-context');
      if (ctxResp.ok) {
        const ctx = await ctxResp.json();
        if (ctx && ctx.context) {
          locale = ctx.context.uiLocale || ctx.context.locale || locale;
        }
      }
    } catch {
      // Keep default locale
    }
    applyLocale();

    try {
      const kvResp = await fetch('/kv');
      if (kvResp.ok) {
        const cfg = (await kvResp.json()) || {};
        $('serverUrl').value = cfg.server_url || '';
        $('email').value = cfg.email || '';
        $('syncIntervalSec').value = String(cfg.sync_interval_sec || 15);
        $('statusBarEnabled').checked = cfg.status_bar_enabled !== false;
        $('syncOfficialQuota').checked = Boolean(cfg.sync_official_quota);
        $('paused').checked = Boolean(cfg.paused);
      }
    } catch {
      // Keep defaults
    }
    await loadSecrets();
  }

  function setBusy(busy) {
    $('btn-save').disabled = busy;
    $('btn-disconnect').disabled = busy;
    $('btn-rebind').disabled = busy;
    $('btn-save').textContent = busy ? t().saving : t().save;
  }

  $('settings-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const c = t();
    const serverUrl = normalizeServerUrl($('serverUrl').value);
    const email = normalizeEmail($('email').value);
    const rawCode = $('carpoolCode').value.trim();
    const rawInterval = Number($('syncIntervalSec').value);
    const syncIntervalSec = Number.isFinite(rawInterval)
      ? Math.max(10, Math.min(300, Math.round(rawInterval)))
      : 15;

    if (serverUrl && !/^https?:\/\/[^/\s]+/i.test(serverUrl)) {
      showNotice(c.errMissingServer, 'err');
      return;
    }
    if (email && !isValidEmail(email)) {
      showNotice(c.errMissingEmail, 'err');
      return;
    }
    if (serverUrl && email && !rawCode && !secretSaved) {
      showNotice(c.errMissingCode, 'err');
      return;
    }

    setBusy(true);
    try {
      if (rawCode) {
        const secResp = await fetch('/secrets/carpool_code', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ value: rawCode }),
        });
        if (!secResp.ok) {
          throw new Error(`Failed to save secret (HTTP ${secResp.status})`);
        }
        $('carpoolCode').value = '';
        await loadSecrets();
      }

      // Security: strictly exclude carpoolCode / tokens from /kv
      const kvBody = {
        server_url: serverUrl,
        email,
        sync_interval_sec: syncIntervalSec,
        paused: $('paused').checked,
        status_bar_enabled: $('statusBarEnabled').checked,
        sync_official_quota: $('syncOfficialQuota').checked,
      };
      const kvResp = await fetch('/kv', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(kvBody),
      });
      if (!kvResp.ok) {
        throw new Error(`Failed to save settings (HTTP ${kvResp.status})`);
      }

      const shouldJoin = Boolean(serverUrl && email && secretSaved);
      try {
        await notifyBrain({ type: 'config-updated', triggerJoin: shouldJoin });
        showNotice(shouldJoin ? c.connectedOk : c.savedOk, 'ok');
      } catch (err) {
        if (err && err.message === '__TIMEOUT__') {
          showNotice(c.timeoutHint, 'err');
        } else {
          showNotice(err.message || c.savedOk, 'err');
        }
      }
    } catch (err) {
      showNotice(err.message || String(err), 'err');
    } finally {
      setBusy(false);
    }
  });

  $('btn-rebind').addEventListener('click', async () => {
    const c = t();
    const token = $('enrollToken').value.trim();
    if (!token) {
      showNotice(c.errMissingEnroll, 'err');
      return;
    }
    if (!secretSaved) {
      showNotice(c.errMissingCode, 'err');
      return;
    }

    setBusy(true);
    let storedTemp = false;
    try {
      const putResp = await fetch('/secrets/enroll_token', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: token }),
      });
      if (!putResp.ok) {
        throw new Error(`Failed to stage enroll token (HTTP ${putResp.status})`);
      }
      storedTemp = true;
      $('enrollToken').value = '';
      await notifyBrain({ type: 'config-updated', triggerRebind: true }, 30000);
      showNotice(c.reboundOk, 'ok');
    } catch (err) {
      showNotice(err && err.message === '__TIMEOUT__' ? c.timeoutHint : (err.message || String(err)), 'err');
    } finally {
      // Always clear one-time enroll token immediately after rebind attempt
      if (storedTemp) {
        await fetch('/secrets/enroll_token', { method: 'DELETE' }).catch(() => {});
      }
      setBusy(false);
    }
  });

  $('btn-disconnect').addEventListener('click', async () => {
    const c = t();
    setBusy(true);
    try {
      await fetch('/secrets/carpool_code', { method: 'DELETE' }).catch(() => {});
      await loadSecrets();
      try {
        await notifyBrain({ type: 'rpc', method: 'auth/disconnect' });
      } catch {
        // Ignore if worker not awake
      }
      showNotice(c.disconnectedOk, 'ok');
    } finally {
      setBusy(false);
    }
  });

  void loadAll();
})();
