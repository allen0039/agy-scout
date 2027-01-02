/* agy-scout Web Console (read-only viewer + multi-carpool owner console) */
(function () {
  const U = window.ScoutUtils;
  const state = {
    auth: null,
    serverVersion: "",
    authGeneration: 0,
    carpoolGeneration: 0,
    fetchController: null,
    loginMode: "viewer",
    activeTab: "dashboard",
    windowKey: "7d",
    displayMode: "remaining",
    lastDashboardCache: null,
    dashboardFetchSeq: 0,
    poolFilter: "all",
    themeMode: "auto",
    members: [],
    pricing: [],
    rules: [],
    overrides: [],
    carpools: [],
    currentCarpool: null,
    revealedCode: null,
    revealedCarpoolId: 0,
    switchingCarpool: false,
    reconcilingTenant: false,
    tenantUnconfirmed: false,
    switchOpSeq: 0,
    codeGeneration: 0,
    codeFetchController: null,
    rotatingCode: false,
    deletingCarpool: false,
    tgFormHydratedCarpoolId: 0,
  };

  function setTelegramFormDisabled(disabled) {
    const form = $("tg-form");
    if (!form) return;
    form.querySelectorAll("input, select, button").forEach((el) => {
      el.disabled = Boolean(disabled);
    });
  }

  function resetTelegramFormFields() {
    if ($("tg-enabled")) $("tg-enabled").checked = false;
    if ($("tg-allow-code-bind")) $("tg-allow-code-bind").checked = false;
    if ($("tg-digest-enabled")) $("tg-digest-enabled").checked = false;
    for (const id of ["tg-token", "tg-group-chat", "tg-admin-chat", "tg-muted-until", "tg-mute-preset", "tg-digest-hour", "tg-gap-pct", "tg-thresholds", "tg-silent-start", "tg-silent-end"]) {
      const node = $(id);
      if (node) node.value = "";
    }
    if ($("tg-warn-target")) $("tg-warn-target").value = "admin";
    if ($("tg-critical-target")) $("tg-critical-target").value = "both";
    if ($("tg-digest-target")) $("tg-digest-target").value = "group";
  }

  function $(id) { return document.getElementById(id); }

  function openModal(title, bodyNode) {
    $("modal-title").textContent = title;
    const b = $("modal-body");
    U.clear(b);
    b.appendChild(bodyNode);
    $("modal-backdrop").classList.remove("hidden");
  }
  function closeModal() {
    const b = $("modal-body");
    if (b) U.clear(b);
    $("modal-backdrop").classList.add("hidden");
  }

  const THEME_STORAGE_KEY = "agy_scout_theme";
  const THEME_ORDER = ["auto", "dark", "light"];
  const THEME_LABELS = { auto: "自动", dark: "深色", light: "浅色" };

  function loadThemePreference() {
    try {
      const v = window.localStorage.getItem(THEME_STORAGE_KEY);
      return THEME_ORDER.includes(v) ? v : "auto";
    } catch (_) {
      return "auto";
    }
  }

  function applyTheme(mode) {
    const m = THEME_ORDER.includes(mode) ? mode : "auto";
    if (m === "auto") {
      document.documentElement.removeAttribute("data-theme");
    } else {
      document.documentElement.setAttribute("data-theme", m);
    }
    const label = THEME_LABELS[m];
    for (const id of ["btn-theme-toggle", "btn-login-theme-toggle"]) {
      const btn = $(id);
      if (btn) {
        btn.textContent = label;
        btn.setAttribute("title", "主题模式：" + label + "（点击切换）");
      }
    }
  }

  function cycleTheme() {
    const cur = THEME_ORDER.includes(state.themeMode) ? state.themeMode : "auto";
    const next = THEME_ORDER[(THEME_ORDER.indexOf(cur) + 1) % THEME_ORDER.length];
    state.themeMode = next;
    try { window.localStorage.setItem(THEME_STORAGE_KEY, next); } catch (_) {}
    applyTheme(next);
  }

  function resolveCapTag(capSource) {
    if (capSource === "calibrated") return "实测";
    if (capSource === "estimated") return "推算";
    if (capSource === "mixed") return "混合";
    return "参考";
  }

  function describeCapSource(capSource, capConfidence, samplePct) {
    if (capSource === "mixed") {
      return "Gemini 与 Claude/GPT 池校准状态不同，请查看各池独立标记";
    }
    const pct = Number.isFinite(Number(samplePct)) && Number(samplePct) > 0
      ? ("样本 " + Number(samplePct).toFixed(1) + "%")
      : "";
    if (capSource === "calibrated") {
      if (capConfidence === "blended") return pct ? ("实测（" + pct + " · 融合历史基线）") : "实测（融合历史基线）";
      return pct ? ("实测（" + pct + "）") : "实测";
    }
    if (capSource === "estimated") {
      if (capConfidence === "historical") return "沿用上周期历史基线";
      if (capConfidence === "blended") return pct ? ("推算（" + pct + " · 融合历史基线）") : "推算（融合历史基线）";
      if (capConfidence === "early") return pct ? ("推算（" + pct + "）") : "早期推算";
      return pct ? ("推算（" + pct + "）") : "推算";
    }
    return "参考容量";
  }

  const CAP_MISMATCH_TOOLTIP = "当前实测池容与预设参考上限偏差超过 2.5 倍，建议检查是否存在未上报设备或调整池参考上限";

  function formatCapConfidenceLabel(conf) {
    const c = String(conf || "").trim().toLowerCase();
    if (c === "live") return "实时";
    if (c === "blended") return "融合";
    if (c === "early") return "早期样本";
    if (c === "historical") return "沿用基线";
    if (c === "reference") return "参考";
    return "";
  }

  function formatOfficialSourceLabel(src) {
    const s = String(src || "").trim().toLowerCase();
    if (s === "cli" || s === "official_agy_usage") return "CLI";
    if (s === "manual" || s === "manual_official") return "手填";
    if (s === "tg") return "TG";
    return "";
  }

  function hasCapMismatch(pool) {
    const conf = String((pool && pool.cap_confidence) || "");
    if (conf !== "live" && conf !== "blended") return false;
    const ref = Number((pool && pool.reference_cap_usd) || 0);
    const eff = Number((pool && pool.effective_cap_usd) || 0);
    if (!Number.isFinite(ref) || !Number.isFinite(eff) || ref <= 0 || eff <= 0) return false;
    const ratio = eff / ref;
    return ratio > 2.5 || ratio < 0.4;
  }

  function fmtUsdRef(v) {
    const n = Number(v || 0);
    if (!Number.isFinite(n) || n <= 0) return "$0";
    if (Math.abs(n - Math.round(n)) < 0.005) return "$" + Math.round(n);
    return "$" + n.toFixed(2);
  }

  function fmtCommaInt(n) {
    return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }

  function fmtUsdComma(v) {
    const n = Number(v || 0);
    if (!Number.isFinite(n) || n <= 0) return "$0.00";
    if (n < 0.01) return "$" + n.toFixed(4);
    const parts = n.toFixed(2).split(".");
    return "$" + parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "." + parts[1];
  }

  function fmtUsdPoolCap(v) {
    const n = Number(v || 0);
    if (!Number.isFinite(n) || n <= 0) return "$0.00";
    if (n >= 100) return "$" + fmtCommaInt(n);
    return U.fmtUSD(n);
  }

  function fmtUsdRefPill(v) {
    const n = Number(v || 0);
    if (!Number.isFinite(n) || n <= 0) return "$0";
    if (n >= 100) return "$" + fmtCommaInt(n);
    if (Math.abs(n - Math.round(n)) < 0.005) return "$" + Math.round(n);
    return "$" + n.toFixed(2);
  }

  function fmtResetCountdownLabel(iso) {
    const raw = U.fmtCountdown(iso);
    if (!raw || raw === "未知" || raw === "即将重置" || raw.endsWith("重置")) return raw;
    return raw.endsWith("后") ? raw + "重置" : raw;
  }

  function makeSvgIcon(kind) {
    if (typeof document === "undefined" || typeof document.createElementNS !== "function") return null;
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("class", "pool-meta-icon");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.5");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    const add = (tag, attrs) => {
      const node = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
      svg.appendChild(node);
    };
    if (kind === "clock") {
      add("circle", { cx: "8", cy: "8", r: "6" });
      add("path", { d: "M8 4.6V8l2.3 1.4" });
    } else if (kind === "reset") {
      add("path", { d: "M13.2 8a5.2 5.2 0 1 1-1.5-3.7" });
      add("path", { d: "M13.2 2.8v2.7h-2.7" });
    } else {
      add("circle", { cx: "8", cy: "8", r: "6" });
      add("path", { d: "M8 7.2v3.6" });
      add("path", { d: "M8 5.1h.01" });
    }
    return svg;
  }

  function buildPoolDiagnosticTooltip(p, isLedger, resetAbs) {
    const isToday = p.window_key === "today";
    const is30d = p.window_key === "30d";
    const parts = [];
    if (isLedger) {
      parts.push(isToday ? "今日自然日账单（不随周重置清零）" : is30d ? "30d 纯账单记录（不触发 Bot 告警）" : "账单统计");
      if (p.cycle_reset_at) {
        const cr = U.fmtResetShort(p.cycle_reset_at);
        if (cr) {
          const verb = p.cycle_reset_reason === "official_refill"
            ? "跟随重置"
            : (p.cycle_reset_reason === "official_rollover" ? "自然重置" : "手动归零");
          parts.push("已于 " + cr + " " + verb);
        }
      }
      return parts.join(" · ");
    }
    const spent = Number(p.spent_usd || 0);
    const refCap = Number(p.reference_cap_usd || 0);
    const effCap = Number(p.effective_cap_usd || 0);
    const isCal = p.cap_source === "calibrated";
    const isEst = p.cap_source === "estimated";
    const confLabel = formatCapConfidenceLabel(p.cap_confidence);
    parts.push("已报 " + U.fmtUSD(spent));
    if (Number.isFinite(refCap) && refCap > 0) parts.push("参考 " + fmtUsdRef(refCap));
    if ((isCal || isEst) && Number.isFinite(effCap) && effCap > 0) {
      const capVerb = isCal ? "实测" : (p.cap_confidence === "historical" ? "沿用" : "推算");
      const samplePct = Number.isFinite(Number(p.calibrated_sample_pct)) && Number(p.calibrated_sample_pct) > 0
        ? "样本 " + Number(p.calibrated_sample_pct).toFixed(1) + "%"
        : "";
      const detail = [confLabel, samplePct].filter(Boolean).join(" · ");
      parts.push(capVerb + " ≈ " + fmtUsdRef(effCap) + (detail ? "（" + detail + "）" : ""));
    }
    if (p.cycle_start_is_override && p.effective_cycle_start) {
      const cs = U.fmtResetShort(p.effective_cycle_start);
      if (cs) parts.push("自 " + cs + " 起算");
    }
    if (p.cycle_reset_at) {
      const cr = U.fmtResetShort(p.cycle_reset_at);
      if (cr) {
        const verb = p.cycle_reset_reason === "official_refill"
          ? "跟随重置"
          : (p.cycle_reset_reason === "official_rollover" ? "自然重置" : "手动归零");
        parts.push("上次重置 " + cr + "（" + verb + "）");
      }
    }
    if (resetAbs) parts.push("重置 " + resetAbs);
    const srcLabel = formatOfficialSourceLabel(p.official_source);
    if (srcLabel) parts.push(srcLabel);
    return parts.join(" · ");
  }

  function buildPoolMetaFooter(p, isLedger, resetAbs, fullTooltip) {
    const isToday = p.window_key === "today";
    const cycleResetAbs = p.cycle_reset_at ? U.fmtResetShort(p.cycle_reset_at) : "";
    const cycleResetVerb = p.cycle_reset_reason === "official_refill"
      ? "跟随重置"
      : (p.cycle_reset_reason === "official_rollover" ? "自然重置" : "手动归零");
    const cycleStartShort = p.cycle_start_is_override && p.effective_cycle_start
      ? U.fmtResetShort(p.effective_cycle_start)
      : "";

    let line1;
    let line2 = null;

    if (isLedger) {
      const effCap = Number(p.effective_cap_usd || 0);
      const refPillText = effCap > 0
        ? (isToday ? "参日均 " : "参月均 ") + fmtUsdRefPill(effCap)
        : "";
      line1 = U.el("div", { class: "pool-meta-line" }, [
        U.el("span", { class: "pool-meta-left" }, [
          U.el("span", { class: "pool-meta-cap", text: isToday ? "自然日账单" : "纯账单记录" }),
          refPillText
            ? U.el("span", { class: "pool-meta-ref-pill", text: refPillText, title: "仅供参考，不作为默认告警上限" })
            : null,
        ]),
        U.el("span", {
          class: "pool-meta-right",
          text: isToday ? "不随周重置清零" : "不触发 Bot 告警",
        }),
      ]);
      const l2Left = cycleResetAbs
        ? "上次重置 " + cycleResetAbs + "（" + cycleResetVerb + "）"
        : (p.window_start ? "统计起点 " + U.fmtResetShort(p.window_start) : "");
      if (l2Left) {
        line2 = U.el("div", { class: "pool-meta-line pool-meta-line2" }, [
          U.el("span", { class: "pool-meta-left" }, [
            makeSvgIcon("reset"),
            U.el("span", { text: l2Left }),
          ]),
        ]);
      }
    } else {
      const spent = Number(p.spent_usd || 0);
      const refCap = Number(p.reference_cap_usd || 0);
      const effCap = Number(p.effective_cap_usd || 0);
      const isCal = p.cap_source === "calibrated";
      const isEst = p.cap_source === "estimated";
      const hasDynamicCap = isCal || isEst;
      const displayCap = hasDynamicCap && effCap > 0 ? effCap : refCap;
      const refPillText = hasDynamicCap && refCap > 0 && Math.abs(displayCap - refCap) > 0.5
        ? "参 " + fmtUsdRefPill(refCap)
        : (!hasDynamicCap && refCap > 0 ? "参考" : "");

      let rightNode;
      if (p.reset_time) {
        rightNode = U.el("span", { class: "pool-meta-right", title: resetAbs ? "重置时间：" + resetAbs : "" }, [
          makeSvgIcon("clock"),
          U.el("span", {
            text: fmtResetCountdownLabel(p.reset_time),
            "data-reset-iso": p.reset_time,
          }),
        ]);
      } else if (p.has_official_snapshot && !hasDynamicCap) {
        rightNode = U.el("span", { class: "pool-meta-right", text: "待用量推算" });
      } else if (p.has_official_snapshot) {
        rightNode = U.el("span", { class: "pool-meta-right", text: "实时校准" });
      } else {
        rightNode = U.el("span", { class: "pool-meta-right", text: "待上传官方余量" });
      }

      line1 = U.el("div", { class: "pool-meta-line" }, [
        U.el("span", { class: "pool-meta-left" }, [
          U.el("span", { class: "pool-meta-spent", text: U.fmtUSD(spent) }),
          U.el("span", { class: "pool-meta-sep", text: "/" }),
          U.el("span", { class: "pool-meta-cap", text: fmtUsdPoolCap(displayCap) }),
          refPillText
            ? U.el("span", {
                class: "pool-meta-ref-pill",
                text: refPillText,
                title: refCap > 0 ? "静态参考上限 " + U.fmtUSD(refCap) : "",
              })
            : null,
        ]),
        rightNode,
      ]);

      const l2Left = cycleResetAbs
        ? "上次重置 " + cycleResetAbs + "（" + cycleResetVerb + "）"
        : (cycleStartShort ? "自 " + cycleStartShort + " 起算" : "");
      const l2Right = resetAbs ? "下次 " + resetAbs : "";
      if (l2Left || l2Right) {
        line2 = U.el("div", { class: "pool-meta-line pool-meta-line2" }, [
          l2Left
            ? U.el("span", { class: "pool-meta-left" }, [
                makeSvgIcon("reset"),
                U.el("span", { text: l2Left }),
              ])
            : null,
          l2Right
            ? U.el("span", { class: "pool-meta-right" + (l2Left ? "" : " is-solo"), text: l2Right })
            : null,
        ]);
      }
    }

    return U.el("div", { class: "pool-meta-footer", title: fullTooltip }, [line1, line2]);
  }

  function fmtMemberShareVal(v) {
    const num = Number(v);
    if (!Number.isFinite(num) || num < 0) return "自动";
    const rounded = Math.round(num * 100) / 100;
    return rounded + "%";
  }

  function computeAllocationPreview(members, overrideMap, pool, wk) {
    const ovWK = (!wk || wk === "today") ? "7d" : wk;
    let enabledCount = 0;
    let fixedCount = 0;
    let autoCount = 0;
    let fixedSum = 0;
    for (const m of (members || [])) {
      if (!m || !m.enabled) continue;
      enabledCount++;
      const k = m.id + "|" + pool + "|" + ovWK;
      const ovRaw = overrideMap && Object.prototype.hasOwnProperty.call(overrideMap, k) ? Number(overrideMap[k]) : -1;
      const baseRaw = Number(pool === "claude_gpt" ? m.share_3p_pct : m.share_gemini_pct);
      if (Number.isFinite(ovRaw) && ovRaw >= 0) {
        const pct = Math.min(100, ovRaw);
        fixedCount++;
        fixedSum += pct;
      } else if (Number.isFinite(baseRaw) && baseRaw >= 0) {
        const pct = Math.min(100, baseRaw);
        fixedCount++;
        fixedSum += pct;
      } else {
        autoCount++;
      }
    }
    const eps = 0.01;
    const round2 = (x) => Math.round(x * 100) / 100;
    const remaining = enabledCount === 0 ? 0 : Math.max(0, 100 - fixedSum);
    let status = "ok";
    let label = "ok";
    let cls = "pill ok";
    if (enabledCount === 0) {
      status = "no_enabled_members";
      label = "无启用成员";
      cls = "pill";
    } else if (fixedSum > 100 + eps) {
      status = "over_allocated";
      label = "超 100%";
      cls = "pill critical";
    } else if (autoCount > 0 && fixedSum >= 100 - eps && fixedSum <= 100 + eps) {
      status = "auto_exhausted";
      label = "余量归零";
      cls = "pill warn";
    } else if (autoCount === 0 && fixedSum < 100 - eps) {
      status = "under_allocated";
      label = "未满 100%";
      cls = "pill warn";
    }
    return {
      pool,
      windowKey: ovWK,
      enabledCount,
      fixedCount,
      autoCount,
      fixedSumPct: round2(fixedSum),
      autoRemainingPct: round2(remaining),
      status,
      label,
      cls,
    };
  }

  function formatSharePreviewText(poolLabel, preview) {
    if (preview.enabledCount === 0) return poolLabel + "：无启用成员";
    if (preview.status === "over_allocated") {
      return poolLabel + "：已固定 " + preview.fixedSumPct + "%（超出 100%" + (preview.autoCount > 0 ? "，" + preview.autoCount + " 名自动成员将分得 0%" : "") + "）";
    }
    if (preview.status === "auto_exhausted") {
      return poolLabel + "：已固定 " + preview.fixedSumPct + "% · 余量 0%（" + preview.autoCount + " 名自动成员将分得 0%）";
    }
    if (preview.status === "under_allocated") {
      return poolLabel + "：全员已固定 " + preview.fixedSumPct + "% · 未满 100%（仍有 " + preview.autoRemainingPct + "% 未分配）";
    }
    if (preview.autoCount > 0) {
      return poolLabel + "：已固定 " + preview.fixedSumPct + "% · 余量 " + preview.autoRemainingPct + "% 由 " + preview.autoCount + " 名自动成员按权重均分";
    }
    return poolLabel + "：已固定 " + preview.fixedSumPct + "%（ok）";
  }

  function toastAllocationWarnings(res, fallbackMsg) {
    const warns = res && Array.isArray(res.allocation_warnings) ? res.allocation_warnings : [];
    if (warns.length > 0) {
      const msg = warns.map((w) => w.warning).filter(Boolean).slice(0, 2).join("；");
      U.toast((fallbackMsg ? fallbackMsg + " · 注意：" : "注意：") + (msg || "存在份额分配异常"));
      return warns;
    }
    if (fallbackMsg) U.toast(fallbackMsg);
    return [];
  }

  /** 仅预警冒泡：保留 warn / critical 规则，隐藏所有 ok 规则。 */
  function filterAlertRules(raw) {
    const list = Array.isArray(raw) ? raw : [];
    return list.filter((r) => r && (r.status === "warn" || r.status === "critical"));
  }

  const RULE_SHORT_NAMES = new Map([
    ["Claude/GPT 自然日限", "日限"],
    ["Claude/GPT 15分钟突增保护", "15m突增"],
  ]);

  function shortRuleName(name) {
    const raw = String(name || "");
    return RULE_SHORT_NAMES.get(raw) ?? raw;
  }

  /** 点击目标是否落在卡片内嵌交互元素上（此类点击不得触发展开）。 */
  function isInteractiveTarget(target) {
    if (!target || typeof target.closest !== "function") return false;
    return Boolean(target.closest("button, a, input, select, textarea, label"));
  }

  /** 当前焦点所在成员卡 ID（仅卡片本身）。 */
  function getFocusedMemberCardId() {
    if (typeof document === "undefined") return null;
    const el = document.activeElement;
    if (!el || typeof el.getAttribute !== "function" || typeof el.matches !== "function") return null;
    return el.matches("[data-member-card-id]") ? el.getAttribute("data-member-card-id") : null;
  }

  /** 重绘后若目标卡片仍可聚焦则恢复焦点，不滚动页面。 */
  function restoreMemberCardFocus(id) {
    if (!id || typeof document === "undefined") return;
    const cards = document.querySelectorAll("#member-cards [data-member-card-id]");
    for (const card of cards) {
      if (card.getAttribute("data-member-card-id") === id && card.getAttribute("tabindex") === "0") {
        try { card.focus({ preventScroll: true }); } catch (_) { try { card.focus(); } catch (_) {} }
        return;
      }
    }
  }

  function renderServerVersion(ver) {
    const raw = typeof ver === "string" ? ver.trim() : "";
    if (raw) {
      state.serverVersion = raw;
    }
    const effective = state.serverVersion;
    const text = effective ? (/^[vV]/.test(effective) ? effective : "v" + effective) : "";
    for (const id of ["login-version-badge", "server-version-badge"]) {
      const el = $(id);
      if (!el) continue;
      if (text) {
        el.textContent = text;
        el.classList.remove("hidden");
      } else {
        el.textContent = "";
        el.classList.add("hidden");
      }
    }
  }

  async function init() {
    state.themeMode = loadThemePreference();
    applyTheme(state.themeMode);
    bindEvents();
    try {
      const me = await U.api("/api/auth/me");
      renderServerVersion(me && me.version);
      if (me.authenticated) {
        state.auth = me;
        state.currentCarpool = me.carpool;
        showMain();
      } else {
        showLogin();
      }
    } catch (_) {
      showLogin();
    }
  }

  /** 车队切换中、核对中或租户未确认时，禁止任何租户级操作。 */
  function isTenantBlocked() {
    return Boolean(state.switchingCarpool || state.reconcilingTenant || state.tenantUnconfirmed);
  }

  function isCodeBarBusy() {
    return Boolean(isTenantBlocked() || state.rotatingCode || state.deletingCarpool);
  }

  function invalidateCodeOperations() {
    state.codeGeneration += 1;
    state.revealedCode = null;
    state.revealedCarpoolId = 0;
    if (state.codeFetchController) {
      try { state.codeFetchController.abort(); } catch (_) {}
      state.codeFetchController = null;
    }
  }

  function ensureCodeFetchSignal() {
    if (!state.codeFetchController) {
      state.codeFetchController = new AbortController();
    }
    return state.codeFetchController.signal;
  }

  function isStaleCodeOp(tok, codeGen, expectedCarpoolId) {
    return (
      isStaleToken(tok) ||
      state.codeGeneration !== codeGen ||
      isCodeBarBusy() ||
      !state.currentCarpool ||
      state.currentCarpool.id !== expectedCarpoolId
    );
  }

  function beginAuthTransition() {
    state.authGeneration += 1;
    state.carpoolGeneration += 1;
    state.switchOpSeq += 1;
    invalidateDashboardCache();
    invalidateCodeOperations();
    state.switchingCarpool = false;
    state.reconcilingTenant = false;
    state.tenantUnconfirmed = false;
    state.rotatingCode = false;
    state.deletingCarpool = false;
    if (state.fetchController) {
      try { state.fetchController.abort(); } catch (_) {}
    }
    state.fetchController = new AbortController();
    closeModal();
    return { gen: state.authGeneration, cpGen: state.carpoolGeneration, signal: state.fetchController.signal };
  }

  function currentTokens() {
    return {
      gen: state.authGeneration,
      cpGen: state.carpoolGeneration,
      signal: state.fetchController ? state.fetchController.signal : undefined,
    };
  }

  function isStaleToken(tok) {
    return tok.gen !== state.authGeneration || tok.cpGen !== state.carpoolGeneration;
  }

  function currentAuthKey() {
    const role = state.auth ? (state.auth.is_owner ? "owner" : "viewer") : "anon";
    return state.authGeneration + "|" + role;
  }

  function currentCarpoolId() {
    return state.currentCarpool ? String(state.currentCarpool.id) : "";
  }

  /** 仅当缓存属于当前认证身份与当前车队时才可用于纯本地 UI 交互。 */
  function getUsableDashboardCache() {
    const cache = state.lastDashboardCache;
    if (!cache) return null;
    if (cache.authKey !== currentAuthKey()) return null;
    if (String(cache.carpoolId) !== currentCarpoolId()) return null;
    return cache;
  }

  /** 用缓存中实际展示的过滤条件重绘，避免与已显示卡片的数据口径不一致。 */
  function dashboardViewFromCache(cache) {
    return cache ? { poolFilter: cache.poolFilter, windowKey: cache.windowKey } : null;
  }

  /** 登录/登出/切车等身份变化时立即失效本地看板缓存并在途响应。 */
  function invalidateDashboardCache() {
    state.dashboardFetchSeq += 1;
    state.lastDashboardCache = null;
  }

  /** 清空看板卡片并展示中性提示，确保任何旧车队按钮都不会在新语境下可点击。 */
  function clearDashboardCardsForRetry(message) {
    const poolBox = $("pool-cards");
    if (poolBox) {
      U.clear(poolBox);
      poolBox.className = "hero-grid";
    }
    const memBox = $("member-cards");
    if (memBox) {
      U.clear(memBox);
      memBox.className = "";
      memBox.appendChild(U.el("div", { class: "card" }, [
        U.el("p", { class: "hint", text: String(message || "车队状态未确认，请点击「刷新」重试") }),
      ]));
    }
  }

  /** 唯一入口：用权威车队身份同步徽标、选择器、拼车码栏与 state.currentCarpool。 */
  function syncTenantIdentityUI(cp) {
    const sel = $("carpool-switcher");
    const badge = $("carpool-badge");
    if (cp && Number(cp.id) > 0) {
      const base = state.carpools.find((c) => Number(c.id) === Number(cp.id)) || {};
      const resolved = Object.assign({}, base, cp, { id: Number(cp.id) });
      state.currentCarpool = resolved;
      const isOwner = Boolean(state.auth && state.auth.is_owner);
      if (badge) badge.textContent = String(resolved.name || "") + (isOwner ? " · 主控" : " · 只读");
      if (sel) {
        const hasOption = Array.from(sel.options).some((o) => String(o.value) === String(resolved.id));
        if (hasOption) sel.value = String(resolved.id);
      }
      renderCarpoolCodeBar(resolved);
      return;
    }
    state.currentCarpool = null;
    if (badge) badge.textContent = state.tenantUnconfirmed ? "车队未确认" : "";
    const planBadge = $("plan-badge");
    if (planBadge) {
      planBadge.textContent = "";
      planBadge.removeAttribute("title");
      planBadge.classList.add("hidden");
    }
    const banner = $("unconfigured-banner");
    if (banner) {
      banner.textContent = "";
      banner.classList.add("hidden");
    }
    const dist = $("team-distribution");
    if (dist) {
      U.clear(dist);
      dist.classList.add("hidden");
    }
    if (sel) sel.value = "";
    renderCarpoolCodeBar(null);
  }

  /** 唯一入口：按切换/核对/未确认状态同步所有租户级控件的可用性。 */
  function syncTenantActionControls() {
    const inFlight = Boolean(state.switchingCarpool || state.reconcilingTenant);
    const blocked = isTenantBlocked();
    const sel = $("carpool-switcher");
    if (sel) sel.disabled = inFlight;
    const refreshBtn = $("btn-refresh");
    if (refreshBtn) refreshBtn.disabled = inFlight;
    const manualBtn = $("btn-manual-official");
    if (manualBtn) manualBtn.disabled = Boolean(blocked || !state.currentCarpool);
    const poolFilter = $("pool-filter");
    if (poolFilter) poolFilter.disabled = blocked;
    document.querySelectorAll("#window-tabs .seg-btn, #display-mode-tabs .seg-btn, #owner-tabs .tab-btn").forEach((b) => {
      b.disabled = blocked;
    });
    for (const id of ["pool-cards", "member-cards"]) {
      const node = $(id);
      if (!node) continue;
      if (inFlight) node.setAttribute("inert", "");
      else node.removeAttribute("inert");
    }
    for (const id of ["tab-members", "tab-rules", "tab-pricing", "tab-telegram"]) {
      const node = $(id);
      if (!node) continue;
      if (blocked) node.setAttribute("inert", "");
      else node.removeAttribute("inert");
    }
  }

  /** 进入租户未确认态：清空一切可能作用到未知车队的控件与数据。 */
  function enterTenantUnconfirmed(message, { clearIdentity = true } = {}) {
    state.carpoolGeneration += 1;
    state.tenantUnconfirmed = true;
    invalidateDashboardCache();
    invalidateCodeOperations();
    state.tgFormHydratedCarpoolId = 0;
    resetTelegramFormFields();
    setTelegramFormDisabled(true);
    closeModal();
    if (clearIdentity) syncTenantIdentityUI(null);
    clearDashboardCardsForRetry(message || "车队状态未确认，请点击「刷新」重试");
    const staleDist = $("team-distribution");
    if (staleDist) {
      U.clear(staleDist);
      staleDist.classList.add("hidden");
    }
    for (const id of ["members-tbody", "pool-settings-container", "matrix-tbody", "rules-tbody", "pricing-tbody", "alerts-tbody", "pricing-unconfigured"]) {
      const node = $(id);
      if (node) U.clear(node);
    }
    const uncBox = $("pricing-unconfigured");
    if (uncBox) uncBox.classList.add("hidden");
    syncTenantActionControls();
  }

  /** 统一的标签页/筛选加载错误处理：租户不匹配走核对，其余仅提示且保留本地缓存。 */
  function handleScopedLoadError(err) {
    if (!err || err.name === "AbortError") return;
    if (err.code === "TENANT_MISMATCH") {
      reconcileFromRefresh();
      return;
    }
    U.toast("刷新失败: " + err.message);
  }

  function rotateFetchController() {
    if (state.fetchController) {
      try { state.fetchController.abort(); } catch (_) {}
    }
    state.fetchController = new AbortController();
    return state.fetchController.signal;
  }

  async function scopedFetch(url, options = {}, tok = currentTokens()) {
    if (isStaleToken(tok)) {
      const err = new Error("stale request cancelled");
      err.name = "AbortError";
      throw err;
    }
    const res = await U.api(url, { ...options, signal: options.signal || tok.signal });
    if (isStaleToken(tok)) {
      const err = new Error("stale response discarded");
      err.name = "AbortError";
      throw err;
    }
    return res;
  }

  function resetToDashboardState() {
    beginAuthTransition();
    state.activeTab = "dashboard";
    state.members = [];
    state.pricing = [];
    state.rules = [];
    state.overrides = [];
    state.carpools = [];
    document.querySelectorAll("#owner-tabs .tab-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === "dashboard");
    });
    document.querySelectorAll(".tab-panel").forEach((p) => {
      p.classList.toggle("hidden", p.id !== "tab-dashboard");
    });
    for (const id of [
      "pool-cards", "team-distribution", "member-cards", "members-tbody",
      "pool-settings-container", "matrix-tbody", "rules-tbody",
      "pricing-tbody", "alerts-tbody", "pricing-unconfigured",
      "plan-preset-chips",
    ]) {
      const node = $(id);
      if (node) U.clear(node);
    }
    for (const id of ["unconfigured-banner", "pricing-unconfigured", "team-distribution"]) {
      const node = $(id);
      if (node) node.classList.add("hidden");
    }
    for (const id of ["tg-token", "tg-group-chat", "tg-admin-chat", "tg-muted-until", "cp-name", "cp-plan-name", "cp-max-seats", "cp-max-member-devices", "cp-bound-accounts"]) {
      const node = $(id);
      if (node) node.value = "";
    }
    const selfEnrollEl = $("cp-allow-self-enroll");
    if (selfEnrollEl) selfEnrollEl.checked = true;
    state.tgFormHydratedCarpoolId = 0;
    resetTelegramFormFields();
    setTelegramFormDisabled(true);
    const planBadge = $("plan-badge");
    if (planBadge) {
      planBadge.textContent = "";
      planBadge.removeAttribute("title");
      planBadge.classList.add("hidden");
    }
    invalidateCodeOperations();
    state.switchingCarpool = false;
    state.reconcilingTenant = false;
    state.tenantUnconfirmed = false;
    state.rotatingCode = false;
    state.deletingCarpool = false;
    renderCarpoolCodeBar(null);
    const preset = $("tg-mute-preset");
    if (preset) preset.value = "";
    const sel = $("carpool-switcher");
    if (sel) U.clear(sel);
  }

  function showLogin() {
    state.currentCarpool = null;
    resetToDashboardState();
    $("login-view").classList.remove("hidden");
    $("main-view").classList.add("hidden");
  }

  async function showMain() {
    resetToDashboardState();
    $("login-view").classList.add("hidden");
    $("main-view").classList.remove("hidden");
    const isOwner = Boolean(state.auth && state.auth.is_owner);
    $("owner-tabs").classList.toggle("hidden", !isOwner);
    $("carpool-switcher").classList.toggle("hidden", !isOwner);
    syncTenantIdentityUI(state.currentCarpool);
    syncTenantActionControls();
    try {
      if (isOwner) {
        await loadCarpools();
      }
      await loadDashboard();
    } catch (err) {
      if (err && err.name === "AbortError") return;
      if (err && err.code === "TENANT_MISMATCH") {
        await reconcileFromRefresh();
        return;
      }
      enterTenantUnconfirmed("车队状态未确认，请点击「刷新」重试", { clearIdentity: true });
    }
  }

  function bindEvents() {
    $("modal-close").addEventListener("click", closeModal);
    $("modal-backdrop").addEventListener("click", (e) => {
      if (e.target === $("modal-backdrop")) closeModal();
    });

    document.querySelectorAll("#login-mode-tabs .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("#login-mode-tabs .seg-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        state.loginMode = btn.dataset.mode;
        if (state.loginMode === "owner") {
          $("login-label").textContent = "站长口令";
          $("login-secret").placeholder = "agys_own_...";
          $("login-hint").textContent = "站长模式支持多车队管理、成员份额矩阵、自定义风控规则、模型定价与 Telegram 告警配置。";
        } else {
          $("login-label").textContent = "拼车码";
          $("login-secret").placeholder = "AGYS-XXXX-XXXX-XXXX";
          $("login-hint").textContent = "只读查看双池水位、成员进度与规则状态；如需绑定成员设备，请在 Go / Orca / Magpie 客户端填入拼车码与邮箱。";
        }
      });
    });

    $("login-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      $("login-error").textContent = "";
      const val = $("login-secret").value.trim();
      try {
        if (state.loginMode === "owner") {
          await U.api("/api/owner/login", { method: "POST", body: { owner_key: val } });
        } else {
          await U.api("/api/carpool/enter", { method: "POST", body: { code: val } });
        }
        const me = await U.api("/api/auth/me");
        renderServerVersion(me && me.version);
        state.auth = me;
        state.currentCarpool = me.carpool;
        $("login-secret").value = "";
        await showMain();
      } catch (err) {
        $("login-error").textContent = err.message;
      }
    });

    $("btn-logout").addEventListener("click", async () => {
      try { await U.api("/api/auth/logout", { method: "POST" }); } catch (_) {}
      state.auth = null;
      showLogin();
    });

    $("btn-refresh").addEventListener("click", () => {
      if (state.switchingCarpool || state.reconcilingTenant) return;
      if (state.tenantUnconfirmed) {
        reconcileFromRefresh();
        return;
      }
      refreshActiveTab().catch((err) => {
        if (!err || err.name === "AbortError") return;
        if (err.code === "TENANT_MISMATCH") {
          reconcileFromRefresh();
          return;
        }
        U.toast("刷新失败: " + err.message);
      });
    });
    $("btn-manual-official").addEventListener("click", () => {
      if (isTenantBlocked() || !state.currentCarpool) return;
      openManualOfficialModal();
    });
    for (const id of ["btn-theme-toggle", "btn-login-theme-toggle"]) {
      const btn = $(id);
      if (btn) btn.addEventListener("click", cycleTheme);
    }

    document.querySelectorAll("#window-tabs .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (isTenantBlocked()) return;
        document.querySelectorAll("#window-tabs .seg-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        state.windowKey = btn.dataset.window;
        loadDashboard().catch(handleScopedLoadError);
      });
    });

    document.querySelectorAll("#display-mode-tabs .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (isTenantBlocked()) return;
        document.querySelectorAll("#display-mode-tabs .seg-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        state.displayMode = btn.dataset.display;
        loadDashboard().catch(handleScopedLoadError);
      });
    });

    $("pool-filter").addEventListener("change", (e) => {
      if (isTenantBlocked()) return;
      state.poolFilter = e.target.value;
      loadDashboard().catch(handleScopedLoadError);
    });

    document.querySelectorAll("#owner-tabs .tab-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (isTenantBlocked()) return;
        document.querySelectorAll("#owner-tabs .tab-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        state.activeTab = btn.dataset.tab;
        document.querySelectorAll(".tab-panel").forEach((p) => p.classList.add("hidden"));
        $("tab-" + state.activeTab).classList.remove("hidden");
        try {
          await refreshActiveTab();
        } catch (err) {
          handleScopedLoadError(err);
        }
      });
    });

    $("carpool-switcher").addEventListener("change", async (e) => {
      if (state.switchingCarpool || state.reconcilingTenant) return;
      const sel = e.target;
      const id = Number(sel.value);
      if (!id) return;
      const opSeq = ++state.switchOpSeq;
      const authGen = state.authGeneration;
      state.carpoolGeneration += 1;
      invalidateDashboardCache();
      invalidateCodeOperations();
      state.rotatingCode = false;
      state.deletingCarpool = false;
      state.switchingCarpool = true;
      state.tgFormHydratedCarpoolId = 0;
      resetTelegramFormFields();
      setTelegramFormDisabled(true);
      renderCarpoolCodeBar(state.currentCarpool);
      rotateFetchController();
      const tok = currentTokens();
      closeModal();
      const clearPlanUI = () => {
        const planBadgeSw = $("plan-badge");
        if (planBadgeSw) {
          planBadgeSw.textContent = "";
          planBadgeSw.removeAttribute("title");
          planBadgeSw.classList.add("hidden");
        }
        const planInputSw = $("cp-plan-name");
        if (planInputSw) planInputSw.value = "";
        const presetBoxSw = $("plan-preset-chips");
        if (presetBoxSw) presetBoxSw.replaceChildren();
      };
      clearPlanUI();
      clearDashboardCardsForRetry("正在确认车队状态…");
      syncTenantActionControls();
      let switchCommitted = false;
      try {
        try {
          await scopedFetch("/api/owner/switch-carpool", { method: "POST", body: { carpool_id: id } }, tok);
          if (!isStaleToken(tok)) switchCommitted = true;
        } catch (err) {
          if (err && err.name === "AbortError") return;
          U.toast("切换车队失败: " + err.message);
          if (!isStaleToken(tok)) {
            // 失败可能只是响应丢失：以下一律以服务端会话为准核对，绝不信任本地缓存的旧车队。
            invalidateDashboardCache();
            clearDashboardCardsForRetry("正在确认车队状态…");
          }
        }
        if (!isStaleToken(tok)) {
          const ok = await reconcileAuthoritativeScope(tok, { switchCommitted });
          if (ok && switchCommitted && !isStaleToken(tok)) U.toast("已切换车队");
        }
      } finally {
        if (state.switchOpSeq === opSeq && state.authGeneration === authGen) {
          state.switchingCarpool = false;
          state.reconcilingTenant = false;
          const selNow = $("carpool-switcher");
          if (selNow) selNow.value = state.currentCarpool ? String(state.currentCarpool.id) : "";
          renderCarpoolCodeBar(state.currentCarpool);
          syncTenantActionControls();
        }
      }
    });

    $("carpool-settings-form").addEventListener("submit", saveCarpoolSettings);
    if ($("btn-backfill-code")) $("btn-backfill-code").addEventListener("click", openBackfillCarpoolCodeModal);
    $("btn-toggle-code").addEventListener("click", toggleRevealCarpoolCode);
    $("btn-copy-code").addEventListener("click", copyCarpoolCode);
    $("btn-create-carpool").addEventListener("click", openCreateCarpoolModal);
    $("btn-rotate-code").addEventListener("click", rotateCarpoolCode);
    $("btn-toggle-lock").addEventListener("click", toggleCarpoolLock);
    $("btn-delete-carpool").addEventListener("click", deleteCurrentCarpool);
    $("btn-add-member").addEventListener("click", () => openMemberModal(null));
    $("btn-add-rule").addEventListener("click", () => openRuleModal(null));
    $("btn-add-pricing").addEventListener("click", () => openPricingModal(null));
    $("btn-test-match").addEventListener("click", runPricingMatchTest);
    $("tg-form").addEventListener("submit", saveTelegramConfig);
    if ($("btn-apply-mute")) {
      $("btn-apply-mute").addEventListener("click", applyTelegramMute);
    }
    $("btn-tg-test").addEventListener("click", async () => {
      if (isTenantBlocked() || !state.currentCarpool) return;
      const tok = currentTokens();
      try { await scopedFetch("/api/admin/telegram/test", { method: "POST" }, tok); if (!isStaleToken(tok)) U.toast("测试消息已发送"); }
      catch (e) { if (e && e.name === "AbortError") return; U.toast("失败: " + e.message); }
    });
    $("btn-tg-digest").addEventListener("click", async () => {
      if (isTenantBlocked() || !state.currentCarpool) return;
      const tok = currentTokens();
      try { await scopedFetch("/api/admin/telegram/digest", { method: "POST" }, tok); if (isStaleToken(tok)) return; U.toast("日报已发送"); await loadAlerts(tok); }
      catch (e) { if (e && e.name === "AbortError") return; U.toast("失败: " + e.message); }
    });
  }

  async function refreshActiveTab(tok = currentTokens()) {
    if (state.activeTab === "dashboard") return loadDashboard(tok);
    if (state.activeTab === "members") return loadMembersTab(tok);
    if (state.activeTab === "rules") return loadRulesTab(tok);
    if (state.activeTab === "pricing") return loadPricingTab(tok);
    if (state.activeTab === "telegram") return loadTelegramTab(tok);
  }

  async function loadCarpools(tok = currentTokens()) {
    const data = await scopedFetch("/api/owner/carpools", {}, tok);
    if (isStaleToken(tok)) return { matched: false, carpool: null, stale: true };
    state.carpools = data.carpools || [];
    const sel = $("carpool-switcher");
    U.clear(sel);
    const rawCurrent = data.current_carpool_id;
    const hasCurrent = rawCurrent !== null && rawCurrent !== undefined && rawCurrent !== "";
    let matchedCp = null;
    for (const cp of state.carpools) {
      const opt = U.el("option", { value: cp.id, text: cp.name + " (" + cp.code_hint + ")" });
      if (hasCurrent && Number(cp.id) === Number(rawCurrent)) {
        opt.selected = true;
        matchedCp = cp;
      }
      sel.appendChild(opt);
    }
    if (matchedCp) {
      syncTenantIdentityUI(matchedCp);
      return { matched: true, carpool: matchedCp };
    }
    syncTenantIdentityUI(null);
    return { matched: false, carpool: null };
  }

  function makeTenantMismatchError(actualCarpool) {
    return Object.assign(new Error("tenant scope mismatch"), { code: "TENANT_MISMATCH", actualCarpool });
  }

  async function loadDashboard(tok = currentTokens()) {
    const seq = ++state.dashboardFetchSeq;
    const authGen = state.authGeneration;
    const carpoolGen = state.carpoolGeneration;
    let data;
    try {
      data = await scopedFetch(
        "/api/dashboard?window=" + encodeURIComponent(state.windowKey) + "&pool=" + encodeURIComponent(state.poolFilter),
        {},
        tok
      );
    } catch (err) {
      if (err && err.name === "AbortError") return;
      throw err;
    }
    if (seq !== state.dashboardFetchSeq) return;
    if (authGen !== state.authGeneration || carpoolGen !== state.carpoolGeneration) return;
    if (isStaleToken(tok)) return;
    if (!data || !data.carpool || !(Number(data.carpool.id) > 0)) {
      throw new Error("missing carpool identity");
    }
    if (state.currentCarpool && Number(data.carpool.id) !== Number(state.currentCarpool.id)) {
      throw makeTenantMismatchError(data.carpool);
    }
    syncTenantIdentityUI(data.carpool);
    state.lastDashboardCache = {
      authKey: currentAuthKey(),
      carpoolId: currentCarpoolId(),
      poolFilter: state.poolFilter,
      windowKey: state.windowKey,
      data,
    };
    renderDashboardData(data);
  }

  /**
   * 以服务端会话为唯一事实来源核对当前租户，并加载对应页面。
   * 仪表盘/成员接口返回的租户与本地不一致时最多重试一次，覆盖 split-read。
   */
  async function reconcileAuthoritativeScope(tok, { switchCommitted = false } = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      let cpRes = null;
      try {
        if (state.auth && state.auth.is_owner) {
          cpRes = await loadCarpools(tok);
          if (isStaleToken(tok)) return false;
          if (!cpRes.matched && state.activeTab !== "dashboard" && state.activeTab !== "members") {
            enterTenantUnconfirmed("车队状态未确认，请点击「刷新」重试", { clearIdentity: true });
            return false;
          }
        } else {
          const me = await scopedFetch("/api/auth/me", {}, tok);
          if (isStaleToken(tok)) return false;
          if (!me.authenticated) {
            showLogin();
            return false;
          }
          syncTenantIdentityUI(me.carpool);
        }
      } catch (err) {
        if (err && err.name === "AbortError") return false;
        enterTenantUnconfirmed("车队状态未确认，请点击「刷新」重试", { clearIdentity: true });
        return false;
      }

      try {
        await refreshActiveTab(tok);
        if (isStaleToken(tok)) return false;
        if (!state.currentCarpool || !(Number(state.currentCarpool.id) > 0)) {
          throw new Error("missing carpool identity");
        }
        state.tenantUnconfirmed = false;
        return true;
      } catch (err) {
        if (err && err.name === "AbortError") return false;
        if (err && err.code === "TENANT_MISMATCH") {
          if (attempt === 0) continue;
          enterTenantUnconfirmed("车队状态未确认，请点击「刷新」重试", { clearIdentity: true });
          return false;
        }
        if (switchCommitted && cpRes && cpRes.matched) {
          enterTenantUnconfirmed("车队已切换，但看板加载失败，请点击「刷新」重试。", { clearIdentity: false });
        } else {
          enterTenantUnconfirmed("车队状态未确认，请点击「刷新」重试", { clearIdentity: true });
        }
        return false;
      }
    }
    return false;
  }

  async function reconcileFromRefresh() {
    if (state.switchingCarpool || state.reconcilingTenant) return;
    const opSeq = ++state.switchOpSeq;
    const authGen = state.authGeneration;
    state.reconcilingTenant = true;
    invalidateDashboardCache();
    rotateFetchController();
    const tok = currentTokens();
    clearDashboardCardsForRetry("正在确认车队状态…");
    syncTenantActionControls();
    try {
      await reconcileAuthoritativeScope(tok, { switchCommitted: false });
    } catch (err) {
      if (!err || err.name !== "AbortError") {
        enterTenantUnconfirmed("车队状态未确认，请点击「刷新」重试", { clearIdentity: true });
      }
    } finally {
      if (state.switchOpSeq === opSeq && state.authGeneration === authGen) {
        state.switchingCarpool = false;
        state.reconcilingTenant = false;
        const sel = $("carpool-switcher");
        if (sel) sel.value = state.currentCarpool ? String(state.currentCarpool.id) : "";
        renderCarpoolCodeBar(state.currentCarpool);
        syncTenantActionControls();
      }
    }
  }

  function renderDashboardData(data) {
    const planBadgeEl = $("plan-badge");
    if (planBadgeEl) {
      const pName = typeof data.plan_name === "string" ? data.plan_name.trim() : "";
      if (pName) {
        planBadgeEl.textContent = "✦ " + pName;
        planBadgeEl.title = pName + " · " + (data.plan_source === "configured" ? "车主已配置套餐名称" : "按当前 Gemini 实测 7d 容量自动推算");
        planBadgeEl.classList.remove("hidden");
      } else {
        planBadgeEl.textContent = "";
        planBadgeEl.removeAttribute("title");
        planBadgeEl.classList.add("hidden");
      }
    }
    const banner = $("unconfigured-banner");
    const unc = data.unconfigured_models || [];
    if (unc.length > 0) {
      banner.classList.remove("hidden");
      banner.textContent = "发现未配置定价的模型：" + unc.join(", ") + "（当前按兜底单价估算，请在主控台补录）。";
    } else {
      banner.classList.add("hidden");
    }

    const MEM_COLORS = [
      "var(--mem-1)", "var(--mem-2)", "var(--mem-3)",
      "var(--mem-4)", "var(--mem-5)", "var(--mem-6)",
    ];
    const GEM_SHADES = ["var(--gemini)", "var(--gemini-2)", "#0EA5E9", "#14B8A6"];
    const CLA_SHADES = ["var(--claude)", "var(--claude-2)", "#F97316", "#EAB308"];

    const members = data.members || [];
    const pools = data.pools || [];
    const memberSpentForActivePool = (me) => {
      if (state.poolFilter === "gemini") return Number(me.gemini_spent_usd || 0);
      if (state.poolFilter === "claude_gpt") return Number(me.claude_spent_usd || 0);
      return Number(me.total_spent_usd || 0);
    };
    const summedSpend = members.reduce((acc, me) => acc + memberSpentForActivePool(me), 0);
    const ts = data.team_stats || null;
    const totalTeamSpend = ts && isFinite(Number(ts.total_spent_usd)) ? Number(ts.total_spent_usd) : summedSpend;
    const onlineMembers = ts ? Number(ts.online_members || 0) : members.filter((me) => me.online).length;
    const enabledMembers = ts ? Number(ts.enabled_members || 0) : members.filter((me) => me.member && me.member.enabled).length;
    const totalDevices = ts ? Number(ts.total_devices || 0) : members.reduce((acc, me) => acc + Number((me.member && me.member.device_count) || 0), 0);
    const totalEvents = ts ? Number(ts.event_count || 0) : members.reduce((acc, me) => acc + Number(me.event_count || 0), 0);
    const totalCacheHit = ts ? Number(ts.cache_hit_rate || 0) : 0;
    const warnRules = ts
      ? Number(ts.warn_rules || 0)
      : members.reduce((acc, me) => acc + (me.rule_statuses || []).filter((r) => r.status === "warn").length, 0);
    const critRules = ts
      ? Number(ts.critical_rules || 0)
      : members.reduce((acc, me) => acc + (me.rule_statuses || []).filter((r) => r.status === "critical").length, 0);

    // 1. Scheme 2B Hero Grid (Pool Cards + Right Team Overview Card)
    const poolBox = $("pool-cards");
    U.clear(poolBox);
    poolBox.className = pools.length === 1 ? "hero-grid is-single-pool" : "hero-grid";
    if (!state.switchingCarpool) poolBox.removeAttribute("inert");

    for (const p of pools) {
      const is30dLedger = p.window_key === "30d";
      const isTodayLedger = p.window_key === "today";
      const isLedger = is30dLedger || isTodayLedger;
      const displayPct = Math.max(0, Math.min(100, Number(state.displayMode === "remaining" ? p.remaining_pct : p.used_pct) || 0));
      const usedPct = Math.max(0, Math.min(100, Number(p.used_pct) || 0));
      const poolTone = p.pool === "claude_gpt" ? "claude_gpt" : "gemini";
      const poolSharePct = totalTeamSpend > 0
        ? Math.max(0, Math.min(100, (Number(p.spent_usd || 0) / totalTeamSpend) * 100))
        : 0;
      const fillTone = isLedger ? poolTone : (usedPct >= 90 ? "critical" : (usedPct >= 75 ? "warn" : poolTone));
      const dotCls = isLedger ? poolTone : (usedPct >= 90 ? "critical" : poolTone);
      const isCalibrated = p.cap_source === "calibrated";
      const isEstimated = p.cap_source === "estimated";
      const hasDynamicCap = isCalibrated || isEstimated;
      const srcLabel = !isLedger ? formatOfficialSourceLabel(p.official_source) : "";
      const resetAbs = p.reset_time ? U.fmtResetShort(p.reset_time) : "";
      const fullTooltip = buildPoolDiagnosticTooltip(p, isLedger, resetAbs);
      const mismatch = !isLedger && hasCapMismatch(p);
      const filledCells = Math.round((isLedger ? poolSharePct : displayPct) / 5);
      const cells = [];
      for (let i = 0; i < 20; i++) {
        cells.push(U.el("div", { class: "seg-cell" + (i < filledCells ? " is-filled " + fillTone : "") }));
      }
      const remPct = Math.max(0, Math.min(100, Number(p.remaining_pct) || (100 - usedPct)));
      const auxHeroText = isLedger
        ? ("占全队 " + U.fmtPct(poolSharePct))
        : (state.displayMode === "remaining" ? ("已用 " + U.fmtPct(usedPct)) : ("剩余 " + U.fmtPct(remPct)));
      const calPillLabel = isLedger
        ? "账单统计"
        : isCalibrated
          ? "实测"
          : isEstimated
            ? (p.cap_confidence === "historical" ? "沿用" : "推算")
            : "参考";
      const isOwner = Boolean(state.auth && state.auth.is_owner);
      let cycleResetBtn = null;
      if (isOwner && (p.window_key === "5h" || p.window_key === "7d" || p.window_key === "30d")) {
        const hasCycleReset = Boolean(p.cycle_reset_at && p.cycle_reset_reason !== "official_rollover");
        if (hasCycleReset || p.has_official_snapshot || p.window_key === "30d") {
          const renderedGen = state.carpoolGeneration;
          const renderedAuthGen = state.authGeneration;
          const renderedCarpoolId = state.currentCarpool ? state.currentCarpool.id : 0;
          const resetTitle = p.window_key === "30d"
            ? (hasCycleReset ? "撤销 30d 归零，恢复近 30 天滚动统计" : "将 30d 统计起点对齐到当前时刻")
            : (hasCycleReset ? "撤销归零，恢复官方自然周期" : (p.window_key === "7d" ? "将本周期（含 5h）统计起点对齐到当前时刻" : "将本周期统计起点对齐到当前时刻"));
          cycleResetBtn = U.el("button", {
            type: "button",
            class: "pill pill-action pool-reset-btn",
            text: hasCycleReset ? "撤销归零" : "归零计数",
            title: resetTitle,
            onclick: async (ev) => {
              if (
                isTenantBlocked() ||
                state.carpoolGeneration !== renderedGen ||
                state.authGeneration !== renderedAuthGen ||
                !state.currentCarpool ||
                state.currentCarpool.id !== renderedCarpoolId
              ) {
                return;
              }
              const btn = ev && ev.currentTarget ? ev.currentTarget : null;
              if (btn && btn.disabled) return;
              const tok = currentTokens();
              if (btn) btn.disabled = true;
              try {
                if (hasCycleReset) {
                  await scopedFetch("/api/admin/pools/" + encodeURIComponent(p.pool) + "/reset-cycle?window=" + encodeURIComponent(p.window_key), { method: "DELETE" }, tok);
                } else {
                  await scopedFetch("/api/admin/pools/" + encodeURIComponent(p.pool) + "/reset-cycle", { method: "POST", body: { window: p.window_key } }, tok);
                }
                if (isStaleToken(tok)) return;
                U.toast(hasCycleReset ? "已撤销归零" : "已归零本周期统计");
                await loadDashboard();
              } catch (err) {
                if (err && err.name === "AbortError") return;
                U.toast("失败: " + err.message);
              } finally {
                if (btn && btn.isConnected && !isStaleToken(tok)) btn.disabled = false;
              }
            },
          });
        }
      }

      poolBox.appendChild(U.el("div", { class: "card pool-card" }, [
        U.el("div", { class: "card-head" }, [
          U.el("div", { class: "pool-head-left" }, [
            U.el("span", { class: "status-dot " + dotCls }),
            U.el("span", { class: "pool-title", text: U.poolLabel(p.pool) }),
            U.el("span", { class: "pool-window", text: p.window_key }),
            srcLabel
              ? U.el("span", { class: "pool-micro-pill", text: srcLabel, title: "官方来源：" + srcLabel })
              : null,
            U.el("span", {
              class: "pool-micro-pill" + (!isLedger && hasDynamicCap ? " is-cal" : ""),
              title: fullTooltip,
            }, [
              calPillLabel,
              !isLedger && hasDynamicCap ? makeSvgIcon("info") : null,
            ]),
            mismatch
              ? U.el("span", {
                  class: "pool-micro-pill is-warn",
                  text: "参考偏差",
                  title: CAP_MISMATCH_TOOLTIP,
                })
              : null,
          ]),
          U.el("div", { class: "pool-head-right" }, [
            cycleResetBtn,
          ]),
        ]),
        U.el("div", { class: "pool-hero-row" }, [
          U.el("div", { class: "pool-hero-main" }, [
            U.el("span", { class: "pool-hero-num", text: isLedger ? U.fmtUSD(p.spent_usd) : U.fmtPct(displayPct) }),
            U.el("span", { class: "pool-hero-label", text: isTodayLedger ? "今日累计消费" : is30dLedger ? "30d 累计消费" : (state.displayMode === "remaining" ? "剩余额度" : "已用比例") }),
          ]),
          U.el("span", { class: "pool-hero-aux", text: auxHeroText }),
        ]),
        U.el("div", {
          class: "seg-meter",
          "aria-hidden": "true",
          title: isLedger
            ? ("占 " + (isTodayLedger ? "今日" : "30d") + " 全队总消费 " + U.fmtPct(poolSharePct))
            : ((state.displayMode === "remaining" ? "剩余 " : "已用 ") + U.fmtPct(displayPct)),
        }, cells),
        buildPoolMetaFooter(p, isLedger, resetAbs, fullTooltip),
      ]));
    }

    const guardChipCls = critRules > 0 ? "pill critical" : (warnRules > 0 ? "pill warn" : "pill ok");
    const guardChipText = critRules > 0
      ? (critRules + " 项触限")
      : (warnRules > 0 ? (warnRules + " 项预警") : "全部正常");
    const windowTitleMap = { "5h": "近 5h", "7d": "近 7d", "30d": "近 30d", today: "今日" };
    const overviewMemberDivisor = Math.max(1, enabledMembers || members.length || 1);
    poolBox.appendChild(U.el("div", { class: "card overview-card" }, [
      U.el("div", { class: "card-head" }, [
        U.el("span", { class: "pool-title", text: "全队总览 & 护栏" }),
        U.el("span", { class: guardChipCls, text: guardChipText }),
      ]),
      U.el("div", { class: "overview-spend-row" }, [
        U.el("span", { class: "overview-spend-num", text: fmtUsdComma(totalTeamSpend) }),
        U.el("span", { class: "pool-window", text: windowTitleMap[state.windowKey] || state.windowKey }),
      ]),
      U.el("div", { class: "overview-stat-grid" }, [
        U.el("div", { class: "overview-stat-tile" }, [
          U.el("span", { class: "overview-stat-label", text: "人均消耗" }),
          U.el("div", { class: "overview-stat-val-row" }, [
            U.el("span", { class: "overview-stat-val", text: fmtUsdComma(totalTeamSpend / overviewMemberDivisor) }),
            U.el("span", { class: "overview-stat-sub", text: enabledMembers + " 人均摊" }),
          ]),
        ]),
        U.el("div", { class: "overview-stat-tile" }, [
          U.el("span", { class: "overview-stat-label", text: "在线成员" }),
          U.el("div", { class: "overview-stat-val-row" }, [
            U.el("span", { class: "overview-stat-val", text: onlineMembers + " / " + enabledMembers }),
            U.el("span", { class: "overview-stat-sub", text: totalDevices + " 台设备" }),
          ]),
        ]),
        U.el("div", { class: "overview-stat-tile" }, [
          U.el("span", { class: "overview-stat-label", text: "调用次数" }),
          U.el("span", { class: "overview-stat-val", text: totalEvents + " 次" }),
        ]),
        U.el("div", { class: "overview-stat-tile" }, [
          U.el("span", { class: "overview-stat-label", text: "缓存命中率" }),
          U.el("span", { class: "overview-stat-val", text: U.fmtPct(totalCacheHit) }),
        ]),
      ]),
    ]));

    // 2. Scheme 2B Full-Width Team Member Spend Distribution Strip
    const distBox = $("team-distribution");
    U.clear(distBox);
    if (members.length > 0) {
      distBox.classList.remove("hidden");
      const enabledCount = members.filter((me) => me.member && me.member.enabled).length;
      const evenBench = enabledCount > 0 ? (100 / enabledCount) : 0;
      const segs = [];
      const chips = [];

      members.forEach((me, idx) => {
        const m = me.member;
        const color = MEM_COLORS[idx % MEM_COLORS.length];
        const spent = memberSpentForActivePool(me);
        const sharePct = summedSpend > 0 ? ((spent / summedSpend) * 100) : 0;
        const bench = Number(me.share_benchmark_pct) > 0 ? Number(me.share_benchmark_pct) : evenBench;
        const delta = summedSpend > 0 && bench > 0 ? (sharePct - bench) : 0;

        if (sharePct > 0) {
          segs.push(U.el("div", {
            class: "dist-seg",
            style: "width:" + sharePct.toFixed(2) + "%;background:" + color,
            title: m.name + "：" + U.fmtUSD(spent) + " (" + U.fmtPct(sharePct) + ")",
          }));
        }

        const deltaNode = summedSpend > 0 && bench > 0
          ? U.el("span", {
              class: delta > 5 ? (delta >= 20 ? "delta-crit" : "delta-warn") : (delta < -2 ? "delta-ok" : ""),
              text: (delta >= 0 ? "+" : "") + delta.toFixed(1) + "%",
            })
          : U.el("span", { text: "基准 " + U.fmtPct(bench) });

        chips.push(U.el("button", {
          type: "button",
          class: "dist-chip",
          onclick: () => {
            const target = document.getElementById("member-card-" + m.id);
            if (!target) return;
            target.scrollIntoView({ behavior: "smooth", block: "center" });
            target.classList.remove("is-highlighted");
            void target.offsetWidth;
            target.classList.add("is-highlighted");
            setTimeout(() => target.classList.remove("is-highlighted"), 1250);
          },
        }, [
          U.el("div", { class: "dist-chip-top" }, [
            U.el("span", { class: "dist-chip-ident" }, [
              U.el("span", { class: "dist-dot", style: "background:" + color }),
              U.el("span", { class: "dist-chip-name", text: m.name }),
              me.is_self ? U.el("span", { class: "pill indigo", text: "我" }) : null,
            ]),
            U.el("span", { class: "dist-chip-pct", text: U.fmtPct(sharePct) }),
          ]),
          U.el("div", { class: "dist-chip-sub" }, [
            U.el("span", { text: U.fmtUSD(spent) }),
            deltaNode,
          ]),
        ]));
      });

      const benchLabel = evenBench > 0 ? ("均摊基准 " + U.fmtPct(evenBench)) : "权重占比";
      distBox.appendChild(U.el("div", { class: "dist-head" }, [
        U.el("div", { class: "dist-head-left" }, [
          U.el("span", { class: "dist-title", text: "全队成员消耗分布" }),
          U.el("span", { class: "pill", text: benchLabel }),
        ]),
        U.el("span", { class: "dist-head-right", text: "合计 " + U.fmtUSD(summedSpend) + " · 点击成员定位卡片" }),
      ]));
      distBox.appendChild(U.el("div", { class: "dist-bar" }, segs));
      distBox.appendChild(U.el("div", { class: "dist-chips" }, chips));
    } else {
      distBox.classList.add("hidden");
    }

    renderMemberCards(data);
  }

  /** 按缓存数据本地渲染成员卡；onlyCardId 存在时仅替换该单卡节点。 */
  function renderMemberCards(data, onlyCardId = null, view = null) {
    const members = data.members || [];
    const pools = data.pools || [];
    const memBox = $("member-cards");
    if (!memBox) return false;
    if (!state.switchingCarpool) memBox.removeAttribute("inert");
    const viewPoolFilter = view && typeof view.poolFilter === "string" ? view.poolFilter : state.poolFilter;
    const viewWindowKey = view && typeof view.windowKey === "string" ? view.windowKey : state.windowKey;
    const memberSpentForActivePool = (me) => {
      if (viewPoolFilter === "gemini") return Number(me.gemini_spent_usd || 0);
      if (viewPoolFilter === "claude_gpt") return Number(me.claude_spent_usd || 0);
      return Number(me.total_spent_usd || 0);
    };
    const summedSpend = members.reduce((acc, me) => acc + memberSpentForActivePool(me), 0);
    const gemPoolSpent = members.reduce((acc, me) => acc + Number(me.gemini_spent_usd || 0), 0);
    const claPoolSpent = members.reduce((acc, me) => acc + Number(me.claude_spent_usd || 0), 0);
    const isLedger = viewWindowKey === "30d" || viewWindowKey === "today";
    const ledgerWinLabel = viewWindowKey === "today" ? "今日" : "30d";
    const GEM_SHADES = ["var(--gemini)", "var(--gemini-2)", "#0EA5E9", "#14B8A6"];
    const CLA_SHADES = ["var(--claude)", "var(--claude-2)", "#F97316", "#EAB308"];

    const enabledCountForFallback = members.filter((me) => me.member && me.member.enabled).length;
    const defaultEvenBench = enabledCountForFallback > 0 ? (100 / enabledCountForFallback) : 0;
    const activePoolKeys = (q) => (q.pool === "claude_gpt" ? "claude_gpt" : "gemini");
    const poolMetaFor = (key) => (pools || []).find((p) => p.pool === key) || null;
    const quotaSource = (key) => {
      const pm = poolMetaFor(key);
      return resolveCapTag(pm && pm.cap_source);
    };
    const quotaNote = (key) => {
      const pm = poolMetaFor(key);
      return describeCapSource(pm && pm.cap_source, pm && pm.cap_confidence, pm && pm.calibrated_sample_pct);
    };
    const quotaTone = (q, key) => {
      const used = Number(q.used_pct || 0);
      if (q.status === "critical" || used >= 95) return "over";
      if (q.status === "warn" || used >= 75) return "warn";
      return key === "claude_gpt" ? "claude" : "gemini";
    };
    const quotaDisplay = (q) => {
      const isRem = state.displayMode === "remaining";
      const usedPct = Number(q.used_pct || 0);
      const remPct = Math.max(0, 100 - usedPct);
      const barW = isRem ? (usedPct >= 100 ? 0 : Math.min(100, remPct)) : Math.min(100, Math.max(0, usedPct));
      const valueText = isRem
        ? usedPct >= 100
          ? "超 +" + U.fmtPct(usedPct - 100)
          : "剩 " + U.fmtPct(remPct)
        : "用 " + U.fmtPct(usedPct);
      return { isRem, usedPct, remPct, barW, valueText };
    };
    const buildDetailRow = (q, key) => {
      const poolName = key === "claude_gpt" ? "Claude" : "Gemini";
      const letter = key === "claude_gpt" ? "C" : "G";
      const src = quotaSource(key);
      const d = quotaDisplay(q);
      const idleMuted = !d.isRem && d.usedPct <= 0.001;
      const tone = idleMuted ? "muted" : quotaTone(q, key);
      const fillCls = idleMuted ? "muted" : tone === "over" ? "critical" : tone === "warn" ? "warn" : (key === "claude_gpt" ? "claude_gpt" : "gemini");
      const pctText = U.fmtPct(d.isRem ? d.remPct : d.usedPct);
      const spent = Number(q.spent_usd || 0);
      const cap = Number(q.cap_usd || 0);
      const capText = d.isRem
        ? d.usedPct >= 100
          ? "超 " + U.fmtUSD(Math.max(0, spent - cap))
          : "剩 " + U.fmtUSD(Math.max(0, cap - spent))
        : U.fmtUSD(spent) + " / " + U.fmtUSD(cap);
      const title = poolName + " " + quotaNote(key) + " · 已用 " + U.fmtUSD(spent) + " / " + U.fmtUSD(cap) + " (" + U.fmtPct(d.usedPct) + ")";
      return U.el("div", { class: "mbar-row", title }, [
        U.el("span", { class: "mbar-label", text: letter + " " + src }),
        U.el("div", { class: "mbar-track" }, [
          U.el("div", { class: "mbar-fill " + fillCls, style: "width:" + d.barW.toFixed(1) + "%" }),
        ]),
        U.el("span", { class: "mbar-val" }, [
          U.el("span", { class: "mbar-pct mc-tone-" + tone, text: pctText }),
          U.el("span", { class: "mbar-cap", text: capText }),
        ]),
      ]);
    };
    const buildLedgerPoolRow = (spentUsd, poolTotalUsd, key) => {
      const poolName = key === "claude_gpt" ? "Claude" : "Gemini";
      const letter = key === "claude_gpt" ? "C" : "G";
      const spent = Number(spentUsd || 0);
      const total = Number(poolTotalUsd || 0);
      const pct = total > 0 ? Math.max(0, Math.min(100, (spent / total) * 100)) : 0;
      const idleMuted = spent <= 0.001;
      const fillCls = idleMuted ? "muted" : (key === "claude_gpt" ? "claude_gpt" : "gemini");
      const tone = idleMuted ? "muted" : (key === "claude_gpt" ? "claude" : "gemini");
      return U.el("div", {
        class: "mbar-row",
        title: poolName + " " + ledgerWinLabel + " 累计 " + U.fmtUSD(spent) + "（占池 " + U.fmtPct(pct) + "）",
      }, [
        U.el("span", { class: "mbar-label", text: letter + " 累计" }),
        U.el("div", { class: "mbar-track" }, [
          U.el("div", { class: "mbar-fill " + fillCls, style: "width:" + pct.toFixed(1) + "%" }),
        ]),
        U.el("span", { class: "mbar-val" }, [
          U.el("span", { class: "mbar-pct mc-tone-" + tone, text: U.fmtUSD(spent) }),
          U.el("span", { class: "mbar-cap", text: "占池 " + Math.round(pct) + "%" }),
        ]),
      ]);
    };
    const buildShareRow = (teamSharePct, benchPct) => {
      const tickLeft = Math.max(0, Math.min(100, benchPct));
      return U.el("div", {
        class: "mbar-row",
        title: "占全队 " + U.fmtPct(teamSharePct) + " · 均摊基准 " + U.fmtPct(benchPct),
      }, [
        U.el("span", { class: "mbar-label", text: "占全队" }),
        U.el("div", { class: "mbar-track" }, [
          U.el("div", { class: "mbar-fill indigo", style: "width:" + Math.max(0, Math.min(100, teamSharePct)).toFixed(1) + "%" }),
          benchPct > 0 ? U.el("div", { class: "mbar-tick", style: "left:" + tickLeft.toFixed(1) + "%", title: "均摊基准 " + U.fmtPct(benchPct) }) : null,
        ]),
        U.el("span", { class: "mbar-val" }, [
          U.el("span", { class: "mbar-pct mc-tone-accent", text: U.fmtPct(teamSharePct) }),
          U.el("span", { class: "mbar-cap", text: "均 " + Math.round(benchPct) + "%" }),
        ]),
      ]);
    };
    const buildAlerts = (alertRules) => {
      if (!alertRules.length) return null;
      const pills = alertRules.map((rs) => {
        const st = rs.status === "critical" ? "critical" : "warn";
        const name = String(rs.name || "");
        const val = U.fmtPct(rs.used_pct) + " / " + U.fmtPct(rs.limit_pct);
        return U.el("span", {
          class: "mc-alert-pill is-" + st,
          title: name + "：" + U.fmtPct(rs.used_pct) + " / " + U.fmtPct(rs.limit_pct) + " · " + U.fmtUSD(rs.spent_usd) + " / " + U.fmtUSD(rs.base_usd),
          text: "⚠ " + name + " " + val,
        });
      });
      return U.el("div", { class: "mc-pills-foot" }, pills);
    };

    function buildCard(me) {
      const m = me.member;
      const spent = memberSpentForActivePool(me);
      const teamSharePct = summedSpend > 0 ? ((spent / summedSpend) * 100) : 0;
      const benchPct = Number(me.share_benchmark_pct) > 0 ? Number(me.share_benchmark_pct) : defaultEvenBench;
      const delta = summedSpend > 0 && benchPct > 0 ? (teamSharePct - benchPct) : 0;

      const quotas = (me.quotas || []).filter((q) => {
        if (q.window_key !== viewWindowKey) return false;
        if (viewPoolFilter !== "all" && q.pool !== viewPoolFilter) return false;
        return true;
      });
      const rules = me.rule_statuses || [];
      const alertRules = filterAlertRules(rules);
      let cardSeverity = "ok";
      if (rules.some((r) => r.status === "critical") || (!isLedger && quotas.some((q) => q.status === "critical"))) {
        cardSeverity = "critical";
      } else if (rules.some((r) => r.status === "warn") || (!isLedger && quotas.some((q) => q.status === "warn"))) {
        cardSeverity = "warn";
      }

      const memberId = String(m.id ?? "");
      const isDual = viewPoolFilter === "all" && quotas.some((q) => q.pool === "gemini") && quotas.some((q) => q.pool === "claude_gpt");

      const hbStatus = me.heartbeat_status || (me.online ? "online" : (m.last_heartbeat_at ? "offline_warn" : "never"));
      const hbTitleMap = { online: "在线（10m 内有心跳）", recent: "近期在线（60m 内）", offline_warn: "离线超过 1 小时", never: "从未上报心跳" };
      const isEnabled = m.enabled === undefined ? true : Boolean(m.enabled);
      const isTgBound = Boolean(me.tg_bound || String((m && m.tg_user_id) || me.tg_user_id || "").trim());
      const adjUsd = Number(me.manual_adjustment_usd || 0);
      const calibChip = Number.isFinite(adjUsd) && Math.abs(adjUsd) >= 0.005
        ? U.el("span", {
            class: "pill indigo",
            text: "校准 " + (adjUsd >= 0 ? "+" : "-") + U.fmtUSD(Math.abs(adjUsd)),
            title: "当前窗口包含站长手动校准金额，切换周期后自动过期",
          })
        : null;
      const adjustBtn = (state.auth && state.auth.is_owner)
        ? U.el("button", {
            type: "button",
            class: "pill pill-action",
            text: "校准用量",
            title: "手动写入现有用量或增减校准金额",
            onclick: () => openUsageAdjustModal(m),
          })
        : null;

      // Unified detailed card view: full identity chips + email/OS subtitle + aligned rows + alert-only pills
      const titleChips = [
        U.el("span", { class: "status-dot " + hbStatus, title: hbTitleMap[hbStatus] || hbStatus }),
        U.el("span", { class: "mcard-name", text: m.name }),
      ];
      if (!isEnabled) titleChips.push(U.el("span", { class: "pill pill-disabled", text: "已停用" }));
      if (me.is_self) titleChips.push(U.el("span", { class: "pill indigo", text: "我" }));
      if (m.role === "admin" || m.role === "captain") titleChips.push(U.el("span", { class: "pill", text: "管理员" }));
      const matchMap = { matched: ["已匹配", "pill ok"], mismatched: ["未匹配", "pill warn"], unidentified: ["未校验", "pill"] };
      const matchInfo = matchMap[m.account_match_status] || null;
      if (matchInfo) titleChips.push(U.el("span", { class: matchInfo[1], text: matchInfo[0] }));
      if (isTgBound) titleChips.push(U.el("span", { class: "pill pill-tg", text: "TG", title: "已绑定 Telegram 个人通知" }));
      titleChips.push(U.el("span", { class: "pill", text: (m.device_count || 0) + " 台" }));
      if (calibChip) titleChips.push(calibChip);
      if (adjustBtn) titleChips.push(adjustBtn);

      const subParts = [m.email];
      if (m.agent_os) subParts.push(m.agent_os);
      if (Number(m.filtered_count) > 0) subParts.push("跳过 " + m.filtered_count + " 笔");

      let verdictText = "份额 " + U.fmtPct(benchPct);
      let verdictCls = "pill";
      if (summedSpend > 0 && benchPct > 0) {
        if (delta >= 20) {
          verdictText = "高于基准 +" + delta.toFixed(1) + "%";
          verdictCls = "pill critical";
        } else if (delta > 5) {
          verdictText = "高于基准 +" + delta.toFixed(1) + "%";
          verdictCls = "pill warn";
        } else if (delta < -2) {
          verdictText = "低于基准 " + delta.toFixed(1) + "%";
          verdictCls = "pill ok";
        } else {
          verdictText = "接近基准";
          verdictCls = "pill";
        }
      }

      const barRows = [];
      if (isLedger) {
        if (viewPoolFilter === "all") {
          barRows.push(buildLedgerPoolRow(me.gemini_spent_usd, gemPoolSpent, "gemini"));
          barRows.push(buildLedgerPoolRow(me.claude_spent_usd, claPoolSpent, "claude_gpt"));
        }
      } else if (isDual) {
        barRows.push(buildDetailRow(quotas.find((q) => q.pool === "gemini"), "gemini"));
        barRows.push(buildDetailRow(quotas.find((q) => q.pool === "claude_gpt"), "claude_gpt"));
      } else if (quotas[0]) {
        barRows.push(buildDetailRow(quotas[0], activePoolKeys(quotas[0])));
      }
      barRows.push(buildShareRow(teamSharePct, benchPct));

      const models = (me.top_models || []).slice(0, 6);
      const modelTotal = models.reduce((acc, md) => acc + Number(md.spent_usd || 0), 0);
      let modelNode;
      if (models.length > 0 && modelTotal > 0) {
        let gIdx = 0;
        let cIdx = 0;
        const mSegs = [];
        const mLegends = [];
        for (const md of models) {
          const isClaude = md.pool === "claude_gpt";
          const color = isClaude ? CLA_SHADES[cIdx++ % CLA_SHADES.length] : GEM_SHADES[gIdx++ % GEM_SHADES.length];
          const pct = (Number(md.spent_usd || 0) / modelTotal) * 100;
          if (pct > 0) {
            mSegs.push(U.el("div", {
              class: "model-strip-seg",
              style: "width:" + pct.toFixed(2) + "%;background:" + color,
              title: md.model + "：" + U.fmtUSD(md.spent_usd) + " (" + U.fmtPct(pct) + ")",
            }));
          }
          mLegends.push(U.el("span", { class: "model-legend-item" }, [
            U.el("span", { class: "model-legend-dot", style: "background:" + color }),
            U.el("span", { text: md.model + " " + U.fmtUSD(md.spent_usd) }),
          ]));
        }
        modelNode = U.el("div", { class: "model-strip-wrap" }, [
          U.el("div", { class: "model-strip-bar" }, mSegs),
          U.el("div", { class: "model-legend" }, mLegends),
        ]);
      } else {
        modelNode = U.el("div", { class: "hint", text: "当前窗口暂无模型消耗明细" });
      }

      const tokenNode = U.el("div", { class: "token-strip" }, [
        U.el("div", { class: "token-item" }, [
          U.el("span", { class: "token-label", text: "入" }),
          U.el("span", { class: "token-val", text: U.fmtTokens(me.input_tokens) }),
        ]),
        U.el("div", { class: "token-item" }, [
          U.el("span", { class: "token-label", text: "缓存 (" + U.fmtPct(me.cache_hit_rate) + ")" }),
          U.el("span", { class: "token-val", text: U.fmtTokens(me.cache_read_tokens) }),
        ]),
        U.el("div", { class: "token-item" }, [
          U.el("span", { class: "token-label", text: "出" }),
          U.el("span", { class: "token-val", text: U.fmtTokens(me.output_tokens) }),
        ]),
        U.el("div", { class: "token-item" }, [
          U.el("span", { class: "token-label", text: "调用" }),
          U.el("span", { class: "token-val", text: (me.event_count || 0) + " 次" }),
        ]),
      ]);

      let capInlineNode = null;
      if (isLedger) {
        capInlineNode = U.el("div", {
          class: "mcard-cap-inline",
          text: ledgerWinLabel + " 账单 · 占全队 " + U.fmtPct(teamSharePct),
        });
      } else if (isEnabled) {
        if (viewPoolFilter === "all" && isDual) {
          const capNodes = [];
          const titleParts = [];
          for (const [pk, letter, poolName] of [["gemini", "G", "Gemini"], ["claude_gpt", "C", "Claude/GPT"]]) {
            const pm = poolMetaFor(pk);
            const pq = quotas.find((q) => q.pool === pk);
            const effCap = pq ? Number(pq.cap_usd || 0) : 0;
            const poolRef = pm ? Number(pm.reference_cap_usd || 0) : 0;
            const qPct = pq ? Number(pq.quota_pct || 0) : 0;
            const refCap = poolRef > 0 && qPct > 0 ? poolRef * (qPct / 100) : 0;
            const capSrc = pm ? pm.cap_source : "reference";
            const hasDynamic = (capSrc === "calibrated" || capSrc === "estimated") && effCap > 0;
            const capTag = resolveCapTag(capSrc);
            if (hasDynamic) {
              if (capNodes.length > 0) capNodes.push(" · ");
              capNodes.push(U.el("strong", { text: letter + " " + capTag + "≈" + fmtUsdRef(effCap) }));
              if (refCap > 0) capNodes.push("(参" + fmtUsdRef(refCap) + ")");
              titleParts.push(
                poolName + " " + quotaNote(pk) + "均摊 " + U.fmtUSD(effCap) + (refCap > 0 ? ("（参考 " + U.fmtUSD(refCap) + "）") : "")
              );
            } else if (effCap > 0 || refCap > 0) {
              const val = effCap > 0 ? effCap : refCap;
              if (capNodes.length > 0) capNodes.push(" · ");
              capNodes.push(letter + " 参" + fmtUsdRef(val));
              titleParts.push(poolName + " 参考均摊 " + U.fmtUSD(val));
            }
          }
          if (capNodes.length > 0) {
            capInlineNode = U.el("div", {
              class: "mcard-cap-inline",
              title: titleParts.join(" · "),
            }, capNodes);
          }
        } else if (quotas[0]) {
          const q = quotas[0];
          const pk = activePoolKeys(q);
          const pm = poolMetaFor(pk);
          const poolName = pk === "claude_gpt" ? "Claude/GPT" : "Gemini";
          const effCap = Number(q.cap_usd || 0);
          const poolRef = pm ? Number(pm.reference_cap_usd || 0) : 0;
          const qPct = Number(q.quota_pct || 0);
          const refCap = poolRef > 0 && qPct > 0 ? poolRef * (qPct / 100) : 0;
          const capSrc = pm ? pm.cap_source : "reference";
          const hasDynamic = (capSrc === "calibrated" || capSrc === "estimated") && effCap > 0;
          const capTag = resolveCapTag(capSrc);
          if (hasDynamic) {
            capInlineNode = U.el("div", {
              class: "mcard-cap-inline",
              title: poolName + " " + quotaNote(pk) + "均摊 " + U.fmtUSD(effCap) + (refCap > 0 ? ("（参考 " + U.fmtUSD(refCap) + "）") : ""),
            }, [
              U.el("strong", { text: capTag + "均摊 ≈ " + fmtUsdRef(effCap) }),
              refCap > 0 ? (" · 参考 " + fmtUsdRef(refCap)) : null,
            ]);
          } else if (effCap > 0) {
            capInlineNode = U.el("div", {
              class: "mcard-cap-inline",
              title: poolName + " 参考均摊 " + U.fmtUSD(effCap),
              text: "参考均摊 " + fmtUsdRef(effCap),
            });
          }
        }
      }

      const subText = subParts.filter(Boolean).join(" · ");
      const cardChildren = [
        U.el("div", { class: "mcard-head" }, [
          U.el("div", { class: "mcard-row-top" }, [
            U.el("div", { class: "mcard-title-row" }, titleChips),
            U.el("div", { class: "mcard-spend-row" }, [
              U.el("span", { class: verdictCls, text: verdictText }),
              U.el("span", { class: "mcard-spend", text: U.fmtUSD(spent) }),
            ]),
          ]),
          U.el("div", { class: "mcard-row-meta" }, [
            U.el("div", { class: "mcard-sub", text: subText, title: subText }),
            capInlineNode,
          ]),
        ]),
        U.el("div", { class: "mcard-bars" }, barRows),
        modelNode,
        tokenNode,
        buildAlerts(alertRules),
      ];

      return U.el("article", {
        id: "member-card-" + m.id,
        "data-member-card-id": memberId,
        class: "card member-aurora-card mc-detail is-" + cardSeverity + (me.is_self ? " is-self" : "") + (!isEnabled ? " is-disabled" : ""),
      }, cardChildren);
    }
    if (onlyCardId !== null) {
      const wantedId = String(onlyCardId);
      let target = null;
      const existingCards = memBox.querySelectorAll("[data-member-card-id]");
      for (const card of existingCards) {
        if (card.getAttribute("data-member-card-id") === wantedId) { target = card; break; }
      }
      const targetMember = members.find((me) => String((me.member && me.member.id) ?? "") === wantedId);
      if (target && targetMember) {
        const wasFocused = typeof document !== "undefined" && document.activeElement === target;
        const next = buildCard(targetMember);
        target.replaceWith(next);
        if (wasFocused && next.getAttribute("tabindex") === "0") {
          try { next.focus({ preventScroll: true }); } catch (_) { try { next.focus(); } catch (_) {} }
        }
        return true;
      }
    }

    const focusId = getFocusedMemberCardId();
    U.clear(memBox);
    memBox.className = "members-aurora-grid";
    if (members.length === 0) {
      memBox.className = "";
      memBox.appendChild(U.el("div", { class: "card" }, [
        U.el("p", { class: "hint", text: "暂无成员数据。请让队友在 Go Agent / Orca / Magpie 插件填入拼车码与邮箱自动上车。" }),
      ]));
      return true;
    }
    for (const me of members) memBox.appendChild(buildCard(me));
    restoreMemberCardFocus(focusId);
    return true;
  }

  function openManualOfficialModal() {
    if (isTenantBlocked() || !state.currentCarpool) return;
    const bucket = U.el("select", {}, [
      U.el("option", { value: "gemini-5h", text: "Gemini 5h" }),
      U.el("option", { value: "gemini-weekly", text: "Gemini 7d (weekly)" }),
      U.el("option", { value: "3p-5h", text: "Claude/GPT 5h" }),
      U.el("option", { value: "3p-weekly", text: "Claude/GPT 7d (weekly)" }),
    ]);
    const pct = U.el("input", { type: "number", min: "0", max: "100", step: "0.1", value: "80", required: true });
    const reset = U.el("input", { type: "text", placeholder: "可选 ISO 时间，如 2026-12-26T12:00:00Z" });
    const isOwner = Boolean(state.auth && state.auth.is_owner);
    const resetCycleChk = isOwner
      ? U.el("input", { type: "checkbox" })
      : null;
    const modalTok = currentTokens();
    const renderedCarpoolId = Number(state.currentCarpool.id);
    const submitBtn = U.el("button", { type: "submit", class: "btn primary", text: "提交校准" });
    const form = U.el("form", {
      class: "stack",
      onsubmit: async (e) => {
        e.preventDefault();
        if (
          isTenantBlocked() ||
          isStaleToken(modalTok) ||
          !state.currentCarpool ||
          Number(state.currentCarpool.id) !== renderedCarpoolId
        ) {
          return;
        }
        submitBtn.disabled = true;
        try {
          const body = { bucket_id: bucket.value, remaining_pct: Number(pct.value), reset_time: reset.value.trim() };
          if (resetCycleChk) body.reset_cycle = Boolean(resetCycleChk.checked);
          await scopedFetch("/api/official-quotas/manual", {
            method: "POST",
            body,
          }, modalTok);
          if (isStaleToken(modalTok)) return;
          closeModal();
          U.toast("已录入官方余量");
          await loadDashboard(modalTok);
        } catch (err) {
          if (err && err.name === "AbortError") return;
          U.toast("失败: " + err.message);
        } finally {
          if (submitBtn.isConnected && !isStaleToken(modalTok) && !isTenantBlocked()) submitBtn.disabled = false;
        }
      },
    }, [
      U.el("label", {}, ["配额桶", bucket]),
      U.el("label", {}, ["官方剩余百分比 (0–100)", pct]),
      U.el("label", {}, ["重置时间 (可选)", reset]),
      resetCycleChk ? U.el("label", { class: "checkbox-row" }, [resetCycleChk, " 同时归零本周期个人统计（跟随官方重置）"]) : null,
      submitBtn,
    ]);
    openModal("手动录入官方剩余百分比", form);
  }

  async function copyTextToClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_) {}
    }
    const ta = document.createElement("textarea");
    ta.value = String(text || "");
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (_) {
      ok = false;
    } finally {
      document.body.removeChild(ta);
    }
    if (!ok) {
      throw new Error("当前浏览器不支持自动复制，请点击「显示」后手动复制");
    }
    return true;
  }

  function renderCarpoolCodeBar(cp) {
    const display = $("cp-code-display");
    const backfillBtn = $("btn-backfill-code");
    const toggleBtn = $("btn-toggle-code");
    const copyBtn = $("btn-copy-code");
    const note = $("cp-code-note");
    if (!display || !toggleBtn || !copyBtn || !note) return;
    if (!cp) {
      display.textContent = "AGYS-****-****-****";
      if (backfillBtn) {
        backfillBtn.classList.add("hidden");
        backfillBtn.disabled = true;
      }
      toggleBtn.disabled = true;
      copyBtn.disabled = true;
      toggleBtn.textContent = "显示";
      note.classList.add("hidden");
      note.textContent = "";
      return;
    }
    const busy = isCodeBarBusy();
    const isRevealed = Boolean(!busy && state.revealedCode && state.revealedCarpoolId === cp.id);
    display.textContent = isRevealed ? state.revealedCode : (cp.code_hint || "AGYS-****-****-****");
    if (cp.can_reveal_code === false) {
      if (backfillBtn) {
        backfillBtn.classList.remove("hidden");
        backfillBtn.disabled = busy;
      }
      toggleBtn.disabled = true;
      copyBtn.disabled = true;
      toggleBtn.textContent = "显示";
      note.textContent = "旧车队未保存可回显副本：可点击「补录原拼车码」在不换码的前提下启用显示与复制，或点击「轮换拼车码」生成新码（已绑设备均不受影响）";
      note.classList.remove("hidden");
    } else {
      if (backfillBtn) {
        backfillBtn.classList.add("hidden");
        backfillBtn.disabled = true;
      }
      toggleBtn.disabled = busy;
      copyBtn.disabled = busy;
      toggleBtn.textContent = isRevealed ? "隐藏" : "显示";
      note.classList.add("hidden");
      note.textContent = "";
    }
  }

  async function toggleRevealCarpoolCode() {
    const cp = state.currentCarpool;
    if (!cp || cp.can_reveal_code === false || isCodeBarBusy()) return;
    if (state.revealedCode && state.revealedCarpoolId === cp.id) {
      invalidateCodeOperations();
      renderCarpoolCodeBar(cp);
      return;
    }
    const tok = currentTokens();
    const codeGen = state.codeGeneration;
    const codeSignal = ensureCodeFetchSignal();
    const btn = $("btn-toggle-code");
    if (btn) btn.disabled = true;
    try {
      const res = await scopedFetch("/api/carpool/reveal-code", { method: "POST", signal: codeSignal }, tok);
      if (isStaleCodeOp(tok, codeGen, cp.id) || res.carpool_id !== cp.id) {
        return;
      }
      state.revealedCode = res.carpool_code;
      state.revealedCarpoolId = res.carpool_id;
      renderCarpoolCodeBar(state.currentCarpool);
    } catch (err) {
      if (err && err.name === "AbortError") return;
      if (!isStaleCodeOp(tok, codeGen, cp.id)) U.toast("失败: " + err.message);
    } finally {
      if (!isStaleCodeOp(tok, codeGen, cp.id) && btn && state.currentCarpool.can_reveal_code !== false) {
        btn.disabled = false;
      }
    }
  }

  async function copyCarpoolCode() {
    const cp = state.currentCarpool;
    if (!cp || cp.can_reveal_code === false || isCodeBarBusy()) return;
    const tok = currentTokens();
    const codeGen = state.codeGeneration;
    const btn = $("btn-copy-code");
    if (btn) btn.disabled = true;
    try {
      let code = null;
      if (
        state.revealedCode &&
        state.revealedCarpoolId === cp.id &&
        state.currentCarpool &&
        state.currentCarpool.id === cp.id
      ) {
        code = state.revealedCode;
      } else {
        const res = await scopedFetch("/api/carpool/reveal-code", { method: "POST", signal: ensureCodeFetchSignal() }, tok);
        if (isStaleCodeOp(tok, codeGen, cp.id) || res.carpool_id !== cp.id) {
          return;
        }
        code = res.carpool_code;
      }
      if (isStaleCodeOp(tok, codeGen, cp.id)) {
        return;
      }
      await copyTextToClipboard(code);
      if (!isStaleCodeOp(tok, codeGen, cp.id)) U.toast("已复制拼车码");
    } catch (err) {
      if (err && err.name === "AbortError") return;
      if (!isStaleCodeOp(tok, codeGen, cp.id)) U.toast("失败: " + err.message);
    } finally {
      if (!isStaleCodeOp(tok, codeGen, cp.id) && btn && state.currentCarpool.can_reveal_code !== false) {
        btn.disabled = false;
      }
    }
  }

  function openBackfillCarpoolCodeModal() {
    const cp = state.currentCarpool;
    if (!cp || cp.can_reveal_code !== false || isCodeBarBusy()) return;
    const tok = currentTokens();
    const expectedCarpoolId = cp.id;
    const hintText = cp.code_hint || "AGYS-****-****-****";
    const input = U.el("input", {
      type: "text",
      class: "mono",
      required: true,
      autocomplete: "off",
      spellcheck: "false",
      placeholder: "AGYS-XXXX-XXXX-XXXX",
    });
    const errEl = U.el("p", { class: "error-text hidden" });
    const submitBtn = U.el("button", { type: "submit", class: "btn primary", text: "校验并保存" });
    const form = U.el("form", {
      class: "stack",
      onsubmit: async (e) => {
        e.preventDefault();
        const raw = String(input.value || "").trim();
        if (!raw) {
          errEl.textContent = "请输入当前车队的原拼车码";
          errEl.classList.remove("hidden");
          return;
        }
        errEl.textContent = "";
        errEl.classList.add("hidden");
        submitBtn.disabled = true;
        try {
          const res = await scopedFetch("/api/carpool/backfill-code", { method: "POST", body: { code: raw } }, tok);
          if (isStaleToken(tok) || !state.currentCarpool || state.currentCarpool.id !== expectedCarpoolId) {
            return;
          }
          invalidateCodeOperations();
          if (res && res.carpool) {
            const idx = state.carpools.findIndex((c) => Number(c.id) === Number(res.carpool.id));
            if (idx >= 0) {
              state.carpools[idx] = Object.assign({}, state.carpools[idx], res.carpool);
            }
            syncTenantIdentityUI(res.carpool);
          }
          closeModal();
          U.toast("已补录原拼车码，现在可以随时显示与复制");
          await loadCarpools(tok);
        } catch (err) {
          if (err && err.name === "AbortError") return;
          if (!isStaleToken(tok)) {
            errEl.textContent = (err && err.message) || "补录失败，请核对后重试";
            errEl.classList.remove("hidden");
          }
        } finally {
          submitBtn.disabled = false;
        }
      },
    }, [
      U.el("p", {
        class: "hint",
        text: "当前脱敏提示：" + hintText + "。仅校验与现有哈希匹配并保存加密副本，不会更换或失效原拼车码。",
      }),
      U.el("label", {}, ["原拼车码", input]),
      errEl,
      submitBtn,
    ]);
    openModal("补录原拼车码", form);
    setTimeout(() => { try { input.focus(); } catch (_) {} }, 0);
  }

  function openCarpoolCodeModal(title, hint, fullCode, noteText) {
    let shown = false;
    const codeEl = U.el("code", { class: "cp-code-value mono", text: hint || "AGYS-****-****-****" });
    const toggleBtn = U.el("button", {
      type: "button",
      class: "btn sm ghost",
      text: "显示",
      onclick: () => {
        shown = !shown;
        codeEl.textContent = shown ? fullCode : (hint || "AGYS-****-****-****");
        toggleBtn.textContent = shown ? "隐藏" : "显示";
      },
    });
    const copyBtn = U.el("button", {
      type: "button",
      class: "btn sm primary",
      text: "复制拼车码",
      onclick: async () => {
        try {
          await copyTextToClipboard(fullCode);
          U.toast("已复制拼车码");
        } catch (err) {
          U.toast("失败: " + err.message);
        }
      },
    });
    const body = U.el("div", { class: "stack" }, [
      U.el("div", { class: "carpool-code-bar" }, [
        U.el("div", { class: "carpool-code-left" }, [
          U.el("span", { class: "carpool-code-label", text: "拼车码" }),
          codeEl,
        ]),
        U.el("div", { class: "row carpool-code-actions" }, [toggleBtn, copyBtn]),
      ]),
      noteText ? U.el("p", { class: "hint", text: noteText }) : null,
    ]);
    openModal(title, body);
  }

  async function loadMembersTab(tok = currentTokens()) {
    const s = await scopedFetch("/api/admin/settings", {}, tok);
    if (isStaleToken(tok)) return;
    if (!s || !s.carpool || !(Number(s.carpool.id) > 0)) {
      throw new Error("missing carpool identity");
    }
    if (state.currentCarpool && Number(s.carpool.id) !== Number(state.currentCarpool.id)) {
      throw makeTenantMismatchError(s.carpool);
    }
    syncTenantIdentityUI(s.carpool);
    $("cp-name").value = s.carpool.name;
    const planInput = $("cp-plan-name");
    if (planInput) planInput.value = s.carpool.plan_name || "";
    const presetBox = $("plan-preset-chips");
    if (presetBox) {
      U.clear(presetBox);
      const presets = [
        "Google 家庭组 Ultra 20x",
        "Google AI Ultra",
        "Google AI Pro",
        "Team Standard",
        "Team Premium",
        "清空（自动推算）",
      ];
      for (const label of presets) {
        const isClear = label === "清空（自动推算）";
        presetBox.appendChild(U.el("button", {
          type: "button",
          class: "plan-chip",
          text: label,
          onclick: () => {
            const inp = $("cp-plan-name");
            if (inp) inp.value = isClear ? "" : label;
          },
        }));
      }
    }
    $("cp-max-seats").value = s.carpool.max_seats;
    const maxDevEl = $("cp-max-member-devices");
    if (maxDevEl) maxDevEl.value = Number(s.carpool.max_member_devices || 0);
    $("cp-bound-accounts").value = s.carpool.bound_accounts || "";
    $("cp-strict").checked = Boolean(s.carpool.strict_account_match);
    const selfEnrollEl = $("cp-allow-self-enroll");
    if (selfEnrollEl) selfEnrollEl.checked = s.carpool.allow_member_self_enroll !== false;
    $("btn-toggle-lock").textContent = s.carpool.locked ? "解锁车队" : "锁定车队";

    const mData = await scopedFetch("/api/admin/members", {}, tok);
    if (isStaleToken(tok)) return;
    state.members = mData.members || [];
    const shareSummaryBox = $("member-share-summary");
    if (shareSummaryBox) {
      U.clear(shareSummaryBox);
      const gemP = computeAllocationPreview(state.members, {}, "gemini", "7d");
      const claP = computeAllocationPreview(state.members, {}, "claude_gpt", "7d");
      shareSummaryBox.appendChild(U.el("span", {
        class: gemP.cls,
        text: "G 份额：固定 " + gemP.fixedSumPct + "% / 自动 " + gemP.autoCount + " 人" + (gemP.status !== "ok" ? " · " + gemP.label : ""),
        title: formatSharePreviewText("Gemini", gemP),
      }));
      shareSummaryBox.appendChild(U.el("span", {
        class: claP.cls,
        text: "C 份额：固定 " + claP.fixedSumPct + "% / 自动 " + claP.autoCount + " 人" + (claP.status !== "ok" ? " · " + claP.label : ""),
        title: formatSharePreviewText("Claude/GPT", claP),
      }));
    }
    const tbody = $("members-tbody");
    U.clear(tbody);
    for (const m of state.members) {
      const tgCell = m.tg_user_id
        ? U.el("td", {}, [
            U.el("div", { class: "mono", text: m.tg_user_id }),
            U.el("div", {
              class: "hint",
              text: [
                m.tg_notify_alerts !== false ? "告" : "",
                m.tg_notify_digest !== false ? "报" : "",
                m.tg_notify_pool_low !== false ? "池" : "",
              ].filter(Boolean).join(" / ") || "全部关闭",
            }),
          ])
        : U.el("td", { text: "-" });
      tbody.appendChild(U.el("tr", {}, [
        U.el("td", {}, [U.el("strong", { text: m.name }), U.el("div", { class: "hint", text: m.email })]),
        tgCell,
        U.el("td", { text: m.role }),
        U.el("td", { text: "w=" + m.share_weight + " | G:" + fmtMemberShareVal(m.share_gemini_pct) + " C:" + fmtMemberShareVal(m.share_3p_pct) }),
        U.el("td", { text: String(m.device_count) }),
        U.el("td", { text: m.enabled ? "启用" : "禁用" }),
        U.el("td", {}, [
          U.el("div", { class: "row" }, [
            U.el("button", { type: "button", class: "btn sm ghost", text: "编辑", onclick: () => openMemberModal(m) }),
            U.el("button", { type: "button", class: "btn sm ghost", text: "设备", onclick: () => openDevicesModal(m) }),
            U.el("button", { type: "button", class: "btn sm ghost", text: "校准用量", onclick: () => openUsageAdjustModal(m) }),
            U.el("button", { type: "button", class: "btn sm danger", text: "删除", onclick: async () => {
              if (!confirm("确认删除成员 " + m.name + "？")) return;
              try {
                await scopedFetch("/api/admin/members/" + m.id, { method: "DELETE" }, tok);
                await loadMembersTab();
              } catch (err) { if (!(err && err.name === "AbortError")) U.toast("失败: " + err.message); }
            }}),
          ]),
        ]),
      ]));
    }
  }

  async function saveCarpoolSettings(e) {
    e.preventDefault();
    if (isTenantBlocked() || !state.currentCarpool) return;
    const tok = currentTokens();
    try {
      await scopedFetch("/api/admin/settings", {
        method: "PUT",
        body: {
          name: $("cp-name").value.trim(),
          plan_name: $("cp-plan-name") ? $("cp-plan-name").value.trim() : "",
          max_seats: Number($("cp-max-seats").value || 0),
          max_member_devices: $("cp-max-member-devices") ? Number($("cp-max-member-devices").value || 0) : 0,
          bound_accounts: $("cp-bound-accounts").value.trim(),
          strict_account_match: $("cp-strict").checked,
          allow_member_self_enroll: $("cp-allow-self-enroll") ? $("cp-allow-self-enroll").checked : true,
        },
      }, tok);
      if (isStaleToken(tok)) return;
      U.toast("车队设置已保存");
      await loadCarpools(tok);
    } catch (err) { if (!(err && err.name === "AbortError")) U.toast("失败: " + err.message); }
  }

  function openCreateCarpoolModal() {
    if (isTenantBlocked()) return;
    const tok = currentTokens();
    const name = U.el("input", { required: true, placeholder: "新车队名称" });
    const seats = U.el("input", { type: "number", min: "0", value: "0" });
    const form = U.el("form", {
      class: "stack",
      onsubmit: async (e) => {
        e.preventDefault();
        try {
          const res = await scopedFetch("/api/owner/carpools", { method: "POST", body: { name: name.value.trim(), max_seats: Number(seats.value || 0) } }, tok);
          if (isStaleToken(tok)) return;
          closeModal();
          await loadCarpools(tok);
          if (isStaleToken(tok)) return;
          openCarpoolCodeModal(
            "车队已创建",
            (res.carpool && res.carpool.code_hint) || "AGYS-****-****-****",
            res.carpool_code,
            "关闭弹窗后仍可在「成员与设备 → 车队管理」中随时查看或复制。"
          );
        } catch (err) { if (!(err && err.name === "AbortError")) U.toast("失败: " + err.message); }
      },
    }, [
      U.el("label", {}, ["车队名称", name]),
      U.el("label", {}, ["人数上限 (0=不限)", seats]),
      U.el("button", { type: "submit", class: "btn primary", text: "创建" }),
    ]);
    openModal("新建车队", form);
  }

  async function rotateCarpoolCode() {
    if (isCodeBarBusy()) return;
    if (!confirm("轮换后旧拼车码将立即失效（已绑定设备上报不受影响），确认继续？")) return;
    invalidateCodeOperations();
    state.rotatingCode = true;
    const rotateBtn = $("btn-rotate-code");
    if (rotateBtn) rotateBtn.disabled = true;
    renderCarpoolCodeBar(state.currentCarpool);
    const tok = currentTokens();
    try {
      const res = await scopedFetch("/api/carpool/rotate-code", { method: "POST" }, tok);
      if (isStaleToken(tok)) return;
      invalidateCodeOperations();
      if (res.carpool) state.currentCarpool = res.carpool;
      renderCarpoolCodeBar(state.currentCarpool);
      await loadCarpools(tok);
      if (isStaleToken(tok)) return;
      openCarpoolCodeModal(
        "已轮换拼车码",
        (res.carpool && res.carpool.code_hint) || "AGYS-****-****-****",
        res.carpool_code,
        "旧拼车码已立即失效，已绑定的设备上报不受影响。"
      );
    } catch (err) {
      if (!(err && err.name === "AbortError")) U.toast("失败: " + err.message);
    } finally {
      if (rotateBtn) rotateBtn.disabled = false;
      if (!isStaleToken(tok)) {
        state.rotatingCode = false;
        renderCarpoolCodeBar(state.currentCarpool);
      }
    }
  }

  async function toggleCarpoolLock() {
    if (isTenantBlocked() || !state.currentCarpool) return;
    const tok = currentTokens();
    const locked = !(state.currentCarpool && state.currentCarpool.locked);
    try {
      await scopedFetch("/api/carpool/lock", { method: "POST", body: { locked } }, tok);
      if (isStaleToken(tok)) return;
      await loadMembersTab();
      U.toast(locked ? "已锁定车队" : "已解锁车队");
    } catch (err) { if (!(err && err.name === "AbortError")) U.toast("失败: " + err.message); }
  }

  async function deleteCurrentCarpool() {
    if (isTenantBlocked() || !state.currentCarpool || isCodeBarBusy()) return;
    if (!confirm("确定永久删除车队「" + state.currentCarpool.name + "」？")) return;
    invalidateCodeOperations();
    state.deletingCarpool = true;
    const deleteBtn = $("btn-delete-carpool");
    if (deleteBtn) deleteBtn.disabled = true;
    renderCarpoolCodeBar(state.currentCarpool);
    const tok = currentTokens();
    try {
      await scopedFetch("/api/owner/carpools/" + state.currentCarpool.id, { method: "DELETE" }, tok);
      if (isStaleToken(tok)) return;
      invalidateCodeOperations();
      renderCarpoolCodeBar(null);
      await loadCarpools(tok);
      await loadMembersTab();
      if (!isStaleToken(tok)) U.toast("已删除车队");
    } catch (err) {
      if (!(err && err.name === "AbortError")) U.toast("失败: " + err.message);
    } finally {
      if (deleteBtn) deleteBtn.disabled = false;
      if (!isStaleToken(tok)) {
        state.deletingCarpool = false;
        renderCarpoolCodeBar(state.currentCarpool);
      }
    }
  }

  function openMemberModal(m) {
    if (isTenantBlocked()) return;
    const isEdit = Boolean(m);
    const email = U.el("input", { value: isEdit ? m.email : "", disabled: isEdit, required: !isEdit });
    const name = U.el("input", { value: isEdit ? m.name : "", required: true });
    const note = U.el("input", { value: isEdit ? m.note : "" });
    const tg = U.el("input", { value: isEdit ? m.tg_user_id : "", placeholder: "可选" });
    const role = U.el("select", {}, [
      U.el("option", { value: "member", text: "member", selected: !isEdit || m.role === "member" }),
      U.el("option", { value: "admin", text: "admin", selected: isEdit && m.role === "admin" }),
    ]);
    const weight = U.el("input", { type: "number", step: "0.1", value: isEdit ? m.share_weight : "1" });
    const gp = U.el("input", { type: "number", step: "0.1", value: isEdit ? m.share_gemini_pct : "-1" });
    const p3 = U.el("input", { type: "number", step: "0.1", value: isEdit ? m.share_3p_pct : "-1" });
    const enabled = U.el("input", { type: "checkbox", checked: !isEdit || m.enabled });
    const sharePreviewBox = U.el("div", { class: "stack", style: "gap:4px;font-size:12px;" });
    const updateSharePreview = () => {
      const draftId = isEdit ? m.id : -1;
      const draftGem = gp.value.trim() === "" ? -1 : Number(gp.value);
      const draft3p = p3.value.trim() === "" ? -1 : Number(p3.value);
      const draftMember = {
        id: draftId,
        enabled: enabled.checked,
        share_weight: Number(weight.value || 1),
        share_gemini_pct: Number.isFinite(draftGem) ? draftGem : -1,
        share_3p_pct: Number.isFinite(draft3p) ? draft3p : -1,
      };
      const nextMembers = isEdit
        ? (state.members || []).map((it) => (it.id === m.id ? { ...it, ...draftMember } : it))
        : [...(state.members || []), draftMember];
      U.clear(sharePreviewBox);
      for (const [pool, label] of [["gemini", "Gemini"], ["claude_gpt", "Claude/GPT"]]) {
        const pv = computeAllocationPreview(nextMembers, {}, pool, "7d");
        const isBad = pv.status === "over_allocated";
        const isWarn = pv.status === "under_allocated" || pv.status === "auto_exhausted";
        sharePreviewBox.appendChild(U.el("div", {
          class: isBad ? "pill critical" : (isWarn ? "pill warn" : "hint"),
          text: formatSharePreviewText(label, pv),
        }));
      }
    };
    for (const el of [weight, gp, p3, enabled]) {
      el.addEventListener("input", updateSharePreview);
      el.addEventListener("change", updateSharePreview);
    }
    updateSharePreview();
    const tok = currentTokens();
    const form = U.el("form", {
      class: "stack",
      onsubmit: async (e) => {
        e.preventDefault();
        const body = {
          name: name.value.trim(), note: note.value.trim(), tg_user_id: tg.value.trim(), role: role.value,
          share_weight: Number(weight.value || 1), share_gemini_pct: Number(gp.value), share_3p_pct: Number(p3.value), enabled: enabled.checked,
        };
        try {
          let saveRes = null;
          if (isEdit) {
            saveRes = await scopedFetch("/api/admin/members/" + m.id, { method: "PUT", body }, tok);
          } else {
            body.email = email.value.trim();
            saveRes = await scopedFetch("/api/admin/members", { method: "POST", body }, tok);
          }
          if (isStaleToken(tok)) return;
          closeModal();
          await loadMembersTab();
          toastAllocationWarnings(saveRes, "已保存成员");
        } catch (err) { if (!(err && err.name === "AbortError")) U.toast("失败: " + err.message); }
      },
    }, [
      U.el("label", {}, ["邮箱", email]),
      U.el("label", {}, ["昵称", name]),
      U.el("label", {}, ["备注", note]),
      U.el("label", {}, ["Telegram User ID", tg]),
      U.el("label", {}, ["角色", role]),
      U.el("label", {}, ["权重", weight]),
      U.el("label", { title: "Gemini 池份额百分比" }, ["G 份额% (-1=自动)", gp]),
      U.el("label", { title: "Claude & GPT 池份额百分比" }, ["C 份额% (-1=自动)", p3]),
      U.el("label", { class: "checkbox" }, [enabled, "启用成员"]),
      sharePreviewBox,
      U.el("button", { type: "submit", class: "btn primary", text: "保存" }),
    ]);
    openModal(isEdit ? "编辑成员" : "添加成员", form);
  }

  async function openDevicesModal(m) {
    if (isTenantBlocked()) return;
    const tok = currentTokens();
    const data = await scopedFetch("/api/admin/members/" + m.id + "/devices", {}, tok);
    if (isStaleToken(tok)) return;
    const box = U.el("div", { class: "stack" }, [
      U.el("button", { type: "button", class: "btn sm primary", text: "签发个人 Telegram 绑定码", onclick: async () => {
        try {
          const res = await scopedFetch("/api/admin/members/" + m.id + "/tg-bind-token", { method: "POST" }, tok);
          if (isStaleToken(tok)) return;
          const items = [
            U.el("p", { class: "hint", text: "有效期至：" + res.expires_at + "（一次性有效，仅限私聊 Bot 使用）" }),
            U.el("label", {}, ["手动绑定指令", U.el("input", { value: res.manual_command || ("/bind " + res.bind_token), readonly: true })]),
          ];
          if (res.deep_link) {
            items.push(U.el("label", {}, ["一键绑定链接", U.el("input", { value: res.deep_link, readonly: true })]));
            items.push(U.el("button", { type: "button", class: "btn sm primary", text: "复制一键绑定链接", onclick: async () => {
              try {
                await copyTextToClipboard(res.deep_link);
                U.toast("已复制 Telegram 一键绑定链接");
              } catch (err) { U.toast("失败: " + err.message); }
            }}));
          }
          items.push(U.el("button", { type: "button", class: "btn sm ghost", text: "复制 /bind 指令", onclick: async () => {
            try {
              await copyTextToClipboard(res.manual_command || ("/bind " + res.bind_token));
              U.toast("已复制绑定指令");
            } catch (err) { U.toast("失败: " + err.message); }
          }}));
          openModal(m.name + " 的个人 Telegram 绑定码", U.el("div", { class: "stack" }, items));
        } catch (err) { if (!(err && err.name === "AbortError")) U.toast("失败: " + err.message); }
      }}),
      U.el("button", { type: "button", class: "btn sm primary", text: "签发设备授权码 (enroll_token)", onclick: async () => {
        try {
          const res = await scopedFetch("/api/admin/members/" + m.id + "/enroll-grant", { method: "POST" }, tok);
          if (isStaleToken(tok)) return;
          openModal(m.name + " 的一次性设备授权码", U.el("div", { class: "stack" }, [
            U.el("p", { class: "hint", text: "有效期至：" + res.expires_at + "（仅限客户端新增或重绑设备使用一次，不能用于 Telegram /bind）" }),
            U.el("input", { value: res.enroll_token, readonly: true }),
          ]));
        } catch (err) { if (!(err && err.name === "AbortError")) U.toast("失败: " + err.message); }
      }}),
      U.el("button", { type: "button", class: "btn sm ghost", text: "重置该成员全部 Token", onclick: async () => {
        if (!confirm("将吊销全部旧设备 Token 与未使用的旧设备授权码，确认继续？")) return;
        try {
          const res = await scopedFetch("/api/admin/members/" + m.id + "/reset-token", { method: "POST" }, tok);
          if (isStaleToken(tok)) return;
          U.toast("已重置，新设备授权码已签发");
          openModal(m.name + " 已重置凭据", U.el("div", { class: "stack" }, [
            U.el("p", { class: "hint", text: "请把以下一次性设备授权码（enroll_token）发给成员在客户端重新绑定设备（仅展示一次）：" }),
            U.el("input", { value: res.enroll_token || res.device_token, readonly: true }),
          ]));
        } catch (err) { if (!(err && err.name === "AbortError")) U.toast("失败: " + err.message); }
      }}),
    ]);
    for (const d of (data.devices || [])) {
      box.appendChild(U.el("div", { class: "rule-item" }, [
        U.el("div", { class: "meta-row" }, [
          U.el("span", { text: d.client_type + " · " + d.token_prefix + " (" + (d.agent_os || "未知系统") + ")" }),
          U.el("button", { type: "button", class: "btn sm danger", text: "踢出", onclick: async () => {
            try {
              await scopedFetch("/api/admin/members/" + m.id + "/devices/" + d.id, { method: "DELETE" }, tok);
              if (isStaleToken(tok)) return;
              openDevicesModal(m);
            } catch (err) { if (!(err && err.name === "AbortError")) U.toast("失败: " + err.message); }
          }}),
        ]),
      ]));
    }
    openModal(m.name + " 的设备列表", box);
  }

  function fmtSignedUSD(v) {
    const n = Number(v || 0);
    if (!isFinite(n)) return "+$0.00";
    return (n >= 0 ? "+" : "-") + U.fmtUSD(Math.abs(n));
  }

  async function openUsageAdjustModal(m) {
    if (isTenantBlocked()) return;
    const tok = currentTokens();
    let data;
    try {
      data = await scopedFetch("/api/admin/members/" + m.id + "/usage-adjustments", {}, tok);
    } catch (err) {
      if (err && err.name === "AbortError") return;
      U.toast("加载失败: " + err.message);
      return;
    }
    if (isStaleToken(tok)) return;

    const currentSpent = data.current_spent || {};
    const defaultEff = data.default_effective_at || {};
    const adjustments = data.adjustments || [];
    const getSpent = (pool, wk) => Number(((currentSpent[pool] || {})[wk]) || 0);
    const getDefEff = (pool, wk) => String(((defaultEff[pool] || {})[wk]) || "");

    const poolSel = U.el("select", {}, [
      U.el("option", { value: "gemini", text: "Gemini 池" }),
      U.el("option", { value: "claude_gpt", text: "Claude & GPT 池" }),
    ]);
    const modeSel = U.el("select", {}, [
      U.el("option", { value: "set_total", text: "设为当前总用量（自动补差额）" }),
      U.el("option", { value: "delta", text: "直接增减金额（+/- USD）" }),
    ]);
    const winSel = U.el("select", {}, [
      U.el("option", { value: "7d", text: "当前 7d 周期（推荐，换周期自动过期）" }),
      U.el("option", { value: "5h", text: "当前 5h 短窗" }),
      U.el("option", { value: "today", text: "今日" }),
    ]);
    const amtLabelText = U.el("span", { text: "目标总用量 (USD)" });
    const amtInput = U.el("input", { type: "number", step: "0.01", placeholder: "例如 662.00", required: true });
    const noteInput = U.el("input", { type: "text", maxlength: "200", placeholder: "可选，如：补录旧版历史用量" });
    const effInput = U.el("input", { type: "text", placeholder: "留空自动选择窗口内锚点时间" });
    const previewEl = U.el("div", { class: "adj-preview hint" });
    const submitBtn = U.el("button", { type: "submit", class: "btn primary", text: "写入校准并生效" });

    const updatePreview = () => {
      const pool = poolSel.value;
      const mode = modeSel.value;
      const wk = winSel.value;
      const cur = getSpent(pool, wk);
      const defIso = getDefEff(pool, wk);
      const pName = pool === "claude_gpt" ? "Claude & GPT" : "Gemini";
      amtLabelText.textContent = mode === "set_total" ? "目标总用量 (USD)" : "增减金额 (USD，可填负数)";
      amtInput.placeholder = mode === "set_total" ? ("例如 " + (cur + 100).toFixed(2)) : "例如 211.06 或 -15.00";
      effInput.placeholder = defIso ? ("留空自动使用: " + defIso) : "可选 RFC3339 时间";

      const raw = amtInput.value.trim();
      if (raw === "") {
        previewEl.textContent = "当前 " + pName + " " + wk + " 已计 " + U.fmtUSD(cur) + "，请输入金额预览校准差额（后续新用量继续累加）。";
        return;
      }
      const val = Number(raw);
      if (!isFinite(val)) {
        previewEl.textContent = "请输入有效数字金额。";
        return;
      }
      if (mode === "set_total") {
        if (val < 0) {
          previewEl.textContent = "目标总用量不能小于 $0.00。";
          return;
        }
        const delta = val - cur;
        if (Math.abs(delta) < 0.005) {
          previewEl.textContent = "当前 " + pName + " " + wk + " 已计 " + U.fmtUSD(cur) + "，与目标金额一致，无需写入。";
          return;
        }
        const verb = delta >= 0 ? "将补录 " : "将扣减 ";
        previewEl.textContent = "当前 " + pName + " " + wk + " 已计 " + U.fmtUSD(cur) + " → " + verb + fmtSignedUSD(delta) + "（校准后总额 " + U.fmtUSD(val) + "，后续新用量继续累加）";
      } else {
        if (Math.abs(val) < 0.005) {
          previewEl.textContent = "增减金额绝对值需 ≥ $0.005。";
          return;
        }
        const after = Math.max(0, cur + val);
        previewEl.textContent = "当前 " + pName + " " + wk + " 已计 " + U.fmtUSD(cur) + " → 本次 " + fmtSignedUSD(val) + "（校准后总额 " + U.fmtUSD(after) + "，后续新用量继续累加）";
      }
    };

    poolSel.addEventListener("change", updatePreview);
    modeSel.addEventListener("change", updatePreview);
    winSel.addEventListener("change", updatePreview);
    amtInput.addEventListener("input", updatePreview);
    updatePreview();

    const form = U.el("form", {
      class: "stack",
      onsubmit: async (e) => {
        e.preventDefault();
        const mode = modeSel.value;
        const val = Number(amtInput.value);
        if (!isFinite(val)) {
          U.toast("请输入有效金额");
          return;
        }
        const body = {
          pool: poolSel.value,
          mode,
          window_key: winSel.value,
          note: noteInput.value.trim(),
        };
        if (effInput.value.trim()) {
          body.effective_at = effInput.value.trim();
        }
        if (mode === "set_total") body.target_usd = val;
        else body.amount_usd = val;

        submitBtn.disabled = true;
        try {
          const res = await scopedFetch("/api/admin/members/" + m.id + "/usage-adjustments", {
            method: "POST",
            body,
          }, tok);
          if (isStaleToken(tok)) return;
          const delta = res.adjustment ? res.adjustment.amount_usd : 0;
          U.toast("已写入校准 " + fmtSignedUSD(delta) + "（" + U.fmtUSD(res.new_spent_usd) + "）");
          await refreshActiveTab();
          if (!isStaleToken(tok)) await openUsageAdjustModal(m);
        } catch (err) {
          if (err && err.name === "AbortError") return;
          U.toast("失败: " + err.message);
        } finally {
          submitBtn.disabled = false;
        }
      },
    }, [
      U.el("div", { class: "adj-summary-box" }, [
        U.el("div", { class: "adj-summary-row" }, [
          U.el("span", { text: "Gemini 池" }),
          U.el("span", { class: "mono", text: "7d " + U.fmtUSD(getSpent("gemini", "7d")) + " · 5h " + U.fmtUSD(getSpent("gemini", "5h")) }),
        ]),
        U.el("div", { class: "adj-summary-row" }, [
          U.el("span", { text: "Claude & GPT 池" }),
          U.el("span", { class: "mono", text: "7d " + U.fmtUSD(getSpent("claude_gpt", "7d")) + " · 5h " + U.fmtUSD(getSpent("claude_gpt", "5h")) }),
        ]),
      ]),
      U.el("label", {}, ["配额池", poolSel]),
      U.el("label", {}, ["校准方式", modeSel]),
      U.el("label", {}, ["生效窗口", winSel]),
      U.el("label", {}, [amtLabelText, amtInput]),
      previewEl,
      U.el("label", {}, ["备注（可选）", noteInput]),
      U.el("label", {}, ["自定义生效时间（可选 RFC3339）", effInput]),
      submitBtn,
    ]);

    const listBox = U.el("div", { class: "stack", style: "margin-top:14px" }, [
      U.el("div", { class: "hint", text: "已写入的校准记录（撤销后立即回退，换周期后自动过期）" }),
    ]);
    if (adjustments.length === 0) {
      listBox.appendChild(U.el("p", { class: "hint", text: "暂无手动校准记录。" }));
    } else {
      for (const adj of adjustments) {
        const subParts = [adj.effective_at];
        if (adj.note) subParts.push(adj.note);
        listBox.appendChild(U.el("div", { class: "rule-item" }, [
          U.el("div", { class: "meta-row" }, [
            U.el("div", { style: "min-width:0" }, [
              U.el("div", {}, [
                U.el("strong", { text: U.poolLabel(adj.pool) + " " }),
                U.el("span", { class: "mono", text: fmtSignedUSD(adj.amount_usd) }),
              ]),
              U.el("div", { class: "hint mono", text: subParts.join(" · ") }),
            ]),
            U.el("button", {
              type: "button",
              class: "btn sm danger",
              text: "撤销",
              onclick: async () => {
                if (!confirm("确认撤销这笔校准记录（" + fmtSignedUSD(adj.amount_usd) + "）？")) return;
                try {
                  await scopedFetch("/api/admin/usage-adjustments/" + adj.id, { method: "DELETE" }, tok);
                  if (isStaleToken(tok)) return;
                  U.toast("已撤销校准记录");
                  await refreshActiveTab();
                  if (!isStaleToken(tok)) await openUsageAdjustModal(m);
                } catch (err) {
                  if (err && err.name === "AbortError") return;
                  U.toast("失败: " + err.message);
                }
              },
            }),
          ]),
        ]));
      }
    }

    openModal(m.name + " · 用量校准", U.el("div", { class: "stack" }, [form, listBox]));
  }

  async function loadRulesTab(tok = currentTokens()) {
    const [pData, mData, rData] = await Promise.all([
      scopedFetch("/api/admin/pools", {}, tok),
      scopedFetch("/api/admin/members", {}, tok),
      scopedFetch("/api/admin/rules", {}, tok),
    ]);
    if (isStaleToken(tok)) return;
    state.members = mData.members || [];
    state.overrides = pData.overrides || [];
    state.rules = rData.rules || [];

    const pBox = $("pool-settings-container");
    U.clear(pBox);
    for (const ps of (pData.pools || [])) {
      const c5 = U.el("input", { type: "number", step: "1", value: ps.cap_5h_usd });
      const c7 = U.el("input", { type: "number", step: "1", value: ps.cap_7d_usd });
      const c30 = U.el("input", { type: "number", step: "1", value: ps.cap_30d_usd });
      const cs = U.el("input", { type: "text", value: ps.cycle_start_override || "", placeholder: "可选 ISO 周期起点" });
      const learned7d = Number(ps.cap_7d_calibrated || 0) > 0 ? Number(ps.cap_7d_calibrated) : Number(ps.cap_7d_prev_calibrated || 0);
      const learned5h = Number(ps.cap_5h_calibrated || 0) > 0 ? Number(ps.cap_5h_calibrated) : Number(ps.cap_5h_prev_calibrated || 0);
      const hasLearned = learned7d > 0 || learned5h > 0;
      const learnedText = hasLearned
        ? ("历史实测满池：7d ≈ " + (learned7d > 0 ? U.fmtUSD(learned7d) : "—") + " · 5h ≈ " + (learned5h > 0 ? U.fmtUSD(learned5h) : "—"))
        : "尚无历史实测记录";
      const clearLearnedBtn = hasLearned
        ? U.el("button", {
            type: "button",
            class: "btn sm ghost",
            text: "清除学习值",
            onclick: async (ev) => {
              if (isTenantBlocked() || !state.currentCarpool) return;
              const btn = ev && ev.currentTarget ? ev.currentTarget : null;
              if (btn && btn.disabled) return;
              if (btn) btn.disabled = true;
              try {
                await scopedFetch("/api/admin/pools/" + encodeURIComponent(ps.pool) + "/calibrated-cap", { method: "DELETE" }, tok);
                if (isStaleToken(tok)) return;
                U.toast("已清除 " + U.poolLabel(ps.pool) + " 的历史学习值");
                await loadRulesTab(tok);
              } catch (err) {
                if (err && err.name === "AbortError") return;
                handleScopedLoadError(err);
              } finally {
                if (btn && btn.isConnected && !isStaleToken(tok)) btn.disabled = false;
              }
            },
          })
        : null;
      pBox.appendChild(U.el("form", {
        class: "card stack",
        onsubmit: async (e) => {
          e.preventDefault();
          await scopedFetch("/api/admin/pools/" + ps.pool, {
            method: "PUT",
            body: { cap_5h_usd: Number(c5.value), cap_7d_usd: Number(c7.value), cap_30d_usd: Number(c30.value), cycle_start_override: cs.value.trim() },
          }, tok);
          U.toast("已保存 " + U.poolLabel(ps.pool));
        },
      }, [
        U.el("h3", { text: U.poolLabel(ps.pool) }),
        U.el("div", { class: "hint", text: learnedText }),
        U.el("label", {}, ["5h 参考上限 USD", c5]),
        U.el("label", {}, ["7d 参考上限 USD", c7]),
        U.el("label", {}, ["30d 参考上限 USD", c30]),
        U.el("label", {}, ["7d 周期起算覆写", cs]),
        U.el("div", { class: "row" }, [
          U.el("button", { type: "submit", class: "btn sm primary", text: "保存池配置" }),
          clearLearnedBtn,
        ]),
      ]));
    }

    const ovMap = {};
    for (const o of state.overrides) {
      ovMap[o.member_id + "|" + o.pool + "|" + o.window_key] = o.quota_pct;
    }
    const matrixWarnBanner = $("matrix-warning-banner");
    const renderMatrixWarnings = (warns) => {
      if (!matrixWarnBanner) return;
      const list = Array.isArray(warns) ? warns.filter((w) => w && w.status !== "ok") : [];
      if (list.length === 0) {
        matrixWarnBanner.textContent = "";
        matrixWarnBanner.classList.add("hidden");
        return;
      }
      matrixWarnBanner.textContent = "非阻塞提醒：" + list.map((w) => w.warning).filter(Boolean).join("；");
      matrixWarnBanner.classList.remove("hidden");
    };
    renderMatrixWarnings(pData.allocation_summaries || []);

    const cols = [["gemini", "5h"], ["gemini", "7d"], ["gemini", "30d"], ["claude_gpt", "5h"], ["claude_gpt", "7d"], ["claude_gpt", "30d"]];
    const mtbody = $("matrix-tbody");
    const mtfoot = $("matrix-tfoot");
    U.clear(mtbody);
    const rowInputs = [];
    const updateMatrixFooter = () => {
      if (!mtfoot) return;
      const liveOv = {};
      for (const row of rowInputs) {
        cols.forEach(([pool, wk], i) => {
          const raw = row.inputs[i].value.trim();
          const num = raw === "" ? -1 : Number(raw);
          if (Number.isFinite(num) && num >= 0) {
            liveOv[row.member.id + "|" + pool + "|" + wk] = num;
          }
        });
      }
      U.clear(mtfoot);
      const cells = [U.el("td", {}, [U.el("strong", { text: "合计 / 状态" })])];
      for (const [pool, wk] of cols) {
        const pv = computeAllocationPreview(state.members, liveOv, pool, wk);
        const title = formatSharePreviewText((pool === "claude_gpt" ? "Claude/GPT " : "Gemini ") + wk, pv);
        cells.push(U.el("td", { title }, [
          U.el("div", { class: "mono", style: "font-size:11px;", text: "固 " + pv.fixedSumPct + "% / 自 " + pv.autoCount }),
          U.el("span", { class: pv.cls, style: "font-size:10px;", text: pv.label }),
        ]));
      }
      cells.push(U.el("td", { text: "" }));
      mtfoot.appendChild(U.el("tr", {}, cells));
    };

    for (const m of state.members) {
      const inputs = cols.map(([pool, wk]) => {
        const key = m.id + "|" + pool + "|" + wk;
        const inp = U.el("input", { class: "mini", type: "number", step: "0.1", min: "-1", max: "100", value: ovMap[key] !== undefined ? ovMap[key] : "" });
        inp.addEventListener("input", updateMatrixFooter);
        inp.addEventListener("change", updateMatrixFooter);
        return inp;
      });
      rowInputs.push({ member: m, inputs });
      mtbody.appendChild(U.el("tr", {}, [
        U.el("td", { text: m.name + (m.enabled ? "" : " (已停用)") }),
        ...inputs.map((inp) => U.el("td", {}, [inp])),
        U.el("td", {}, [
          U.el("button", { type: "button", class: "btn sm primary", text: "保存", onclick: async () => {
            const items = cols.map(([pool, wk], i) => {
              const raw = inputs[i].value.trim();
              return { pool, window_key: wk, quota_pct: raw === "" ? -1 : Number(raw) };
            });
            try {
              const saveRes = await scopedFetch("/api/admin/members/" + m.id + "/quotas", { method: "PUT", body: { overrides: items } }, tok);
              if (isStaleToken(tok)) return;
              const warns = toastAllocationWarnings(saveRes, "已保存 " + m.name + " 的百分比覆写");
              renderMatrixWarnings(warns);
            } catch (err) {
              if (!(err && err.name === "AbortError")) U.toast("失败: " + err.message);
            }
          }}),
        ]),
      ]));
    }
    updateMatrixFooter();

    const rtbody = $("rules-tbody");
    U.clear(rtbody);
    for (const r of state.rules) {
      rtbody.appendChild(U.el("tr", {}, [
        U.el("td", { text: r.name }),
        U.el("td", { text: r.member_id === 0 ? "全员" : ("#" + r.member_id) }),
        U.el("td", { text: U.poolLabel(r.pool) }),
        U.el("td", { text: r.window_type === "calendar_day" ? "自然日" : ("滚动 " + r.window_seconds + "s") }),
        U.el("td", { text: (r.basis === "pool" ? "池总量" : "个人配额") + " (" + r.reference_window + ")" }),
        U.el("td", { text: r.warn_pct + "% / " + r.limit_pct + "%" }),
        U.el("td", { text: String(r.cooldown_minutes) }),
        U.el("td", { text: r.enabled ? "是" : "否" }),
        U.el("td", {}, [
          U.el("div", { class: "row" }, [
            U.el("button", { type: "button", class: "btn sm ghost", text: "编辑", onclick: () => openRuleModal(r) }),
            U.el("button", { type: "button", class: "btn sm danger", text: "删", onclick: async () => {
              await scopedFetch("/api/admin/rules/" + r.id, { method: "DELETE" }, tok);
              await loadRulesTab();
            }}),
          ]),
        ]),
      ]));
    }
  }

  function openRuleModal(r) {
    if (isTenantBlocked()) return;
    const isEdit = Boolean(r);
    const name = U.el("input", { value: isEdit ? r.name : "", required: true });
    const memberSel = U.el("select", {}, [
      U.el("option", { value: "0", text: "车队全员" }),
      ...state.members.map((m) => U.el("option", { value: String(m.id), text: m.name, selected: isEdit && r.member_id === m.id })),
    ]);
    const pool = U.el("select", {}, ["all", "gemini", "claude_gpt"].map((p) => U.el("option", { value: p, text: U.poolLabel(p), selected: isEdit && r.pool === p })));
    const wtype = U.el("select", {}, [
      U.el("option", { value: "calendar_day", text: "自然日 (calendar_day)", selected: !isEdit || r.window_type === "calendar_day" }),
      U.el("option", { value: "rolling", text: "滚动秒数 (rolling)", selected: isEdit && r.window_type === "rolling" }),
    ]);
    const wsec = U.el("input", { type: "number", value: isEdit ? r.window_seconds : "86400" });
    const basis = U.el("select", {}, [
      U.el("option", { value: "member_quota", text: "个人配额 (member_quota)", selected: !isEdit || r.basis === "member_quota" }),
      U.el("option", { value: "pool", text: "池子总量 (pool)", selected: isEdit && r.basis === "pool" }),
    ]);
    const refw = U.el("select", {}, ["5h", "7d", "30d"].map((w) => U.el("option", { value: w, text: w, selected: (isEdit ? r.reference_window : "7d") === w })));
    const warn = U.el("input", { type: "number", step: "0.5", value: isEdit ? r.warn_pct : "25" });
    const lim = U.el("input", { type: "number", step: "0.5", value: isEdit ? r.limit_pct : "35" });
    const cd = U.el("input", { type: "number", value: isEdit ? r.cooldown_minutes : "60" });
    const enabled = U.el("input", { type: "checkbox", checked: !isEdit || r.enabled });

    const tok = currentTokens();
    const form = U.el("form", {
      class: "stack",
      onsubmit: async (e) => {
        e.preventDefault();
        const body = {
          name: name.value.trim(), member_id: Number(memberSel.value), pool: pool.value,
          window_type: wtype.value, window_seconds: Number(wsec.value || 86400),
          basis: basis.value, reference_window: refw.value,
          warn_pct: Number(warn.value || 0), limit_pct: Number(lim.value || 0),
          cooldown_minutes: Number(cd.value || 60), enabled: enabled.checked,
        };
        try {
          if (isEdit) await scopedFetch("/api/admin/rules/" + r.id, { method: "PUT", body }, tok);
          else await scopedFetch("/api/admin/rules", { method: "POST", body }, tok);
          if (isStaleToken(tok)) return;
          closeModal();
          await loadRulesTab();
          U.toast("规则已保存");
        } catch (err) { if (!(err && err.name === "AbortError")) U.toast("失败: " + err.message); }
      },
    }, [
      U.el("label", {}, ["规则名称", name]),
      U.el("label", {}, ["适用对象", memberSel]),
      U.el("label", {}, ["配额池", pool]),
      U.el("label", {}, ["窗口类型", wtype]),
      U.el("label", {}, ["滚动秒数", wsec]),
      U.el("label", {}, ["百分比基准", basis]),
      U.el("label", {}, ["参考窗口", refw]),
      U.el("label", {}, ["预警阈值%", warn]),
      U.el("label", {}, ["上限阈值%", lim]),
      U.el("label", {}, ["冷却分钟数", cd]),
      U.el("label", { class: "checkbox" }, [enabled, "启用规则"]),
      U.el("button", { type: "submit", class: "btn primary", text: "保存规则" }),
    ]);
    openModal(isEdit ? "编辑规则" : "新增限制规则", form);
  }

  async function loadPricingTab(tok = currentTokens()) {
    const [data, uncData] = await Promise.all([
      scopedFetch("/api/admin/pricing", {}, tok),
      scopedFetch("/api/admin/pricing/unconfigured", {}, tok),
    ]);
    if (isStaleToken(tok)) return;
    state.pricing = data.pricing || [];
    const uncBox = $("pricing-unconfigured");
    const unc = uncData.unconfigured_models || [];
    U.clear(uncBox);
    if (unc.length > 0) {
      uncBox.classList.remove("hidden");
      uncBox.appendChild(U.el("span", { text: "未配置模型：" }));
      for (const m of unc) {
        uncBox.appendChild(U.el("button", {
          type: "button", class: "btn sm ghost", style: "margin-left:6px",
          text: "+ " + m,
          onclick: () => openPricingModal({ model_pattern: m, match_type: "exact", pool: m.includes("claude") || m.includes("gpt") ? "claude_gpt" : "gemini", input_price: 2, cache_read_price: 0.1, output_price: 10, enabled: true }),
        }));
      }
    } else {
      uncBox.classList.add("hidden");
    }

    const tbody = $("pricing-tbody");
    U.clear(tbody);
    for (const p of state.pricing) {
      tbody.appendChild(U.el("tr", {}, [
        U.el("td", { text: p.model_pattern }),
        U.el("td", { text: p.match_type }),
        U.el("td", { text: U.poolLabel(p.pool) }),
        U.el("td", { text: String(p.input_price) }),
        U.el("td", { text: String(p.cache_read_price) }),
        U.el("td", { text: String(p.output_price) }),
        U.el("td", { text: p.enabled ? "是" : "否" }),
        U.el("td", {}, [
          U.el("div", { class: "row" }, [
            U.el("button", { type: "button", class: "btn sm ghost", text: "编辑", onclick: () => openPricingModal(p) }),
            U.el("button", { type: "button", class: "btn sm danger", text: "删", onclick: async () => {
              await scopedFetch("/api/admin/pricing/" + p.id, { method: "DELETE" }, tok);
              await loadPricingTab();
            }}),
          ]),
        ]),
      ]));
    }
  }

  function runPricingMatchTest() {
    const raw = $("pricing-test-input").value.trim().toLowerCase();
    const out = $("pricing-test-result");
    if (!raw) { out.textContent = ""; return; }
    const enabled = state.pricing.filter((p) => p.enabled);
    const exact = enabled.find((p) => p.match_type === "exact" && p.model_pattern.toLowerCase() === raw);
    if (exact) {
      out.textContent = "命中 exact: " + exact.model_pattern + " (" + U.poolLabel(exact.pool) + ")";
      return;
    }
    const prefs = enabled.filter((p) => p.match_type !== "exact" && raw.startsWith(p.model_pattern.toLowerCase()))
      .sort((a, b) => b.model_pattern.length - a.model_pattern.length);
    if (prefs.length > 0) {
      out.textContent = "命中 prefix: " + prefs[0].model_pattern + " (" + U.poolLabel(prefs[0].pool) + ")";
      return;
    }
    out.textContent = "未命中任何启用规则，将使用兜底单价";
  }

  function openPricingModal(p) {
    if (isTenantBlocked()) return;
    const pat = U.el("input", { value: p ? p.model_pattern : "", required: true });
    const mt = U.el("select", {}, [
      U.el("option", { value: "prefix", text: "prefix（最长前缀）", selected: !p || p.match_type !== "exact" }),
      U.el("option", { value: "exact", text: "exact（精确优先）", selected: p && p.match_type === "exact" }),
    ]);
    const pool = U.el("select", {}, [
      U.el("option", { value: "gemini", text: "Gemini 池", selected: !p || p.pool === "gemini" }),
      U.el("option", { value: "claude_gpt", text: "Claude & GPT 池", selected: p && p.pool === "claude_gpt" }),
    ]);
    const inp = U.el("input", { type: "number", step: "0.001", value: p ? p.input_price : "2" });
    const cache = U.el("input", { type: "number", step: "0.001", value: p ? p.cache_read_price : "0.1" });
    const outp = U.el("input", { type: "number", step: "0.001", value: p ? p.output_price : "10" });
    const note = U.el("input", { value: p ? (p.note || "") : "" });
    const enabled = U.el("input", { type: "checkbox", checked: !p || p.enabled !== false });
    const tok = currentTokens();
    const form = U.el("form", {
      class: "stack",
      onsubmit: async (e) => {
        e.preventDefault();
        const body = {
          model_pattern: pat.value.trim(), match_type: mt.value, pool: pool.value,
          input_price: Number(inp.value), cache_read_price: Number(cache.value), output_price: Number(outp.value),
          note: note.value.trim(), enabled: enabled.checked,
        };
        try {
          if (p && p.id) {
            await scopedFetch("/api/admin/pricing/" + p.id, { method: "PUT", body }, tok);
          } else {
            await scopedFetch("/api/admin/pricing", { method: "POST", body }, tok);
          }
          if (isStaleToken(tok)) return;
          closeModal();
          await loadPricingTab();
          U.toast("模型定价已保存");
        } catch (err) { if (!(err && err.name === "AbortError")) U.toast("失败: " + err.message); }
      },
    }, [
      U.el("label", {}, ["模型模式", pat]),
      U.el("label", {}, ["匹配类型", mt]),
      U.el("label", {}, ["所属池子", pool]),
      U.el("label", {}, ["输入单价", inp]),
      U.el("label", {}, ["缓存读单价", cache]),
      U.el("label", {}, ["输出单价", outp]),
      U.el("label", {}, ["备注", note]),
      U.el("label", { class: "checkbox" }, [enabled, "启用"]),
      U.el("button", { type: "submit", class: "btn primary", text: "保存" }),
    ]);
    openModal(p ? "编辑模型定价" : "新增模型定价", form);
  }

  async function loadTelegramTab(tok = currentTokens()) {
    const targetCarpoolId = Number((state.currentCarpool && state.currentCarpool.id) || 0);
    setTelegramFormDisabled(true);
    let data;
    try {
      data = await scopedFetch("/api/admin/telegram", {}, tok);
    } catch (err) {
      if (err && err.name === "AbortError") return;
      if (!isStaleToken(tok)) {
        state.tgFormHydratedCarpoolId = 0;
        setTelegramFormDisabled(true);
      }
      throw err;
    }
    if (isStaleToken(tok)) return;
    const currentId = Number((state.currentCarpool && state.currentCarpool.id) || 0);
    if (targetCarpoolId && currentId && targetCarpoolId !== currentId) return;
    const c = data.telegram || {};
    $("tg-enabled").checked = Boolean(c.enabled);
    if ($("tg-allow-code-bind")) $("tg-allow-code-bind").checked = c.allow_member_code_bind !== false;
    $("tg-token").value = c.bot_token || "";
    $("tg-group-chat").value = c.group_chat_id || "";
    $("tg-admin-chat").value = c.admin_chat_id || "";
    $("tg-warn-target").value = c.notify_warn_target || "admin";
    $("tg-critical-target").value = c.notify_critical_target || "both";
    $("tg-digest-target").value = c.notify_digest_target || "group";
    $("tg-digest-enabled").checked = Boolean(c.digest_enabled);
    $("tg-digest-hour").value = c.digest_hour ?? 22;
    $("tg-gap-pct").value = c.gap_alert_pct ?? 15;
    $("tg-thresholds").value = c.pool_low_thresholds || "50,20,10";
    $("tg-silent-start").value = c.silent_start_hour ?? 23;
    $("tg-silent-end").value = c.silent_end_hour ?? 8;
    $("tg-muted-until").value = c.muted_until || "";
    const preset = $("tg-mute-preset");
    if (preset) preset.value = "";
    state.tgFormHydratedCarpoolId = currentId;
    setTelegramFormDisabled(false);
    await loadAlerts(tok);
  }

  async function applyTelegramMute() {
    if (isTenantBlocked() || !state.currentCarpool) return;
    const presetVal = ($("tg-mute-preset") ? $("tg-mute-preset").value : "");
    if (!presetVal) {
      U.toast("请先选择静音时长（30m / 2h / 12h / 24h / off）");
      return;
    }
    const tok = currentTokens();
    const carpoolID = Number((state.currentCarpool && state.currentCarpool.id) || 0);
    try {
      const res = await scopedFetch("/api/admin/telegram/mute", {
        method: "POST",
        body: { carpool_id: carpoolID, duration: presetVal },
      }, tok);
      if (isStaleToken(tok)) return;
      if ($("tg-muted-until")) $("tg-muted-until").value = res.muted_until || "";
      if ($("tg-mute-preset")) $("tg-mute-preset").value = "";
      U.toast(presetVal === "off" ? "已解除静音" : "静音设置已应用");
    } catch (err) {
      if (err && err.name === "AbortError") return;
      U.toast("失败: " + err.message);
    }
  }

  async function saveTelegramConfig(e) {
    e.preventDefault();
    if (isTenantBlocked() || !state.currentCarpool || state.tgFormHydratedCarpoolId !== state.currentCarpool.id) {
      U.toast("Telegram 配置尚未加载完成，请稍后重试");
      return;
    }
    const tok = currentTokens();
    try {
      await scopedFetch("/api/admin/telegram", {
        method: "PUT",
        body: {
          enabled: $("tg-enabled").checked,
          allow_member_code_bind: $("tg-allow-code-bind") ? $("tg-allow-code-bind").checked : true,
          bot_token: $("tg-token").value.trim(),
          group_chat_id: $("tg-group-chat").value.trim(),
          admin_chat_id: $("tg-admin-chat").value.trim(),
          notify_warn_target: $("tg-warn-target").value,
          notify_critical_target: $("tg-critical-target").value,
          notify_digest_target: $("tg-digest-target").value,
          digest_enabled: $("tg-digest-enabled").checked,
          digest_hour: Number($("tg-digest-hour").value || 22),
          gap_alert_pct: Number($("tg-gap-pct").value || 15),
          pool_low_thresholds: $("tg-thresholds").value.trim(),
          silent_start_hour: Number($("tg-silent-start").value || 23),
          silent_end_hour: Number($("tg-silent-end").value || 8),
        },
      }, tok);
      if (isStaleToken(tok)) return;
      U.toast("Telegram 配置已保存并热重载（静音状态保持不变）");
      await loadTelegramTab();
    } catch (err) {
      if (err && err.name === "AbortError") return;
      U.toast("失败: " + err.message);
    }
  }

  async function loadAlerts(tok = currentTokens()) {
    try {
      const data = await scopedFetch("/api/admin/alerts?limit=100", {}, tok);
      if (isStaleToken(tok)) return;
      const tbody = $("alerts-tbody");
      U.clear(tbody);
      for (const a of (data.alerts || [])) {
        tbody.appendChild(U.el("tr", {}, [
          U.el("td", { text: a.sent_at }),
          U.el("td", { text: a.severity }),
          U.el("td", { text: a.rule_key }),
          U.el("td", { text: a.title }),
          U.el("td", { text: a.message }),
        ]));
      }
    } catch (err) {
      if (err && err.name === "AbortError") return;
      throw err;
    }
  }

  let countdownTimer = null;
  function refreshCountdowns() {
    if (document.hidden) return;
    document.querySelectorAll("[data-reset-iso]").forEach((el) => {
      const iso = el.dataset && el.dataset.resetIso;
      if (iso) el.textContent = fmtResetCountdownLabel(iso);
    });
  }
  function stopCountdownTimer() {
    if (countdownTimer !== null) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
  }
  function startCountdownTimer() {
    if (countdownTimer !== null) return;
    countdownTimer = setInterval(refreshCountdowns, 60000);
  }

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refreshCountdowns();
  });
  window.addEventListener("pageshow", (event) => {
    if (event && event.persisted) {
      startCountdownTimer();
      refreshCountdowns();
    }
  });
  window.addEventListener("pagehide", stopCountdownTimer);
  window.addEventListener("beforeunload", stopCountdownTimer);
  document.addEventListener("DOMContentLoaded", () => {
    startCountdownTimer();
    init();
  });
})();
