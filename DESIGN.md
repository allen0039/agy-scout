# agy-scout 设计规格说明书 (v0.1.1)

> 轻量级、多车队、纯 Go 零 CGO 的 **Antigravity (AGY) 家庭/拼车额度监控、风控护栏与 Telegram Bot 告警系统**。
>
> 采集与本地只读日志扫描、脱敏规则、匿名设备去重、官方配额快照解析与三端插件架构参考并致谢上游开源项目 [`robinkit/agy-quota`](https://github.com/robinkit/agy-quota)（MIT License）。

---

## 1. 全局约束与技术选型

- **Go Module**：`github.com/allen0039/agy-scout`
- **Go 版本**：`go 1.27.5`（Docker 构建基础镜像 `golang:1.27-alpine`，运行镜像 `alpine:3.21`）
- **外部 Go 依赖（严格锁定）**：仅保留 `modernc.org/sqlite v1.64.0`（其余 9 个间接依赖与 `go.sum` 逐字节拷贝自上游 `robinkit/agy-quota/go.sum`）。
  - HTTP 路由：标准库 `net/http`（Go 1.22+ 模式匹配路由）
  - Telegram Bot API：标准库 `net/http` 自行封装（`getUpdates` 长轮询 + `sendMessage`），零外部依赖
  - 配置/安全/哈希：纯标准库（`crypto/sha256`、`crypto/rand`、`crypto/subtle`、`encoding/json`）
  - Web 前端：`go:embed` 内嵌零构建原生 HTML/CSS/JS（无外部 CDN）
- **开源协议**：MIT License，在 `LICENSE` 与 `README.md` 保留上游 `robinkit/agy-quota`（MIT）的版权与致谢声明。
- **品牌与环境变量统一**：
  - 项目/二进制名：`agy-scout`
  - 环境变量前缀：`AGY_SCOUT_*`（`AGY_SCOUT_ADDR`、`AGY_SCOUT_DB`、`AGY_SCOUT_OWNER_KEY`、`AGY_SCOUT_TRUST_PROXY`、`AGY_SCOUT_TG_BOT_TOKEN`）
  - Session Cookie 名：`agy_scout_session`
  - 设备 Token 前缀：`agys_dev_`
  - 拼车码格式：`AGYS-XXXX-XXXX-XXXX`
  - Orca 插件 ID：`agy-scout`（名称 `AGY Scout`）
  - Magpie 插件包名：`agy-scout`
- **云端 CI 优先规则**：默认不在本机启动 Docker / OrbStack 或运行 `go build` / `go test` / `go vet` / `go mod tidy`；Go 编译、单测、交叉编译及 Docker 镜像构建统一交由 GitHub Actions 云端执行。

---

## 2. 多车队 SQLite 数据模型 (`internal/storage/server_store.go`)

严格按 `carpool_id` 隔离，启用 WAL 与外键约束（`PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;`）：

1. **`settings`**
   - `key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL`
2. **`carpools`**
   - `id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, code_hash TEXT NOT NULL UNIQUE, code_hint TEXT NOT NULL, max_seats INTEGER NOT NULL DEFAULT 0, locked INTEGER NOT NULL DEFAULT 0, bound_accounts TEXT NOT NULL DEFAULT '', strict_account_match INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL`
3. **`members`**
   - `id, carpool_id, email, name, note, tg_user_id, role, share_weight, share_gemini_pct, share_3p_pct, device_token_hash UNIQUE, device_token_prefix, enabled, last_heartbeat_at, agent_version, agent_os, detected_account_mask, account_match_status, filtered_count, created_at`
   - `share_gemini_pct` / `share_3p_pct` 默认 `-1`（表示按 `share_weight / sum(enabled_weights) * 100` 自动分配）；设置 `0~100` 时直接作为该池成员份额百分比。
4. **`member_tokens`**
   - `id, member_id, carpool_id, token_hash UNIQUE, token_prefix, client_type, label, device_id, account_match, last_usage_at, agent_os, agent_version, created_at, last_used_at`
   - `client_type`: `go` | `orca` | `magpie`
5. **`sessions`**
   - `token_hash PRIMARY KEY, session_type, carpool_id, member_id, expires_at, created_at`
   - `session_type` 仅保留 `owner` 与 `viewer`（彻底取消网页端 `bind-self` 手动认领流程）。
6. **`usage_events`**
   - `id, carpool_id, member_id, session_hash, step_index, created_at, model, input_tokens, cache_read_tokens, output_tokens, ingested_at`
   - 唯一约束：`UNIQUE(carpool_id, member_id, session_hash, step_index)`
   - 索引：`(carpool_id, created_at)`、`(carpool_id, member_id, created_at)`
   - 仅存原始 Token，查询/评估时实时按 `model_pricing` 最新价格计算 USD，改价即时生效。
7. **`model_pricing`**
   - `id, carpool_id, model_pattern, match_type, pool, input_price, cache_read_price, output_price, note, enabled, updated_at`
   - 唯一约束：`UNIQUE(carpool_id, model_pattern)`
   - `match_type`: `prefix`（默认，按最长前缀优先）或 `exact`（精确优先于前缀）
   - 创建车队时自动初始化 `pricing.DefaultPrices()`（与上游社区共识单价表对齐）。
8. **`pool_settings`**
   - `carpool_id, pool, cap_5h_usd, cap_7d_usd, cap_30d_usd, cap_5h_calibrated, cap_7d_calibrated, cycle_start_override, updated_at`
   - 主键：`PRIMARY KEY(carpool_id, pool)`
   - 默认参考额度：
     - `gemini`: `5h=$600`, `7d=$2400`, `30d=$9600`
     - `claude_gpt`: `5h=$25`, `7d=$50`, `30d=$200`
9. **`member_quota_overrides`**
   - `id, carpool_id, member_id, pool, window_key, quota_pct, updated_at`
   - 唯一约束：`UNIQUE(carpool_id, member_id, pool, window_key)`
   - `window_key`: `'5h'` | `'7d'` | `'30d'`，`quota_pct`: `0~100`；未覆写时回退到成员池 `share_*_pct` 或权重占比。
10. **`limit_rules`**
    - `id, carpool_id, member_id, name, pool, window_type, window_seconds, basis, reference_window, warn_pct, limit_pct, cooldown_minutes, enabled, created_at, updated_at`
    - `member_id = 0` 表示车队全员规则；`member_id > 0` 表示指定成员规则。
    - `pool`: `'all'` | `'gemini'` | `'claude_gpt'`
    - `window_type`: `'rolling'`（按 `window_seconds`，如 `900`=15m、`43200`=12h、`86400`=24h、`259200`=3d）或 `'calendar_day'`（按服务器时区 `Asia/Shanghai` 当日 `00:00` 至今）。
    - `basis`:
      - `'pool'`：以车队池子有效总额（`reference_window` 为 `5h`/`7d`/`30d`）作为 100% 基准；
      - `'member_quota'`：以该成员在 `reference_window`（`5h`/`7d`/`30d`）下的个人配额美元上限作为 100% 基准。
    - 创建车队时自动预置 2 条推荐默认规则：
      1. 「Claude/GPT 自然日限」：`pool='claude_gpt', window_type='calendar_day', window_seconds=86400, basis='member_quota', reference_window='7d', warn_pct=25, limit_pct=35, cooldown_minutes=120`
      2. 「Claude/GPT 15分钟突增保护」：`pool='claude_gpt', window_type='rolling', window_seconds=900, basis='pool', reference_window='5h', warn_pct=15, limit_pct=25, cooldown_minutes=30`
11. **`carpool_quota_snapshots`**
    - `carpool_id, bucket_id, remaining_fraction, prev_remaining_fraction, prev_observed_at, reset_time, observed_at, source, reported_by_member_id, updated_at`
    - 主键：`PRIMARY KEY(carpool_id, bucket_id)`
    - 在同周期剩余比例下降时保留上一次 `prev_remaining_fraction` / `prev_observed_at`（用于未上报差额检测）。
    - `source`: `'cli'` | `'manual'` | `'tg'`
12. **`telegram_configs`**
    - `carpool_id PRIMARY KEY, enabled, bot_token, group_chat_id, admin_chat_id, notify_warn_target, notify_critical_target, notify_digest_target, digest_enabled, digest_hour, gap_alert_pct, pool_low_thresholds, silent_start_hour, silent_end_hour, muted_until, updated_at`
    - `bot_token` 为空时回退环境变量 `AGY_SCOUT_TG_BOT_TOKEN`。
    - `notify_*_target`: `'none'` | `'admin'` | `'group'` | `'both'`。
    - 对前端返回脱敏 `bot_token`（如 `123456:***abcd`）；更新时提交空串或含 `***` 的脱敏占位符则保留原值。
13. **`alert_events`**
    - `id, carpool_id, member_id, rule_key, severity, title, message, target_chat, sent_at, resolved_at`
    - 索引：`(carpool_id, rule_key, sent_at)` 用于去重冷却与历史展示。

---

## 3. 额度计算与风控评估引擎 (`internal/guard`)

- **窗口定义**（时区 `Asia/Shanghai`）：
  - `5h`：若官方 `*-5h` 快照在 24h 内且 `reset_time` 未过期，为 `[reset_time - 5h, reset_time]`；否则 `[now - 5h, now]`。
  - `7d`：若设置了 `cycle_start_override` 则从其起算 7 天；否则若官方 `*-weekly` 快照在 24h 内且 `reset_time` 未过期，为 `[reset_time - 7d, reset_time]`；否则 `[now - 7d, now]`。
  - `30d`：滚动 30 天 `[now - 30d, now]`，参考上限 `cap_30d_usd`（`<= 0` 时默认 `4 * cap_7d_usd`）。
  - `today`：当日 `00:00`（`Asia/Shanghai`）至今。
- **有效池容量计算**：当同周期官方快照新鲜（24h 内）且 `official_used >= 0.05` 且 `team_reported_usd > 0` 时，`effective_cap = team_reported_usd / official_used`（`cap_source = "calibrated"`）；否则回退参考容量（`cap_source = "reference"`）。`30d` 默认使用 `cap_30d_usd`。
- **个人额度上限**：
  - 优先查 `member_quota_overrides(member_id, pool, window_key)`；
  - 其次用成员 `share_gemini_pct` / `share_3p_pct`（当 `>= 0`）；
  - 否则按 `share_weight / sum(enabled_weights) * 100`；
  - `member_cap_usd = effective_pool_cap_usd * (quota_pct / 100)`。
- **自定义规则评估**：
  - 计算该成员在规则 `pool` 与 `window_type`（`calendar_day` 或 `rolling`）内的消费 `spent_usd` 及 Top 3 模型。
  - `base_usd`：`basis == "pool"` 取 `effective_pool_cap(reference_window)`；`basis == "member_quota"` 取 `member_cap(reference_window)`。
  - 若 `base_usd <= 0`，安全返回 `used_pct = 0`（严防除零 / NaN / Inf）。
  - `used_pct = spent_usd / base_usd * 100`；`>= limit_pct` → `critical`，`>= warn_pct` → `warn`。
- **6 类告警**（后台每 60 秒轮询 + `/api/ingest` / 手动录入官方快照后异步触发）：
  1. `member_window_quota`：成员 `5h / 7d / 30d` 达到 80%（`warn`）或 100%（`critical`）。
  2. `custom_limit_rule`：触发启用的 `limit_rules`，附带窗口内 Top 3 模型及占比。
  3. `pool_low_watermark`：官方快照剩余 % 跌破配置阈值（默认 `50,20,10`），附重置倒计时与 Top 3 成员。
  4. `unreported_gap`：同周期内官方剩余 % 较 `prev_remaining_fraction` 下降且 `(官方新增已用% - 全队同段上报占比%) > gap_alert_pct`（默认 `15%`）时告警。
  5. `unknown_model`：存在未匹配 `model_pricing` 的模型名时通知管理员去 Web 主控台补录。
  6. `member_joined` & `member_offline_during_drain`：新成员通过拼车码自动上车时通知；近 2 小时官方剩余 % 明显下降（`>= 3%`）且启用成员离线超 2 小时时提醒检查客户端。
- **冷却、去重与静音**：按 `(carpool_id, rule_key)` 在 `alert_events` 检查冷却时间；支持 `muted_until` 与 `silent_start_hour..silent_end_hour`（`warn`/`info` 遵循静音时段，`critical` 仍按 `muted_until` 控制）。

---

## 4. Telegram Bot 模块 (`internal/notify`)

- **多车队共享 Bot Token 去重**：以 `bot_token` 为 key 管理 `getUpdates` Poller goroutine；配置变更热重载时仅增删变化 Token 的 Poller，避免同一 Token 多协程触发 `409 Conflict`。
- **指令集**：
  - `/help`：显示指令帮助
  - `/status [车队名]`：双池 `5h/7d/30d` 水位、官方剩余%与重置倒计时、成员消耗排行与日限状态
  - `/me`：按 `from.id` 匹配 `members.tg_user_id` 输出个人 `5h/7d/30d` 与自定义规则进度
  - `/members [车队名]`：成员列表、在线状态、设备数、账号匹配状态
  - `/official <gemini|3p> <5h|7d> <0-100> [车队名]`：录入官方剩余 %（`source=tg`）并立即触发额度评估
  - `/digest [车队名]`：立即发送今日汇总报告
  - `/mute <30m|2h|24h|off> [车队名]`（仅匹配 `admin_chat_id` 或车队 `role='admin'` 的绑定用户）
- **定时日报**：每分钟检查各车队 `digest_enabled` 与 `digest_hour`（`Asia/Shanghai`），用 `alert_events` 记录 `daily_digest:<YYYY-MM-DD>` 确保每日仅发一次。

---

## 5. HTTP API (`internal/server`)

所有管理接口严格校验 `owner` 权限并按当前 `carpool_id` 隔离数据（防止跨车队越权 ID 操作）：

- 健康检查：`GET /api/health`
- 认证与上车：
  - `POST /api/carpool/peek`
  - `POST /api/carpool/join`、`POST /api/agent/join`（支持 `client_type`: `go|orca|magpie`，自动同步主控，返回 `device_token`）
  - `POST /api/carpool/enter`（签发只读 `viewer` Cookie）
  - `POST /api/owner/login`
  - `POST /api/auth/logout`、`GET /api/auth/me`
- 看板与官方校准（`viewer` / `owner` / `Bearer` 可读）：
  - `GET /api/dashboard?window=5h|7d|30d|today&pool=all|gemini|claude_gpt`
  - `POST /api/official-quotas/manual`
- 采集端（`Bearer agys_dev_...`）：
  - `GET /api/agent/config`（兼容上游字段，并附加 `member_quotas` 与 `rule_statuses` 摘要）
  - `POST /api/ingest`（兼容上游字段，触发异步风控评估）
- 管理员主控台（仅 `owner`）：
  - 多车队：`GET/POST /api/owner/carpools`、`POST /api/owner/switch-carpool`、`DELETE /api/owner/carpools/{id}`
  - 车队设置：`GET/PUT /api/admin/settings`、`POST /api/carpool/lock`、`POST /api/carpool/rotate-code`
  - 成员与设备：`GET/POST /api/admin/members`、`PUT/DELETE /api/admin/members/{id}`、`GET /api/admin/members/{id}/devices`、`DELETE /api/admin/members/{id}/devices/{tokenId}`、`POST /api/admin/members/{id}/reset-token`
  - 池子与成员窗口百分比：`GET /api/admin/pools`、`PUT /api/admin/pools/{pool}`、`GET/PUT /api/admin/members/{id}/quotas`
  - 自定义限制规则：`GET/POST /api/admin/rules`、`PUT/DELETE /api/admin/rules/{id}`
  - 模型定价：`GET/POST /api/admin/pricing`、`DELETE /api/admin/pricing/{id}`、`GET /api/admin/pricing/unconfigured`
  - Telegram 与告警：`GET/PUT /api/admin/telegram`、`POST /api/admin/telegram/test`、`POST /api/admin/telegram/digest`、`GET /api/admin/alerts`
- 安全响应头：`Content-Security-Policy`（`script-src 'self'`）、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Cache-Control: no-store, no-cache, must-revalidate`；登录/输码接口加 IP 失败限流；Cookie 设置 `HttpOnly` + `SameSite=Lax` + 按 HTTPS 设置 `Secure`；所有状态变更 Cookie 请求做同源校验。

---

## 6. Web 控制台 (`web/embed.go` + `web/static/*`)

- 零外部 CDN，原生 HTML/CSS/JS，简洁深浅自适应卡片设计，严格 XSS 防护（所有动态文本使用 `textContent` / HTML 转义，禁止拼装未转义用户输入到 `innerHTML`）。
- **只读模式（拼车码进入）**：顶部支持 `5h / 7d / 30d / 今日` 切换、`剩余 / 已用` 切换、池子过滤、手动填入官方剩余 % 弹窗；展示双池摘要卡片（官方剩余%、重置倒计时、参考/反推总额度）、成员卡片（含个人窗口占比与自定义日限/突增规则进度条）、未配置模型提示条。**无“手动认领/创建座位”入口**。
- **主控台模式（Owner 登录）**：顶栏多车队切换器 + 5 个一级 Tab：
  1. **配额看板**
  2. **成员与设备**（查看客户端自动同步成员、新建/编辑昵称/备注/TG ID/角色/池份额/启用、设备列表与踢出、锁车/人数上限/轮换拼车码/新建与删除车队）
  3. **额度与规则**（双池 `5h/7d/30d` 参考总额与周期起算校准；成员 × 池 × `5h/7d/30d` 百分比覆写矩阵；自定义限制规则表与增删改弹窗）
  4. **模型与定价**（模型价格表 CRUD、前缀/精确匹配测试器、未配置模型提醒栏一键添加）
  5. **通知与告警**（TG Bot 热配置、测试发送、立即发日报、静音时长设置、最近告警流水表）

---

## 7. 三端采集客户端

1. **Go Agent**（`cmd/agy-scout/main.go` + `internal/{config,scanner,agent,autostart,storage/agent_store.go}`）
   - 子命令：`serve`、`agent`、`init`、`sync-official`、`status`、`autostart`、`version`。
   - 完整复用上游 `robinkit/agy-quota` 的 3 目录增量日志扫描、SHA-256 前 16 位 `session_hash`、本机邮箱识别与过滤、匿名 `device_id`、`agy usage --json` 只读解析与隐藏进程执行、三平台开机自启。
2. **Orca 插件**（`orca-plugin.json` + `plugins/orca/`）
   - 提供 `plugins/orca/src/orca-types.d.ts` 与独立 `plugins/orca/tsconfig.json`；
   - `.ts` 源码严禁使用 `enum`、`namespace` 和构造函数参数属性，确保无 Orca 环境也可通过 `node --experimental-strip-types --test plugins/orca/src/*.test.ts`。
   - 面板支持 `5h / 7d / 30d / 今日` 与 `剩余 / 已用` 联动切换、个人额度与自定义规则进度条、手动上传官方余量。
3. **Magpie 插件**（`package.json` + `plugins/magpie/`）
   - 纯 Node ESM（`>=20`），支持 `node --test plugins/magpie/test/*.test.mjs`。
   - 页面展示 `5h / 7d / 30d / 今日`、自定义日限进度与手动上传官方余量。

---

## 8. CI/CD 与自动发版

- **`.github/workflows/ci.yml`**（`push` 全分支 + `pull_request`）：
  - `go-verify`: `go vet ./...`、`go test -race -count=1 ./...`、5 平台无 CGO 交叉编译验证；
  - `plugins-verify`: Node 22 运行 `node --test plugins/magpie/test/*.test.mjs`、`node --experimental-strip-types --test plugins/orca/src/*.test.ts` 与清单 JSON 校验；
  - `docker-verify`: `docker/build-push-action@v6`（`push: false`）。
- **`.github/workflows/release.yml`**（`push` 到 `main` + `workflow_dispatch`）：
  - `push` 提交信息含 `[skip release]` 时跳过发版 Job（`workflow_dispatch` 不跳过）。
  - `verify`（全量 Go + 插件单测通过） → `calc-version`（无 `v*.*.*` tag 时为 `0.1.1`，否则自动 patch `+1` 如 `0.1.2`） → `build-and-release`（5 平台 Go 二进制、注入版本后的 Orca 插件 zip、Magpie 插件 tar.gz & zip、`SHA256SUMS.txt`、推送 tag `v${VERSION}` 并创建 Release） + `docker-publish`（推送多架构 `ghcr.io/allen0039/agy-scout:${VERSION}` 和 `:latest`）。
