// AGY Scout 右侧栏面板样式表：Option A Quiet Graphite、零外部依赖、原生适配 Orca 亮/暗双主题。

export const PANEL_CSS = `
:root {
  --aq-bg: var(--orca-background, #FAFAFC);
  --aq-fg: var(--orca-foreground, #0F172A);
  --aq-muted-fg: var(--orca-muted-foreground, #5B6678);
  --aq-secondary-fg: #475569;
  --aq-card: var(--orca-card, #FFFFFF);
  --aq-surface: var(--orca-muted, #F6F7FA);
  --aq-track: #E9ECF2;
  --aq-border: var(--orca-border, #E4E7EE);
  --aq-border-strong: #CBD2DF;
  --aq-accent: #4F46E5;
  --aq-accent-hover: #4338CA;
  --aq-accent-soft: rgba(79, 70, 229, 0.10);
  --aq-btn-bg: #0F172A;
  --aq-btn-fg: #FFFFFF;
  --aq-btn-hover: #1E293B;
  --aq-self-bg: var(--orca-card, #FFFFFF);
  --aq-self-border: #CBD2DF;
  --aq-gemini: #0284C7;
  --aq-gemini-2: #0D9488;
  --aq-gemini-text: #0369A1;
  --aq-claude: #EA580C;
  --aq-claude-2: #B45309;
  --aq-claude-text: #9A3412;
  --aq-claude-soft: rgba(234, 88, 12, 0.10);
  --aq-ok: #059669;
  --aq-ok-text: #036B4F;
  --aq-ok-soft: rgba(5, 150, 105, 0.10);
  --aq-warn: #B45309;
  --aq-warn-text: #92400E;
  --aq-warn-soft: rgba(180, 83, 9, 0.11);
  --aq-err: #DC2626;
  --aq-err-text: #B91C1C;
  --aq-err-soft: rgba(220, 38, 38, 0.10);
  --aq-bench: #0F172A;
  --aq-mem-1: #0284C7;
  --aq-mem-2: #4F46E5;
  --aq-mem-3: #0D9488;
  --aq-mem-4: #64748B;
  --aq-mem-5: #C2410C;
  --aq-mem-6: #6D28D9;
  --aq-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
  --aq-font: var(--orca-font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
  --aq-mono: var(--orca-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
}

html.dark {
  --aq-bg: var(--orca-background, #0A0B0F);
  --aq-fg: var(--orca-foreground, #F8FAFC);
  --aq-muted-fg: var(--orca-muted-foreground, #8A95AA);
  --aq-secondary-fg: #B3BDCE;
  --aq-card: var(--orca-card, #12141C);
  --aq-surface: var(--orca-muted, #0E1017);
  --aq-track: #202431;
  --aq-border: var(--orca-border, #222632);
  --aq-border-strong: #313748;
  --aq-accent: #818CF8;
  --aq-accent-hover: #A5B4FC;
  --aq-accent-soft: rgba(129, 140, 248, 0.16);
  --aq-btn-bg: #F8FAFC;
  --aq-btn-fg: #0A0B0F;
  --aq-btn-hover: #FFFFFF;
  --aq-self-bg: var(--orca-card, #12141C);
  --aq-self-border: #313748;
  --aq-gemini: #38BDF8;
  --aq-gemini-2: #2DD4BF;
  --aq-gemini-text: #7DD3FC;
  --aq-claude: #FB923C;
  --aq-claude-2: #FBBF24;
  --aq-claude-text: #FDBA74;
  --aq-claude-soft: rgba(251, 146, 60, 0.14);
  --aq-ok: #34D399;
  --aq-ok-text: #6EE7B7;
  --aq-ok-soft: rgba(52, 211, 153, 0.14);
  --aq-warn: #FBBF24;
  --aq-warn-text: #FDE68A;
  --aq-warn-soft: rgba(251, 191, 36, 0.14);
  --aq-err: #F87171;
  --aq-err-text: #FCA5A5;
  --aq-err-soft: rgba(248, 113, 113, 0.15);
  --aq-bench: #F8FAFC;
  --aq-mem-1: #38BDF8;
  --aq-mem-2: #818CF8;
  --aq-mem-3: #2DD4BF;
  --aq-mem-4: #94A3B8;
  --aq-mem-5: #FB923C;
  --aq-mem-6: #C084FC;
  --aq-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.04);
}

* {
  box-sizing: border-box;
}

html, body {
  margin: 0;
  padding: 0;
  background: var(--aq-bg);
  color: var(--aq-fg);
  font-family: var(--aq-font);
  font-size: 13px;
  line-height: 1.45;
  overflow-x: hidden;
  -webkit-font-smoothing: antialiased;
}

button, input, select {
  font-family: inherit;
  font-size: inherit;
  color: inherit;
}

.aq-num {
  font-variant-numeric: tabular-nums;
}

.aq-app {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 10px 14px;
  min-height: 100vh;
  max-width: 100%;
  container-type: inline-size;
}

/* 通用扁平发丝边框卡片 */
.aq-card {
  background: var(--aq-card);
  border: 1px solid var(--aq-border);
  border-radius: 10px;
  padding: 10px 12px;
  box-shadow: var(--aq-shadow);
  min-width: 0;
}

/* 自适应单/双行紧凑顶栏 */
.aq-topbar {
  display: flex;
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 2px 1px;
  min-width: 0;
}

.aq-topbar-row-brand {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
  width: auto;
  flex: 0 1 auto;
}

.aq-brand-group {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex-shrink: 0;
}

.aq-status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--aq-muted-fg);
}

.aq-status-dot.tone-ok { background: var(--aq-ok); }
.aq-status-dot.tone-warn { background: var(--aq-warn); }
.aq-status-dot.tone-err { background: var(--aq-err); }
.aq-status-dot.tone-info { background: var(--aq-accent); }
.aq-status-dot.tone-muted { background: var(--aq-muted-fg); }

.aq-brand {
  font-size: 13px;
  font-weight: 600;
  letter-spacing: -0.015em;
  white-space: nowrap;
  flex-shrink: 0;
}

.aq-ver-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--aq-surface);
  border: 1px solid var(--aq-border);
  color: var(--aq-secondary-fg);
  font-size: 10px;
  font-weight: 500;
  line-height: 1.3;
  white-space: nowrap;
  flex-shrink: 0;
}

.aq-topbar-row-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  width: auto;
  flex: 0 0 auto;
  min-width: 0;
}

.aq-topbar-row-actions .aq-btn-icon {
  flex: 0 0 auto;
  height: 26px;
  min-width: 0;
  padding: 0 7px;
  justify-content: center;
  overflow: hidden;
}

@container (max-width: 334px) {
  .aq-topbar {
    flex-direction: column;
    align-items: stretch;
    gap: 6px;
  }
  .aq-topbar-row-brand {
    width: 100%;
  }
  .aq-topbar-row-actions {
    width: 100%;
    gap: 6px;
  }
  .aq-topbar-row-actions .aq-btn-icon {
    flex: 1 1 0;
    height: 28px;
  }
  .aq-topbar-row-actions .aq-btn-icon.aq-btn-wide {
    flex: 1.35 1 0;
  }
}

/* 顶栏下方套餐名紧凑信息条 */
.aq-plan-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 9px;
  border-radius: 7px;
  background: var(--aq-accent-soft);
  border: 1px solid var(--aq-border);
  min-width: 0;
  font-size: 11px;
  line-height: 1.35;
}

.aq-plan-name {
  color: var(--aq-fg);
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.aq-plan-carpool {
  color: var(--aq-secondary-fg);
  font-size: 10.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex-shrink: 1;
  max-width: 45%;
}

/* 徽标 / 状态胶囊 */
.aq-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--aq-border);
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: min(190px, 55%);
  min-width: 0;
  flex-shrink: 1;
}

.aq-pill-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.aq-pill-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  flex-shrink: 0;
}

.aq-pill.tone-ok {
  color: var(--aq-ok-text);
  background: var(--aq-ok-soft);
  border-color: transparent;
}

.aq-pill.tone-warn {
  color: var(--aq-warn-text);
  background: var(--aq-warn-soft);
  border-color: transparent;
}

.aq-pill.tone-err {
  color: var(--aq-err-text);
  background: var(--aq-err-soft);
  border-color: transparent;
}

.aq-pill.tone-info {
  color: var(--aq-secondary-fg);
  background: var(--aq-surface);
  border-color: var(--aq-border);
}

.aq-pill.tone-muted {
  color: var(--aq-muted-fg);
  background: var(--aq-surface);
  border-color: var(--aq-border);
}

/* 顶栏紧凑按钮 */
.aq-btn-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 26px;
  padding: 0 8px;
  border: 1px solid var(--aq-border);
  border-radius: 7px;
  background: transparent;
  color: var(--aq-secondary-fg);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease, opacity 0.14s ease;
  white-space: nowrap;
}

.aq-btn-icon:hover:not(:disabled) {
  border-color: var(--aq-border-strong);
  background: var(--aq-surface);
  color: var(--aq-fg);
}

.aq-btn-icon.is-active {
  border-color: var(--aq-border-strong);
  color: var(--aq-fg);
  background: var(--aq-surface);
}

.aq-btn-icon:disabled {
  opacity: 0.5;
  cursor: default;
}

.aq-btn-icon svg {
  width: 12.5px;
  height: 12.5px;
  flex-shrink: 0;
}

.aq-tg-card {
  margin-top: 8px;
  padding: 10px;
  border: 1px solid var(--aq-border);
  border-radius: 10px;
  background: var(--aq-surface);
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.aq-tg-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
}

.aq-tg-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--aq-fg);
}

.aq-tg-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.aq-tg-toggles {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 10px;
}

.aq-tg-token-box {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 7px 8px;
  border: 1px dashed var(--aq-border-strong);
  border-radius: 8px;
  background: var(--aq-bg);
  min-width: 0;
}

.aq-tg-cmd {
  font-size: 11px;
  color: var(--aq-fg);
  word-break: break-all;
}

.aq-tg-link {
  font-size: 11px;
  color: var(--aq-accent);
  text-decoration: none;
  word-break: break-all;
}

.aq-tg-link:hover {
  text-decoration: underline;
}

.aq-spin {
  display: inline-flex;
  animation: aq-spin 0.85s linear infinite;
}

@keyframes aq-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

.aq-btn-primary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 31px;
  padding: 0 14px;
  border: 1px solid var(--aq-btn-bg);
  border-radius: 7px;
  background: var(--aq-btn-bg);
  color: var(--aq-btn-fg);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.14s ease, border-color 0.14s ease, opacity 0.14s ease;
}

.aq-btn-primary:hover:not(:disabled) {
  background: var(--aq-btn-hover);
  border-color: var(--aq-btn-hover);
}

.aq-btn-primary:disabled {
  opacity: 0.55;
  cursor: default;
}

.aq-btn-ghost {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 30px;
  padding: 0 10px;
  border: 1px solid var(--aq-border);
  border-radius: 7px;
  background: transparent;
  color: var(--aq-secondary-fg);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}

.aq-btn-ghost:hover:not(:disabled) {
  background: var(--aq-surface);
  border-color: var(--aq-border-strong);
  color: var(--aq-fg);
}

.aq-btn-ghost:disabled {
  opacity: 0.5;
  cursor: default;
}

.aq-btn-xs {
  height: 22px;
  padding: 0 8px;
  font-size: 11px;
  border-radius: 6px;
  white-space: nowrap;
  flex-shrink: 0;
}

/* 顶部异常/告警条 */
.aq-alert-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 7px;
  font-size: 11.5px;
  font-weight: 500;
  border: 1px solid var(--aq-border);
  min-width: 0;
}

.aq-alert-strip.tone-warn {
  background: var(--aq-warn-soft);
  color: var(--aq-warn-text);
  border-color: transparent;
}

.aq-alert-strip.tone-err {
  background: var(--aq-err-soft);
  color: var(--aq-err-text);
  border-color: transparent;
}

.aq-alert-strip-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.aq-alert-err {
  padding: 7px 9px;
  border-radius: 7px;
  background: var(--aq-err-soft);
  color: var(--aq-err-text);
  font-size: 11.5px;
  word-break: break-word;
}

.aq-notice {
  padding: 7px 10px;
  border-radius: 7px;
  font-size: 12px;
  font-weight: 500;
}

.aq-notice.tone-ok {
  background: var(--aq-ok-soft);
  color: var(--aq-ok-text);
}

.aq-notice.tone-err {
  background: var(--aq-err-soft);
  color: var(--aq-err-text);
}

/* 收纳在「配置」视图中的本机运维详情 */
.aq-ops-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--aq-surface);
  border: 1px solid var(--aq-border);
  margin-bottom: 10px;
}

.aq-identity-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.aq-identity-main {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  flex: 1;
}

.aq-carpool-line {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.aq-carpool-name {
  font-size: 12.5px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.aq-member-line {
  font-size: 11px;
  color: var(--aq-muted-fg);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.aq-match-strip {
  display: flex;
  align-items: center;
  padding: 4px 8px;
  border-radius: 6px;
  font-size: 11px;
  min-width: 0;
}

.aq-match-strip.tone-ok {
  background: var(--aq-ok-soft);
  color: var(--aq-ok-text);
}

.aq-match-strip.tone-warn {
  background: var(--aq-warn-soft);
  color: var(--aq-warn-text);
}

.aq-match-strip.tone-muted {
  background: var(--aq-card);
  color: var(--aq-muted-fg);
}

.aq-match-text {
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.aq-sync-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 10.5px;
  color: var(--aq-muted-fg);
  flex-wrap: wrap;
}

/* 3 参数折叠配置表单 */
.aq-form {
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.aq-form-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12.5px;
  font-weight: 600;
}

.aq-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.aq-field label {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--aq-secondary-fg);
}

.aq-field-hint {
  font-size: 10.5px;
  color: var(--aq-muted-fg);
}

.aq-input {
  width: 100%;
  height: 30px;
  padding: 0 9px;
  border: 1px solid var(--aq-border);
  border-radius: 7px;
  background: var(--aq-surface);
  color: var(--aq-fg);
  font-size: 12.5px;
  outline: none;
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}

.aq-input:focus {
  border-color: var(--aq-border-strong);
  box-shadow: 0 0 0 2px var(--aq-accent-soft);
}

.aq-input-mono {
  font-family: var(--aq-mono);
}

.aq-form-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.aq-check-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--aq-fg);
  cursor: pointer;
  user-select: none;
}

.aq-check-label input[type="checkbox"] {
  accent-color: var(--aq-fg);
  margin: 0;
}

.aq-check-strong {
  font-weight: 600;
}

.aq-toggle-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 7px 9px;
  border-radius: 7px;
  background: var(--aq-surface);
  border: 1px solid var(--aq-border);
}

.aq-toggle-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.aq-interval-wrap {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  color: var(--aq-muted-fg);
}

.aq-input-sm {
  width: 62px;
  height: 26px;
  padding: 0 6px;
  text-align: center;
}

.aq-form-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-top: 2px;
}

.aq-form-actions .aq-btn-primary {
  flex: 1;
}

.aq-privacy-note {
  font-size: 11px;
  color: var(--aq-muted-fg);
  line-height: 1.4;
  padding-top: 4px;
  border-top: 1px solid var(--aq-border);
}

/* 单排筛选条 */
.aq-filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.aq-filters-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  max-width: 100%;
  min-width: 0;
}

.aq-seg {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 7px;
  background: var(--aq-surface);
  border: 1px solid var(--aq-border);
  max-width: 100%;
  min-width: 0;
}

.aq-seg-btn {
  height: 23px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  color: var(--aq-muted-fg);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease;
}

.aq-seg-btn:hover:not(.is-active) {
  color: var(--aq-secondary-fg);
}

.aq-seg-btn:focus-visible {
  outline: 2px solid var(--aq-border-strong);
  outline-offset: 1px;
}

.aq-seg-btn.is-active {
  background: var(--aq-card);
  color: var(--aq-fg);
  border-color: var(--aq-border-strong);
  font-weight: 600;
}

@media (max-width: 419px) {
  .aq-filters-right {
    width: 100%;
    justify-content: space-between;
  }

  .aq-seg {
    display: grid;
    width: 100%;
  }

  .aq-filters-right .aq-seg-3 {
    flex: 1 1 0;
    width: auto;
  }

  .aq-filters-right .aq-seg-2 {
    display: inline-flex;
    width: auto;
    flex-shrink: 0;
  }

  .aq-seg-4 {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }

  .aq-seg-3 {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }

  .aq-seg-btn {
    padding: 0 6px;
  }
}

/* 共享池真实水位主卡 */
.aq-hero-card {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 11px 13px;
}

.aq-hero-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 8px;
  min-width: 0;
}

.aq-hero-title-wrap {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.aq-pool-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}

.aq-pool-dot.tone-gemini { background: var(--aq-gemini); }
.aq-pool-dot.tone-claude { background: var(--aq-claude); }

.aq-hero-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--aq-secondary-fg);
  white-space: nowrap;
}

.aq-mini-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid var(--aq-border);
  font-size: 10px;
  font-weight: 500;
  white-space: nowrap;
}

.aq-mini-pill.tone-ok {
  background: var(--aq-ok-soft);
  color: var(--aq-ok-text);
  border-color: transparent;
}

.aq-mini-pill.tone-muted {
  background: var(--aq-surface);
  color: var(--aq-muted-fg);
}

.aq-mini-pill.tone-warn,
.aq-mismatch-pill {
  background: var(--aq-warn-soft);
  color: var(--aq-warn-text);
  border-color: transparent;
}

.aq-hero-reset {
  font-size: 11px;
  color: var(--aq-muted-fg);
  font-family: var(--aq-mono);
  white-space: nowrap;
  flex-shrink: 0;
}

.aq-hero-reset-stack {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 1px;
  margin-left: auto;
  text-align: right;
  flex-shrink: 0;
  max-width: 100%;
  min-width: 0;
}

.aq-hero-reset-cd {
  font-size: 11px;
  font-weight: 600;
  color: var(--aq-secondary-fg);
  line-height: 1.25;
  white-space: nowrap;
}

.aq-hero-reset-abs {
  font-size: 10px;
  color: var(--aq-muted-fg);
  line-height: 1.2;
  white-space: nowrap;
}

.aq-hero-body {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.aq-hero-primary {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}

.aq-hero-big {
  font-size: 26px;
  font-weight: 600;
  line-height: 1.08;
  letter-spacing: -0.025em;
  font-family: var(--aq-mono);
  font-variant-numeric: tabular-nums;
}

.aq-hero-big.tone-ok { color: var(--aq-fg); }
.aq-hero-big.tone-warn { color: var(--aq-warn-text); }
.aq-hero-big.tone-over { color: var(--aq-err-text); }

.aq-hero-big-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--aq-muted-fg);
  white-space: nowrap;
}

.aq-hero-caps {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-shrink: 0;
}

.aq-mini-pill.has-info {
  gap: 3px;
  cursor: help;
}

.aq-hero-reset-cd-row {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.aq-hero-cap-item {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 1px;
  background: var(--aq-surface);
  border: 1px solid var(--aq-border);
  border-radius: 6px;
  padding: 4px 8px;
}

.aq-hero-cap-label {
  font-size: 10px;
  color: var(--aq-muted-fg);
  line-height: 1.2;
}

.aq-hero-cap-val {
  font-size: 12px;
  font-weight: 600;
  font-family: var(--aq-mono);
  font-variant-numeric: tabular-nums;
  color: var(--aq-fg);
  line-height: 1.25;
}

.aq-hero-foot {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 2px 8px;
  font-size: 11px;
  color: var(--aq-muted-fg);
  font-family: var(--aq-mono);
  min-width: 0;
}

.aq-hero-foot-text {
  white-space: normal;
  overflow: visible;
  text-overflow: clip;
  overflow-wrap: anywhere;
  line-height: 1.4;
  min-width: 0;
  max-width: 100%;
}

.aq-hero-meta-strip {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding-top: 6px;
  border-top: 1px solid var(--aq-border);
  font-size: 11px;
  color: var(--aq-muted-fg);
  font-family: var(--aq-font);
  font-variant-numeric: tabular-nums;
  line-height: 1.4;
  min-width: 0;
}

.aq-pool-meta-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 3px 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.aq-pool-meta-line.is-sub {
  font-size: 10.5px;
  color: var(--aq-muted-fg);
}

.aq-pool-meta-left,
.aq-pool-meta-right {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  min-width: 0;
}

.aq-pool-meta-right.is-solo {
  margin-left: auto;
}

.aq-pool-meta-spent {
  color: var(--aq-fg);
  font-weight: 600;
}

.aq-pool-meta-sep {
  color: var(--aq-muted-fg);
}

.aq-pool-meta-cap {
  color: var(--aq-secondary-fg);
}

.aq-pool-meta-ref-pill {
  display: inline-flex;
  align-items: center;
  font-size: 10px;
  line-height: 1.3;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--aq-surface);
  border: 1px solid var(--aq-border);
  color: var(--aq-secondary-fg);
  white-space: nowrap;
}

.aq-micro-pill {
  display: inline-flex;
  align-items: center;
  font-size: 10px;
  font-weight: 500;
  line-height: 1.3;
  padding: 1px 5px;
  border-radius: 5px;
  background: var(--aq-surface);
  border: 1px solid var(--aq-border);
  color: var(--aq-secondary-fg);
  white-space: nowrap;
}

.aq-pool-meta-icon {
  width: 11px;
  height: 11px;
  flex-shrink: 0;
  opacity: 0.78;
}

.aq-pool-meta-reset-text {
  min-width: 0;
  overflow-wrap: anywhere;
}

.aq-subpool-cd {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 1 1 100%;
  font-size: 10.5px;
  color: var(--aq-muted-fg);
}

/* Claude 独立紧凑副条 */
.aq-subpool-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 2px;
  padding-top: 8px;
  border-top: 1px solid var(--aq-border);
  font-size: 11px;
  min-width: 0;
}

.aq-subpool-name {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-weight: 500;
  color: var(--aq-secondary-fg);
  white-space: nowrap;
  flex-shrink: 0;
}

.aq-subpool-bar-wrap {
  flex: 1;
  min-width: 36px;
}

.aq-subpool-val {
  font-family: var(--aq-mono);
  font-variant-numeric: tabular-nums;
  color: var(--aq-muted-fg);
  font-size: 10.5px;
  white-space: nowrap;
  flex-shrink: 1;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
}

@media (max-width: 319px) {
  .aq-subpool-bar-wrap {
    display: none;
  }
}

@container (max-width: 319px) {
  .aq-subpool-bar-wrap {
    display: none;
  }
}

/* 极细发丝进度条 (3px–4px) */
.aq-bar-track {
  position: relative;
  width: 100%;
  min-width: 0;
  height: 4px;
  border-radius: 999px;
  background: var(--aq-track);
  overflow: hidden;
}

.aq-bar-track.aq-bar-thin {
  height: 3px;
}

.aq-bar-track.has-benchmark {
  overflow: visible;
}

.aq-bar-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 0.22s ease;
}

.aq-bar-fill.tone-ok { background: linear-gradient(90deg, var(--aq-gemini), var(--aq-gemini-2)); }
.aq-bar-fill.tone-gemini { background: linear-gradient(90deg, var(--aq-gemini), var(--aq-gemini-2)); }
.aq-bar-fill.tone-warn { background: var(--aq-warn); }
.aq-bar-fill.tone-over { background: var(--aq-err); }
.aq-bar-fill.tone-accent { background: var(--aq-accent); }
.aq-bar-fill.tone-claude { background: linear-gradient(90deg, var(--aq-claude), var(--aq-claude-2)); }

.aq-mini-dist {
  display: flex;
  height: 6px;
  border-radius: 999px;
  background: var(--aq-track);
  overflow: hidden;
  gap: 1.5px;
  margin-top: 2px;
}

.aq-mini-dist-seg {
  height: 100%;
  min-width: 3px;
}

.aq-benchmark {
  position: absolute;
  top: -2px;
  bottom: -2px;
  width: 1.5px;
  border-radius: 1px;
  background: var(--aq-bench);
  transform: translateX(-50%);
  pointer-events: none;
}

/* 我的本周配额聚焦卡（无刺眼蓝色渐变，仅发丝强边框区分） */
.aq-self-focus {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 10px;
  padding: 9px 12px;
  border-radius: 10px;
  background: var(--aq-self-bg);
  border: 1px solid var(--aq-self-border);
  box-shadow: var(--aq-shadow);
  min-width: 0;
}

.aq-self-left {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.aq-self-kicker-row {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.aq-self-kicker {
  font-size: 11px;
  font-weight: 600;
  color: var(--aq-fg);
  white-space: nowrap;
}

.aq-self-name {
  font-size: 11px;
  color: var(--aq-muted-fg);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.aq-self-money {
  display: flex;
  align-items: baseline;
  gap: 5px;
  flex-wrap: wrap;
}

.aq-self-cost {
  font-size: 15.5px;
  font-weight: 600;
  font-family: var(--aq-mono);
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.02em;
  color: var(--aq-fg);
}

.aq-self-cap {
  font-size: 11px;
  color: var(--aq-muted-fg);
  font-family: var(--aq-mono);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.aq-self-ratios {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
}

.aq-self-ratios.is-dual {
  gap: 8px;
}

.aq-self-metric {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 1px;
}

.aq-self-pct {
  font-size: 15.5px;
  font-weight: 600;
  font-family: var(--aq-mono);
  font-variant-numeric: tabular-nums;
  line-height: 1.1;
}

.aq-self-ratios.is-dual .aq-self-pct {
  font-size: 14px;
}

.aq-self-pct.tone-ok { color: var(--aq-ok-text); }
.aq-self-pct.tone-gemini { color: var(--aq-gemini-text); }
.aq-self-pct.tone-claude { color: var(--aq-claude-text); }
.aq-self-pct.tone-warn { color: var(--aq-warn-text); }
.aq-self-pct.tone-over { color: var(--aq-err-text); }
.aq-self-pct.tone-accent { color: var(--aq-fg); }

.aq-self-pct-label {
  font-size: 10px;
  color: var(--aq-muted-fg);
  white-space: nowrap;
}

.aq-self-sep {
  width: 1px;
  height: 24px;
  background: var(--aq-border-strong);
}

/* 成员卡片列表 */
.aq-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: nowrap;
  gap: 8px;
  padding: 2px 2px 0;
  min-width: 0;
}

.aq-section-title {
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--aq-muted-fg);
  white-space: nowrap;
}

.aq-section-head .aq-field-hint {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

.aq-member-list {
  display: grid;
  grid-template-columns: 1fr;
  gap: 8px;
}

@media (min-width: 460px) {
  .aq-member-list {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
}

@container (min-width: 440px) {
  .aq-member-list {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
}

.aq-member-card {
  background: var(--aq-card);
  border: 1px solid var(--aq-border);
  border-left: 3px solid var(--aq-border-strong);
  border-radius: 10px;
  padding: 9px 11px;
  box-shadow: var(--aq-shadow);
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 7px;
  container-type: inline-size;
}

.aq-member-card.card-ok { border-left-color: var(--aq-ok); }
.aq-member-card.card-warn { border-left-color: var(--aq-warn); }
.aq-member-card.card-over { border-left-color: var(--aq-err); }

.aq-member-card.is-self {
  border-top-color: var(--aq-border-strong);
  border-right-color: var(--aq-border-strong);
  border-bottom-color: var(--aq-border-strong);
}

.aq-member-card.is-disabled {
  opacity: 0.78;
}

.aq-member-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.aq-member-name-wrap {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex: 1;
}

.aq-member-name {
  font-size: 13px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.aq-member-cost {
  font-family: var(--aq-mono);
  font-variant-numeric: tabular-nums;
  font-weight: 600;
  font-size: 13px;
  color: var(--aq-fg);
  white-space: nowrap;
  flex-shrink: 0;
}

.aq-tag {
  display: inline-flex;
  align-items: center;
  padding: 0 5px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 600;
  white-space: nowrap;
  flex-shrink: 0;
  border: 1px solid var(--aq-border);
}

.aq-tag-self {
  background: var(--aq-surface);
  color: var(--aq-fg);
  border-color: var(--aq-border-strong);
}

.aq-tag-captain {
  background: var(--aq-surface);
  color: var(--aq-secondary-fg);
}

.aq-tag-disabled {
  background: var(--aq-surface);
  color: var(--aq-muted-fg);
  border-color: var(--aq-border);
}

.aq-tag-calib {
  background: var(--aq-accent-soft);
  color: var(--aq-fg);
  border-color: transparent;
}

.aq-tag-tg {
  background: var(--aq-accent-soft);
  color: var(--aq-fg);
  border-color: transparent;
  font-family: var(--aq-mono);
  font-weight: 600;
}

.aq-mc-cap-line {
  font-size: 10.5px;
  color: var(--aq-muted-fg);
  font-family: var(--aq-mono);
  line-height: 1.25;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  margin-top: -2px;
}

.aq-mc-cap-line strong {
  color: var(--aq-secondary-fg);
  font-weight: 600;
}

.aq-hb-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}

.aq-hb-dot.tone-ok { background: var(--aq-ok); }
.aq-hb-dot.tone-warn { background: var(--aq-warn); }
.aq-hb-dot.tone-muted { background: var(--aq-muted-fg); opacity: 0.55; }

/* 成员双比例条 */
.aq-ratio-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.aq-ratio-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 11px;
  color: var(--aq-muted-fg);
  line-height: 1.25;
}

.aq-ratio-val {
  font-family: var(--aq-mono);
  font-variant-numeric: tabular-nums;
  font-weight: 600;
  font-size: 11.5px;
  white-space: nowrap;
}

.aq-ratio-val.tone-ok { color: var(--aq-ok-text); }
.aq-ratio-val.tone-gemini { color: var(--aq-gemini-text); }
.aq-ratio-val.tone-claude { color: var(--aq-claude-text); }
.aq-ratio-val.tone-warn { color: var(--aq-warn-text); }
.aq-ratio-val.tone-over { color: var(--aq-err-text); }
.aq-ratio-val.tone-accent { color: var(--aq-secondary-fg); }

.aq-member-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding-top: 2px;
  font-size: 10.5px;
  color: var(--aq-muted-fg);
  line-height: 1.25;
}

.aq-member-foot-item {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.aq-member-rules {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding-top: 6px;
  border-top: 1px solid var(--aq-border);
}

.aq-member-rule-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 4px 8px;
  align-items: center;
  font-size: 10.5px;
  color: var(--aq-muted-fg);
}

.aq-member-rule-row .aq-bar-track {
  grid-column: 1 / -1;
}

.aq-member-rule-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 成员卡片统一详细视图（水平对齐三列行） */
.aq-member-card.aq-mc-detail {
  padding: 9px 10px;
  gap: 7px;
}

.aq-mc-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.aq-mc-left {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 5px;
  min-width: 0;
  flex: 1;
}

.aq-mc-share {
  font-size: 10.5px;
  color: var(--aq-muted-fg);
  white-space: nowrap;
  flex-shrink: 0;
}

.aq-mc-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.aq-mc-events {
  font-size: 10.5px;
  color: var(--aq-muted-fg);
  white-space: nowrap;
}

/* 仅预警冒泡胶囊 */
.aq-mc-alert-pill {
  display: inline-flex;
  align-items: center;
  gap: 3.5px;
  padding: 2px 6px;
  min-height: 18px;
  height: auto;
  border-radius: 4px;
  font-size: 9.5px;
  font-weight: 600;
  line-height: 1.3;
  white-space: normal;
  overflow-wrap: anywhere;
  max-width: 100%;
  flex-shrink: 1;
}

.aq-mc-alert-pill.is-warn {
  background: var(--aq-warn-soft);
  color: var(--aq-warn-text);
}

.aq-mc-alert-pill.is-critical {
  background: var(--aq-err-soft);
  color: var(--aq-err-text);
}

/* 水平对齐三列行 */
.aq-mc-rows {
  display: flex;
  flex-direction: column;
  gap: 5.5px;
}

.aq-mc-hrow {
  display: grid;
  grid-template-columns: 46px minmax(0, 1fr) 126px;
  align-items: center;
  gap: 8px;
  font-size: 10.5px;
}

.aq-mc-hrow-label {
  color: var(--aq-muted-fg);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.aq-mc-hrow-val {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: baseline;
  justify-content: flex-end;
  gap: 4px;
  white-space: nowrap;
}

.aq-mc-hrow-pct {
  font-family: var(--aq-mono);
  font-variant-numeric: tabular-nums;
  font-size: 11px;
  font-weight: 600;
}

.aq-mc-hrow-cap {
  font-family: var(--aq-mono);
  font-variant-numeric: tabular-nums;
  font-size: 9.5px;
  color: var(--aq-muted-fg);
}

.aq-mc-hrow-pct.tone-gemini { color: var(--aq-gemini-text); }
.aq-mc-hrow-pct.tone-claude { color: var(--aq-claude-text); }
.aq-mc-hrow-pct.tone-warn { color: var(--aq-warn-text); }
.aq-mc-hrow-pct.tone-over { color: var(--aq-err-text); }
.aq-mc-hrow-pct.tone-accent { color: var(--aq-secondary-fg); }
.aq-mc-hrow-pct.tone-ok { color: var(--aq-ok-text); }
.aq-mc-hrow-pct.tone-muted { color: var(--aq-muted-fg); font-weight: 500; }

.aq-mc-pills-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  min-width: 0;
  max-width: 100%;
  padding-top: 6px;
  border-top: 1px solid var(--aq-border);
}

@container (max-width: 319px) {
  .aq-mc-hrow {
    grid-template-columns: 42px minmax(0, 1fr) 56px;
    gap: 6px;
  }
  .aq-mc-hrow-cap {
    display: none;
  }
  .aq-mc-share {
    display: none;
  }
}

@supports (grid-template-columns: subgrid) {
  .aq-mc-rows {
    display: grid;
    grid-template-columns: 46px minmax(0, 1fr) max-content;
    row-gap: 5.5px;
    column-gap: 8px;
  }

  .aq-mc-hrow {
    grid-column: 1 / -1;
    grid-template-columns: subgrid;
    column-gap: inherit;
  }

  @container (max-width: 319px) {
    .aq-mc-rows {
      grid-template-columns: 42px minmax(0, 1fr) max-content;
      column-gap: 6px;
    }
  }
}

/* 空态 */
.aq-empty {
  text-align: center;
  padding: 18px 12px;
  color: var(--aq-muted-fg);
  font-size: 12px;
}

/* 我的设备与自助授权码 */
.aq-dev-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin-top: 2px;
}

.aq-dev-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 7px;
  border-radius: 6px;
  background: var(--aq-surface);
  border: 1px solid var(--aq-border);
}

.aq-dev-meta {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.aq-dev-title {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-weight: 600;
  color: var(--aq-fg);
}

.aq-dev-warn {
  color: var(--aq-warn-text);
}

/* 底部外链按钮 */
.aq-footer-link {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  height: 31px;
  border: 1px solid var(--aq-border);
  border-radius: 7px;
  background: transparent;
  color: var(--aq-secondary-fg);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}

.aq-footer-link:hover {
  background: var(--aq-surface);
  border-color: var(--aq-border-strong);
  color: var(--aq-fg);
}

.aq-footer-link svg {
  width: 12.5px;
  height: 12.5px;
}
`
