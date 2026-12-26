/* agy-scout safe DOM & API helpers (strict XSS protection, zero unsafe HTML interpolation) */
(function () {
  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === "class") node.className = String(v);
        else if (k === "text") node.textContent = String(v);
        else if (k === "style") node.setAttribute("style", String(v));
        else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
        else node.setAttribute(k, v === true ? "" : String(v));
      }
    }
    if (Array.isArray(children)) {
      for (const ch of children) {
        if (ch === null || ch === undefined || ch === false) continue;
        node.appendChild(typeof ch === "string" ? document.createTextNode(ch) : ch);
      }
    }
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  async function api(path, opts) {
    const options = Object.assign({ credentials: "same-origin" }, opts || {});
    options.headers = Object.assign(
      { "X-Requested-With": "agy-scout" },
      options.headers || {}
    );
    if (options.body && typeof options.body !== "string") {
      options.headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(options.body);
    }
    const resp = await fetch(path, options);
    let data = {};
    try { data = await resp.json(); } catch (_) {}
    if (!resp.ok) {
      throw new Error(data.error || "请求失败 (" + resp.status + ")");
    }
    return data;
  }

  function fmtUSD(v) {
    const n = Number(v || 0);
    return "$" + (isFinite(n) ? n.toFixed(2) : "0.00");
  }

  function fmtPct(v) {
    const n = Number(v || 0);
    return (isFinite(n) ? n.toFixed(1) : "0.0") + "%";
  }

  function fmtTokens(v) {
    const n = Math.max(0, Number(v || 0));
    if (!isFinite(n)) return "0";
    if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
    if (n >= 1e8) return (n / 1e6).toFixed(1) + "M";
    if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
    return String(Math.round(n));
  }

  function fmtCountdown(iso) {
    if (!iso) return "未知";
    const diff = Date.parse(iso) - Date.now();
    if (!isFinite(diff)) return iso;
    if (diff <= 0) return "即将重置";
    const mins = Math.floor(diff / 60000);
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    if (h >= 24) return Math.floor(h / 24) + "d " + (h % 24) + "h";
    return h + "h " + m + "m";
  }

  function poolLabel(p) {
    if (p === "gemini") return "Gemini 池";
    if (p === "claude_gpt") return "Claude & GPT 池";
    return "全部池子";
  }

  function toast(msg) {
    const box = document.getElementById("toast");
    if (!box) return;
    box.textContent = String(msg || "");
    box.classList.remove("hidden");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => box.classList.add("hidden"), 2800);
  }

  window.ScoutUtils = { el, clear, api, fmtUSD, fmtPct, fmtTokens, fmtCountdown, poolLabel, toast };
})();
